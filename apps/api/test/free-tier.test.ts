// Free-tier mode (GEMINI_TIER=free) and rate limits (429 / daily quota) in the ask path: the model the estimate is priced
// by, "AI busy" instead of a swallowed error or a 500, refunds, and an HTTP 429 before a stream is opened.
import http from "node:http";
import {
  costOf,
  createFakeProviders,
  createSpendGuard,
  MAX_OUTPUT,
  MODELS,
  QuotaExhaustedError,
  RateLimitedError,
  type OnUsage,
  type Providers,
  type SpendGuard,
} from "@doc-chat/ai";
import { createPool, listMessages, withUser } from "@doc-chat/db";
import { countTokens } from "@doc-chat/rag";
import {
  AI_BUSY_TOMORROW_MESSAGE,
  ApiErrorSchema,
  ERROR_MESSAGES,
  SseEventSchema,
  UsageDtoSchema,
  type SseEvent,
} from "@doc-chat/shared";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, describe, expect, inject, it } from "vitest";
import { ask } from "../src/chat/ask.js";
import { buildTestApp } from "./helpers.js";
import { seedDocument, seedUser, TERMINATION } from "./seed.js";

const pool = createPool(inject("runtimeUrl"), 6);
const redis = new Redis(inject("redisUrl"));
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

type Prompt = { system: string; user: string };

/** A spend guard that records what is reserved and settled in the chat pool, on a day of its own. */
function recordingSpend(day: string) {
  const real: SpendGuard = createSpendGuard(redis, () => new Date(`${day}T10:00:00Z`));
  const reserved: number[] = [];
  const settled: { reserved: number; actual: number }[] = [];
  const spend = {
    ...real,
    reserve: async (pool: "reading" | "chat", usd: number) => {
      reserved.push(usd);
      return real.reserve(pool, usd);
    },
    settle: async (pool: "reading" | "chat", r: number, actual: number) => {
      settled.push({ reserved: r, actual });
      return real.settle(pool, r, actual);
    },
  } as SpendGuard;
  return { spend, reserved, settled };
}

const aiWith =
  (patch: (base: Providers) => Partial<Providers>, prompts: Prompt[] = []) =>
  (onUsage: OnUsage) => {
    const base = createFakeProviders({ onUsage });
    const p = { ...base, ...patch(base) };
    return {
      ...p,
      generator: {
        streamAnswer: (pr: Prompt, s: AbortSignal) => {
          prompts.push(pr);
          return p.generator.streamAnswer(pr, s);
        },
        answer: (pr: Prompt, s: AbortSignal) => {
          prompts.push(pr);
          return p.generator.answer(pr, s);
        },
      },
    } satisfies Providers;
  };

async function run(o: {
  ai: (onUsage: OnUsage) => Providers;
  spend: SpendGuard;
  tier?: "free" | "paid";
  question?: string;
  history?: { role: "user" | "assistant"; text: string }[];
}) {
  const seeded = await seedUser(pool);
  const events: SseEvent[] = [];
  const result = await ask(
    { pool, ai: o.ai, spend: o.spend, ...(o.tier ? { tier: o.tier } : {}) },
    {
      userId: seeded.userId,
      conversationId: seeded.conversationId,
      question: o.question ?? "termination fee",
      history: o.history ?? [],
    },
    (e) => {
      SseEventSchema.parse(e);
      events.push(e);
    },
    new AbortController().signal,
  );
  const saved = await withUser(pool, seeded.userId, (tx) => listMessages(tx, seeded.conversationId));
  return { ...seeded, events, result, saved };
}

const tokensOf = (p: Prompt) => countTokens(p.system) + countTokens(p.user);

describe("ask in free tier", () => {
  it("reserves the answer under Flash-Lite prices in free mode and Flash prices in paid mode", async () => {
    for (const [tier, model, day] of [
      ["free", MODELS.flashLite, "2002-03-01"],
      ["paid", MODELS.flash, "2002-03-02"],
    ] as const) {
      const prompts: Prompt[] = [];
      const { spend, reserved } = recordingSpend(day);
      const { events } = await run({ ai: aiWith(() => ({}), prompts), spend, tier });
      expect(events.at(-1)).toMatchObject({ type: "done", status: "answered" });
      expect(reserved.at(-1)).toBe(costOf(model, tokensOf(prompts[0]!), MAX_OUTPUT.answer));
    }
  });

  it("the default (no tier) is paid: Flash prices", async () => {
    const prompts: Prompt[] = [];
    const { spend, reserved } = recordingSpend("2002-03-03");
    await run({ ai: aiWith(() => ({}), prompts), spend });
    expect(reserved.at(-1)).toBe(costOf(MODELS.flash, tokensOf(prompts[0]!), MAX_OUTPUT.answer));
  });
});

