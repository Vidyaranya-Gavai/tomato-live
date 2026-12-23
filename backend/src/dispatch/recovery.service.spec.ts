import type { PrismaService } from '../db/prisma.service.js';
import { RECOVERY_BATCH_SIZE } from './dispatch.constants.js';
import type { DispatchQueue } from './dispatch.queue.js';
import type { OffersService } from './offers.service.js';
import { RecoveryService } from './recovery.service.js';

const ids = (count: number, from = 0) => Array.from({ length: count }, (_, i) => ({ id: `id-${from + i}` }));

// The two selects come back in the order the service asks for them: stale offers, then (one page
// at a time) READY orders. The delete is the idempotency-key purge.
function setup(options: { staleOffers?: { id: string }[]; orderPages?: { id: string }[][]; purged?: number } = {}) {
  const pages = [...(options.orderPages ?? [[]])];
  const select = vi
    .fn()
    .mockResolvedValueOnce(options.staleOffers ?? [])
    .mockImplementation(async () => pages.shift() ?? []);
  const prisma = { $queryRaw: select, $executeRaw: vi.fn().mockResolvedValue(options.purged ?? 0) };
  const offers = { expire: vi.fn().mockResolvedValue({ outcome: 'expired' }) };
  const queue = {
    hasDispatchJob: vi.fn().mockResolvedValue(false),
    enqueueDispatch: vi.fn().mockResolvedValue(undefined),
  };
  const service = new RecoveryService(
    prisma as unknown as PrismaService,
    offers as unknown as OffersService,
    queue as unknown as DispatchQueue,
  );
  return { service, prisma, offers, queue };
}

describe('RecoveryService', () => {
  it('reports what it did', async () => {
    const { service } = setup({ staleOffers: ids(2), orderPages: [ids(3, 10)], purged: 4 });

    await expect(service.sweep()).resolves.toEqual({ expiredOffers: 2, requeuedOrders: 3, purgedKeys: 4 });
  });

  it('counts only the offers it actually expired', async () => {
    const { service, offers } = setup({ staleOffers: ids(3) });
    offers.expire
      .mockResolvedValueOnce({ outcome: 'expired' })
      .mockResolvedValueOnce({ outcome: 'settled' })
      .mockResolvedValueOnce({ outcome: 'not_due', dueInMs: 10 });

    expect((await service.sweep()).expiredOffers).toBe(1);
  });

  it('queues dispatch only for orders that have no job, and leaves the others alone', async () => {
    const { service, queue } = setup({ orderPages: [ids(3)] });
    queue.hasDispatchJob.mockImplementation(async (id: string) => id === 'id-1');

    expect((await service.sweep()).requeuedOrders).toBe(2);
    expect(queue.enqueueDispatch.mock.calls.map(([id]) => id)).toEqual(['id-0', 'id-2']);
  });

  it('works through a backlog bigger than one batch, page by page', async () => {
    const { service, queue } = setup({ orderPages: [ids(RECOVERY_BATCH_SIZE), ids(7, RECOVERY_BATCH_SIZE)] });

    expect((await service.sweep()).requeuedOrders).toBe(RECOVERY_BATCH_SIZE + 7);
    expect(queue.enqueueDispatch).toHaveBeenCalledTimes(RECOVERY_BATCH_SIZE + 7);
  });

  it('carries on past one offer or order that fails', async () => {
    const { service, offers, queue } = setup({ staleOffers: ids(2), orderPages: [ids(2)] });
    offers.expire.mockRejectedValueOnce(new Error('lock timeout')).mockResolvedValueOnce({ outcome: 'expired' });
    queue.enqueueDispatch.mockRejectedValueOnce(new Error('redis down')).mockResolvedValueOnce(undefined);

    await expect(service.sweep()).resolves.toMatchObject({ expiredOffers: 1, requeuedOrders: 1 });
  });

  it('still runs the other parts when one fails, then reports the failure', async () => {
    const { service, prisma, offers } = setup({ staleOffers: ids(1), orderPages: [ids(1)], purged: 2 });
    prisma.$queryRaw.mockReset();
    // The stale-offer select fails outright; the order select and the purge must still happen.
    prisma.$queryRaw.mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(ids(1));

    await expect(service.sweep()).rejects.toThrow('part of the recovery sweep failed');
    expect(offers.expire).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
