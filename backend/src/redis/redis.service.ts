import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { Env } from '../config/env.schema.js';

const ERROR_LOG_INTERVAL_MS = 10_000;

// The app's general-purpose Redis client: rider locations, presence and caching.
// Queues and pub/sub subscribers need their own connections (a subscribed
// connection can't run normal commands), so they create theirs separately.
@Injectable()
export class RedisService extends Redis implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private lastErrorLogAt = 0;

  constructor(config: ConfigService<Env, true>) {
    // Fail a command after 2 retries instead of queueing it forever while Redis is down.
    super(config.get('REDIS_URL', { infer: true }), { maxRetriesPerRequest: 2 });

    // ioredis reconnects on its own and emits an error per attempt. Without a
    // listener it prints every one; this logs at most one line per interval.
    this.on('error', (error: Error) => {
      const now = Date.now();
      if (now - this.lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
      this.lastErrorLogAt = now;
      // A refused connection arrives as an AggregateError with an empty message.
      const reason = error.message || (error as NodeJS.ErrnoException).code || error.name;
      this.logger.warn(`Redis connection problem: ${reason}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.quit();
    } catch {
      this.disconnect();
    }
  }
}
