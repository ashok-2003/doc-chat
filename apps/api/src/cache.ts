// Exact-match caches (spec §9, §12) in Redis: the query embedding, the retrieval result and the answer to a question
// asked as the first turn of a conversation.
//
// Rules: every key carries the user id, and (retrieval, answer) the corpus revision, which every activate and delete
// bumps, so a change makes old entries unreachable (they expire by TTL). Keys hold hashes only, never question text:
// the question is keyed by an HMAC under a server secret, so a Redis dump cannot be checked against guessed questions.
// Retrieval and answer keys keep the question's case ("5(a)" and "5(A)" can be different things); only the query
// embedding, which does not depend on a document's wording, folds case.
// Values hold ids, vectors and scores only: never document text, titles, questions or file names. A Redis failure
// never fails the caller: a get reads as a miss, a set is skipped, and only the error code is logged.
import { createHmac } from "node:crypto";
import { normalizeForHash, sha256Hex } from "@doc-chat/rag";
import { RAG } from "@doc-chat/shared";
import type { Redis } from "ioredis";

export type RetrievalKey = { userId: string; rev: number; question: string; documentIds: string[] };

export type CachedHit = { versionId: string; ordinal: number; contentHash: string; rrf: number; rerank: number | null };

export type CacheLog = (code: string) => void;

const hashIds = (ids: string[]): string => sha256Hex([...new Set(ids)].sort().join(","));

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isHit = (v: unknown): v is CachedHit => {
  if (typeof v !== "object" || v === null) return false;
  const h = v as Record<string, unknown>;
  return (
    typeof h.versionId === "string" &&
    typeof h.contentHash === "string" &&
    Number.isInteger(h.ordinal) &&
    isNumber(h.rrf) &&
    (h.rerank === null || isNumber(h.rerank))
  );
};

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : ((e as { name?: unknown } | null)?.name as string | undefined) || "unknown";
};

/** `secret` is a server secret (the cookie secret); it only keys the hashes and never leaves the process. */
export function createCaches(
  redis: Redis,
  secret: string,
  onError: CacheLog = (code) => console.warn(JSON.stringify({ msg: "cache error", code })),
) {
  const hmacKey = createHmac("sha256", secret).update("doc-chat cache key v1").digest();
  const hashQuestion = (q: string, foldCase: boolean): string =>
    createHmac("sha256", hmacKey)
      .update(normalizeForHash(foldCase ? q.toLowerCase() : q))
      .digest("hex");
  const scopeOf = (k: RetrievalKey): string =>
    `${k.userId}:${k.rev}:${hashQuestion(k.question, false)}:${hashIds(k.documentIds)}`;

  async function read(key: string): Promise<string | null> {
    try {
      return await redis.get(key);
    } catch (e) {
      onError(errorCode(e));
      return null;
    }
  }
  async function write(key: string, value: string, ttl: number): Promise<void> {
    try {
      await redis.set(key, value, "EX", ttl);
    } catch (e) {
      onError(errorCode(e));
    }
  }
  const parse = (raw: string | null): unknown => {
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  };

  const qeKey = (userId: string, question: string, model: string) =>
    `qe:${userId}:${hashQuestion(question, true)}:${model}`;
  const rtKey = (k: RetrievalKey) => `rt:${scopeOf(k)}`;
  const ansKey = (k: RetrievalKey) => `ans:${scopeOf(k)}`;

  return {
    queryEmbedding: {
      async get(userId: string, question: string, model: string): Promise<number[] | null> {
        const v = parse(await read(qeKey(userId, question, model)));
        return Array.isArray(v) && v.length > 0 && v.every(isNumber) ? v : null;
      },
      async set(userId: string, question: string, model: string, v: number[]): Promise<void> {
        await write(qeKey(userId, question, model), JSON.stringify(v), RAG.cacheTtlSeconds.queryEmbedding);
      },
    },
    retrieval: {
      async get(k: RetrievalKey): Promise<CachedHit[] | null> {
        const v = parse(await read(rtKey(k)));
        return Array.isArray(v) && v.length > 0 && v.every(isHit) ? v : null;
      },
      async set(k: RetrievalKey, hits: CachedHit[]): Promise<void> {
        const slim = hits.map(({ versionId, ordinal, contentHash, rrf, rerank }) => ({
          versionId,
          ordinal,
          contentHash,
          rrf,
          rerank,
        }));
        await write(rtKey(k), JSON.stringify(slim), RAG.cacheTtlSeconds.retrieval);
      },
    },
    answer: {
      /** The id of the saved answer message to copy. */
      async get(k: RetrievalKey): Promise<string | null> {
        const v = await read(ansKey(k));
        return v && /^[0-9a-f-]{36}$/.test(v) ? v : null;
      },
      async set(k: RetrievalKey, messageId: string): Promise<void> {
        await write(ansKey(k), messageId, RAG.cacheTtlSeconds.answer);
      },
      async del(k: RetrievalKey): Promise<void> {
        try {
          await redis.del(ansKey(k));
        } catch (e) {
          onError(errorCode(e));
        }
      },
    },
  };
}

export type Caches = ReturnType<typeof createCaches>;
