import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { RecoveryService } from './recovery.service.js';

// Runs the recovery sweep every RECOVERY_SWEEP_INTERVAL_SECONDS.
//
// A plain timer, like the presence sweeper, because the sweep is safe to run on every instance at
// once: each repair is idempotent and decided under the usual row locks. Several instances
// sweeping just means the same small queries run a few times. It runs where background work
// runs (PROCESS_ROLE "all" or "worker"), not in an api-only process.
@Injectable()
export class RecoverySweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RecoverySweeper.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly recovery: RecoveryService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('PROCESS_ROLE', { infer: true }) === 'api') return;

    const intervalMs = this.config.get('RECOVERY_SWEEP_INTERVAL_SECONDS', { infer: true }) * 1000;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    // Never keep the process alive just for this.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  // One run. A run still going when the next is due makes that next one skip, so a slow database
  // cannot pile up overlapping sweeps.
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.recovery.sweep();
    } catch (error) {
      // Redis or PostgreSQL briefly unavailable: try again next time.
      this.logger.warn(`Recovery sweep failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.running = false;
    }
  }
}
