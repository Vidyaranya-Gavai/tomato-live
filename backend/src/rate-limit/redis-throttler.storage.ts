import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';

// What the guard needs back (the package does not export this type; the shape is its contract).
export interface ThrottlerStorageRecord {
  totalHits: number;
  // Seconds until the counting window ends.
  timeToExpire: number;
  isBlocked: boolean;
  // Seconds until the block ends (0 when not blocked).
  timeToBlockExpire: number;
}

// The one thing this class needs from a Redis client.
export interface ScriptRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// One atomic step per request: check the block, count the hit, maybe start a block.
// Redis runs a script start to finish without interleaving other commands, so two
// requests arriving together can never both read the same count.
//
//   KEYS[1] hit counter (expires `ttl` after the first hit: a fixed window)
//   KEYS[2] block marker (exists while the caller is blocked)
//   ARGV    ttl, limit, block duration (all milliseconds except limit)
//
// Returns { hits, window ms left, blocked (0/1), block ms left }.
const SCRIPT = `
local hits_key, block_key = KEYS[1], KEYS[2]
local ttl, limit, block = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])

-- Already blocked: answer without counting, so a blocked caller cannot keep the counter climbing.
local block_left = redis.call('PTTL', block_key)
if block_left > 0 then
  local ttl_left = redis.call('PTTL', hits_key)
  if ttl_left < 0 then ttl_left = 0 end
  return { tonumber(redis.call('GET', hits_key) or '0'), ttl_left, 1, block_left }
end

local hits = redis.call('INCR', hits_key)
if hits == 1 then redis.call('PEXPIRE', hits_key, ttl) end
local ttl_left = redis.call('PTTL', hits_key)
-- A counter must never be left without an expiry, or it would block someone forever.
if ttl_left < 0 then redis.call('PEXPIRE', hits_key, ttl); ttl_left = ttl end

if hits > limit then
  redis.call('SET', block_key, '1', 'PX', block)
  return { hits, ttl_left, 1, block }
end
return { hits, ttl_left, 0, 0 }
`;

// After a Redis failure, skip Redis for this long instead of making every request wait for it.
const RETRY_AFTER_MS = 5_000;

// Counts requests in Redis so the limits hold across restarts and across several
// instances of the app. If Redis is unreachable the limiter FAILS OPEN: requests are
// let through (and a warning is logged), because losing rate limiting for a while is
// better than taking the whole API down with it.
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private unavailableUntil = 0;

  constructor(private readonly redis: ScriptRedis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    if (Date.now() < this.unavailableUntil) return this.allow(ttl);

    const base = `rl:${throttlerName}:${key}`;
    try {
      const [hits, ttlLeft, blocked, blockLeft] = (await this.redis.eval(
        SCRIPT,
        2,
        `${base}:hits`,
        `${base}:block`,
        ttl,
        limit,
        blockDuration,
      )) as [number, number, number, number];

      return {
        totalHits: hits,
        timeToExpire: Math.ceil(ttlLeft / 1000),
        isBlocked: blocked === 1,
        timeToBlockExpire: Math.ceil(blockLeft / 1000),
      };
    } catch (error) {
      this.unavailableUntil = Date.now() + RETRY_AFTER_MS;
      this.logger.warn(
        `Rate limiting is off while Redis is unavailable (${error instanceof Error ? error.message : error}); retrying in ${RETRY_AFTER_MS / 1000} s`,
      );
      return this.allow(ttl);
    }
  }

  private allow(ttl: number): ThrottlerStorageRecord {
    return { totalHits: 0, timeToExpire: Math.ceil(ttl / 1000), isBlocked: false, timeToBlockExpire: 0 };
  }
}
