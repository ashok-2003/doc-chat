import type { Redis } from "ioredis";

// Holds up to `burst` tokens and earns one back every `refillSec` seconds; a call takes one. `now` is in ms.
const BUCKET = `
local key, now, burst, refillMs = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens, ts = tonumber(state[1]), tonumber(state[2])
if tokens == nil then tokens, ts = burst, now end
tokens = math.min(burst, tokens + math.max(0, now - ts) / refillMs)
local ok, retry = 1, 0
-- the stored fraction is rounded to 9 places, so allow that much slack
if tokens >= 1 - 1e-6 then
  tokens = math.max(0, tokens - 1)
else
  ok = 0
  retry = math.ceil((1 - tokens) * refillMs / 1000 - 1e-6)
end
redis.call('HSET', key, 'tokens', string.format('%.9f', tokens), 'ts', now)
redis.call('PEXPIRE', key, math.ceil(burst * refillMs * 2))
return {ok, retry}
`;

export async function tokenBucket(
  redis: Redis,
  key: string,
  burst: number,
  refillSec: number,
  now: number = Date.now(),
): Promise<{ ok: boolean; retryAfter: number }> {
  const [ok, retry] = (await redis.eval(BUCKET, 1, key, now, burst, refillSec * 1000)) as [number, number];
  return { ok: ok === 1, retryAfter: ok === 1 ? 0 : Math.max(1, retry) };
}
