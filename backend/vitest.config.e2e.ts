import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Every suite shares one PostgreSQL and one Redis, and some change global state (a one-second
    // presence sweeper marks ANY silent rider offline). So the files run one after another.
    fileParallelism: false,
    globalSetup: ['./test/global-setup.ts'],
    env: {
      // These suites fire far more requests per minute than any real client would, from one
      // address. Rate limiting has its own e2e suites, which switch it back on for themselves.
      RATE_LIMIT_ENABLED: 'false',
      // No background workers unless a suite asks for them: moving an order to READY queues a
      // dispatch job, and a running worker would start offering it to riders in the middle of
      // tests that are about something else. The dispatch suites set PROCESS_ROLE=all themselves.
      PROCESS_ROLE: 'api',
      // Test jobs never mix with a dev server's, which uses the default prefix.
      QUEUE_PREFIX: 'tomato-e2e',
    },
  },
});
