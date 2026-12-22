import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Env } from '../config/env.schema.js';
import { RedisService } from '../redis/redis.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';
import { RedisThrottlerStorage } from './redis-throttler.storage.js';

const WINDOW_MS = 60_000;

// The global budget: every route counts against ONE shared counter per caller, so the
// total number of requests is limited, not just the number to each route.
const sharedKey = (_context: unknown, tracker: string, name: string) => `${name}:${tracker}`;

// Import this AFTER AuthModule: global guards run in registration order, and this one
// needs the signed-in user that the auth guard sets.
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, RedisService],
      useFactory: (config: ConfigService<Env, true>, redis: RedisService) => ({
        storage: new RedisThrottlerStorage(redis),
        // The off switch, read on every request.
        skipIf: () => !config.get('RATE_LIMIT_ENABLED', { infer: true }),
        throttlers: [
          {
            name: 'default',
            ttl: WINDOW_MS,
            limit: config.get('RATE_LIMIT_PER_MINUTE', { infer: true }),
            generateKey: sharedKey,
          },
        ],
      }),
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: RateLimitGuard }],
})
export class RateLimitModule {}
