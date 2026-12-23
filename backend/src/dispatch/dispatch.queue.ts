import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  DISPATCH_JOB,
  DISPATCH_QUEUE,
  type DispatchJobData,
  OFFER_TIMEOUT_JOB,
  OFFER_TIMEOUT_QUEUE,
  type OfferTimeoutJobData,
  dispatchJobId,
  offerTimeoutJobId,
} from './dispatch.constants.js';

// Everything that puts work on the dispatch queues. The API only ever calls this; the workers
// in the same or another process take the jobs off.
@Injectable()
export class DispatchQueue {
  constructor(
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatch: Queue<DispatchJobData>,
    @InjectQueue(OFFER_TIMEOUT_QUEUE) private readonly timeouts: Queue<OfferTimeoutJobData>,
  ) {}

  // Asks for a rider to be found for this order. If a job for the order is already waiting,
  // running or scheduled to retry, this does nothing, so it is safe to call from anywhere and
  // as often as needed.
  async enqueueDispatch(orderId: string): Promise<void> {
    await this.dispatch.add(DISPATCH_JOB, { orderId }, { jobId: dispatchJobId(orderId) });
  }

  // Whether a dispatch job for the order exists in any state (waiting, running, or scheduled to
  // retry). A finished job is removed, so after it ends this is false again.
  async hasDispatchJob(orderId: string): Promise<boolean> {
    return (await this.dispatch.getJob(dispatchJobId(orderId))) !== undefined;
  }

  // Wakes up when an offer's deadline passes, to expire it if the rider has not answered.
  async scheduleOfferTimeout(offerId: string, delayMs: number): Promise<void> {
    await this.timeouts.add(
      OFFER_TIMEOUT_JOB,
      { offerId },
      { jobId: offerTimeoutJobId(offerId), delay: Math.max(0, delayMs) },
    );
  }
}
