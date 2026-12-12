import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

// Slots held in a sorted set scored by expiry (ms): a slot a crashed server never released frees itself after
// `ttlSec`, and each holder releases only its own token.
const ACQUIRE = `
local key, now, max, ttlMs, token = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
if redis.call('ZCARD', key) >= max then return 0 end
redis.call('ZADD', key, now + ttlMs, token)
redis.call('PEXPIRE', key, ttlMs)
return 1
`;

/** Takes one of `max` slots, or null when all are held. The returned function releases it (once; later calls do nothing). */
export async function acquireSlot(
  redis: Redis,
  key: string,
  max: number,
  ttlSec: number,
  now: number = Date.now(),
): Promise<null | (() => Promise<void>)> {
  const token = randomUUID();
  const got = await redis.eval(ACQUIRE, 1, key, now, max, ttlSec * 1000, token);
  if (got !== 1) return null;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await redis.zrem(key, token);
  };
}
