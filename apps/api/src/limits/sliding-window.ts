import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

export const MINUTE = 60;
export const HOUR = 3600;

// A log of request times in a sorted set: allows `max` calls in any `window` seconds. `now` is an argument (ms) so
// tests can use a fake clock. A refused call is not logged. Retry-After is when the oldest logged call leaves the window.
const SLIDE = `
local key, now, windowMs, max, member = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - windowMs)
local used = redis.call('ZCARD', key)
if used < max then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, windowMs)
  return {1, 0, used + 1}
end
local oldest = tonumber(redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2])
return {0, math.ceil((oldest + windowMs - now) / 1000), used}
`;

export async function slidingWindow(
  redis: Redis,
  key: string,
  max: number,
  windowSec: number,
  now: number = Date.now(),
): Promise<{ ok: boolean; retryAfter: number; used: number }> {
  const [ok, retryAfter, used] = (await redis.eval(SLIDE, 1, key, now, windowSec * 1000, max, randomUUID())) as [
    number,
    number,
    number,
  ];
  return { ok: ok === 1, retryAfter: ok === 1 ? 0 : Math.max(1, retryAfter), used };
}

/** How many calls the window holds right now, without logging one (for the usage endpoint). */
export async function windowUsed(
  redis: Redis,
  key: string,
  windowSec: number,
  now: number = Date.now(),
): Promise<number> {
  return redis.zcount(key, now - windowSec * 1000 + 1, "+inf");
}
