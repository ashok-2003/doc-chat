export type BudgetPool = "reading" | "chat" | "user_pages" | "user_chat";

const WHAT: Record<BudgetPool, string> = {
  reading: "Today's reading budget",
  chat: "Today's chat budget",
  user_pages: "Your AI page reading for today",
  user_chat: "Your chat allowance for today",
};

/** A daily cap is reached. `resetAt` is the next 00:00 UTC, when the cap opens again. */
export class BudgetExhaustedError extends Error {
  readonly pool: BudgetPool;
  readonly resetAt: Date;

  constructor(pool: BudgetPool, resetAt: Date) {
    super(`${WHAT[pool]} is used up. It resets at ${resetAt.toISOString()}.`);
    this.name = "BudgetExhaustedError";
    this.pool = pool;
    this.resetAt = resetAt;
  }
}

/**
 * The provider's per-day quota is used up (a 429 whose quota id says "PerDay"). Retrying today cannot help: the call
 * ends here, and `retryAt` is when the quota opens again.
 */
export class QuotaExhaustedError extends Error {
  readonly retryAt: Date;

  constructor(retryAt: Date) {
    super(`The AI provider's daily quota is used up. It opens again at ${retryAt.toISOString()}.`);
    this.name = "QuotaExhaustedError";
    this.retryAt = retryAt;
  }
}

/** A per-minute or token-rate 429 that the retry policy gave up on. `retryAfterMs` is the wait the provider asked for, or a guess. */
export class RateLimitedError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super(`The AI provider answered HTTP 429 (rate limited). Try again in ${Math.ceil(retryAfterMs / 1000)} s.`);
    this.name = "RateLimitedError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** Either way the provider cannot take the call now; the app answers "AI busy" rather than failing. */
export const isAiBusy = (error: unknown): error is QuotaExhaustedError | RateLimitedError =>
  error instanceof QuotaExhaustedError || error instanceof RateLimitedError;

/**
 * The next 08:00 UTC after `now`: midnight Pacific time in winter, when Google resets the free tier's daily quotas.
 * (In summer the reset is an hour earlier, so this errs on the late side.)
 */
export function nextQuotaReset(now: Date): Date {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8);
  return new Date(today > now.getTime() ? today : today + 24 * 3600_000);
}
