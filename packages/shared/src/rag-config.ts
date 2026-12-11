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
  chunk: { minTokens: 300, maxTokens: 500, tableMaxTokens: 900, hardMaxTokens: 8_192 },
  embedBatch: 100,
  embedDims: 1536,
  newVersionMatch: 0.6,
  minQuoteChars: 8,
  gate: { abstainBelow: 0.2, answerAbove: 0.5 }, // initial; Task 26 calibrates
  cacheTtlSeconds: { queryEmbedding: 7 * 86_400, retrieval: 3_600, answer: 3_600 },
} as const;
