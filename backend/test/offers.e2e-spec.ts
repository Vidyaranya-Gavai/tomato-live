import request from 'supertest';
import { DispatchService } from '../src/dispatch/dispatch.service.js';
import { DispatchWorld, type Point, dispatchViolations } from './support/dispatch-world.js';

// The worker is on (PROCESS_ROLE=all), so an offer that is rejected or has run out is offered on
// to the next rider by the real queue. Offers themselves are made by calling the dispatch service
// directly, which keeps each test exact about who holds which offer.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'all';
  process.env.QUEUE_PREFIX = 'tomato-e2e-offers';
  process.env.DISPATCH_RETRY_SECONDS = '1';
});

async function eventually<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

type Rider = { id: string; token: string };

describe('answering offers (e2e)', () => {
  let world: DispatchWorld;
  let dispatch: DispatchService;

  beforeAll(async () => {
    world = await DispatchWorld.start();
    dispatch = world.app.get(DispatchService);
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

  const listOffers = (rider: Rider, pathId = rider.id) =>
    http().get(`/api/riders/${pathId}/offers`).set(asRider(rider));
  const accept = (rider: Rider, offerId: string, pathId = rider.id) =>
    http().post(`/api/riders/${pathId}/offers/${offerId}/accept`).set(asRider(rider));
  const reject = (rider: Rider, offerId: string, pathId = rider.id) =>
    http().post(`/api/riders/${pathId}/offers/${offerId}/reject`).set(asRider(rider));

  // An order that has been offered to the nearest of the riders around it.
  async function offered(pickup: Point) {
    const orderId = await world.order(pickup);
    const result = await dispatch.dispatchOrder(orderId);
    if (result.outcome !== 'offered') throw new Error(`expected an offer, got ${result.outcome}`);
    return { orderId, offerId: result.offerId, riderId: result.riderId };
  }

  // Pushes an offer's deadline into the past, by the database's own clock.
  const lapse = (offerId: string) =>
    world.prisma.$executeRaw`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${offerId}::uuid`;

  const riderRow = (id: string) => world.prisma.rider.findUniqueOrThrow({ where: { id } });
  const offerRow = (id: string) => world.prisma.offer.findUniqueOrThrow({ where: { id } });
  const orderRow = (id: string) => world.prisma.order.findUniqueOrThrow({ where: { id } });
  const eventCount = (orderId: string, type: string) => world.prisma.orderEvent.count({ where: { orderId, type } });

  describe('GET /api/riders/:id/offers', () => {
    it('lists an open offer with the fields the brief names, and what a rider needs to decide', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);

      const res = await listOffers(rider).expect(200);

      expect(res.body.offers).toHaveLength(1);
      expect(res.body.offers[0]).toMatchObject({
        offer_id: offerId,
        order_id: orderId,
        pickup: { lat: pickup.lat, lng: pickup.lng },
        total: 100,
      });
      expect(res.body.offers[0].seconds_left).toBeGreaterThan(25);
      expect(new Date(res.body.offers[0].expires_at).getTime()).toBeGreaterThan(Date.now());
    });

    it('is an empty list for a rider with nothing waiting', async () => {
      const rider = await world.rider(DispatchWorld.arena());
      const res = await listOffers(rider).expect(200);
      expect(res.body).toEqual({ offers: [] });
    });

    it('shows only the rider’s own offers', async () => {
      const pickup = DispatchWorld.arena();
      const near = await world.rider(DispatchWorld.north(pickup, 200));
      const far = await world.rider(DispatchWorld.north(pickup, 2_000));
      await offered(pickup);

      expect((await listOffers(near).expect(200)).body.offers).toHaveLength(1);
      expect((await listOffers(far).expect(200)).body.offers).toHaveLength(0);
    });

    it('leaves out offers that are not open any more', async () => {
      const pickup = DispatchWorld.arena();
      // One slot is held by the open offer below; the others are history.
      const rider = await world.rider(DispatchWorld.north(pickup, 200), { capacity: 5, reserved: 1 });
      const open = await world.order(pickup);
      const make = async (status: 'EXPIRED' | 'REJECTED' | 'CANCELLED' | 'PENDING', inTime: boolean) => {
        const orderId = await world.order(pickup);
        await world.prisma.offer.create({
          data: { orderId, riderId: rider.id, status, expiresAt: new Date(Date.now() + (inTime ? 60_000 : -60_000)) },
        });
      };
      await make('EXPIRED', false);
      await make('REJECTED', false);
      await make('CANCELLED', false);
      await make('PENDING', false); // pending, but its window has closed
      const live = await world.prisma.offer.create({
        data: { orderId: open, riderId: rider.id, status: 'PENDING', expiresAt: new Date(Date.now() + 60_000) },
      });

      const res = await listOffers(rider).expect(200);

      expect(res.body.offers.map((o: { offer_id: string }) => o.offer_id)).toEqual([live.id]);
    });

    it('refuses a missing token, a non-rider and another rider’s id, and cannot find a malformed id', async () => {
      const rider = await world.rider(DispatchWorld.arena());
      const other = await world.rider(DispatchWorld.arena());

      await http().get(`/api/riders/${rider.id}/offers`).expect(401);
      await http()
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${await world.customerToken()}`)
        .expect(403);
      expect((await listOffers(rider, other.id).expect(403)).body.error.code).toBe('FORBIDDEN');
      expect((await listOffers(rider, 'not-a-uuid').expect(404)).body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /api/riders/:id/offers/:offerId/accept', () => {
    it('gives the order to the rider and turns the held slot into a load', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 1, activeLoad: 0 });

      const res = await accept(rider, offerId).expect(200);

      expect(res.body).toMatchObject({ id: orderId, status: 'READY', rider_id: rider.id, total: 100 });
      expect(await offerRow(offerId)).toMatchObject({ status: 'ACCEPTED' });
      expect((await offerRow(offerId)).respondedAt).not.toBeNull();
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
      expect((await orderRow(orderId)).riderId).toBe(rider.id);
      expect(await eventCount(orderId, 'RIDER_ASSIGNED')).toBe(1);
      // It is no longer waiting for an answer.
      expect((await listOffers(rider).expect(200)).body.offers).toEqual([]);
    });

    it('lets the customer see who is delivering', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);
      await accept(rider, offerId).expect(200);

      const res = await http()
        .get(`/api/orders/${orderId}`)
        .set('Authorization', `Bearer ${await world.customerToken()}`)
        .expect(200);

      expect(res.body.rider_id).toBe(rider.id);
    });

    it('answers a repeat of the same accept the same way, without taking a second slot', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { offerId } = await offered(pickup);

      const first = await accept(rider, offerId).expect(200);
      const again = await accept(rider, offerId).expect(200);

      expect(again.body).toEqual(first.body);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
    });

    it('is safe when the same accept arrives twenty times at once', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);

      const responses = await Promise.all(Array.from({ length: 20 }, () => accept(rider, offerId)));

      // Every caller is told the same thing, but the order was assigned exactly once.
      expect(responses.map((r) => r.status)).toEqual(Array(20).fill(200));
      expect(new Set(responses.map((r) => r.body.rider_id))).toEqual(new Set([rider.id]));
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
      expect(await eventCount(orderId, 'RIDER_ASSIGNED')).toBe(1);
      expect(await world.prisma.offer.count({ where: { orderId, status: 'ACCEPTED' } })).toBe(1);
    });

    it('lets a rider take as many orders as their capacity, and no more offers after that', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300), { capacity: 2 });
      for (let i = 0; i < 2; i += 1) {
        const { offerId } = await offered(pickup);
        await accept(rider, offerId).expect(200);
      }
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 2 });

      const third = await world.order(pickup);

      expect(await dispatch.dispatchOrder(third)).toEqual({ outcome: 'no_rider' });
    });

    it('can be carried through to delivery, which frees the rider’s load', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 300));
      const { orderId, offerId } = await offered(pickup);
      await accept(rider, offerId).expect(200);

      const move = (status: string) =>
        http().post(`/api/orders/${orderId}/status`).set(asRider(rider)).send({ status });
      await move('PICKED_UP').expect(200);
      await move('DELIVERED').expect(200);

      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    describe('when the window has closed', () => {
      it('refuses with 409 OFFER_EXPIRED, even though no timeout has run, and gives the slot back', async () => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await offered(pickup);
        await lapse(offerId);

        const res = await accept(rider, offerId).expect(409);

        expect(res.body.error).toMatchObject({ code: 'OFFER_EXPIRED', details: { offer_id: offerId } });
        expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
        expect((await orderRow(orderId)).riderId).toBeNull();
        expect(await eventCount(orderId, 'OFFER_EXPIRED')).toBe(1);
      });

      it('sends the order on to the next rider, and never back to this one', async () => {
        const pickup = DispatchWorld.arena();
        const slow = await world.rider(DispatchWorld.north(pickup, 200));
        const next = await world.rider(DispatchWorld.north(pickup, 1_500));
        const { orderId, offerId } = await offered(pickup);
        await lapse(offerId);
        await accept(slow, offerId).expect(409);

        const second = await eventually(() =>
          world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING' } }),
        );

        expect(second.riderId).toBe(next.id);
        expect(await world.prisma.offer.count({ where: { orderId, riderId: slow.id } })).toBe(1);
      });

      it('is also the answer to a reject', async () => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { offerId } = await offered(pickup);
        await lapse(offerId);

        expect((await reject(rider, offerId).expect(409)).body.error.code).toBe('OFFER_EXPIRED');
        expect(await offerRow(offerId)).toMatchObject({ status: 'EXPIRED' });
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0 });
      });
    });

    describe('offers that are not pending', () => {
      it.each(['REJECTED', 'CANCELLED'] as const)('refuses an offer that is %s', async (status) => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const orderId = await world.order(pickup);
        const offer = await world.prisma.offer.create({
          data: { orderId, riderId: rider.id, status, expiresAt: new Date(Date.now() + 60_000) },
        });

        const res = await accept(rider, offer.id).expect(409);

        expect(res.body.error).toMatchObject({ code: 'OFFER_NOT_PENDING', details: { status } });
        expect((await orderRow(orderId)).riderId).toBeNull();
      });

      // Whether the timeout job got there first or the rider did, a late answer is told the same thing.
      it.each(['accept', 'reject'] as const)('answers a %s of an offer the timeout already closed with OFFER_EXPIRED', async (answer) => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const orderId = await world.order(pickup);
        const offer = await world.prisma.offer.create({
          data: { orderId, riderId: rider.id, status: 'EXPIRED', expiresAt: new Date(Date.now() - 60_000) },
        });

        const res = await (answer === 'accept' ? accept : reject)(rider, offer.id).expect(409);

        expect(res.body.error).toMatchObject({ code: 'OFFER_EXPIRED', details: { offer_id: offer.id } });
        expect((await orderRow(orderId)).riderId).toBeNull();
      });

      it('refuses an offer whose order was cancelled, and the rider is left free', async () => {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await offered(pickup);
        await http()
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${await world.adminToken()}`)
          .send({ status: 'CANCELLED', reason: 'test' })
          .expect(200);

        const res = await accept(rider, offerId).expect(409);

        expect(res.body.error).toMatchObject({ code: 'OFFER_NOT_PENDING', details: { status: 'CANCELLED' } });
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
      });
    });

    it('cannot find another rider’s offer, a missing one or a malformed id, and refuses another rider’s path', async () => {
      const pickup = DispatchWorld.arena();
      const owner = await world.rider(DispatchWorld.north(pickup, 200));
      const stranger = await world.rider(DispatchWorld.north(pickup, 2_500));
      const { offerId } = await offered(pickup);

      // The stranger asks for the owner's offer under their own id: it does not exist for them.
      expect((await accept(stranger, offerId).expect(404)).body.error.code).toBe('NOT_FOUND');
      // Or under the owner's id: that is not theirs to act for.
      expect((await accept(stranger, offerId, owner.id).expect(403)).body.error.code).toBe('FORBIDDEN');
      await accept(owner, '00000000-0000-4000-8000-000000000000').expect(404);
      await accept(owner, 'not-a-uuid').expect(404);
      await http().post(`/api/riders/${owner.id}/offers/${offerId}/accept`).expect(401);
      await http()
        .post(`/api/riders/${owner.id}/offers/${offerId}/accept`)
        .set('Authorization', `Bearer ${await world.customerToken()}`)
        .expect(403);
      // None of that disturbed the owner's offer.
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
    });

    it('stays consistent when the order is cancelled at the very moment the rider accepts', async () => {
      const adminToken = await world.adminToken();
      for (let round = 0; round < 8; round += 1) {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await offered(pickup);

        const [taken, cancelled] = await Promise.all([
          accept(rider, offerId),
          http()
            .post(`/api/orders/${orderId}/status`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ status: 'CANCELLED' }),
        ]);

        // Either the accept got in first (then the cancel took the rider's load back), or the
        // cancel did (then the accept is refused). Never an error, never a rider left holding it.
        expect(cancelled.status).toBe(200);
        expect([200, 409]).toContain(taken.status);
        if (taken.status === 409) expect(taken.body.error.code).toBe('OFFER_NOT_PENDING');
        expect((await orderRow(orderId)).status).toBe('CANCELLED');
        expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
        expect(await world.prisma.offer.count({ where: { orderId, status: { in: ['PENDING', 'ACCEPTED'] } } })).toBe(0);
      }
    });
  });

  describe('POST /api/riders/:id/offers/:offerId/reject', () => {
    it('gives the slot back and offers the order to the next rider without waiting', async () => {
      const pickup = DispatchWorld.arena();
      const decliner = await world.rider(DispatchWorld.north(pickup, 200));
      const next = await world.rider(DispatchWorld.north(pickup, 1_500));
      const { orderId, offerId } = await offered(pickup);

      await reject(decliner, offerId).expect(204);

      expect(await offerRow(offerId)).toMatchObject({ status: 'REJECTED' });
      expect(await riderRow(decliner.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
      expect(await eventCount(orderId, 'OFFER_REJECTED')).toBe(1);
      const second = await eventually(() => world.prisma.offer.findFirst({ where: { orderId, status: 'PENDING' } }));
      expect(second.riderId).toBe(next.id);
      expect(await world.prisma.offer.count({ where: { orderId, riderId: decliner.id } })).toBe(1);
    });

    it('repeating it changes nothing more', async () => {
      const pickup = DispatchWorld.arena();
      // A second offer keeps `reserved` at 1 after the first is rejected, so a double release would show.
      const rider = await world.rider(DispatchWorld.north(pickup, 200), { capacity: 3 });
      const { offerId } = await offered(pickup);
      await offered(pickup);
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 2 });

      await reject(rider, offerId).expect(204);
      await reject(rider, offerId).expect(204);
      await reject(rider, offerId).expect(204);

      expect(await riderRow(rider.id)).toMatchObject({ reserved: 1 });
    });

    it('cannot undo an accept, and an accept cannot follow a reject', async () => {
      const pickup = DispatchWorld.arena();
      const rider = await world.rider(DispatchWorld.north(pickup, 200), { capacity: 3 });
      const accepted = await offered(pickup);
      const declined = await offered(pickup);
      await accept(rider, accepted.offerId).expect(200);
      await reject(rider, declined.offerId).expect(204);

      expect((await reject(rider, accepted.offerId).expect(409)).body.error.code).toBe('OFFER_NOT_PENDING');
      expect((await accept(rider, declined.offerId).expect(409)).body.error.code).toBe('OFFER_NOT_PENDING');
      expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
    });

    it('cannot find another rider’s offer, and refuses another rider’s path', async () => {
      const pickup = DispatchWorld.arena();
      const owner = await world.rider(DispatchWorld.north(pickup, 200));
      const stranger = await world.rider(DispatchWorld.north(pickup, 2_500));
      const { offerId } = await offered(pickup);

      await reject(stranger, offerId).expect(404);
      await reject(stranger, offerId, owner.id).expect(403);
      expect(await offerRow(offerId)).toMatchObject({ status: 'PENDING' });
    });

    it('lets exactly one of an accept and a reject sent together win', async () => {
      for (let round = 0; round < 10; round += 1) {
        const pickup = DispatchWorld.arena();
        const rider = await world.rider(DispatchWorld.north(pickup, 300));
        const { orderId, offerId } = await offered(pickup);

        const [taken, declined] = await Promise.all([accept(rider, offerId), reject(rider, offerId)]);

        const acceptWon = taken.status === 200;
        const rejectWon = declined.status === 204;
        expect(acceptWon).not.toBe(rejectWon);
        if (acceptWon) {
          expect(declined.status).toBe(409);
          expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
          expect((await orderRow(orderId)).riderId).toBe(rider.id);
        } else {
          expect(taken.status).toBe(409);
          expect(await riderRow(rider.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
          expect((await orderRow(orderId)).riderId).toBeNull();
        }
      }
    });
  });
});
