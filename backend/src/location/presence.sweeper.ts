import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { PresenceService } from './presence.service.js';

// Every few seconds, marks riders who have gone silent as offline.
//
// It is a plain interval rather than a queue job because the work is already safe to run on
// every instance at once (see PresenceService.sweep), so there is nothing to coordinate. It runs
// in the processes that do background work: PROCESS_ROLE "all" or "worker", not "api".
@Injectable()
export class PresenceSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PresenceSweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly presence: PresenceService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('PROCESS_ROLE', { infer: true }) === 'api') return;

    const intervalMs = this.config.get('PRESENCE_SWEEP_INTERVAL_SECONDS', { infer: true }) * 1000;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    // Never keep the process alive just for this.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // One run. A run that is still going when the next is due makes that next one skip, so
  // a slow database cannot pile up overlapping sweeps.
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const swept = await this.presence.sweep();
      if (swept.length > 0) this.logger.log(`Marked ${swept.length} silent rider(s) offline`);
    } catch (error) {
      // Redis or PostgreSQL briefly unavailable: try again next time.
      this.logger.warn(`Presence sweep failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.running = false;
    }
  }
}
