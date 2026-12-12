import type { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BudgetExhaustedError, createSpendGuard } from "../src/index.js";
import { startRedis } from "./redis.js";

let redis: Redis;
let stop: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ redis, stop } = await startRedis());
}, 120_000);
afterAll(async () => {
  await stop?.();
});
beforeEach(async () => {
  await redis.flushdb();
});

const at = (iso: string) => () => new Date(iso);
const TWO_DAYS = 48 * 3600;

describe("spend guard", () => {
  it("reading pool refuses past $4 and settles the difference", async () => {
    const g = createSpendGuard(redis);
    await g.reserve("reading", 3.9);
    await expect(g.reserve("reading", 0.2)).rejects.toMatchObject({ pool: "reading" });
    await g.settle("reading", 3.9, 3.5);
    await expect(g.reserve("reading", 0.2)).resolves.toBeUndefined();
  });

  it("pools are independent", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    await g.reserve("reading", 4);
    await expect(g.reserve("reading", 0.01)).rejects.toMatchObject({ pool: "reading" });
    await expect(g.reserve("chat", 0.5)).resolves.toBeUndefined();
    await expect(g.reserve("chat", 0.6)).rejects.toMatchObject({ pool: "chat" });
    await expect(g.reserve("chat", 0.5)).resolves.toBeUndefined();
    expect(await g.status("u1")).toMatchObject({ readingOpen: false, chatOpen: false });
  });

  it("grants at most 300 AI pages per user per day and resets at 00:00 UTC", async () => {
    const g = createSpendGuard(redis, () => new Date("2026-12-12T10:00:00Z"));
    expect(await g.takeAiPages("u1", 250)).toBe(250);
    expect(await g.takeAiPages("u1", 100)).toBe(50);
    expect(await g.takeAiPages("u2", 10)).toBe(10);
    const next = createSpendGuard(redis, () => new Date("2026-12-13T00:00:01Z"));
    expect(await next.takeAiPages("u1", 10)).toBe(10);
    expect(await g.takeAiPages("u1", 1)).toBe(0);
  });

  it("refunds pages to a user's quota, never below zero", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    expect(await g.takeAiPages("u1", 5)).toBe(5);
    await g.refundAiPages("u1", 2);
    expect((await g.status("u1")).aiPagesUsed).toBe(3);
    await g.refundAiPages("u1", 10);
    expect((await g.status("u1")).aiPagesUsed).toBe(0);
    expect(await g.takeAiPages("u1", 300)).toBe(300);
    await g.refundAiPages("u2", 1); // nothing was taken: no negative count, no effect
    expect((await g.status("u2")).aiPagesUsed).toBe(0);
  });

  it("concurrent reserves never overshoot the cap", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => g.reserve("reading", 0.1)));
    const rejected = results.filter((r) => r.status === "rejected");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(40);
    expect(rejected).toHaveLength(10);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(BudgetExhaustedError);
    expect(Number(await redis.get("spend:reading:2026-12-12"))).toBeCloseTo(4, 9);
  });

  it("concurrent page grants never pass 300", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    const grants = await Promise.all(Array.from({ length: 40 }, () => g.takeAiPages("u1", 10)));
    expect(grants.reduce((a, b) => a + b, 0)).toBe(300);
  });

  it("blocks a user's chat at 200,000 tokens a day", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T22:00:00Z"));
    await g.addChatTokens("u1", 199_999);
    await expect(g.assertChatTokens("u1")).resolves.toBeUndefined();
    await g.addChatTokens("u1", 1);
    const err = await g.assertChatTokens("u1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetExhaustedError);
    expect(err).toMatchObject({ pool: "user_chat", resetAt: new Date("2026-12-13T00:00:00Z") });
    await expect(g.assertChatTokens("u2")).resolves.toBeUndefined();
    await expect(createSpendGuard(redis, at("2026-12-13T00:00:00Z")).assertChatTokens("u1")).resolves.toBeUndefined();
  });

  it("reports status per user and per day", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    expect(await g.status("u1")).toEqual({ readingOpen: true, chatOpen: true, aiPagesUsed: 0, chatTokensUsed: 0 });
    await g.takeAiPages("u1", 12);
    await g.addChatTokens("u1", 3_400);
    await g.reserve("chat", 1);
    expect(await g.status("u1")).toEqual({
      readingOpen: true,
      chatOpen: false,
      aiPagesUsed: 12,
      chatTokensUsed: 3_400,
    });
    expect(await g.status("u2")).toMatchObject({ aiPagesUsed: 0, chatTokensUsed: 0 });
  });

  it("budget errors carry the next 00:00 UTC and keys expire after 48 h", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T23:59:59Z"));
    await g.reserve("reading", 4);
    await g.takeAiPages("u1", 1);
    await g.addChatTokens("u1", 1);
    const err = await g.reserve("reading", 0.5).catch((e: unknown) => e);
    expect(err).toMatchObject({ pool: "reading", resetAt: new Date("2026-12-13T00:00:00Z") });
    for (const key of ["spend:reading:2026-12-12", "aipages:u1:2026-12-12", "chattok:u1:2026-12-12"]) {
      const ttl = await redis.ttl(key);
      expect(ttl, key).toBeGreaterThan(TWO_DAYS - 10);
      expect(ttl, key).toBeLessThanOrEqual(TWO_DAYS);
    }
  });

  it("settling never takes a pool below zero", async () => {
    const g = createSpendGuard(redis, at("2026-12-12T10:00:00Z"));
    await g.reserve("chat", 0.2);
    await g.settle("chat", 0.5, 0);
    expect(Number(await redis.get("spend:chat:2026-12-12"))).toBe(0);
    await g.settle("chat", 0.1, 0.4);
    expect(Number(await redis.get("spend:chat:2026-12-12"))).toBeCloseTo(0.3, 9);
  });

  it("rejects negative or non-finite amounts", async () => {
    const g = createSpendGuard(redis);
    await expect(g.reserve("reading", -1)).rejects.toBeInstanceOf(RangeError);
    await expect(g.reserve("reading", Number.NaN)).rejects.toBeInstanceOf(RangeError);
    await expect(g.takeAiPages("u1", 1.5)).rejects.toBeInstanceOf(RangeError);
    await expect(g.addChatTokens("u1", -3)).rejects.toBeInstanceOf(RangeError);
  });
});
