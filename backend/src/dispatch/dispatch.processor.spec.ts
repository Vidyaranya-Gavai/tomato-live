import type { ConfigService } from '@nestjs/config';
import { DelayedError, type Job } from 'bullmq';
import type { Env } from '../config/env.schema.js';
import type { DispatchJobData } from './dispatch.constants.js';
import { DispatchProcessor } from './dispatch.processor.js';
import type { DispatchResult, DispatchService } from './dispatch.service.js';

function setup(result: DispatchResult, data: DispatchJobData = { orderId: 'order-1' }) {
  const dispatch = {
    dispatchOrder: vi.fn().mockResolvedValue(result),
    recordNoRiderAvailable: vi.fn().mockResolvedValue(undefined),
  };
  const config = { get: vi.fn().mockReturnValue(5) } as unknown as ConfigService<Env, true>;
  const job = {
    data,
    updateData: vi.fn().mockResolvedValue(undefined),
    moveToDelayed: vi.fn().mockResolvedValue(undefined),
  };
  const processor = new DispatchProcessor(dispatch as unknown as DispatchService, config);
  return { processor, dispatch, job, run: () => processor.process(job as unknown as Job<DispatchJobData>, 'token-1') };
}

describe('DispatchProcessor', () => {
  it('finishes the job once an offer is made', async () => {
    const { run, job, dispatch } = setup({
      outcome: 'offered',
      offerId: 'o',
      riderId: 'r',
      expiresAt: new Date(),
      distanceM: 100,
    });

    await expect(run()).resolves.toBe('offered');
    expect(dispatch.dispatchOrder).toHaveBeenCalledWith('order-1');
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('finishes the job when the order no longer needs a rider', async () => {
    const { run, job } = setup({ outcome: 'not_needed', reason: 'not_ready' });

    await expect(run()).resolves.toBe('not_needed');
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('puts the job back to retry later when no rider is free, under the same job', async () => {
    const { run, job } = setup({ outcome: 'no_rider' });
    const before = Date.now();

    await expect(run()).rejects.toBeInstanceOf(DelayedError);

    // 5 seconds, from DISPATCH_RETRY_SECONDS, and the worker's token so BullMQ lets the move happen.
    const [when, token] = job.moveToDelayed.mock.calls[0]!;
    expect(when).toBeGreaterThanOrEqual(before + 5_000);
    expect(when).toBeLessThan(before + 6_000);
    expect(token).toBe('token-1');
  });

  it('notes the wait on the order only the first time', async () => {
    const first = setup({ outcome: 'no_rider' });
    await expect(first.run()).rejects.toBeInstanceOf(DelayedError);
    expect(first.dispatch.recordNoRiderAvailable).toHaveBeenCalledWith('order-1');
    expect(first.job.updateData).toHaveBeenCalledWith({ orderId: 'order-1', waitingRecorded: true });

    const retry = setup({ outcome: 'no_rider' }, { orderId: 'order-1', waitingRecorded: true });
    await expect(retry.run()).rejects.toBeInstanceOf(DelayedError);
    expect(retry.dispatch.recordNoRiderAvailable).not.toHaveBeenCalled();
    expect(retry.job.updateData).not.toHaveBeenCalled();
  });
});
