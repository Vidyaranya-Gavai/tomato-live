import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { OFFER_TIMEOUT_QUEUE, OFFER_TIMEOUT_SLACK_MS, type OfferTimeoutJobData } from './dispatch.constants.js';
import { OffersService } from './offers.service.js';

// Wakes up when an offer's 30 seconds are over. The offer is only expired if the rider has not
// answered by then; what is decided is decided by OffersService.expire, under the order's lock,
// so this job can run late, twice, or at the same moment as the rider's answer and stay correct.
@Processor(OFFER_TIMEOUT_QUEUE, { concurrency: 10 })
export class OfferTimeoutProcessor extends WorkerHost {
  private readonly logger = new Logger(OfferTimeoutProcessor.name);

  constructor(private readonly offers: OffersService) {
    super();
  }

  async process(job: Job<OfferTimeoutJobData>, token?: string): Promise<string> {
    const result = await this.offers.expire(job.data.offerId);
    if (result.outcome !== 'not_due') return result.outcome;

    // Woken a moment before the database says the deadline is up. Put the job back for when it is.
    // (As in the dispatch job, the same job is rescheduled rather than a second one added, because a
    // job cannot add one with its own id while it is still running.)
    await job.moveToDelayed(Date.now() + result.dueInMs + OFFER_TIMEOUT_SLACK_MS, token);
    throw new DelayedError();
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<OfferTimeoutJobData> | undefined, error: Error): void {
    // After the last attempt the recovery sweep expires the offer instead.
    this.logger.warn(`Timeout job for offer ${job?.data.offerId} failed (attempt ${job?.attemptsMade}): ${error.message}`);
  }
}
