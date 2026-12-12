export const RAG = {
  vectorK: 50,
  keywordK: 50,
  rrfK: 60,
  fusedK: 40,
  rerankKeep: 16,
  finalK: 8,
  mmrLambda: 0.7,
  perUnitTokens: 1_500,
  contextTokens: 8_000,
  rerankTimeoutMs: 3_000,
  /** Small-to-big: chunks within this many ordinals of a hit may join its context unit. */
  neighborRadius: 3,
  /** The sufficiency judge has no abort of its own; past this the answer goes ahead without it. */
  judgeTimeoutMs: 10_000,
  /** The follow-up rewriter; past this (or on error) retrieval uses the question as asked. */
  rewriteTimeoutMs: 5_000,
  /** A rewritten question is cut to this many characters. */
  rewriteMaxChars: 500,
  /** Earlier turns shown to the generator (never as a source): at most this many messages and tokens. */
  history: { messages: 6, tokens: 1_000 },
  chunk: { minTokens: 300, maxTokens: 500, tableMaxTokens: 900, hardMaxTokens: 8_192 },
  embedBatch: 100,
  /** Free tier: Gemini embeddings take 30K tokens a minute, so one request is capped at about this many (estimated). */
  embedBatchMaxTokens: 20_000,
  embedDims: 1536,
  newVersionMatch: 0.6,
  minQuoteChars: 8,
  gate: { abstainBelow: 0.2, answerAbove: 0.5 }, // initial values; `pnpm eval:calibrate` sets them from a rerank run
  cacheTtlSeconds: { queryEmbedding: 7 * 86_400, retrieval: 3_600, answer: 3_600 },
} as const;
