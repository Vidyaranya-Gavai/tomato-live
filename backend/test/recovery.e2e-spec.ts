import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE, dispatchJobId, offerTimeoutJobId } from '../src/dispatch/dispatch.constants.js';
import { DispatchQueue } from '../src/dispatch/dispatch.queue.js';
import { DispatchService } from '../src/dispatch/dispatch.service.js';
import { OffersService } from '../src/dispatch/offers.service.js';
import { RecoveryService } from '../src/dispatch/recovery.service.js';
import { DispatchWorld, dispatchViolations } from './support/dispatch-world.js';

// The recovery sweep is called directly, so each test decides when it runs. (The timer that runs it
// every 15 seconds is switched off for the e2e run, and has its own unit test.)
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'all';
  process.env.QUEUE_PREFIX = 'tomato-e2e-recovery';
  process.env.DISPATCH_RETRY_SECONDS = '1';
});

async function eventually<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('recovery sweep (e2e)', { timeout: 20_000 }, () => {
  let world: DispatchWorld;
  let dispatch: DispatchService;
  let recovery: RecoveryService;
  let queue: DispatchQueue;
  let dispatchJobs: Queue;
  let timeoutJobs: Queue;

  beforeAll(async () => {
    world = await DispatchWorld.start();
    dispatch = world.app.get(DispatchService);
    recovery = world.app.get(RecoveryService);
    queue = world.app.get(DispatchQueue);
    dispatchJobs = world.app.get(getQueueToken(DISPATCH_QUEUE));
    timeoutJobs = world.app.get(getQueueToken(OFFER_TIMEOUT_QUEUE));
  });

  afterAll(async () => {
    await world.cleanup();
  });

  afterEach(async () => {
    await dispatchJobs.resume();
    expect(
      await dispatchViolations(world.prisma, { riderIds: world.checkedRiderIds, orderIds: world.orderIds }),
    ).toEqual([]);
  });

  const riderRow = (id: string) => world.prisma.rider.findUniqueOrThrow({ where: { id } });
  const offerRow = (id: string) => world.prisma.offer.findUniqueOrThrow({ where: { id } });
  const liveOffer = (orderId: string) =>
    world.prisma.offer.findFirst({ where: { orderId, status: { in: ['PENDING', 'ACCEPTED'] } } });

  // An offer whose timeout job has been lost, with its deadline `interval` ago.
  async function offerLostItsTimeout(pickup: ReturnType<typeof DispatchWorld.arena>, interval: string) {
    const orderId = await world.order(pickup);
    const result = await dispatch.dispatchOrder(orderId);
    if (result.outcome !== 'offered') throw new Error(`expected an offer, got ${result.outcome}`);
    await timeoutJobs.remove(offerTimeoutJobId(result.offerId));
    await world.prisma.$executeRaw`
      UPDATE offers SET expires_at = clock_timestamp() - ${interval}::interval WHERE id = ${result.offerId}::uuid`;
    return { orderId, offerId: result.offerId, riderId: result.riderId };
  }

  describe('READY orders nobody is looking after', () => {
    it('queues dispatch for a READY order whose job was lost, and the order is offered to a rider', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 400));
      const orderId = await world.order(pickup);
      expect(await queue.hasDispatchJob(orderId)).toBe(false);

      const result = await recovery.sweep();

      expect(result.requeuedOrders).toBeGreaterThanOrEqual(1);
      const offer = await eventually(() => liveOffer(orderId));
      expect(offer).toMatchObject({ riderId: rider.id, status: 'PENDING' });
    });

    it('leaves an order that already has a dispatch job alone', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 400));
      const orderId = await world.order(pickup);
      // Paused, so the job stays where it is for the sweep to find.
      await dispatchJobs.pause();
      await queue.enqueueDispatch(orderId);
      const before = await dispatchJobs.getJob(dispatchJobId(orderId));

      await recovery.sweep();

      const after = await dispatchJobs.getJob(dispatchJobId(orderId));
      expect(after?.id).toBe(before?.id);
      expect(after?.timestamp).toBe(before?.timestamp);
      await dispatchJobs.resume();
      await eventually(() => liveOffer(orderId));
    });

    it('does not queue dispatch for orders that need no rider', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 400));
      const withOffer = await world.order(pickup);
      await dispatch.dispatchOrder(withOffer);
      const notReady = await world.order(pickup, { status: 'ACCEPTED' });
      const cancelled = await world.order(pickup, { status: 'CANCELLED' });
      // Paused, so a job queued by mistake would still be there to be seen.
      await dispatchJobs.pause();

      await recovery.sweep();

      expect(await queue.hasDispatchJob(withOffer)).toBe(false);
      expect(await queue.hasDispatchJob(notReady)).toBe(false);
      expect(await queue.hasDispatchJob(cancelled)).toBe(false);
    });
  });

  describe('offers whose timeout job never ran', () => {
    it('expires the offer, frees the slot, and the order goes to the next rider, not back to the first', async () => {
      const pickup = DispatchWorld.arena();
      const first = await world.rider(DispatchWorld.north(pickup, 300));
      const next = await world.rider(DispatchWorld.north(pickup, 1_500));
      const { orderId, offerId } = await offerLostItsTimeout(pickup, '10 seconds');
      expect(await riderRow(first.id)).toMatchObject({ reserved: 1 });

      const result = await recovery.sweep();

      expect(result.expiredOffers).toBeGreaterThanOrEqual(1);
      expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
      expect(await riderRow(first.id)).toMatchObject({ reserved: 0 });
      const second = await eventually(() =>
        world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING', riderId: next.id } }),
      );
      expect(second.riderId).toBe(next.id);
      expect(await world.prisma.offer.count({ where: { orderId, riderId: first.id } })).toBe(1);
    });

    it('gives the timeout job a few seconds’ head start before stepping in', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { offerId } = await offerLostItsTimeout(pickup, '1 second');

      await recovery.sweep();
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 1 });

      await world.prisma.$executeRaw`
        UPDATE offers SET expires_at = clock_timestamp() - interval '6 seconds' WHERE id = ${offerId}::uuid`;
      await recovery.sweep();
      expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
    });

    it('leaves an offer still within its time alone, and an accepted one even if its deadline has long passed', async () => {
      const waitingPickup = DispatchWorld.arena();
      const waiting = await world.rider(DispatchWorld.north(waitingPickup, 300));
      const waitingOrder = await world.order(waitingPickup);
      const open = await dispatch.dispatchOrder(waitingOrder);

      const takerPickup = DispatchWorld.arena();
      const taker = await world.rider(DispatchWorld.north(takerPickup, 300));
      const takenOrder = await world.order(takerPickup);
      const made = await dispatch.dispatchOrder(takenOrder);
      if (open.outcome !== 'offered' || made.outcome !== 'offered') throw new Error('expected two offers');
      await world.app.get(OffersService).accept(taker.id, made.offerId);
      await world.prisma.$executeRaw`
        UPDATE offers SET expires_at = clock_timestamp() - interval '1 hour' WHERE id = ${made.offerId}::uuid`;

      await recovery.sweep();

      expect(await offerRow(open.offerId)).toMatchObject({ status: 'PENDING' });
      expect(await riderRow(waiting.id)).toMatchObject({ reserved: 1 });
      expect(await offerRow(made.offerId)).toMatchObject({ status: 'ACCEPTED' });
      expect(await riderRow(taker.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
    });
  });

  describe('idempotency keys', () => {
    it('drops keys older than 24 hours and keeps newer ones', async () => {
      const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
      const { customerId } = await world.prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { customerId: true } });
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
      await world.prisma.idempotencyKey.createMany({
        data: [
          { customerId, key: 'two-days-old', requestHash: 'x', createdAt: hoursAgo(48) },
          { customerId, key: 'just-over-a-day', requestHash: 'x', createdAt: hoursAgo(24.1) },
          { customerId, key: 'a-day-less-a-bit', requestHash: 'x', createdAt: hoursAgo(23.5) },
          { customerId, key: 'fresh', requestHash: 'x' },
        ],
      });

      const result = await recovery.sweep();

      expect(result.purgedKeys).toBeGreaterThanOrEqual(2);
      const kept = await world.prisma.idempotencyKey.findMany({ where: { customerId }, select: { key: true } });
      expect(kept.map((k) => k.key).sort()).toEqual(['a-day-less-a-bit', 'fresh']);
    });
  });

  it('can run again straight away and finds nothing more to do', async () => {
    const pickup = DispatchWorld.arena();
    await world.rider(DispatchWorld.north(pickup, 300));
    await offerLostItsTimeout(pickup, '10 seconds');
    await recovery.sweep();

    const again = await recovery.sweep();

    expect(again.expiredOffers).toBe(0);
    expect(again.purgedKeys).toBe(0);
  });
});
