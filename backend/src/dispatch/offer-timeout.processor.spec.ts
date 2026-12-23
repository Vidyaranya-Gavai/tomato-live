import { DelayedError, type Job } from 'bullmq';
import { OFFER_TIMEOUT_SLACK_MS, type OfferTimeoutJobData } from './dispatch.constants.js';
import { OfferTimeoutProcessor } from './offer-timeout.processor.js';
import type { ExpireOutcome, OffersService } from './offers.service.js';

function setup(result: ExpireOutcome) {
  const offers = { expire: vi.fn().mockResolvedValue(result) };
  const job = {
    data: { offerId: 'offer-1' } satisfies OfferTimeoutJobData,
    moveToDelayed: vi.fn().mockResolvedValue(undefined),
  };
  const processor = new OfferTimeoutProcessor(offers as unknown as OffersService);
  return { offers, job, run: () => processor.process(job as unknown as Job<OfferTimeoutJobData>, 'token-1') };
}

describe('OfferTimeoutProcessor', () => {
  it.each(['expired', 'settled'] as const)('finishes the job when the offer is %s', async (outcome) => {
    const { run, offers, job } = setup({ outcome });

    await expect(run()).resolves.toBe(outcome);
    expect(offers.expire).toHaveBeenCalledWith('offer-1');
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('puts the job back for when the deadline really is, if it woke up early', async () => {
    const { run, job } = setup({ outcome: 'not_due', dueInMs: 400 });
    const before = Date.now();

    await expect(run()).rejects.toBeInstanceOf(DelayedError);

    // The remaining time plus the slack, and the worker's token so BullMQ lets the move happen.
    const [when, token] = job.moveToDelayed.mock.calls[0]!;
    expect(when).toBeGreaterThanOrEqual(before + 400 + OFFER_TIMEOUT_SLACK_MS);
    expect(when).toBeLessThan(before + 400 + OFFER_TIMEOUT_SLACK_MS + 500);
    expect(token).toBe('token-1');
  });

  it('lets an error through so the job is retried', async () => {
    const { run, offers } = setup({ outcome: 'expired' });
    offers.expire.mockRejectedValue(new Error('database down'));

    await expect(run()).rejects.toThrow('database down');
  });
});
