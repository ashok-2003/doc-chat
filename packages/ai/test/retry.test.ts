// Rate-limit classification and the retry policies, from fixtures shaped like @google/genai's ApiError (status 429,
// message = the API's JSON error body). No network, no waiting: sleep and the clock are injected.
import { ApiError } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_RETRY,
  INTERACTIVE_RETRY,
  isAiBusy,
  nextQuotaReset,
  QuotaExhaustedError,
  RateLimitedError,
  TransientRateLimit,
  rateLimitOf,
  withRetry,
} from "../src/index.js";

const apiError = (details: unknown[], status = 429) =>
  new ApiError({
    status,
    message: JSON.stringify({
      error: { code: status, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED", details },
    }),
  });
const quotaFailure = (quotaId: string) => ({
  "@type": "type.googleapis.com/google.rpc.QuotaFailure",
  violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId }],
});
const retryInfo = (retryDelay: string) => ({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay });

const perMinute = (delay = "37s") =>
  apiError([quotaFailure("GenerateRequestsPerMinutePerProjectPerModel-FreeTier"), retryInfo(delay)]);
const perDay = () => apiError([quotaFailure("GenerateRequestsPerDayPerProjectPerModel-FreeTier"), retryInfo("37s")]);

const env = (sleeps: number[] = []) => ({
  now: () => new Date("2026-12-12T10:00:00Z"),
  random: () => 1,
  sleep: async (ms: number) => void sleeps.push(ms),
});

describe("rateLimitOf", () => {
  it("reads a per-minute quota as transient, with the retry delay", () => {
    expect(rateLimitOf(perMinute("37s"))).toEqual({ kind: "transient", retryDelayMs: 37_000 });
    expect(rateLimitOf(perMinute("0.5s"))).toEqual({ kind: "transient", retryDelayMs: 500 });
  });

  it("reads a token-rate quota as transient", () => {
    const e = apiError([quotaFailure("EmbedContentInputTokensPerMinutePerProjectPerModel-FreeTier")]);
    expect(rateLimitOf(e)).toEqual({ kind: "transient" });
  });

  it("reads a quota id with PerDay as the daily quota", () => {
    expect(rateLimitOf(perDay())).toEqual({ kind: "daily" });
  });

  it("treats a 429 without a readable body as transient", () => {
    expect(rateLimitOf(new ApiError({ status: 429, message: "too many requests" }))).toEqual({ kind: "transient" });
  });

  it("reads a provider overload or outage (500, 502, 503, 504) as transient", () => {
    for (const status of [500, 502, 503, 504]) expect(rateLimitOf(apiError([], status))).toEqual({ kind: "transient" });
  });

  it("is null for other statuses and other errors", () => {
    expect(rateLimitOf(apiError([], 400))).toBeNull();
    expect(rateLimitOf(apiError([], 404))).toBeNull();
    expect(rateLimitOf(new Error("boom"))).toBeNull();
    expect(rateLimitOf(null)).toBeNull();
  });

  it("reads a bare 429 (Voyage) with its Retry-After", () => {
    expect(rateLimitOf(new TransientRateLimit(2_000))).toEqual({ kind: "transient", retryDelayMs: 2_000 });
    expect(rateLimitOf(new TransientRateLimit())).toEqual({ kind: "transient" });
  });
});

describe("nextQuotaReset", () => {
  it("is the next 08:00 UTC", () => {
    expect(nextQuotaReset(new Date("2026-12-12T10:00:00Z")).toISOString()).toBe("2026-12-13T08:00:00.000Z");
    expect(nextQuotaReset(new Date("2026-12-12T03:00:00Z")).toISOString()).toBe("2026-12-12T08:00:00.000Z");
    expect(nextQuotaReset(new Date("2026-12-12T08:00:00Z")).toISOString()).toBe("2026-12-13T08:00:00.000Z");
  });
});

