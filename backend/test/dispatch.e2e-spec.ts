import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE } from '../src/dispatch/dispatch.constants.js';
import { DispatchQueue } from '../src/dispatch/dispatch.queue.js';
import { DispatchService } from '../src/dispatch/dispatch.service.js';
import { DispatchWorld, dispatchViolations } from './support/dispatch-world.js';

// The worker is on in this suite (PROCESS_ROLE=all), with its own queue prefix. Most tests call the
// dispatch service directly, which makes them exact; the last group goes through the API and the
// real queue worker.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'all';
  process.env.QUEUE_PREFIX = 'tomato-e2e-dispatch';
  process.env.DISPATCH_RETRY_SECONDS = '1';
});

async function eventually<T>(check: () => Promise<T | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('dispatch (e2e)', () => {
  let world: DispatchWorld;
  let dispatch: DispatchService;
  let dispatchQueue: Queue;
  let timeoutQueue: Queue;

  beforeAll(async () => {
    world = await DispatchWorld.start();
    dispatch = world.app.get(DispatchService);
    dispatchQueue = world.app.get(getQueueToken(DISPATCH_QUEUE));
    timeoutQueue = world.app.get(getQueueToken(OFFER_TIMEOUT_QUEUE));
  });

  afterAll(async () => {
    await world.cleanup();
  });

  afterEach(async () => {
    // Whatever a test did, the rules held.
    expect(
      await dispatchViolations(world.prisma, { riderIds: world.checkedRiderIds, orderIds: world.orderIds }),
    ).toEqual([]);
  });

  const riderRow = (id: string) => world.prisma.rider.findUniqueOrThrow({ where: { id } });
  const liveOffers = (orderId: string) =>
    world.prisma.offer.findMany({ where: { orderId, status: { in: ['PENDING', 'ACCEPTED'] } } });

  describe('choosing a rider', () => {
    it('offers the order to the nearest rider and holds one of their slots', async () => {
      const pickup = DispatchWorld.arena();
      const far = await world.rider(DispatchWorld.north(pickup, 2_500));
      const near = await world.rider(DispatchWorld.north(pickup, 500));
      const middle = await world.rider(DispatchWorld.north(pickup, 1_500));
      const orderId = await world.order(pickup);

      const result = await dispatch.dispatchOrder(orderId);

      expect(result).toMatchObject({ outcome: 'offered', riderId: near.id });
      const offers = await liveOffers(orderId);
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ riderId: near.id, status: 'PENDING' });
      expect((await riderRow(near.id)).reserved).toBe(1);
      expect((await riderRow(middle.id)).reserved).toBe(0);
      expect((await riderRow(far.id)).reserved).toBe(0);
    });

    it('gives the offer a deadline of OFFER_TIMEOUT_SECONDS from now', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 300));
      const orderId = await world.order(pickup);

      await dispatch.dispatchOrder(orderId);

      const [offer] = await liveOffers(orderId);
      const secondsLeft = (offer!.expiresAt.getTime() - Date.now()) / 1000;
      expect(secondsLeft).toBeGreaterThan(25);
      expect(secondsLeft).toBeLessThanOrEqual(31);
    });

    it('records the offer on the order timeline', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 700));
      const orderId = await world.order(pickup);

      const result = await dispatch.dispatchOrder(orderId);

      const events = await world.prisma.orderEvent.findMany({ where: { orderId, type: 'OFFER_CREATED' } });
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({
        offer_id: (result as { offerId: string }).offerId,
        rider_id: rider.id,
        distance_m: expect.closeTo(700, -2),
      });
    });

    it('queues a timeout for the offer, due when its deadline passes', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 300));
      const orderId = await world.order(pickup);

      const result = await dispatch.dispatchOrder(orderId);

      const offerId = (result as { offerId: string }).offerId;
      const job = await timeoutQueue.getJob(`offer-timeout-${offerId}`);
      expect(job).toBeDefined();
      expect(job!.data).toEqual({ offerId });
      expect(job!.opts.delay).toBeGreaterThan(29_000);
      expect(job!.opts.delay).toBeLessThan(31_000);
      expect(await job!.getState()).toBe('delayed');
    });

    // The nearest rider is passed over, and the next one is chosen.
    const unavailableRiders: [string, NonNullable<Parameters<DispatchWorld['rider']>[1]>][] = [
      ['is offline', { status: 'OFFLINE' }],
      ['has no free slot (carrying a full load)', { capacity: 1, activeLoad: 1 }],
      ['has no free slot (slots held by pending offers)', { capacity: 2, reserved: 2 }],
      ['has been silent past the offline window', { silentForMs: 120_000 }],
    ];
    it.each(unavailableRiders)('skips a rider who %s', async (_label, options) => {
      const pickup = DispatchWorld.arena();
      const unavailable = await world.rider(DispatchWorld.north(pickup, 200), options);
      const available = await world.rider(DispatchWorld.north(pickup, 1_800));
      const orderId = await world.order(pickup);

      const result = await dispatch.dispatchOrder(orderId);

      expect(result).toMatchObject({ outcome: 'offered', riderId: available.id });
      expect((await riderRow(unavailable.id)).reserved).toBe(options.reserved ?? 0);
    });

    it('skips a rider who has no position at all', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(null);
      const available = await world.rider(DispatchWorld.north(pickup, 1_000));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: available.id });
    });

    it('never offers the same order to the same rider twice', async () => {
      const pickup = DispatchWorld.arena();
      const nearest = await world.rider(DispatchWorld.north(pickup, 200));
      const next = await world.rider(DispatchWorld.north(pickup, 900));
      const orderId = await world.order(pickup);
      // The nearest rider already had this order and let it lapse.
      await world.prisma.offer.create({
        data: { orderId, riderId: nearest.id, status: 'EXPIRED', expiresAt: new Date(Date.now() - 60_000) },
      });

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: next.id });
    });

    it('stops looking when every nearby rider has already been offered the order', async () => {
      const pickup = DispatchWorld.arena();
      const only = await world.rider(DispatchWorld.north(pickup, 200));
      const orderId = await world.order(pickup);
      await world.prisma.offer.create({
        data: { orderId, riderId: only.id, status: 'EXPIRED', expiresAt: new Date(Date.now() - 60_000) },
      });

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'no_rider' });
    });
  });

  describe('search radius', () => {
    it('widens from 3 km to 5 km when nobody is within 3 km', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 4_200));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: rider.id });
    });

    it('reaches a rider 7.5 km away', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 7_500));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: rider.id });
    });

    it('does not reach a rider 9 km away', async () => {
      const pickup = DispatchWorld.arena();
      const tooFar = await world.rider(DispatchWorld.north(pickup, 9_000));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'no_rider' });
      expect((await riderRow(tooFar.id)).reserved).toBe(0);
    });

    it('prefers a nearer rider even when a farther one is also free', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 6_000));
      const near = await world.rider(DispatchWorld.north(pickup, 2_900));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: near.id });
    });

    it('falls through to a wider ring when everyone in the nearer ring is full', async () => {
      const pickup = DispatchWorld.arena();
      await world.rider(DispatchWorld.north(pickup, 500), { capacity: 1, activeLoad: 1 });
      const farther = await world.rider(DispatchWorld.north(pickup, 4_000));
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toMatchObject({ outcome: 'offered', riderId: farther.id });
    });

    it('reports no rider when there is nobody in range', async () => {
      const pickup = DispatchWorld.arena();
      const orderId = await world.order(pickup);

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'no_rider' });
      expect(await liveOffers(orderId)).toHaveLength(0);
    });
  });

  describe('orders that need no rider', () => {
    it.each([
      ['has not been marked READY', { status: 'ACCEPTED' as const }, 'not_ready'],
      ['is cancelled', { status: 'CANCELLED' as const }, 'not_ready'],
    ])('does nothing for an order that %s', async (_label, options, reason) => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const orderId = await world.order(pickup, options);

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'not_needed', reason });
      expect((await riderRow(rider.id)).reserved).toBe(0);
      expect(await liveOffers(orderId)).toHaveLength(0);
    });

    it('does nothing for an order that already has a rider', async () => {
      const pickup = DispatchWorld.arena();
      const holder = await world.rider(DispatchWorld.north(pickup, 100), { activeLoad: 1 });
      const other = await world.rider(DispatchWorld.north(pickup, 300));
      const orderId = await world.order(pickup, { riderId: holder.id });
      await world.prisma.offer.create({
        data: { orderId, riderId: holder.id, status: 'ACCEPTED', expiresAt: new Date(Date.now() + 10_000) },
      });

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'not_needed', reason: 'has_rider' });
      expect((await riderRow(other.id)).reserved).toBe(0);
    });

    it('does nothing for an order that already has a pending offer', async () => {
      const pickup = DispatchWorld.arena();
      const holder = await world.rider(DispatchWorld.north(pickup, 100), { reserved: 1 });
      const other = await world.rider(DispatchWorld.north(pickup, 300));
      const orderId = await world.order(pickup);
      await world.prisma.offer.create({
        data: { orderId, riderId: holder.id, status: 'PENDING', expiresAt: new Date(Date.now() + 10_000) },
      });

      expect(await dispatch.dispatchOrder(orderId)).toEqual({ outcome: 'not_needed', reason: 'live_offer' });
      expect((await riderRow(other.id)).reserved).toBe(0);
    });

    it('does nothing for an order that does not exist', async () => {
      expect(await dispatch.dispatchOrder('00000000-0000-4000-8000-000000000000')).toEqual({
        outcome: 'not_needed',
        reason: 'order_missing',
      });
    });
  });

  describe('under concurrency', () => {
    it('never makes two offers for one order, however many dispatchers run at once', async () => {
      const pickup = DispatchWorld.arena();
      const riderIds: string[] = [];
      for (let i = 0; i < 10; i += 1) riderIds.push((await world.rider(DispatchWorld.north(pickup, 200 + i * 100))).id);
      const orderId = await world.order(pickup);

      const results = await Promise.all(Array.from({ length: 12 }, () => dispatch.dispatchOrder(orderId)));

      expect(results.filter((r) => r.outcome === 'offered')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'not_needed')).toHaveLength(11);
      expect(await world.prisma.offer.count({ where: { orderId } })).toBe(1);
      // One slot held in total, across all ten riders.
      const held = await world.prisma.rider.aggregate({ where: { id: { in: riderIds } }, _sum: { reserved: true } });
      expect(held._sum.reserved).toBe(1);
    });

    it('never gives a rider more offers than they have room for', async () => {
      const pickup = DispatchWorld.arena();
      const riders = [];
      for (let i = 0; i < 5; i += 1) riders.push(await world.rider(DispatchWorld.north(pickup, 300 + i * 200), { capacity: 2 }));
      const orderIds = await Promise.all(Array.from({ length: 30 }, () => world.order(pickup)));

      const results = await Promise.all(orderIds.map((id) => dispatch.dispatchOrder(id)));

      // 5 riders x 2 slots = exactly 10 offers; the other 20 orders found nobody.
      expect(results.filter((r) => r.outcome === 'offered')).toHaveLength(10);
      expect(results.filter((r) => r.outcome === 'no_rider')).toHaveLength(20);
      for (const rider of riders) expect((await riderRow(rider.id)).reserved).toBe(2);
      for (const id of orderIds) expect((await liveOffers(id)).length).toBeLessThanOrEqual(1);
    });

    it('spreads orders across riders when the nearest fills up', async () => {
      const pickup = DispatchWorld.arena();
      const nearest = await world.rider(DispatchWorld.north(pickup, 100), { capacity: 1 });
      const second = await world.rider(DispatchWorld.north(pickup, 600), { capacity: 1 });
      const [first, next] = await Promise.all([world.order(pickup), world.order(pickup)]);

      const results = await Promise.all([dispatch.dispatchOrder(first), dispatch.dispatchOrder(next)]);

      expect(results.every((r) => r.outcome === 'offered')).toBe(true);
      expect(new Set(results.map((r) => (r as { riderId: string }).riderId))).toEqual(new Set([nearest.id, second.id]));
    });
  });

  describe('through the API and the queue worker', () => {
    const toReady = (orderId: string, token: string) =>
      request(world.app.getHttpServer())
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'READY' });

    it('marking an order READY gets it offered to the nearest rider, without the request waiting', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 400));
      const orderId = await world.order(pickup, { status: 'ACCEPTED' });

      const res = await toReady(orderId, await world.restaurantToken()).expect(200);
      expect(res.body.status).toBe('READY');

      const offer = await eventually(async () => (await liveOffers(orderId))[0]);
      expect(offer).toMatchObject({ riderId: rider.id, status: 'PENDING' });
    });

    it('keeps looking for a rider, noting the wait once, and offers as soon as one is free', async () => {
      const pickup = DispatchWorld.arena();
      const orderId = await world.order(pickup, { status: 'ACCEPTED' });
      await toReady(orderId, await world.restaurantToken()).expect(200);

      // Three retry cycles with nobody around.
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      expect(await liveOffers(orderId)).toHaveLength(0);
      expect(await world.prisma.orderEvent.count({ where: { orderId, type: 'NO_RIDER_AVAILABLE' } })).toBe(1);

      const rider = await world.rider(DispatchWorld.north(pickup, 800));
      const offer = await eventually(async () => (await liveOffers(orderId))[0]);
      expect(offer.riderId).toBe(rider.id);
      expect(await world.prisma.orderEvent.count({ where: { orderId, type: 'NO_RIDER_AVAILABLE' } })).toBe(1);
    });

    it('does nothing more for an order cancelled while it waited for a rider', async () => {
      const pickup = DispatchWorld.arena();
      const orderId = await world.order(pickup, { status: 'ACCEPTED' });
      await toReady(orderId, await world.restaurantToken()).expect(200);
      await world.prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
      const rider = await world.rider(DispatchWorld.north(pickup, 500));

      await new Promise((resolve) => setTimeout(resolve, 2_500));

      expect(await liveOffers(orderId)).toHaveLength(0);
      expect((await riderRow(rider.id)).reserved).toBe(0);
    });
  });

  describe('queueing dispatch', () => {
    it('asking twice for the same order leaves a single job', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const queue = world.app.get(DispatchQueue);

      // Pause the worker so it cannot take the job before it is counted.
      await dispatchQueue.pause();
      try {
        await queue.enqueueDispatch(orderId);
        await queue.enqueueDispatch(orderId);
        const waiting = await dispatchQueue.getJobs(['waiting']);
        expect(waiting.filter((job) => job.data.orderId === orderId)).toHaveLength(1);
      } finally {
        await dispatchQueue.resume();
      }
    });
  });
});
