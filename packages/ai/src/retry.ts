// Rate-limit handling shared by the Gemini and Voyage adapters. A 429 is either transient (per minute, or tokens per
// minute: wait and retry within the caller's policy) or a per-day quota (never retried: QuotaExhaustedError).
// Nothing here reads or keeps a response body beyond the provider's own quota ids and retry delay: no document or
// question text can end up in an error.
import { nextQuotaReset, QuotaExhaustedError, RateLimitedError } from "./errors.js";

/** How long a caller is willing to wait on a transient 429. Pass one per caller; the adapters take it as an option. */
export type RetryPolicy = {
  /** Calls in all, the first one included. */
  maxAttempts: number;
  /** A wait longer than this (the provider's retryDelay, or backoff) is not worth it: give up instead. */
  maxDelayMs: number;
  /** All waits together; one that would pass it ends the retrying. */
  maxTotalWaitMs: number;
  /** First backoff when the provider gives no retryDelay; doubles each attempt, with jitter. */
  baseDelayMs: number;
};

/** A person is waiting for the answer: about 8 s in all, then "busy". */
export const INTERACTIVE_RETRY: RetryPolicy = {
  maxAttempts: 4,
  maxDelayMs: 4_000,
  maxTotalWaitMs: 8_000,
  baseDelayMs: 500,
};

/**
 * The worker and the evals: honour the provider's retryDelay up to 90 s per wait, about 6 attempts. Without a
 * retryDelay the backoff starts at 10 s, so its waits outlast a per-minute window (from 2 s they gave up after about
 * 46 s, inside the same minute, and a large upload on the free tier never finished embedding).
 */
export const BACKGROUND_RETRY: RetryPolicy = {
  maxAttempts: 6,
  maxDelayMs: 90_000,
  maxTotalWaitMs: 6 * 90_000,
  baseDelayMs: 10_000,
};

/** Test seams: the clock, the randomness and the waiting. */
export type RetryEnv = {
  now?: () => Date;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** A 429 from a provider with no error body to read (Voyage). `retryDelayMs` comes from a Retry-After header, if any. */
export class TransientRateLimit extends Error {
  constructor(readonly retryDelayMs?: number) {
    super("The provider answered HTTP 429.");
    this.name = "TransientRateLimit";
  }
}

export type RateLimit = { kind: "daily" } | { kind: "transient"; retryDelayMs?: number };

type Detail = { "@type"?: unknown; violations?: unknown; retryDelay?: unknown };

/** Provider statuses that mean "overloaded or briefly down": worth a retry within the caller's policy. */
const SERVER_BUSY = new Set([500, 502, 503, 504]);

/** "37s", "0.5s" or "1.250s" (Google's Duration JSON) in milliseconds. */
function parseDelay(v: unknown): number | undefined {
  const m = typeof v === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(v) : null;
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
}

/**
 * What a thrown error says about rate limits, or null when it is not a 429 at all. Reads the shape of @google/genai's
 * ApiError (`status` 429, `message` = the API's JSON error body with `error.details`: a QuotaFailure with violations
 * that carry a `quotaId`, and a RetryInfo with a `retryDelay`) and of TransientRateLimit. A 5xx from Gemini (the free
 * tier answers 503 when the model is overloaded) is retried like a transient 429.
 */
export function rateLimitOf(error: unknown): RateLimit | null {
  if (error instanceof TransientRateLimit)
    return { kind: "transient", ...(error.retryDelayMs !== undefined ? { retryDelayMs: error.retryDelayMs } : {}) };
  const e = error as { name?: unknown; status?: unknown; message?: unknown } | null;
  if (e?.name === "ApiError" && SERVER_BUSY.has(e.status as number)) return { kind: "transient" };
  if (e?.name !== "ApiError" || e.status !== 429) return null;
  let details: Detail[] = [];
  try {
    const body = JSON.parse(String(e.message)) as { error?: { details?: unknown } };
    if (Array.isArray(body?.error?.details)) details = body.error.details as Detail[];
  } catch {
    // Not JSON: nothing to read, so it is treated as transient.
  }
  const quotaIds = details.flatMap((d) =>
    Array.isArray(d.violations)
      ? (d.violations as { quotaId?: unknown }[]).flatMap((v) => (typeof v?.quotaId === "string" ? [v.quotaId] : []))
      : [],
  );
  if (quotaIds.some((id) => id.includes("PerDay"))) return { kind: "daily" };
  const delay = details.map((d) => parseDelay(d.retryDelay)).find((d) => d !== undefined);
  return { kind: "transient", ...(delay !== undefined ? { retryDelayMs: delay } : {}) };
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Runs `call`. A per-day 429 throws QuotaExhaustedError at once (retryAt: the next 08:00 UTC). A transient 429 is
 * retried within `policy`: waiting the provider's retryDelay if it gave one, else exponential backoff with jitter; when
 * the policy is spent it throws RateLimitedError. Any other error passes through untouched, and is never retried.
 */
export async function withRetry<T>(
  call: () => Promise<T>,
  policy: RetryPolicy,
  signal?: AbortSignal,
  env: RetryEnv = {},
): Promise<T> {
  const now = env.now ?? (() => new Date());
  const random = env.random ?? Math.random;
  const sleep = env.sleep ?? defaultSleep;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const limit = rateLimitOf(error);
      if (!limit) throw error;
      if (limit.kind === "daily") throw new QuotaExhaustedError(nextQuotaReset(now()));
      const backoff = policy.baseDelayMs * 2 ** (attempt - 1) * (0.5 + random() / 2);
      const delay = limit.retryDelayMs ?? Math.min(backoff, policy.maxDelayMs);
      if (attempt >= policy.maxAttempts || delay > policy.maxDelayMs || waited + delay > policy.maxTotalWaitMs)
        throw new RateLimitedError(delay);
      waited += delay;
      await sleep(delay, signal);
    }
  }
}