describe("withRetry", () => {
  it("returns at once when the call works", async () => {
    const call = vi.fn().mockResolvedValue("ok");
    expect(await withRetry(call, INTERACTIVE_RETRY, undefined, env())).toBe("ok");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("never retries a per-day quota: QuotaExhaustedError with retryAt at the next 08:00 UTC", async () => {
    const call = vi.fn().mockRejectedValue(perDay());
    const err = await withRetry(call, BACKGROUND_RETRY, undefined, env()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExhaustedError);
    expect((err as QuotaExhaustedError).retryAt.toISOString()).toBe("2026-12-13T08:00:00.000Z");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("does not retry other errors", async () => {
    const call = vi.fn().mockRejectedValue(apiError([], 400));
    await expect(withRetry(call, BACKGROUND_RETRY, undefined, env())).rejects.toMatchObject({ status: 400 });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("background: waits the provider's retryDelay and goes on", async () => {
    const sleeps: number[] = [];
    const call = vi
      .fn()
      .mockRejectedValueOnce(perMinute("37s"))
      .mockRejectedValueOnce(perMinute("12s"))
      .mockResolvedValue("ok");
    expect(await withRetry(call, BACKGROUND_RETRY, undefined, env(sleeps))).toBe("ok");
    expect(sleeps).toEqual([37_000, 12_000]);
  });

  it("background: gives up after 6 attempts with RateLimitedError", async () => {
    const sleeps: number[] = [];
    const call = vi.fn().mockRejectedValue(perMinute("20s"));
    const err = await withRetry(call, BACKGROUND_RETRY, undefined, env(sleeps)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(call).toHaveBeenCalledTimes(6);
    expect(sleeps).toHaveLength(5);
  });

  it("background: a wait longer than 90 s is not taken", async () => {
    const call = vi.fn().mockRejectedValue(perMinute("120s"));
    const err = await withRetry(call, BACKGROUND_RETRY, undefined, env()).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "RateLimitedError", retryAfterMs: 120_000 });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("interactive: total wait stays within about 8 s, then gives up", async () => {
    const sleeps: number[] = [];
    const call = vi.fn().mockRejectedValue(perMinute("3s"));
    const err = await withRetry(call, INTERACTIVE_RETRY, undefined, env(sleeps)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(sleeps).toEqual([3_000, 3_000]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(8_000);
  });

  it("interactive: a 37 s retryDelay is not waited for", async () => {
    const sleeps: number[] = [];
    const call = vi.fn().mockRejectedValue(perMinute("37s"));
    await expect(withRetry(call, INTERACTIVE_RETRY, undefined, env(sleeps))).rejects.toBeInstanceOf(RateLimitedError);
    expect(sleeps).toEqual([]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("backs off exponentially with jitter when there is no retryDelay (Voyage)", async () => {
    const sleeps: number[] = [];
    const call = vi.fn().mockRejectedValue(new TransientRateLimit());
    await withRetry(call, BACKGROUND_RETRY, undefined, { ...env(sleeps), random: () => 0 }).catch(() => {});
    // jitter 0 gives half of base * 2^n; the waits add up past a minute, so a per-minute window can reopen
    expect(sleeps).toEqual([5_000, 10_000, 20_000, 40_000, 80_000]);
    const full: number[] = [];
    await withRetry(call, BACKGROUND_RETRY, undefined, { ...env(full), random: () => 1 }).catch(() => {});
    // full jitter: the fifth wait is capped at maxDelayMs
    expect(full).toEqual([10_000, 20_000, 40_000, 80_000, 90_000]);
  });

  it("stops waiting when the caller aborts", async () => {
    const ac = new AbortController();
    const call = vi.fn().mockRejectedValue(perMinute("3s"));
    const sleep = vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(withRetry(call, INTERACTIVE_RETRY, ac.signal, { ...env(), sleep })).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});

describe("isAiBusy", () => {
  it("is true for both rate-limit errors only", () => {
    expect(isAiBusy(new QuotaExhaustedError(new Date()))).toBe(true);
    expect(isAiBusy(new RateLimitedError(1000))).toBe(true);
    expect(isAiBusy(new Error("x"))).toBe(false);
  });
});
