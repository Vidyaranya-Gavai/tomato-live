import { BullModule, BullRegistrar } from '@nestjs/bullmq';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { redisConnectionFromUrl } from './redis-connection.js';

// Starts the queue consumers, but only in processes that are meant to do background work.
//
// A process started with PROCESS_ROLE=api still gets the queues (it adds jobs to them, for
// example when an order becomes READY) but never starts a worker, so it cannot pick a job up.
// That is the whole point of the split: the HTTP API and the dispatch worker can be scaled and
// deployed separately.
@Injectable()
class WorkerStarter implements OnModuleInit {
  constructor(
    private readonly registrar: BullRegistrar,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    if (this.config.get('PROCESS_ROLE', { infer: true }) === 'api') return;
    this.registrar.register();
  }
}

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: redisConnectionFromUrl(config.get('REDIS_URL', { infer: true })),
        prefix: config.get('QUEUE_PREFIX', { infer: true }),
        defaultJobOptions: {
          // A finished job is removed at once. This matters beyond tidiness: BullMQ refuses to add a
          // job whose id already exists, and dispatch uses one id per order to avoid duplicates.
          removeOnComplete: true,
          removeOnFail: true,
          // Transient failures (a database blip) are retried; the recovery sweep catches the rest.
          attempts: 5,
          backoff: { type: 'exponential', delay: 1000 },
        },
      }),
      extraOptions: { manualRegistration: true },
    }),
  ],
  providers: [WorkerStarter],
})
export class QueueModule {}
