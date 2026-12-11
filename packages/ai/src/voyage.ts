import { RAG } from "@doc-chat/shared";
import { costOf } from "./cost.js";
import { MODELS } from "./models.js";
import type { OnUsage, Reranker } from "./ports.js";

type RerankResponse = { data: { index: number; relevance_score: number }[]; usage: { total_tokens: number } };

/**
 * Voyage reranker. Gives up after RAG.rerankTimeoutMs (a DOMException named "TimeoutError"); a caller abort rejects
 * with the caller's reason. Either way the ask pipeline falls back to the fused order.
 */
export function createVoyageReranker(o: { apiKey: string; onUsage: OnUsage; baseUrl?: string }): Reranker {
  const url = `${o.baseUrl ?? "https://api.voyageai.com/v1"}/rerank`;
  return {
    async rerank(query, docs, topK, signal) {
      if (docs.length === 0) return [];
      const timeout = AbortSignal.timeout(RAG.rerankTimeoutMs);
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${o.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ query, documents: docs, model: MODELS.rerank, top_k: Math.min(topK, docs.length) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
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
