import { RAG } from "@doc-chat/shared";
import { costOf } from "./cost.js";
import { MODELS } from "./models.js";
import type { OnUsage, Reranker } from "./ports.js";
import { INTERACTIVE_RETRY, TransientRateLimit, withRetry, type RetryEnv, type RetryPolicy } from "./retry.js";

type RerankResponse = { data: { index: number; relevance_score: number }[]; usage: { total_tokens: number } };

/**
 * Voyage reranker. Gives up after RAG.rerankTimeoutMs (a DOMException named "TimeoutError"); a caller abort rejects
 * with the caller's reason. Either way the ask pipeline falls back to the fused order.
 */
export function createVoyageReranker(o: {
  apiKey: string;
  onUsage: OnUsage;
  baseUrl?: string;
  /** How long to wait out a 429 (Voyage gives no retry info, so: Retry-After if sent, else backoff with jitter). */
  retry?: RetryPolicy;
  retryEnv?: RetryEnv;
}): Reranker {
  const url = `${o.baseUrl ?? "https://api.voyageai.com/v1"}/rerank`;
  return {
    async rerank(query, docs, topK, signal) {
      if (docs.length === 0) return [];
      const timeout = AbortSignal.timeout(RAG.rerankTimeoutMs);
      const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
      // The 3 s deadline covers the retries too, so waits are kept well inside it.
      const base = o.retry ?? INTERACTIVE_RETRY;
      const policy = { ...base, maxTotalWaitMs: Math.min(base.maxTotalWaitMs, RAG.rerankTimeoutMs - 500) };
      const res = await withRetry(
        async () => {
          const r = await fetch(url, {
            method: "POST",
            headers: { authorization: `Bearer ${o.apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ query, documents: docs, model: MODELS.rerank, top_k: Math.min(topK, docs.length) }),
            signal: both,
          });
          if (r.status === 429) {
            await r.body?.cancel();
            const seconds = Number(r.headers.get("retry-after"));
            throw new TransientRateLimit(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined);
          }
          return r;
        },
        policy,
        both,
        o.retryEnv,
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`Voyage rerank failed with HTTP ${res.status}.`);
      }
      const body = (await res.json()) as RerankResponse;
      const tokens = body.usage.total_tokens;
      await o.onUsage({
        kind: "rerank",
        model: MODELS.rerank,
        inputTokens: tokens,
        outputTokens: 0,
        costUsd: costOf(MODELS.rerank, tokens, 0),
      });
      return body.data.map((d) => ({ index: d.index, score: d.relevance_score }));
    },
  };
}
