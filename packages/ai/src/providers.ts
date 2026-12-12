import { createFakeProviders } from "./fake.js";
import { createGeminiProviders } from "./gemini.js";
import type { GeminiTier } from "./models.js";
import type { OnUsage, Providers } from "./ports.js";
import type { RetryPolicy } from "./retry.js";
import { createVoyageReranker } from "./voyage.js";

/** Picks the providers from env: real Gemini + Voyage, or the deterministic fakes (tests, e2e, no keys). */
export function createProviders(
  env: {
    AI_PROVIDER: "gemini" | "fake";
    GEMINI_API_KEY?: string;
    VOYAGE_API_KEY?: string;
    /** "free": Flash-Lite answers and reads pages (default "paid"). */
    GEMINI_TIER?: GeminiTier;
  },
  onUsage: OnUsage,
  /** How long to wait out a transient 429; the default is the interactive policy (the api). The worker and evals pass BACKGROUND_RETRY. */
  retry?: RetryPolicy,
): Providers {
  if (env.AI_PROVIDER === "fake") return createFakeProviders({ onUsage });
  if (env.AI_PROVIDER !== "gemini")
    throw new Error(`AI_PROVIDER must be "gemini" or "fake", not "${String(env.AI_PROVIDER)}".`);
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is required when AI_PROVIDER is gemini.");
  if (!env.VOYAGE_API_KEY) throw new Error("VOYAGE_API_KEY is required when AI_PROVIDER is gemini.");
  return {
    ...createGeminiProviders({
      apiKey: env.GEMINI_API_KEY,
      onUsage,
      ...(env.GEMINI_TIER ? { tier: env.GEMINI_TIER } : {}),
      ...(retry ? { retry } : {}),
    }),
    reranker: createVoyageReranker({ apiKey: env.VOYAGE_API_KEY, onUsage, ...(retry ? { retry } : {}) }),
  };
}
