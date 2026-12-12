import { LIMITS } from "@doc-chat/shared";
import type { Redis } from "ioredis";
import { BudgetExhaustedError } from "./errors.js";

// Daily caps in Redis, one key per pool or user per UTC day:
//   spend:{pool}:{YYYY-MM-DD}  USD (float)      aipages:{userId}:{date}  pages      chattok:{userId}:{date}  tokens
// Each key gets a 48 h expiry when it is created. Check-and-add runs in one Lua script, so parallel callers never
// overshoot a cap.

const TTL_SECONDS = 48 * 3600;
// Float sums of USD amounts drift by ~1e-15; without slack, forty reserves of $0.10 could miss a $4 cap by a hair.
const USD_EPSILON = 1e-9;

const SET_TTL = `if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[#ARGV]) end`;

// KEYS[1] pool key; ARGV: usd, cap, epsilon, ttl. Returns 1 if reserved, 0 if it would pass the cap.
const RESERVE = `
local total = tonumber(redis.call('GET', KEYS[1]) or '0')
if total + tonumber(ARGV[1]) > tonumber(ARGV[2]) + tonumber(ARGV[3]) then return 0 end
redis.call('INCRBYFLOAT', KEYS[1], ARGV[1])
${SET_TTL}
return 1`;

// KEYS[1] pool key; ARGV: delta (actual - reserved), ttl. Never goes below zero.
const SETTLE = `
local total = tonumber(redis.call('INCRBYFLOAT', KEYS[1], ARGV[1]))
if total < 0 then redis.call('SET', KEYS[1], '0') end
${SET_TTL}
return 1`;

// KEYS[1] user's page key; ARGV: wanted, cap, ttl. Returns the pages granted.
const TAKE = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local grant = math.min(tonumber(ARGV[1]), tonumber(ARGV[2]) - used)
if grant <= 0 then return 0 end
redis.call('INCRBY', KEYS[1], grant)
${SET_TTL}
return grant`;

// KEYS[1] user's page key; ARGV: pages to give back. Never goes below zero, and creates no key that is not there.
const REFUND = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used <= 0 then return 0 end
local back = math.min(tonumber(ARGV[1]), used)
redis.call('DECRBY', KEYS[1], back)
return back`;

// KEYS[1] counter key; ARGV: amount, ttl.
const ADD = `
redis.call('INCRBY', KEYS[1], ARGV[1])
${SET_TTL}
return 1`;

type Pool = "reading" | "chat";
const POOL_CAP_USD: Record<Pool, number> = {
  reading: LIMITS.budget.readingUsdPerDay,
  chat: LIMITS.budget.chatUsdPerDay,
};

const usdArg = (usd: number) => usd.toFixed(12);

function check(ok: boolean, what: string): void {
  if (!ok) throw new RangeError(what);
}

export function createSpendGuard(redis: Redis, now: () => Date = () => new Date()) {
  const day = () => now().toISOString().slice(0, 10);
  const resetAt = () => {
    const d = now();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  };
  const poolKey = (pool: Pool) => `spend:${pool}:${day()}`;
  const pagesKey = (userId: string) => `aipages:${userId}:${day()}`;
  const tokensKey = (userId: string) => `chattok:${userId}:${day()}`;

  return {
    /** Holds `usd` in the pool for a call about to run; throws BudgetExhaustedError if that would pass today's cap. */
    async reserve(pool: Pool, usd: number): Promise<void> {
      check(
        Number.isFinite(usd) && usd >= 0,
        "The amount to reserve must be a finite number of dollars, zero or more.",
      );
      const ok = await redis.eval(
        RESERVE,
        1,
        poolKey(pool),
        usdArg(usd),
        String(POOL_CAP_USD[pool]),
        String(USD_EPSILON),
        TTL_SECONDS,
      );
      if (ok !== 1) throw new BudgetExhaustedError(pool, resetAt());
    },

    /** Replaces a reservation with what the call really cost (books it on today's key). */
    async settle(pool: Pool, reservedUsd: number, actualUsd: number): Promise<void> {
      const delta = actualUsd - reservedUsd;
      check(
        Number.isFinite(delta) && reservedUsd >= 0 && actualUsd >= 0,
        "Amounts to settle must be finite dollars, zero or more.",
      );
      if (delta === 0) return;
      await redis.eval(SETTLE, 1, poolKey(pool), usdArg(delta), TTL_SECONDS);
    },

    /** Grants up to `wanted` AI-read pages: min(wanted, daily cap - pages used today). 0 when none are left. */
    async takeAiPages(userId: string, wanted: number): Promise<number> {
      check(Number.isInteger(wanted) && wanted >= 0, "Pages wanted must be a whole number, zero or more.");
      if (wanted === 0) return 0;
      return Number(await redis.eval(TAKE, 1, pagesKey(userId), wanted, LIMITS.user.aiPagesPerDay, TTL_SECONDS));
    },

    /** Gives back `pages` taken for a read that then failed (today's count only, never below zero). */
    async refundAiPages(userId: string, pages: number): Promise<void> {
      check(Number.isInteger(pages) && pages >= 0, "Pages to refund must be a whole number, zero or more.");
      if (pages === 0) return;
      await redis.eval(REFUND, 1, pagesKey(userId), pages);
    },

    async addChatTokens(userId: string, tokens: number): Promise<void> {
      check(Number.isInteger(tokens) && tokens >= 0, "Tokens must be a whole number, zero or more.");
      if (tokens === 0) return;
      await redis.eval(ADD, 1, tokensKey(userId), tokens, TTL_SECONDS);
    },

    /** Throws BudgetExhaustedError("user_chat") once the user has used today's chat tokens. */
    async assertChatTokens(userId: string): Promise<void> {
      const used = Number((await redis.get(tokensKey(userId))) ?? 0);
      if (used >= LIMITS.user.chatTokensPerDay) throw new BudgetExhaustedError("user_chat", resetAt());
    },

    async status(
      userId: string,
    ): Promise<{ readingOpen: boolean; chatOpen: boolean; aiPagesUsed: number; chatTokensUsed: number }> {
      const [reading, chat, pages, tokens] = (
        await redis.mget(poolKey("reading"), poolKey("chat"), pagesKey(userId), tokensKey(userId))
      ).map((v) => Number(v ?? 0));
      return {
        readingOpen: reading! < POOL_CAP_USD.reading - USD_EPSILON,
        chatOpen: chat! < POOL_CAP_USD.chat - USD_EPSILON,
        aiPagesUsed: pages!,
        chatTokensUsed: tokens!,
      };
    },
  };
}

export type SpendGuard = ReturnType<typeof createSpendGuard>;
