import { RedisThrottlerStorage, type ScriptRedis } from './redis-throttler.storage.js';

// [hits, window ms left, blocked, block ms left], as the Lua script returns it.
type ScriptReply = [number, number, number, number];

function fakeRedis(reply: ScriptReply | Error) {
  const calls: unknown[][] = [];
  const redis: ScriptRedis = {
    async eval(...args) {
      calls.push(args);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { redis, calls };
}

describe('RedisThrottlerStorage', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('what it asks Redis', () => {
    it('runs one script with a hit key and a block key under the "rl:" prefix', async () => {
      const { redis, calls } = fakeRedis([1, 60_000, 0, 0]);
      await new RedisThrottlerStorage(redis).increment('abc', 60_000, 10, 30_000, 'default');

      const [script, numKeys, hitsKey, blockKey, ttl, limit, block] = calls[0]!;
      expect(typeof script).toBe('string');
      expect(numKeys).toBe(2);
      expect(hitsKey).toBe('rl:default:abc:hits');
      expect(blockKey).toBe('rl:default:abc:block');
      expect([ttl, limit, block]).toEqual([60_000, 10, 30_000]);
    });

    it('keeps different throttlers apart in Redis', async () => {
      const { redis, calls } = fakeRedis([1, 1000, 0, 0]);
      const storage = new RedisThrottlerStorage(redis);
      await storage.increment('k', 1000, 5, 1000, 'default');
      await storage.increment('k', 1000, 5, 1000, 'strict');
      expect(calls[0]![2]).not.toBe(calls[1]![2]);
    });
  });

  describe('what it reports back', () => {
    it('reports a normal hit with the window rounded up to whole seconds', async () => {
      const { redis } = fakeRedis([3, 41_200, 0, 0]);
      const record = await new RedisThrottlerStorage(redis).increment('k', 60_000, 10, 60_000, 'default');
      expect(record).toEqual({ totalHits: 3, timeToExpire: 42, isBlocked: false, timeToBlockExpire: 0 });
    });

    it('reports a blocked caller with the time left on the block', async () => {
      const { redis } = fakeRedis([11, 20_000, 1, 17_300]);
      const record = await new RedisThrottlerStorage(redis).increment('k', 60_000, 10, 60_000, 'default');
      expect(record).toEqual({ totalHits: 11, timeToExpire: 20, isBlocked: true, timeToBlockExpire: 18 });
    });
  });

  describe('when Redis is unavailable (fails open)', () => {
    it('lets the request through instead of throwing', async () => {
      const { redis } = fakeRedis(new Error('connect ECONNREFUSED'));
      const record = await new RedisThrottlerStorage(redis).increment('k', 60_000, 10, 60_000, 'default');
      expect(record).toEqual({ totalHits: 0, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
    });

    it('stops asking Redis for a few seconds, so requests are not each delayed by the outage', async () => {
      vi.useFakeTimers();
      const { redis, calls } = fakeRedis(new Error('down'));
      const storage = new RedisThrottlerStorage(redis);

      await storage.increment('k', 1000, 5, 1000, 'default');
      await storage.increment('k', 1000, 5, 1000, 'default');
      await storage.increment('k', 1000, 5, 1000, 'default');
      expect(calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(5_001);
      await storage.increment('k', 1000, 5, 1000, 'default');
      expect(calls).toHaveLength(2);
    });

    it('recovers by itself once Redis answers again', async () => {
      vi.useFakeTimers();
      let healthy = false;
      const redis: ScriptRedis = {
        async eval() {
          if (!healthy) throw new Error('down');
          return [1, 1000, 0, 0];
        },
      };
      const storage = new RedisThrottlerStorage(redis);

      expect((await storage.increment('k', 1000, 5, 1000, 'default')).totalHits).toBe(0);
      healthy = true;
      await vi.advanceTimersByTimeAsync(5_001);
      expect((await storage.increment('k', 1000, 5, 1000, 'default')).totalHits).toBe(1);
    });
  });
});