describe("ask when the AI is busy", () => {
  it("a daily quota on the answer ends the question with ai_busy ('tomorrow'), saved as failed, and refunds the reservation", async () => {
    const retryAt = new Date(Date.now() + 3 * 3600_000);
    const { spend, reserved, settled } = recordingSpend("2002-03-04");
    let answerCalls = 0;
    const ai = aiWith((base) => ({
      generator: {
        streamAnswer: () => {
          throw new QuotaExhaustedError(retryAt);
        },
        answer: (p, s) => {
          answerCalls++;
          return base.generator.answer(p, s);
        },
      },
    }));
    const { events, result, saved } = await run({ ai, spend });

    const last = events.at(-1)!;
    expect(last).toMatchObject({ type: "error", code: "ai_busy", message: AI_BUSY_TOMORROW_MESSAGE });
    expect((last as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(3 * 3600 - 60);
    expect(events.map((e) => e.type)).not.toContain("done");
    expect(answerCalls).toBe(0); // no whole-answer fallback after a quota error
    expect(result.status).toBe("failed");
    expect(saved.at(-1)).toMatchObject({ status: "failed", claims: [] });
    expect(settled.at(-1)).toEqual({ reserved: reserved.at(-1), actual: 0 });
  });

  it("transient rate limits running out on the query embedding end with ai_busy ('later') and Retry-After seconds", async () => {
    const { spend } = recordingSpend("2002-03-05");
    const ai = aiWith(() => ({
      embedder: {
        model: MODELS.embed,
        embedDocuments: async () => [],
        embedQuery: async () => {
          throw new RateLimitedError(37_200);
        },
      },
    }));
    const { events, result } = await run({ ai, spend });
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ai_busy",
      message: ERROR_MESSAGES.ai_busy,
      retryAfterSeconds: 38,
    });
    expect(result.status).toBe("failed");
  });

  it("the sufficiency judge being rate limited is not swallowed: the question ends with ai_busy", async () => {
    const { spend, settled, reserved } = recordingSpend("2002-03-06");
    const ai = aiWith(() => ({
      judge: {
        sufficiency: async () => {
          throw new RateLimitedError(5_000);
        },
      },
    }));
    // Two of five words match: a rerank score in the judge's band.
    const { events } = await run({ ai, spend, question: "termination fee penalty clause details" });
    expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_busy" });
    expect(settled.at(-1)).toEqual({ reserved: reserved.at(-1), actual: 0 });
  });

  it("the follow-up rewriter being rate limited ends with ai_busy", async () => {
    const { spend } = recordingSpend("2002-03-07");
    const ai = aiWith(() => ({
      rewriter: {
        standalone: async () => {
          throw new QuotaExhaustedError(new Date(Date.now() + 3600_000));
        },
      },
    }));
    const { events } = await run({
      ai,
      spend,
      history: [
        { role: "user", text: "termination fee" },
        { role: "assistant", text: "It is $25,000." },
      ],
    });
    expect(events.at(-1)).toMatchObject({ type: "error", code: "ai_busy", message: AI_BUSY_TOMORROW_MESSAGE });
  });

  it("a rate-limited reranker still falls back to the fused order and answers", async () => {
    const { spend } = recordingSpend("2002-03-08");
    const ai = aiWith(() => ({
      reranker: {
        rerank: async () => {
          throw new RateLimitedError(5_000);
        },
      },
    }));
    const { events, result } = await run({ ai, spend });
    expect(events.map((e) => e.type)).not.toContain("error");
    expect(result.status).not.toBe("failed");
  });
});

/** The raw body of a text/event-stream response. */
const asText = (res: request.Response, done: (err: Error | null, body: string) => void) => {
  const stream = res as unknown as http.IncomingMessage;
  let body = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => (body += chunk));
  stream.on("end", () => done(null, body));
};
const eventsOf = (body: string): SseEvent[] =>
  body
    .split("\n\n")
    .map((f) =>
      f
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join(""),
    )
    .filter(Boolean)
    .map((d) => SseEventSchema.parse(JSON.parse(d)));

