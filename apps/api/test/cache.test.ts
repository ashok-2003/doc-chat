// The caches (Task 20) end to end: what a repeated question skips, what makes an entry unreachable, and that Redis
// never holds document text or another user's data.
import { createFakeProviders, createSpendGuard, type OnUsage, type Providers } from "@doc-chat/ai";
import { createConversation, createPool, deleteDocument, ensureUser, listMessages, withUser } from "@doc-chat/db";
import { SseEventSchema, type SseEvent } from "@doc-chat/shared";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, inject, it } from "vitest";
import { normalizeForHash, sha256Hex } from "@doc-chat/rag";
import { createCaches } from "../src/cache.js";
import { ask } from "../src/chat/ask.js";
import { seedDocument, seedUser, TERMINATION } from "./seed.js";

const pool = createPool(inject("runtimeUrl"), 8);
const redis = new Redis(inject("redisUrl"));
const spend = createSpendGuard(redis);
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const SECRET = "test-cache-secret-test-cache-secret";

type Counts = { embed: number; rerank: number; stream: number };

function counting() {
  const n: Counts = { embed: 0, rerank: 0, stream: 0 };
  const ai = (onUsage: OnUsage): Providers => {
    const base = createFakeProviders({ onUsage });
    return {
      ...base,
      embedder: {
        ...base.embedder,
        embedQuery: (t) => {
          n.embed++;
          return base.embedder.embedQuery(t);
        },
      },
      reranker: {
        rerank: (...a) => {
          n.rerank++;
          return base.reranker.rerank(...a);
        },
      },
      generator: {
        ...base.generator,
        streamAnswer: (p, s) => {
          n.stream++;
          return base.generator.streamAnswer(p, s);
        },
      },
    };
  };
  return { n, ai };
}

async function turn(
  userId: string,
  o: {
    ai: ReturnType<typeof counting>["ai"];
    caches?: ReturnType<typeof createCaches>;
    conversationId?: string;
    first?: boolean;
    question?: string;
  },
) {
  const conversationId = o.conversationId ?? (await withUser(pool, userId, (tx) => createConversation(tx, "t"))).id;
  const events: SseEvent[] = [];
  const result = await ask(
    { pool, ai: o.ai, spend, caches: o.caches },
    { userId, conversationId, question: o.question ?? "termination fee", history: [], firstTurn: o.first ?? true },
    (e) => {
      SseEventSchema.parse(e);
      events.push(e);
    },
    new AbortController().signal,
  );
  const messages = await withUser(pool, userId, (tx) => listMessages(tx, conversationId));
  return { events, result, answer: messages.at(-1)!, conversationId };
}

const cites = (events: SseEvent[]) => events.flatMap((e) => (e.type === "citation" ? [e] : []));

