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
    // These suites fire far more requests per minute than any real client would, from one
    // address. Rate limiting has its own e2e suites, which switch it back on for themselves.
    env: { RATE_LIMIT_ENABLED: 'false' },
  },
});
