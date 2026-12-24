import { envSchema } from './env.schema.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/tomato_live?schema=public',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'a-sufficiently-long-secret',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
};

function parse(overrides: Record<string, string | undefined> = {}) {
  return envSchema.safeParse({ ...valid, ...overrides });
}

function issuePaths(result: ReturnType<typeof parse>): string[] {
  return result.success ? [] : result.error.issues.map((i) => String(i.path[0]));
}

describe('envSchema', () => {
  it('accepts the minimal valid env and applies defaults', () => {
    const result = parse();
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3000,
      PROCESS_ROLE: 'all',
      DB_SCHEMA: 'public',
      JWT_EXPIRES_IN: '1d',
      WEBHOOK_TOLERANCE_SECONDS: 300,
      EVAL_ENDPOINTS_ENABLED: false,
      OFFER_TIMEOUT_SECONDS: 30,
      RIDER_OFFLINE_AFTER_SECONDS: 60,
      PRESENCE_SWEEP_INTERVAL_SECONDS: 10,
      DISPATCH_RETRY_SECONDS: 5,
      RECOVERY_SWEEP_INTERVAL_SECONDS: 15,
      TRACK_HEARTBEAT_SECONDS: 15,
      TRACK_MIN_EMIT_INTERVAL_MS: 1000,
      TRACK_MAX_STREAMS_PER_USER: 10,
      QUEUE_PREFIX: 'tomato',
      RATE_LIMIT_ENABLED: true,
      RATE_LIMIT_PER_MINUTE: 600,
      TRUST_PROXY_HOPS: 0,
    });
  });

  it.each(['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET'])(
    'rejects a missing %s',
    (key) => {
      expect(issuePaths(parse({ [key]: undefined }))).toContain(key);
    },
  );

  it('coerces numeric strings from the environment', () => {
    const result = parse({ PORT: '8080', OFFER_TIMEOUT_SECONDS: '5' });
    expect(result.data).toMatchObject({ PORT: 8080, OFFER_TIMEOUT_SECONDS: 5 });
  });

  it('rejects an out-of-range port', () => {
    expect(issuePaths(parse({ PORT: '70000' }))).toContain('PORT');
  });

  it.each([
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ])('parses EVAL_ENDPOINTS_ENABLED=%s as %s', (raw, expected) => {
    expect(parse({ EVAL_ENDPOINTS_ENABLED: raw }).data?.EVAL_ENDPOINTS_ENABLED).toBe(expected);
  });

  it('rejects an unrecognised boolean instead of treating it as true', () => {
    expect(issuePaths(parse({ EVAL_ENDPOINTS_ENABLED: 'yes' }))).toContain('EVAL_ENDPOINTS_ENABLED');
  });

  it('rejects non-postgres and non-redis URLs', () => {
    expect(issuePaths(parse({ DATABASE_URL: 'mysql://x' }))).toContain('DATABASE_URL');
    expect(issuePaths(parse({ REDIS_URL: 'http://x' }))).toContain('REDIS_URL');
  });

  it('rejects a short JWT secret and a malformed expiry', () => {
    expect(issuePaths(parse({ JWT_SECRET: 'short' }))).toContain('JWT_SECRET');
    expect(issuePaths(parse({ JWT_EXPIRES_IN: 'tomorrow' }))).toContain('JWT_EXPIRES_IN');
  });

  it('rejects a placeholder JWT secret only in production', () => {
    const placeholder = { JWT_SECRET: 'dev-only-change-me' };
    expect(parse({ ...placeholder, NODE_ENV: 'development' }).success).toBe(true);
    expect(issuePaths(parse({ ...placeholder, NODE_ENV: 'production' }))).toContain('JWT_SECRET');
  });

  it('requires ADMIN_EMAIL and ADMIN_PASSWORD together', () => {
    expect(parse().success).toBe(true);
    expect(parse({ ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'a-long-password' }).success).toBe(true);
    expect(parse({ ADMIN_EMAIL: 'a@b.co' }).success).toBe(false);
    expect(parse({ ADMIN_PASSWORD: 'a-long-password' }).success).toBe(false);
  });

  it('rejects a malformed or weak admin account', () => {
    expect(issuePaths(parse({ ADMIN_EMAIL: 'nope', ADMIN_PASSWORD: 'a-long-password' }))).toContain('ADMIN_EMAIL');
    expect(issuePaths(parse({ ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'short' }))).toContain('ADMIN_PASSWORD');
  });

  it('rejects a placeholder admin password only in production', () => {
    const admin = { ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'change-me' };
    expect(parse({ ...admin, NODE_ENV: 'development' }).success).toBe(true);
    expect(issuePaths(parse({ ...admin, NODE_ENV: 'production', JWT_SECRET: 'a-real-production-secret' }))).toContain(
      'ADMIN_PASSWORD',
    );
  });

  it('parses the rate limit settings', () => {
    expect(parse({ RATE_LIMIT_ENABLED: 'false' }).data?.RATE_LIMIT_ENABLED).toBe(false);
    expect(parse({ RATE_LIMIT_PER_MINUTE: '50', TRUST_PROXY_HOPS: '1' }).data).toMatchObject({
      RATE_LIMIT_PER_MINUTE: 50,
      TRUST_PROXY_HOPS: 1,
    });
  });

  it.each([
    ['RATE_LIMIT_PER_MINUTE', '0'],
    ['RATE_LIMIT_PER_MINUTE', '-5'],
    ['TRUST_PROXY_HOPS', '-1'],
    ['TRUST_PROXY_HOPS', '11'],
    ['TRUST_PROXY_HOPS', '1.5'],
    ['RATE_LIMIT_ENABLED', 'maybe'],
  ])('rejects %s=%s', (key, value) => {
    expect(issuePaths(parse({ [key]: value }))).toContain(key);
  });

  it('parses the dispatch and queue settings', () => {
    expect(
      parse({ DISPATCH_RETRY_SECONDS: '2', RECOVERY_SWEEP_INTERVAL_SECONDS: '3600', QUEUE_PREFIX: 'tomato-e2e_1' }).data,
    ).toMatchObject({
      DISPATCH_RETRY_SECONDS: 2,
      RECOVERY_SWEEP_INTERVAL_SECONDS: 3600,
      QUEUE_PREFIX: 'tomato-e2e_1',
    });
  });

  it.each([
    ['DISPATCH_RETRY_SECONDS', '0'],
    ['DISPATCH_RETRY_SECONDS', 'soon'],
    ['RECOVERY_SWEEP_INTERVAL_SECONDS', '0'],
    ['RECOVERY_SWEEP_INTERVAL_SECONDS', 'often'],
    ['QUEUE_PREFIX', ''],
    // A colon would collide with the separator BullMQ uses inside its Redis keys.
    ['QUEUE_PREFIX', 'a:b'],
    ['QUEUE_PREFIX', 'with space'],
  ])('rejects %s=%s', (key, value) => {
    expect(issuePaths(parse({ [key]: value }))).toContain(key);
  });

  it('parses the live tracking settings', () => {
    expect(
      parse({ TRACK_HEARTBEAT_SECONDS: '1', TRACK_MIN_EMIT_INTERVAL_MS: '100', TRACK_MAX_STREAMS_PER_USER: '3' }).data,
    ).toMatchObject({ TRACK_HEARTBEAT_SECONDS: 1, TRACK_MIN_EMIT_INTERVAL_MS: 100, TRACK_MAX_STREAMS_PER_USER: 3 });
  });

  it.each([
    ['TRACK_HEARTBEAT_SECONDS', '0'],
    ['TRACK_HEARTBEAT_SECONDS', 'often'],
    ['TRACK_MIN_EMIT_INTERVAL_MS', '0'],
    ['TRACK_MIN_EMIT_INTERVAL_MS', '-5'],
    ['TRACK_MAX_STREAMS_PER_USER', '0'],
    ['TRACK_MAX_STREAMS_PER_USER', '1.5'],
  ])('rejects %s=%s', (key, value) => {
    expect(issuePaths(parse({ [key]: value }))).toContain(key);
  });

  it('rejects an unknown PROCESS_ROLE', () => {
    expect(issuePaths(parse({ PROCESS_ROLE: 'everything' }))).toContain('PROCESS_ROLE');
  });
});