describe("caches", () => {
  it("a repeated question skips embedding, search and rerank", async () => {
    const { userId } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { n, ai } = counting();
    const first = await turn(userId, { ai, caches });
    expect(n).toEqual({ embed: 1, rerank: 1, stream: 1 });

    // A follow-up turn (no answer cache) with the same question: retrieval cache hit, generation still runs.
    await turn(userId, { ai, caches, first: false });
    expect(n).toEqual({ embed: 1, rerank: 1, stream: 2 });

    // The first turn of a new conversation copies the answer: nothing at all runs.
    const copy = await turn(userId, { ai, caches });
    expect(n).toEqual({ embed: 1, rerank: 1, stream: 2 });
    expect(copy.result.status).toBe("answered");
    expect(copy.result.messageId).not.toBe(first.result.messageId);
    expect(copy.answer.claims).toEqual(first.answer.claims);
    expect(copy.answer.citations.map((c) => c.quote)).toEqual(first.answer.citations.map((c) => c.quote));
    expect(copy.events.map((e) => e.type)).toEqual(["progress", "citation", "claim", "done"]);
    expect(cites(copy.events)[0]).toMatchObject({ available: true, title: "Acme MSA" });
  });

  it("a cached answer records no AI usage", async () => {
    const { userId } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { ai } = counting();
    await turn(userId, { ai, caches });
    const count = async () =>
      (await withUser(pool, userId, (tx) => tx.client.query("SELECT 1 FROM ai_usage"))).rowCount;
    const before = await count();
    await turn(userId, { ai, caches });
    expect(await count()).toBe(before);
  });

  it("any upload, switch or delete makes old entries unreachable", async () => {
    const { userId } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { n, ai } = counting();
    await turn(userId, { ai, caches });
    await turn(userId, { ai, caches });
    expect(n.embed).toBe(1);

    await withUser(pool, userId, (tx) =>
      tx.client.query(
        `INSERT INTO users_corpus (user_id, rev) VALUES ($1, 1) ON CONFLICT (user_id) DO UPDATE SET rev = users_corpus.rev + 1`,
        [userId],
      ),
    );
    // The embedding is not keyed by revision and is reused; retrieval and the answer are searched and generated again.
    await turn(userId, { ai, caches });
    expect(n).toEqual({ embed: 1, rerank: 2, stream: 2 });
  });

  it("a deleted document never returns through a cache", async () => {
    const { userId, msa } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { ai } = counting();
    const before = await turn(userId, { ai, caches });
    expect(cites(before.events).some((c) => c.documentId === msa.documentId)).toBe(true);
    await turn(userId, { ai, caches, first: false }); // fills the retrieval cache too

    await withUser(pool, userId, (tx) => deleteDocument(tx, async () => {}, msa.documentId));
    for (const first of [true, false]) {
      const after = await turn(userId, { ai, caches, first });
      expect(cites(after.events).some((c) => c.documentId === msa.documentId)).toBe(false);
      expect(after.answer.citations.some((c) => c.documentId === msa.documentId)).toBe(false);
    }
  });

  it("drops an answer entry whose cited chunks are gone, even under an unchanged revision", async () => {
    const { userId, msa } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { n, ai } = counting();
    await turn(userId, { ai, caches });
    // Deactivate without bumping the revision, as a missed bump would.
    await withUser(pool, userId, (tx) =>
      tx.client.query("UPDATE documents SET active_version_id = NULL WHERE id = $1", [msa.documentId]),
    );
    const after = await turn(userId, { ai, caches });
    expect(n.stream).toBe(1); // nothing to answer from now; no stale copy
    expect(after.result.status).toBe("insufficient");
    expect(cites(after.events)).toEqual([]);
  });

  it("caches are per user", async () => {
    const a = await seedUser(pool);
    const b = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { n, ai } = counting();
    await turn(a.userId, { ai, caches });
    const forB = await turn(b.userId, { ai, caches });
    expect(n).toEqual({ embed: 2, rerank: 2, stream: 2 });
    expect(cites(forB.events).every((c) => [b.msa.documentId, b.handbook.documentId].includes(c.documentId))).toBe(
      true,
    );
  });

  it("Redis holds no document text", async () => {
    const { userId } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { ai } = counting();
    await turn(userId, { ai, caches });
    await turn(userId, { ai, caches, first: false });
    await turn(userId, { ai, caches });

    const keys = await redis.keys("*");
    expect(keys.some((k) => k.startsWith("qe:")) && keys.some((k) => k.startsWith("rt:"))).toBe(true);
    expect(keys.some((k) => k.startsWith("ans:"))).toBe(true);
    for (const k of keys) {
      expect(k).not.toMatch(/termination|Acme MSA/i);
      const dump = (await redis.dumpBuffer(k))?.toString("latin1") ?? "";
      expect(dump).not.toMatch(/termination fee|\$25,000|Acme|waived|renews/i);
      expect(dump).not.toContain(TERMINATION.slice(0, 20));
    }
  });

  it("follow-up turns never use the answer cache", async () => {
    const { userId } = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { n, ai } = counting();
    await turn(userId, { ai, caches });
    const follow = await turn(userId, { ai, caches, first: false });
    expect(n.stream).toBe(2);
    expect(follow.events.map((e) => e.type)).toContain("progress");
    // And what a follow-up produces is never stored for a later first turn to copy.
    const keysBefore = (await redis.keys(`ans:${userId}:*`)).length;
    await turn(userId, { ai, caches, first: false, question: "renewal" });
    expect((await redis.keys(`ans:${userId}:*`)).length).toBe(keysBefore);
  });

  it("a Redis failure does not fail the answer", async () => {
    const { userId } = await seedUser(pool);
    const broken = new Redis(inject("redisUrl"), {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
    });
    const codes: string[] = [];
    const caches = createCaches(broken, SECRET, (c) => codes.push(c));
    const { n, ai } = counting();
    const r = await turn(userId, { ai, caches });
    expect(r.result.status).toBe("answered");
    expect(n.stream).toBe(1);
    expect(codes.length).toBeGreaterThan(0);
    broken.disconnect();
  });

  it("another user's cached message id is never copied", async () => {
    const a = await seedUser(pool);
    const caches = createCaches(redis, SECRET);
    const { ai } = counting();
    const first = await turn(a.userId, { ai, caches });
    const stranger = randomUUID();
    await ensureUser(pool, stranger);
    await seedDocument(pool, stranger, { title: "Other", chunks: [{ content: "Unrelated text about parking." }] });
    // Plant a's message id under the stranger's key: row-level security hides it, so it reads as a miss.
    const key = { userId: stranger, rev: 0, question: "termination fee", documentIds: [] };
    await caches.answer.set(key, first.result.messageId);
    const { n, ai: ai2 } = counting();
    const r = await turn(stranger, { ai: ai2, caches });
    expect(n.stream + n.embed).toBeGreaterThan(0);
    expect(cites(r.events)).toEqual([]);
  });

  describe("keys (M2, M8)", () => {
    const key = (userId: string, question: string) => ({ userId, rev: 1, question, documentIds: [] as string[] });

    it("does not share retrieval or answer entries between questions that differ only in case (M2)", async () => {
      const userId = randomUUID();
      const caches = createCaches(redis, SECRET);
      const id = randomUUID();
      await caches.answer.set(key(userId, "What does clause 5(a) say?"), id);
      await caches.retrieval.set(key(userId, "What does clause 5(a) say?"), [
        { versionId: id, ordinal: 0, contentHash: "h", rrf: 0.5, rerank: null },
      ]);
      expect(await caches.answer.get(key(userId, "What does clause 5(a) say?"))).toBe(id);
      expect(await caches.answer.get(key(userId, "What does clause 5(A) say?"))).toBeNull();
      expect(await caches.retrieval.get(key(userId, "What does clause 5(A) say?"))).toBeNull();
    });

    it("may still share the query embedding between case variants (M2)", async () => {
      const userId = randomUUID();
      const caches = createCaches(redis, SECRET);
      await caches.queryEmbedding.set(userId, "Late Fee", "m", [0.1, 0.2]);
      expect(await caches.queryEmbedding.get(userId, "late fee", "m")).toEqual([0.1, 0.2]);
    });

    it("keys the question with an HMAC under the server secret, not a plain SHA-256 (M8)", async () => {
      const userId = randomUUID();
      const question = "What is the termination fee?";
      const caches = createCaches(redis, SECRET);
      await caches.answer.set(key(userId, question), randomUUID());
      await caches.queryEmbedding.set(userId, question, "m", [1]);
      const keys = await redis.keys(`*${userId}*`);
      expect(keys.length).toBeGreaterThanOrEqual(2);
      const plain = [question, question.toLowerCase()].map((q) => sha256Hex(normalizeForHash(q)));
      for (const k of keys) for (const h of plain) expect(k).not.toContain(h);
      // A different secret reaches nothing.
      const other = createCaches(redis, "another-secret-another-secret-123456");
      expect(await other.answer.get(key(userId, question))).toBeNull();
      expect(await caches.answer.get(key(userId, question))).not.toBeNull();
    });
  });
});
