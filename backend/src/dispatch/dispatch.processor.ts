import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, type Job } from 'bullmq';
import type { Env } from '../config/env.schema.js';
import { DISPATCH_QUEUE, type DispatchJobData } from './dispatch.constants.js';
import { DispatchService } from './dispatch.service.js';

// Takes "find a rider for this order" jobs off the queue. Dispatch happens here, in a worker,
// and never inside the HTTP request that made the order READY.
@Processor(DISPATCH_QUEUE, { concurrency: 5 })
export class DispatchProcessor extends WorkerHost {
  private readonly logger = new Logger(DispatchProcessor.name);

  constructor(
    private readonly dispatch: DispatchService,
    private readonly config: ConfigService<Env, true>,
  ) {
    super();
  }

  async process(job: Job<DispatchJobData>, token?: string): Promise<string> {
    const result = await this.dispatch.dispatchOrder(job.data.orderId);
    if (result.outcome !== 'no_rider') return result.outcome;

    // Nobody free nearby. Look again shortly: riders come online, finish deliveries or move.
    // The job is put back on the delayed list under its own id, rather than a second job being
    // added: a job cannot add one with its own id while it is still running.
    if (!job.data.waitingRecorded) {
      await this.dispatch.recordNoRiderAvailable(job.data.orderId);
      await job.updateData({ ...job.data, waitingRecorded: true });
    }
    const retryMs = this.config.get('DISPATCH_RETRY_SECONDS', { infer: true }) * 1000;
    await job.moveToDelayed(Date.now() + retryMs, token);
    throw new DelayedError();
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<DispatchJobData> | undefined, error: Error): void {
    this.logger.warn(`Dispatch job for order ${job?.data.orderId} failed (attempt ${job?.attemptsMade}): ${error.message}`);
  }
}
