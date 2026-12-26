import { z } from 'zod';

// "false" and "0" must be false. z.coerce.boolean() would treat any non-empty
// string, including "false", as true.
const booleanFlag = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const positiveInt = z.coerce.number().int().positive();

// Placeholder secrets that must never reach production.
const PLACEHOLDER_SECRETS = new Set(['change-me', 'dev-only-change-me']);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    // all = HTTP API + dispatch worker + sweepers in one process.
    // api / worker split them when running more than one instance.
    PROCESS_ROLE: z.enum(['all', 'api', 'worker']).default('all'),

    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .refine((url) => /^postgres(ql)?:\/\//.test(url), {
        message: 'DATABASE_URL must start with postgresql://',
      }),
    DB_SCHEMA: z.string().min(1).default('public'),

    REDIS_URL: z
      .string()
      .min(1, 'REDIS_URL is required')
      .refine((url) => /^rediss?:\/\//.test(url), {
        message: 'REDIS_URL must start with redis:// or rediss://',
      }),

    // Optional bootstrap admin. Created on startup if no user has this email yet.
    ADMIN_EMAIL: z.email().optional(),
    ADMIN_PASSWORD: z.string().min(8, 'ADMIN_PASSWORD must be at least 8 characters').optional(),

    JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
    // Seconds-based duration such as 30m, 12h or 1d.
    JWT_EXPIRES_IN: z
      .string()
      .regex(/^\d+[smhd]$/, 'JWT_EXPIRES_IN must look like 30m, 12h or 1d')
      .default('1d'),

    // Shared secret for the mock payment provider's HMAC-SHA256 signature.
    PAYMENT_WEBHOOK_SECRET: z.string().min(1, 'PAYMENT_WEBHOOK_SECRET is required'),
    // How far the webhook's signed timestamp may drift from our clock.
    WEBHOOK_TOLERANCE_SECONDS: positiveInt.default(300),

    // Enables POST /api/eval/actors for the automated test harness.
    EVAL_ENDPOINTS_ENABLED: booleanFlag.default(false),

    // Rate limiting. The global limit is per caller (signed-in user, otherwise client IP).
    // Stricter limits on sign-in, sign-up and the eval hook are fixed in code.
    RATE_LIMIT_ENABLED: booleanFlag.default(true),
    RATE_LIMIT_PER_MINUTE: positiveInt.default(600),
    // How many reverse proxies sit in front of the app (a platform's load balancer is 1).
    // Behind one, every request appears to come from the proxy unless this is set, and
    // all clients would then share a single rate-limit bucket.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

    // Dispatch timings from the brief: 30 s to accept, 60 s silence = offline.
    OFFER_TIMEOUT_SECONDS: positiveInt.default(30),
    RIDER_OFFLINE_AFTER_SECONDS: positiveInt.default(60),
    // How often the background job marks silent riders offline.
    PRESENCE_SWEEP_INTERVAL_SECONDS: positiveInt.default(10),
    // How long dispatch waits before looking again for an order that found no free rider.
    DISPATCH_RETRY_SECONDS: positiveInt.default(5),
    // How often the recovery sweep looks for offers nobody closed and READY orders nobody is
    // looking after (a lost queue job), and drops idempotency keys past their retention.
    RECOVERY_SWEEP_INTERVAL_SECONDS: positiveInt.default(15),

    // Live tracking (GET /api/orders/:id/track). How often a quiet stream proves it is alive and reloads
    // the order, which also makes a missed update right itself and the ETA count down.
    TRACK_HEARTBEAT_SECONDS: positiveInt.default(15),
    // Location and ETA updates go out at most this often per stream, however often the rider pings.
    TRACK_MIN_EMIT_INTERVAL_MS: positiveInt.default(1000),
    // Open tracking streams one user may hold on one server. Each is a held-open connection.
    TRACK_MAX_STREAMS_PER_USER: positiveInt.default(10),

    // AI support (POST /api/support/ask). Without a key the endpoint still answers, from a fixed template
    // filled with the same order data the model would have read, so it never depends on the LLM being up.
    ANTHROPIC_API_KEY: z.string().trim().min(1).optional(),
    SUPPORT_MODEL: z.string().trim().min(1).default('claude-sonnet-5-6'),
    // The whole answer, every model round-trip and tool call included. Past it the template answer is sent.
    SUPPORT_TIMEOUT_MS: positiveInt.default(25_000),

    // Prefix for every queue key in Redis. Several deployments (or a test run and a dev
    // server) can share one Redis without consuming each other's jobs by using different ones.
    QUEUE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/, 'QUEUE_PREFIX may only contain letters, digits, - and _')
      .default('tomato'),
  })
  .superRefine((env, ctx) => {
    if ((env.ADMIN_EMAIL === undefined) !== (env.ADMIN_PASSWORD === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_EMAIL'],
        message: 'Set both ADMIN_EMAIL and ADMIN_PASSWORD, or neither',
      });
    }
    if (env.NODE_ENV === 'production' && env.ADMIN_PASSWORD && PLACEHOLDER_SECRETS.has(env.ADMIN_PASSWORD)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_PASSWORD'],
        message: 'ADMIN_PASSWORD is still a placeholder; set a real password in production',
      });
    }
    if (env.NODE_ENV === 'production' && PLACEHOLDER_SECRETS.has(env.JWT_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET is still a placeholder; set a real secret in production',
      });
    }
  });

// What the rest of the app sees after validation and coercion.
export type Env = z.infer<typeof envSchema>;
