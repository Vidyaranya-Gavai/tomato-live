import { Redis } from 'ioredis';

// Runs once before the e2e suites. Removes queue jobs left behind by earlier runs, so a worker
// started by a dispatch suite never finds an old run's work in the test queues.
export default async function setup(): Promise<void> {
  try {
    process.loadEnvFile('.env');
  } catch {
    // No .env file: REDIS_URL must come from the environment.
  }
  const url = process.env.REDIS_URL;
  if (!url) return;

  const redis = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: true });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    // Every test prefix starts with "tomato-e2e" (see vitest.config.e2e.ts and the dispatch suites).
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'tomato-e2e*', 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  } catch {
    // Redis down: the suites themselves will report it.
  } finally {
    redis.disconnect();
  }
}
