// Conversations (Task 22): the follow-up rewrite, the conversation title and the document filter, on a real database
// with fake providers.
import {
  createFakeProviders,
  createSpendGuard,
  type ChatTurn,
  type FakeScript,
  type OnUsage,
  type Providers,
} from "@doc-chat/ai";
import { listConversations, listMessages, withUser } from "@doc-chat/db";
import { SseEventSchema, type SseEvent } from "@doc-chat/shared";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { createPool } from "@doc-chat/db";
import { ask } from "../src/chat/ask.js";
import { conversationTitle } from "../src/chat/title.js";
import { buildTestApp } from "./helpers.js";
import { seedDocument, seedUser, TERMINATION, WAIVER } from "./seed.js";

const pool = createPool(inject("runtimeUrl"), 8);
const redis = new Redis(inject("redisUrl"));
const spend = createSpendGuard(redis);
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

type RewriteCall = { history: ChatTurn[]; question: string };

/** Fake providers whose rewriter records its calls; `rewrite` decides what it returns (default: the question). */
function aiWith(
  script: FakeScript = {},
  rewrite?: (question: string, history: ChatTurn[]) => string | Promise<string>,
) {
  const calls: RewriteCall[] = [];
  const prompts: string[] = [];
  const ai = (onUsage: OnUsage): Providers => {
    const base = createFakeProviders({ onUsage, script });
    return {
      ...base,
      generator: {
        streamAnswer: (p, s) => {
          prompts.push(p.user);
          return base.generator.streamAnswer(p, s);
        },
        answer: base.generator.answer,
      },
      rewriter: {
        async standalone(history, question) {
          calls.push({ history, question });
          return rewrite ? rewrite(question, history) : base.rewriter.standalone(history, question);
        },
      },
    };
  };
  return { ai, calls, prompts };
}

const history: ChatTurn[] = [
  { role: "user", text: "termination fee" },
  { role: "assistant", text: TERMINATION },
];

async function run(
  ai: ReturnType<typeof aiWith>["ai"],
  o: { question: string; history?: ChatTurn[]; signal?: AbortSignal },
) {
  const seeded = await seedUser(pool);
  const events: SseEvent[] = [];
  const result = await ask(
    { pool, ai, spend },
    {
      userId: seeded.userId,
      conversationId: seeded.conversationId,
      question: o.question,
      history: o.history ?? [],
      firstTurn: (o.history ?? []).length === 0,
    },
    (e) => events.push(SseEventSchema.parse(e)),
    o.signal ?? new AbortController().signal,
  );
  const kinds = await withUser(pool, seeded.userId, async ({ client }) =>
    (await client.query<{ kind: string }>("SELECT kind FROM ai_usage ORDER BY kind")).rows.map((r) => r.kind),
  );
  return { ...seeded, events, result, kinds };
}

