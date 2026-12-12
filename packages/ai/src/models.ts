// Models and list prices, checked on 2026-12-12 (`checkedOn`):
// - https://ai.google.dev/gemini-api/docs/models (now redirects to https://aistudio.google.com/docs/models):
//   newest Stable Flash is gemini-3.8-flash, newest Stable Flash-Lite is gemini-3.5-flash-lite. The only preview Flash
//   (gemini-3-flash-preview) is older. Gemini 4 models have no Flash variant.
// - https://ai.google.dev/gemini-api/docs/pricing (now https://aistudio.google.com/docs/pricing), paid tier, Standard,
//   USD per 1M tokens, output includes thinking tokens:
//   gemini-3.8-flash $0.75 in / $3.75 out through 2026-12-31, then $1.50 / $7.50 from 2027-01-01;
//   gemini-3.5-flash-lite $0.30 / $2.50; gemini-embedding-2 text input $0.20.
// - https://aistudio.google.com/docs/embeddings: gemini-embedding-2 takes no task_type (prefixes go in the text),
//   output_dimensionality 128-3072 (1536 recommended, truncated outputs auto-normalized), 8,192 input tokens with
//   silent truncation, no documented per-request input count (we send RAG.embedBatch per call).
// - https://aistudio.google.com/docs/thinking: gemini-3.8-flash thinking levels low/medium/high (no minimal);
//   gemini-3.5-flash-lite minimal/low/medium/high.
// - https://docs.voyageai.com/docs/pricing and https://docs.voyageai.com/docs/reranker: rerank-3-lite is current,
//   $0.02 per 1M tokens, 32k context; tokens = query tokens x documents + document tokens.
export const MODELS = {
  flash: "gemini-3.8-flash",
  flashLite: "gemini-3.5-flash-lite",
  embed: "gemini-embedding-2",
  rerank: "rerank-3-lite",
  checkedOn: "2026-12-12",
} as const satisfies {
  flash: string;
  flashLite: string;
  embed: "gemini-embedding-2";
  rerank: "rerank-3-lite";
  checkedOn: string;
};

/** `free`: Google's free Gemini tier (tiny quotas, Flash-Lite only in practice). `paid`: the default. */
export type GeminiTier = "free" | "paid";

/** The models that answer questions and read pages. Free tier: Flash-Lite for both (Flash is 5 requests a minute, 20 a day). */
export const tierModels = (tier: GeminiTier = "paid"): { answer: string; reader: string } =>
  tier === "free"
    ? { answer: MODELS.flashLite, reader: MODELS.flashLite }
    : { answer: MODELS.flash, reader: MODELS.flash };

export type Price = { inPerM: number; outPerM: number };

/** USD per 1M tokens. */
export const PRICES = {
  // Metered at the 2027-01-01 price ($0.75 / $3.75 until 2026-12-31) so the daily caps still hold after the change.
  [MODELS.flash]: { inPerM: 1.5, outPerM: 7.5 },
  [MODELS.flashLite]: { inPerM: 0.3, outPerM: 2.5 },
  [MODELS.embed]: { inPerM: 0.2, outPerM: 0 },
  [MODELS.rerank]: { inPerM: 0.02, outPerM: 0 },
} satisfies Record<string, Price>;
