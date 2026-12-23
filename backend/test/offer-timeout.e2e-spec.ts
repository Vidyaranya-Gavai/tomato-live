import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { OFFER_TIMEOUT_QUEUE, offerTimeoutJobId } from '../src/dispatch/dispatch.constants.js';
import { DispatchService } from '../src/dispatch/dispatch.service.js';
import { OffersService } from '../src/dispatch/offers.service.js';
import { DispatchWorld, type Point, dispatchViolations } from './support/dispatch-world.js';

// Offers last 2 seconds here, so the real timeout job can be watched doing its work. The worker is
// on, with its own queue prefix. Tests about the race between an answer and the deadline take the
// timeout job off the queue and set the deadline by hand, so they decide exactly when it falls.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'all';
  process.env.QUEUE_PREFIX = 'tomato-e2e-timeout';
  process.env.DISPATCH_RETRY_SECONDS = '1';
  process.env.OFFER_TIMEOUT_SECONDS = '2';
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await sleep(50);
  }
}

type Rider = { id: string; token: string };

describe('offer timeout (e2e)', { timeout: 20_000 }, () => {
  let world: DispatchWorld;
  let dispatch: DispatchService;
  let offers: OffersService;
  let timeouts: Queue;

  beforeAll(async () => {
    world = await DispatchWorld.start();
    dispatch = world.app.get(DispatchService);
    offers = world.app.get(OffersService);
    timeouts = world.app.get(getQueueToken(OFFER_TIMEOUT_QUEUE));
  });

  afterAll(async () => {
    await world.cleanup();
  });

  afterEach(async () => {
    expect(
      await dispatchViolations(world.prisma, { riderIds: world.checkedRiderIds, orderIds: world.orderIds }),
    ).toEqual([]);
  });

  const http = () => request(world.app.getHttpServer());
  const asRider = (rider: Rider) => ({ Authorization: `Bearer ${rider.token}` });
  const accept = (rider: Rider, offerId: string) =>
    http().post(`/api/riders/${rider.id}/offers/${offerId}/accept`).set(asRider(rider));

  const riderRow = (id: string) => world.prisma.rider.findUniqueOrThrow({ where: { id } });
  const offerRow = (id: string) => world.prisma.offer.findUniqueOrThrow({ where: { id } });
  const orderRow = (id: string) => world.prisma.order.findUniqueOrThrow({ where: { id } });
  const eventCount = (orderId: string, type: string) => world.prisma.orderEvent.count({ where: { orderId, type } });

  async function offered(pickup: Point) {
    const orderId = await world.order(pickup);
    const result = await dispatch.dispatchOrder(orderId);
    if (result.outcome !== 'offered') throw new Error(`expected an offer, got ${result.outcome}`);
    return { orderId, offerId: result.offerId, riderId: result.riderId };
  }

  // True once the timeout job for the offer has run and been removed from the queue.
  const timeoutHasRun = (offerId: string) => async () => (await timeouts.getJob(offerTimeoutJobId(offerId))) === undefined;

  // The deadline, moved to `interval` from now by the database's clock.
  const setDeadline = (offerId: string, interval: string) =>
    world.prisma.$executeRaw`UPDATE offers SET expires_at = clock_timestamp() + ${interval}::interval WHERE id = ${offerId}::uuid`;

  describe('the timeout job', () => {
    it('does nothing before the deadline, then expires the offer, frees the slot and offers the order to the next rider', async () => {
      const pickup = DispatchWorld.arena();
      const first = await world.rider(DispatchWorld.north(pickup, 300));
      const second = await world.rider(DispatchWorld.north(pickup, 1_500));
      const { orderId, offerId, riderId } = await offered(pickup);
      expect(riderId).toBe(first.id);

      await sleep(1_000);
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
      expect(await riderRow(first.id)).toMatchObject({ reserved: 1 });

      const next = await eventually(() =>
        world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING', riderId: second.id } }),
      );

      expect(next.riderId).toBe(second.id);
      expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
      expect(await riderRow(first.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
      expect(await riderRow(second.id)).toMatchObject({ reserved: 1 });
      expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(1);
      expect(await eventCount(orderId, 'OFFER_CREATED')).toBe(2);
      expect(await world.prisma.offer.count({ where: { orderId, riderId: first.id } })).toBe(1);
    });

    it('keeps looking when nobody else is free, never goes back to the rider who let it lapse, and offers it to one who turns up', async () => {
      const pickup = DispatchWorld.arena();
      const lone = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);

      await eventually(async () => (await eventCount(orderId, 'NO_RIDER_AVAILABLE')) > 0);
      expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
      expect(await world.prisma.offer.count({ where: { orderId, riderId: lone.id } })).toBe(1);

      const late = await world.rider(DispatchWorld.north(pickup, 900));
      const offer = await eventually(() =>
        world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING', riderId: late.id } }),
      );

      expect(offer.riderId).toBe(late.id);
      expect(await world.prisma.offer.count({ where: { orderId, riderId: lone.id } })).toBe(1);
    });

    it('leaves an offer the rider accepted in time alone', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);

      await accept(rider, offerId).expect(200);
      await eventually(timeoutHasRun(offerId));

      expect(await offerRow(offerId)).toMatchObject({ status: 'ACCEPTED' });
      expect((await orderRow(orderId)).riderId).toBe(rider.id);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
      expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(0);
    });

    it('leaves an offer whose order was cancelled while it was pending alone, and does not look for a rider again', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      await world.rider(DispatchWorld.north(pickup, 900));
      const { orderId, offerId } = await offered(pickup);

      await http()
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${await world.adminToken()}`)
        .send({ status: 'CANCELLED', reason: 'test' })
        .expect(200);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0 });

      await eventually(timeoutHasRun(offerId));
      await sleep(300);

      expect(await offerRow(offerId)).toMatchObject({ status: 'CANCELLED' });
      expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(0);
      expect(await world.prisma.offer.count({ where: { orderId } })).toBe(1);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    it('refuses a rider who accepts after the timeout, while the next rider can still take the order', async () => {
      const pickup = DispatchWorld.arena();
      const slow = await world.rider(DispatchWorld.north(pickup, 300));
      const next = await world.rider(DispatchWorld.north(pickup, 1_500));
      const { orderId, offerId } = await offered(pickup);
      const nextOffer = await eventually(() =>
        world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING', riderId: next.id } }),
      );

      const late = await accept(slow, offerId).expect(409);
      const taken = await accept(next, nextOffer.id).expect(200);

      expect(late.body.error).toMatchObject({ code: 'OFFER_EXPIRED', details: { offer_id: offerId } });
      expect(taken.body).toMatchObject({ id: orderId, rider_id: next.id });
      expect(await riderRow(slow.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
      expect(await riderRow(next.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
    });

    it('looks again when it wakes before the deadline, and expires the offer when it really is due', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { offerId } = await offered(pickup);
      // The job is due after 2 s. Move the deadline out to 4 s, as if the job's clock ran ahead.
      await setDeadline(offerId, '4 seconds');

      await sleep(3_000);
      // The job has woken, found about a second still to go, and put itself back to wait for it.
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
      const job = await timeouts.getJob(offerTimeoutJobId(offerId));
      expect(job && (await job.getState())).toBe('delayed');

      await eventually(async () => (await offerRow(offerId)).status === 'EXPIRED');
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0 });
    });
  });

  // The answer and the deadline decide the same offer at the same moment. Whichever gets the
  // order's lock first wins, and the other has to see what the winner did. Exactly one of them can
  // be right, and the data must be consistent either way.
  describe('an answer and the deadline racing', () => {
    // An offer with no timeout job and a deadline far away, so the test alone decides what happens.
    async function quietOffer(pickup: Point) {
      const made = await offered(pickup);
      await timeouts.remove(offerTimeoutJobId(made.offerId));
      await setDeadline(made.offerId, '60 seconds');
      return made;
    }

    // Holds the order's lock, starts the given work (which has to queue up behind it), waits
    // `holdMs`, then lets go and returns what each piece of work produced.
    async function whileOrderLocked<P extends readonly Promise<unknown>[]>(
      orderId: string,
      holdMs: number,
      start: () => P,
    ): Promise<{ -readonly [K in keyof P]: Awaited<P[K]> }> {
      let started!: P;
      await world.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
          started = start();
          await sleep(holdMs);
        },
        { maxWait: 5_000, timeout: 10_000 },
      );
      return Promise.all(started) as never;
    }

    // Both are started while something else holds the order's lock, so both are waiting for it. They
    // are started one after the other, so `first` is the one at the front of the queue.
    async function answerAndTimeout(
      orderId: string,
      offerId: string,
      rider: Rider,
      first: 'the answer' | 'the timeout',
      holdMs: number,
    ) {
      const answer = () => accept(rider, offerId).then((res) => res);
      const timeout = () => offers.expire(offerId);
      if (first === 'the answer') {
        const [res, expiry] = await whileOrderLocked(orderId, holdMs, () => [answer(), timeout()] as const);
        return { res, expiry };
      }
      const [expiry, res] = await whileOrderLocked(orderId, holdMs, () => [timeout(), answer()] as const);
      return { res, expiry };
    }

    it.each(['the answer', 'the timeout'] as const)(
      'when the deadline passes while both wait for the lock, and %s is first in line: the rider is refused, and the offer expires once',
      async (first) => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await quietOffer(pickup);
        await setDeadline(offerId, '600 milliseconds');

        const { res, expiry } = await answerAndTimeout(orderId, offerId, rider, first, 1_000);

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('OFFER_EXPIRED');
        expect(['expired', 'settled']).toContain(expiry.outcome);
        expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
        expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(1);
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
        expect((await orderRow(orderId)).riderId).toBeNull();
      },
    );

    it.each(['the answer', 'the timeout'] as const)(
      'when the deadline is still far off, and %s is first in line: the rider gets the order',
      async (first) => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await quietOffer(pickup);

        const { res, expiry } = await answerAndTimeout(orderId, offerId, rider, first, 300);

        expect(res.status).toBe(200);
        expect(['not_due', 'settled']).toContain(expiry.outcome);
        expect(await offerRow(offerId)).toMatchObject({ status: 'ACCEPTED' });
        expect((await orderRow(orderId)).riderId).toBe(rider.id);
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
        expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(0);
      },
    );

    it('a timeout that arrives after the rider accepted changes nothing, even though the deadline has passed by then', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await quietOffer(pickup);
      await accept(rider, offerId).expect(200);
      await setDeadline(offerId, '-5 seconds');

      expect(await offers.expire(offerId)).toEqual({ outcome: 'settled' });

      expect(await offerRow(offerId)).toMatchObject({ status: 'ACCEPTED' });
      expect((await orderRow(orderId)).riderId).toBe(rider.id);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
      expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(0);
    });

    it('twenty timeouts at once (duplicate jobs, several workers, a sweep) expire the offer exactly once', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await quietOffer(pickup);
      await setDeadline(offerId, '-1 second');

      const results = await Promise.all(Array.from({ length: 20 }, () => offers.expire(offerId)));

      expect(results.filter((r) => r.outcome === 'expired')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'settled')).toHaveLength(19);
      expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(1);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    it('reports how long is left when it is called before the deadline, and changes nothing', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { offerId } = await quietOffer(pickup);
      await setDeadline(offerId, '10 seconds');

      const result = await offers.expire(offerId);

      expect(result.outcome).toBe('not_due');
      const dueInMs = (result as { dueInMs: number }).dueInMs;
      expect(dueInMs).toBeGreaterThan(8_000);
      expect(dueInMs).toBeLessThanOrEqual(10_000);
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 1 });
    });

    it('treats an offer that is gone as settled', async () => {
      expect(await offers.expire('00000000-0000-4000-8000-000000000000')).toEqual({ outcome: 'settled' });
    });

    it('stays consistent when an accept and timeouts arrive within milliseconds of the deadline, over many rounds', async () => {
      const outcomes = { accepted: 0, refused: 0 };

      for (let round = 0; round < 12; round += 1) {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await quietOffer(pickup);
        // Deadlines from "already passed" to a few dozen ms ahead, around when the requests land.
        await setDeadline(offerId, `${(round - 2) * 6} milliseconds`);

        const [res] = await Promise.all([
          accept(rider, offerId).then((r) => r),
          offers.expire(offerId),
          offers.expire(offerId),
        ]);
        await sleep(100);
        await offers.expire(offerId);

        const offer = await offerRow(offerId);
        const order = await orderRow(orderId);
        if (res.status === 200) {
          outcomes.accepted += 1;
          expect(offer.status).toBe('ACCEPTED');
          expect(order.riderId).toBe(rider.id);
          expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
          expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(0);
        } else {
          outcomes.refused += 1;
          expect(res.status).toBe(409);
          expect(res.body.error.code).toBe('OFFER_EXPIRED');
          expect(offer.status).toBe('EXPIRED');
          expect(order.riderId).toBeNull();
          expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
          expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(1);
        }
      }

      expect(outcomes.accepted + outcomes.refused).toBe(12);
    });
  });
});