describe("ask route when the AI is busy", () => {
  async function userAndConversation(app: ReturnType<typeof buildTestApp>["app"]) {
    const me = await request(app).get("/api/me");
    const cookie = String(me.headers["set-cookie"]?.[0]).split(";")[0]!;
    await seedDocument(pool, me.body.userId as string, {
      title: "MSA",
      chunks: [{ content: TERMINATION, headingPath: [] }],
    });
    const c = await request(app).post("/api/conversations").set("Cookie", cookie).send({});
    return { cookie, id: c.body.id as string, userId: me.body.userId as string };
  }
  const ask1 = (app: ReturnType<typeof buildTestApp>["app"], cookie: string, id: string) =>
    request(app)
      .post(`/api/conversations/${id}/ask`)
      .set("Cookie", cookie)
      .send({ question: "termination fee" })
      .buffer(true)
      .parse(asText);

  it("a daily quota sends the ai_busy error event on the open stream; the next question is an HTTP 429 with Retry-After and no AI call", async () => {
    let embeds = 0;
    const retryAt = new Date(Date.now() + 2 * 3600_000);
    const t = buildTestApp(
      {},
      {
        ai: aiWith(() => ({
          embedder: {
            model: MODELS.embed,
            embedDocuments: async () => [],
            embedQuery: async () => {
              embeds++;
              throw new QuotaExhaustedError(retryAt);
            },
          },
        })),
      },
    );
    try {
      const u = await userAndConversation(t.app);
      const first = await ask1(t.app, u.cookie, u.id);
      expect(first.status).toBe(200);
      expect(eventsOf(first.body as string).at(-1)).toMatchObject({
        type: "error",
        code: "ai_busy",
        message: AI_BUSY_TOMORROW_MESSAGE,
      });
      expect(embeds).toBe(1);

      const conv2 = await request(t.app).post("/api/conversations").set("Cookie", u.cookie).send({});
      const second = await request(t.app)
        .post(`/api/conversations/${conv2.body.id}/ask`)
        .set("Cookie", u.cookie)
        .send({ question: "termination fee" });
      expect(second.status).toBe(429);
      expect(Number(second.headers["retry-after"])).toBeGreaterThan(2 * 3600 - 60);
      expect(ApiErrorSchema.parse(second.body)).toMatchObject({ code: "ai_busy", message: AI_BUSY_TOMORROW_MESSAGE });
      expect(embeds).toBe(1);
      // Refused before it was saved.
      expect(await withUser(pool, u.userId, (tx) => listMessages(tx, conv2.body.id as string))).toEqual([]);
    } finally {
      await t.close();
    }
  });

  it("a transient limit ends one question only: the next is tried again", async () => {
    let embeds = 0;
    const t = buildTestApp(
      {},
      {
        ai: aiWith((base) => ({
          embedder: {
            ...base.embedder,
            embedQuery: async (q: string) => {
              if (++embeds === 1) throw new RateLimitedError(10_000);
              return base.embedder.embedQuery(q);
            },
          },
        })),
      },
    );
    try {
      const u = await userAndConversation(t.app);
      const first = await ask1(t.app, u.cookie, u.id);
      expect(eventsOf(first.body as string).at(-1)).toMatchObject({ code: "ai_busy", message: ERROR_MESSAGES.ai_busy });
      const second = await ask1(t.app, u.cookie, u.id);
      expect(eventsOf(second.body as string).at(-1)).toMatchObject({ type: "done" });
    } finally {
      await t.close();
    }
  });

  it("GEMINI_TIER=free reaches the ask path: the answer is reserved at Flash-Lite prices", async () => {
    const prompts: Prompt[] = [];
    const { spend, reserved } = recordingSpend("2002-03-09");
    const t = buildTestApp({ GEMINI_TIER: "free" }, { ai: aiWith(() => ({}), prompts), spend });
    try {
      const u = await userAndConversation(t.app);
      await ask1(t.app, u.cookie, u.id);
      expect(reserved.at(-1)).toBe(costOf(MODELS.flashLite, tokensOf(prompts[0]!), MAX_OUTPUT.answer));
    } finally {
      await t.close();
    }
  });
});

describe("GET /api/usage aiTier", () => {
  it.each(["free", "paid"] as const)("reports aiTier %s from the config", async (tier) => {
    const t = buildTestApp({ GEMINI_TIER: tier });
    try {
      const me = await request(t.app).get("/api/me");
      const cookie = String(me.headers["set-cookie"]?.[0]).split(";")[0]!;
      const r = await request(t.app).get("/api/usage").set("Cookie", cookie);
      expect(r.status).toBe(200);
      expect(UsageDtoSchema.parse(r.body).aiTier).toBe(tier);
      expect(r.body.aiTier).toBe(tier);
    } finally {
      await t.close();
    }
  });
});
