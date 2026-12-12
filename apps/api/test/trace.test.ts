// Langfuse tracing (spec §14) around a real question: every stage has a span, and not one attribute value contains a
// word of the documents, the question or the earlier conversation (spec §6, §12).
import {
  createFakeProviders,
  createRecordingTracer,
  createSpendGuard,
  type OnUsage,
  type Providers,
} from "@doc-chat/ai";
import { createPool } from "@doc-chat/db";
import { SseEventSchema, type SseEvent } from "@doc-chat/shared";
import { Redis } from "ioredis";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createCaches } from "../src/cache.js";
import { ask } from "../src/chat/ask.js";
import { LEAVE, RENEWAL, seedUser, TERMINATION, WAIVER } from "./seed.js";

const pool = createPool(inject("runtimeUrl"), 8);
const redis = new Redis(inject("redisUrl"));
const spend = createSpendGuard(redis);
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const META = "langfuse.observation.metadata.";
const QUESTION = "What does the termination fee cost the customer?";
const HISTORY = [
  { role: "user" as const, text: "Tell me about the exit terms of the Acme agreement." },
  { role: "assistant" as const, text: "The agreement has a termination clause and a renewal clause." },
];
const words = (text: string) => [...new Set(text.toLowerCase().match(/\p{L}{5,}/gu) ?? [])];

const good = { text: TERMINATION, citations: [{ source: "S1", quote: TERMINATION }] };
const bad = {
  text: "The vendor must pay a penalty.",
  citations: [{ source: "S1", quote: "a quote that is not in any source" }],
};

function fakeAi(score: number, answerClaims: unknown[]) {
  return (onUsage: OnUsage): Providers => {
    const base = createFakeProviders({
      onUsage,
      script: { answer: JSON.stringify({ claims: answerClaims, status: "answered", missing: "" }) },
    });
    return {
      ...base,
      reranker: {
        rerank: async (_q, docs, topK) =>
          docs
            .map((doc, index) => ({ index, score: doc.includes("termination") ? score : 0.1 }))
            .sort((a, b) => b.score - a.score || a.index - b.index)
            .slice(0, topK),
      },
    };
  };
}

async function question(
  tracer: ReturnType<typeof createRecordingTracer>,
  o: { score: number; first: boolean; claims: unknown[] },
) {
  const seeded = await seedUser(pool);
  const events: SseEvent[] = [];
  const result = await ask(
    {
      pool,
      ai: fakeAi(o.score, o.claims),
      spend,
      caches: createCaches(redis, "test-cache-secret-test-cache-secret"),
      tracer,
    },
    {
      userId: seeded.userId,
      conversationId: seeded.conversationId,
      question: QUESTION,
      history: o.first ? [] : HISTORY,
      firstTurn: o.first,
    },
    (e) => events.push(SseEventSchema.parse(e)),
    new AbortController().signal,
  );
  return { result, events };
}

describe("question trace", () => {
  it("records every stage of a follow-up question without a word of text", async () => {
    const tracer = createRecordingTracer({ strict: true });
    // a score in the judge band, one claim that verifies and one that does not
    const { result } = await question(tracer, { score: 0.3, first: false, claims: [good, bad] });
    await tracer.flush();
    expect(result.status).toBe("answered");

    const spans = tracer.spans();
    const names = spans.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "question",
        "rewrite",
        "retrieval_cache",
        "embed",
        "search",
        "rerank",
        "gate",
        "judge",
        "context",
        "generation",
      ]),
    );
    const by = Object.fromEntries(spans.map((s) => [s.name, s.attributes]));
    expect(by.question![`${META}status`]).toBe("answered");
    expect(by.question![`${META}claims`]).toBe(1);
    expect(by.question![`${META}claimsDropped`]).toBe(1);
    expect(by.generation![`${META}claimsEmitted`]).toBe(1);
    expect(by.generation![`${META}claimsDropped`]).toBe(1);
    expect(by.gate![`${META}decision`]).toBe("judge");
    expect(by.gate![`${META}topScore`]).toBe(0.3);
    expect(by.judge![`${META}sufficient`]).toBe(true);
    expect(by.rerank![`${META}fallback`]).toBe(false);
    expect(JSON.parse(by.rerank![`${META}scores`] as string)[0]).toBe(0.3);
    expect(by.search![`${META}fused`]).toBeGreaterThan(0);
    expect(by.retrieval_cache![`${META}hit`]).toBe(false);
    for (const stage of ["rewrite", "embed", "rerank", "judge", "generation"]) {
      expect(typeof by[stage]![`${META}costUsd`], stage).toBe("number");
    }
    expect(by.question![`${META}tokens`]).toBeGreaterThan(0);
    const root = spans.find((s) => s.name === "question")!;
    expect(spans.filter((s) => s !== root).every((s) => s.parent === root.id)).toBe(true);

    const banned = words(
      [QUESTION, ...HISTORY.map((h) => h.text), TERMINATION, WAIVER, RENEWAL, LEAVE, "Acme MSA", bad.text].join(" "),
    );
    expect(banned.length).toBeGreaterThan(20);
    for (const s of spans) {
      for (const [k, v] of Object.entries(s.attributes)) {
        for (const w of banned) expect(String(v).toLowerCase(), `${s.name}.${k} leaks "${w}"`).not.toContain(w);
      }
    }
  });

  it("records the answer-cache span on a first turn, and an abstention's gate decision", async () => {
    const tracer = createRecordingTracer({ strict: true });
    await question(tracer, { score: 0.05, first: true, claims: [good] });
    const spans = tracer.spans();
    const by = Object.fromEntries(spans.map((s) => [s.name, s.attributes]));
    expect(by.answer_cache![`${META}hit`]).toBe(false);
    expect(by.gate![`${META}decision`]).toBe("abstain");
    expect(by.question![`${META}status`]).toBe("insufficient");
    expect(spans.map((s) => s.name)).not.toContain("generation");
    expect(spans.map((s) => s.name)).not.toContain("rewrite"); // a first turn is not rewritten
  });
});
