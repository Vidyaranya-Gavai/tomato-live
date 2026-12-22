import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { AppConfigModule } from '../src/config/app-config.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';
import { RedisThrottlerStorage } from '../src/rate-limit/redis-throttler.storage.js';

// Runs the real Lua script against the real Redis in .env. Uses its own throttler name
// ("test") so it never touches the counters of the running app.
describe('RedisThrottlerStorage against real Redis (e2e)', () => {
  let moduleRef: TestingModule;
  let redis: RedisService;
  let storage: RedisThrottlerStorage;

  const key = () => randomUUID();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const hit = (k: string, opts: { ttl?: number; limit?: number; block?: number } = {}) =>
    storage.increment(k, opts.ttl ?? 60_000, opts.limit ?? 5, opts.block ?? 60_000, 'test');

  async function deleteTestKeys() {
    const keys = await redis.keys('rl:test:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppConfigModule, RedisModule] }).compile();
    await moduleRef.init();
    redis = moduleRef.get(RedisService);
    storage = new RedisThrottlerStorage(redis);
    await deleteTestKeys();
  });

  afterAll(async () => {
    await deleteTestKeys();
    await moduleRef.close();
  });

  it('counts hits up to the limit without blocking', async () => {
    const k = key();
    for (let expected = 1; expected <= 5; expected++) {
      const record = await hit(k, { limit: 5 });
      expect(record).toMatchObject({ totalHits: expected, isBlocked: false, timeToBlockExpire: 0 });
    }
  });

  it('blocks on the first hit over the limit, and says for how long', async () => {
    const k = key();
    for (let i = 0; i < 5; i++) await hit(k, { limit: 5, block: 30_000 });

    const sixth = await hit(k, { limit: 5, block: 30_000 });
    expect(sixth.isBlocked).toBe(true);
    expect(sixth.totalHits).toBe(6);
    expect(sixth.timeToBlockExpire).toBe(30);
  });

  it('does not keep counting while blocked, so a hammering client cannot grow the counter', async () => {
    const k = key();
    for (let i = 0; i < 6; i++) await hit(k, { limit: 5 });
    for (let i = 0; i < 20; i++) expect((await hit(k, { limit: 5 })).isBlocked).toBe(true);

    expect(await redis.get(`rl:test:${k}:hits`)).toBe('6');
  });

  it('always gives the counter an expiry, so it can never block someone forever', async () => {
    const k = key();
    await hit(k, { ttl: 45_000 });
    const left = await redis.pttl(`rl:test:${k}:hits`);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(45_000);
  });

  it('repairs a counter that somehow has no expiry', async () => {
    const k = key();
    await redis.set(`rl:test:${k}:hits`, '2'); // no TTL, as if an expiry had been lost
    const record = await hit(k, { ttl: 30_000, limit: 5 });
    expect(record.totalHits).toBe(3);
    expect(await redis.pttl(`rl:test:${k}:hits`)).toBeGreaterThan(0);
  });

  it('starts a fresh window once the window has passed', async () => {
    const k = key();
    for (let i = 0; i < 3; i++) await hit(k, { ttl: 400, limit: 5 });
    await sleep(500);
    expect((await hit(k, { ttl: 400, limit: 5 })).totalHits).toBe(1);
  });

  it('lets the caller back in once the block has ended and the window has passed', async () => {
    const k = key();
    for (let i = 0; i < 4; i++) await hit(k, { ttl: 400, limit: 3, block: 400 });
    expect((await hit(k, { ttl: 400, limit: 3, block: 400 })).isBlocked).toBe(true);

    await sleep(600);
    const after = await hit(k, { ttl: 400, limit: 3, block: 400 });
    expect(after).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  it('keeps callers apart', async () => {
    const a = key();
    const b = key();
    for (let i = 0; i < 6; i++) await hit(a, { limit: 5 });
    expect((await hit(a, { limit: 5 })).isBlocked).toBe(true);
    expect(await hit(b, { limit: 5 })).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  it('is atomic: simultaneous hits are counted exactly, with no lost updates', async () => {
    const k = key();
    const records = await Promise.all(Array.from({ length: 50 }, () => hit(k, { limit: 20 })));

    // Exactly 20 are let through, and each saw a different count (no two read the same value).
    const allowed = records.filter((r) => !r.isBlocked);
    expect(allowed).toHaveLength(20);
    expect(new Set(allowed.map((r) => r.totalHits)).size).toBe(20);
    expect(Math.max(...allowed.map((r) => r.totalHits))).toBe(20);
    expect(records.filter((r) => r.isBlocked)).toHaveLength(30);
  });

  it('keeps independent counters for different throttler names with the same key', async () => {
    const k = key();
    for (let i = 0; i < 6; i++) await storage.increment(k, 60_000, 5, 60_000, 'test');
    const other = await storage.increment(k, 60_000, 5, 60_000, 'test-other');
    expect(other).toMatchObject({ totalHits: 1, isBlocked: false });
    await redis.del(`rl:test-other:${k}:hits`);
  });
});