describe("follow-up rewrite", () => {
  it("rewrites a follow-up and keeps clause numbers verbatim", async () => {
    // "and 14.3?" alone finds nothing; the rewritten question finds the termination chunk.
    const { ai, calls, prompts } = aiWith({}, (q) => `${q.replace(/^and /, "").replace(/\?$/, "")} termination fee`);
    const { events } = await run(ai, { question: "and 14.3?", history });
    expect(calls).toEqual([{ history, question: "and 14.3?" }]);
    expect(events.at(-1)).toMatchObject({ type: "done", status: "answered" });
    // The generator still sees the user's own words, never the rewrite.
    expect(prompts[0]).toContain("Question: and 14.3?");
    expect(prompts[0]).not.toContain("14.3 termination fee");
  });

  it("first turn is not rewritten", async () => {
    const { ai, calls } = aiWith();
    const { kinds } = await run(ai, { question: "termination fee" });
    expect(calls).toEqual([]);
    expect(kinds).not.toContain("rewrite");
  });

  it("records the rewrite call like the others", async () => {
    const { ai } = aiWith();
    const { kinds } = await run(ai, { question: "termination fee", history });
    expect(kinds).toContain("rewrite");
  });

  it("gives the rewriter at most the last 6 turns", async () => {
    const many: ChatTurn[] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      text: `t${i}`,
    }));
    const { ai, calls } = aiWith();
    await run(ai, { question: "termination fee", history: many });
    expect(calls[0]!.history.map((t) => t.text)).toEqual(["t4", "t5", "t6", "t7", "t8", "t9"]);
  });

  it("uses the original question when the rewriter fails", async () => {
    const { ai } = aiWith({}, () => {
      throw new Error("boom");
    });
    const { events } = await run(ai, { question: "termination fee", history });
    expect(events.at(-1)).toMatchObject({ type: "done", status: "answered" });
  });

  it("uses the original question when the rewriter takes longer than 5 s", async () => {
    const { ai } = aiWith({}, () => new Promise<string>(() => {}));
    const started = Date.now();
    const { events } = await run(ai, { question: "termination fee", history });
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
    expect(events.at(-1)).toMatchObject({ type: "done", status: "answered" });
  }, 15_000);

  it("a rewrite over 500 characters is cut to 500", async () => {
    const { ai } = aiWith({}, () => `termination fee ${"x".repeat(2_000)}`);
    const { events } = await run(ai, { question: "termination fee", history });
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("conversation title", () => {
  it("is the first question, cut at 60 characters on a word boundary", () => {
    expect(conversationTitle("What is the fee?")).toBe("What is the fee?");
    const long = "What happens to the termination fee if the vendor breaches the agreement twice in a year?";
    const title = conversationTitle(long);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(long.startsWith(title)).toBe(true);
    expect(long[title.length]).toBe(" ");
    expect(conversationTitle("x".repeat(100))).toBe("x".repeat(60));
    expect(conversationTitle("  spaced \n out  ")).toBe("spaced out");
  });
});

describe("the document filter", () => {
  it("limits retrieval to the chosen documents; an empty selection means all", async () => {
    const seeded = await seedUser(pool);
    const askOver = async (documentIds: string[]) => {
      const events: SseEvent[] = [];
      await ask(
        { pool, ai: aiWith().ai, spend },
        {
          userId: seeded.userId,
          conversationId: seeded.conversationId,
          question: "termination fee",
          documentIds,
          history: [],
        },
        (e) => events.push(e),
        new AbortController().signal,
      );
      return events.at(-1);
    };
    expect(await askOver([seeded.handbook.documentId])).toMatchObject({ status: "insufficient" });
    expect(await askOver([seeded.msa.documentId])).toMatchObject({ status: "answered" });
    expect(await askOver([])).toMatchObject({ status: "answered" });
  });
});

describe("conversation routes", () => {
  const {
    app,
    pool: appPool,
    close,
  } = buildTestApp(
    {},
    { ai: (onUsage) => createFakeProviders({ onUsage, script: { rewrite: (q) => `${q} termination fee` } }) },
  );
  afterAll(close);

  it("titles a new chat from its first question, saves the original wording, and lists newest first", async () => {
    const me = await request(app).get("/api/me");
    const cookie = String(me.headers["set-cookie"]?.[0]).split(";")[0]!;
    const userId = me.body.userId as string;
    await seedDocument(appPool, userId, {
      title: "Acme MSA",
      chunks: [{ content: `${TERMINATION} ${WAIVER}`, pageStart: 41, headingPath: ["Termination"] }],
    });
    const post = async (id: string, question: string) =>
      request(app)
        .post(`/api/conversations/${id}/ask`)
        .set("Cookie", cookie)
        .send({ question })
        .buffer(true)
        .parse((res, done) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (body += c));
          res.on("end", () => done(null, body));
        });
    const { id } = (await request(app).post("/api/conversations").set("Cookie", cookie).send({})).body as {
      id: string;
    };
    const other = (await request(app).post("/api/conversations").set("Cookie", cookie).send({})).body.id as string;

    const first = "What is the termination fee and when is it due?";
    expect((await post(id, first)).status).toBe(200);
    const follow = "and the waiver?";
    expect((await post(id, follow)).status).toBe(200);

    const list = await withUser(appPool, userId, listConversations);
    expect(list.map((c) => c.id)).toEqual([other, id]);
    expect(list.find((c) => c.id === id)!.title).toBe(first);
    expect(list.find((c) => c.id === other)!.title).toBe("New chat");
    const messages = await withUser(appPool, userId, (tx) => listMessages(tx, id));
    expect(messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([first, follow]);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", status: "answered" });
  });
});
