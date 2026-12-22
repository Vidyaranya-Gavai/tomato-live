import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { TokenService } from '../src/auth/token.service.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LocationStore } from '../src/location/location.store.js';
import { OrderStatus } from '../src/generated/prisma/enums.js';
import { TRANSITION_RULES } from '../src/orders/order-state-machine.js';

// Runs against the real Postgres and Redis in .env, which must have
// EVAL_ENDPOINTS_ENABLED=true. Everything it creates is removed afterwards.
describe('order lifecycle (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  type Actor = { id: string; token: string };
  let customers: Actor[];
  let restaurants: Actor[];
  let riders: Actor[];
  let admin: Actor;
  const restaurantIds: string[] = [];

  const ALL = Object.values(OrderStatus);
  const items = [{ name: 'Paneer Tikka', quantity: 2, price: 250 }];

  const get = (token: string | undefined, id: string) => {
    const req = http.get(`/api/orders/${id}`);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };
  const move = (token: string, id: string, status: string, reason?: string) =>
    http.post(`/api/orders/${id}/status`).set('Authorization', `Bearer ${token}`).send({ status, reason });

  // Places a real order through the API, then puts it in the state the test needs.
  async function makeOrder(
    state: { status?: OrderStatus; paid?: boolean; rider?: Actor | null; customer?: Actor; restaurant?: number } = {},
  ) {
    const customer = state.customer ?? customers[0]!;
    const res = await http
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ restaurant_id: restaurantIds[state.restaurant ?? 0], items })
      .expect(201);
    const id: string = res.body.id;

    const rider = state.rider === undefined ? null : state.rider;
    await prisma.order.update({
      where: { id },
      data: {
        status: state.status ?? 'PLACED',
        paymentStatus: state.paid === false ? 'PENDING' : 'PAID',
        riderId: rider?.id ?? null,
      },
    });
    return id;
  }

  const riderRow = (id: string) => prisma.rider.findUniqueOrThrow({ where: { id } });
  const statusOf = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
  const eventsOf = (id: string) => prisma.orderEvent.findMany({ where: { orderId: id, type: 'STATUS_CHANGED' }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());

    const actors = await http
      .post('/api/eval/actors')
      .send({ riders: 2, restaurants: 2, customers: 2, near: { lat: 18.5204, lng: 73.8567 } })
      .expect(201);
    ({ customers, restaurants, riders } = actors.body);
    restaurantIds.push(...restaurants.map((r) => r.id));

    // An admin of our own, so the test does not depend on the seeded one.
    const adminRow = await prisma.user.create({
      data: { role: 'ADMIN', name: 'E2E Admin', email: `e2e-status-${randomUUID()}@example.test`, passwordHash: '!' },
    });
    const { accessToken } = await app.get(TokenService, { strict: false }).issue({ id: adminRow.id, role: 'ADMIN' });
    admin = { id: adminRow.id, token: accessToken };
  });

  afterAll(async () => {
    const owners = await prisma.restaurant.findMany({ where: { id: { in: restaurantIds } }, select: { ownerUserId: true } });
    const customerIds = customers.map((c) => c.id);
    const allUsers = [...customerIds, ...riders.map((r) => r.id), ...owners.map((o) => o.ownerUserId), admin.id];

    await prisma.offer.deleteMany({ where: { order: { customerId: { in: customerIds } } } });
    await prisma.orderEvent.deleteMany({ where: { order: { customerId: { in: customerIds } } } });
    await prisma.order.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.idempotencyKey.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.restaurant.deleteMany({ where: { id: { in: restaurantIds } } });
    await prisma.rider.deleteMany({ where: { id: { in: allUsers } } });
    await prisma.user.deleteMany({ where: { id: { in: allUsers } } });
    await app.get(LocationStore).remove(riders.map((r) => r.id));
    await app.close();
  });

  describe('GET /api/orders/:id', () => {
    it('shows the order to its customer, its restaurant, its assigned rider and an admin', async () => {
      const id = await makeOrder({ rider: riders[0] });
      for (const actor of [customers[0]!, restaurants[0]!, riders[0]!, admin]) {
        const res = await get(actor.token, id).expect(200);
        expect(res.body).toMatchObject({ id, status: 'PLACED', total: 500 });
      }
    });

    it('answers 404, not 403, to everyone else, so ids cannot be probed', async () => {
      const id = await makeOrder({ rider: riders[0] });
      const strangers = [customers[1]!, restaurants[1]!, riders[1]!];
      for (const actor of strangers) {
        const res = await get(actor.token, id).expect(404);
        expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Order not found' });
      }
    });

    it('does not show an order to a rider until one is assigned to them', async () => {
      const id = await makeOrder();
      await get(riders[0]!.token, id).expect(404);
    });

    it('answers 404 for an id that does not exist and for one that is not a UUID', async () => {
      const unknown = await get(customers[0]!.token, randomUUID()).expect(404);
      const malformed = await get(customers[0]!.token, 'not-a-uuid').expect(404);
      expect(malformed.body.error).toEqual({ ...unknown.body.error, request_id: expect.any(String) });
    });

    it('requires a token', async () => {
      const id = await makeOrder();
      await get(undefined, id).expect(401);
    });
  });

  describe('the happy path', () => {
    it('takes an order from PLACED to DELIVERED, recording each step', async () => {
      const id = await makeOrder();
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 1 } });

      const accepted = await move(restaurants[0]!.token, id, 'ACCEPTED').expect(200);
      expect(accepted.body).toMatchObject({ id, status: 'ACCEPTED' });
      expect(accepted.body.accepted_at).toEqual(expect.any(String));

      const ready = await move(restaurants[0]!.token, id, 'READY').expect(200);
      expect(ready.body.ready_at).toEqual(expect.any(String));

      // Dispatch assigns the rider; for now the test does it directly.
      await prisma.order.update({ where: { id }, data: { riderId: riders[0]!.id } });

      const pickedUp = await move(riders[0]!.token, id, 'PICKED_UP').expect(200);
      expect(pickedUp.body.picked_up_at).toEqual(expect.any(String));

      const delivered = await move(riders[0]!.token, id, 'DELIVERED').expect(200);
      expect(delivered.body).toMatchObject({ status: 'DELIVERED', rider_id: riders[0]!.id });
      expect(delivered.body.delivered_at).toEqual(expect.any(String));

      const events = await eventsOf(id);
      expect(events.map((e) => [e.fromStatus, e.toStatus])).toEqual([
        ['PLACED', 'ACCEPTED'],
        ['ACCEPTED', 'READY'],
        ['READY', 'PICKED_UP'],
        ['PICKED_UP', 'DELIVERED'],
      ]);
      // The actor recorded is the user who acted: the restaurant's owner, then the rider.
      const owner = await prisma.restaurant.findUniqueOrThrow({ where: { id: restaurantIds[0]! } });
      expect(events.map((e) => e.actorId)).toEqual([owner.ownerUserId, owner.ownerUserId, riders[0]!.id, riders[0]!.id]);
      expect(events[2]!.payload).toMatchObject({ acted_as: ['rider'] });
    });

    it('frees the rider’s capacity when the order is delivered', async () => {
      const id = await makeOrder({ status: 'PICKED_UP', rider: riders[0] });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 2, reserved: 0 } });
      await move(riders[0]!.token, id, 'DELIVERED').expect(200);
      expect((await riderRow(riders[0]!.id)).activeLoad).toBe(1);
    });

    it('accepts the status in any letter case', async () => {
      const id = await makeOrder();
      const res = await move(restaurants[0]!.token, id, ' accepted ').expect(200);
      expect(res.body.status).toBe('ACCEPTED');
    });

    it('lets an admin make any legal move', async () => {
      const id = await makeOrder();
      await move(admin.token, id, 'ACCEPTED').expect(200);
      await move(admin.token, id, 'READY').expect(200);
    });
  });

  describe('every possible move (admin, so only the state machine decides)', () => {
    const legal = new Set(TRANSITION_RULES.map((r) => `${r.from}>${r.to}`));
    const pairs = ALL.flatMap((from) => ALL.map((to) => [from, to] as const));

    it.each(pairs)('%s -> %s', async (from, to) => {
      const id = await makeOrder({ status: from, rider: riders[0] });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 1, reserved: 0 } });

      const res = await move(admin.token, id, to);

      if (legal.has(`${from}>${to}`)) {
        expect(res.status).toBe(200);
        expect(res.body.status).toBe(to);
        expect(await statusOf(id)).toBe(to);
      } else {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('INVALID_TRANSITION');
        expect(res.body.error.details).toMatchObject({ from, to });
        expect(await statusOf(id)).toBe(from);
        expect(await eventsOf(id)).toHaveLength(0);
      }
    });
  });

  describe('invalid transitions', () => {
    it('tells the caller what is allowed from the current state', async () => {
      const id = await makeOrder();
      const res = await move(restaurants[0]!.token, id, 'READY').expect(409);
      expect(res.body.error).toMatchObject({
        code: 'INVALID_TRANSITION',
        message: 'Cannot move order from PLACED to READY',
        details: { from: 'PLACED', to: 'READY', allowed: ['ACCEPTED', 'CANCELLED'] },
      });
    });

    it('refuses to repeat a move that already happened', async () => {
      const id = await makeOrder();
      await move(restaurants[0]!.token, id, 'ACCEPTED').expect(200);
      const again = await move(restaurants[0]!.token, id, 'ACCEPTED').expect(409);
      expect(again.body.error.code).toBe('INVALID_TRANSITION');
      expect(await eventsOf(id)).toHaveLength(1);
    });

    it('treats DELIVERED and CANCELLED as final, even for an admin', async () => {
      const delivered = await makeOrder({ status: 'DELIVERED', rider: riders[0] });
      const cancelled = await makeOrder({ status: 'CANCELLED' });
      for (const id of [delivered, cancelled]) {
        for (const to of ALL) await move(admin.token, id, to).expect(409);
      }
    });
  });

  describe('who may make each move', () => {
    it('forbids the customer from accepting, and says who may', async () => {
      const id = await makeOrder();
      const res = await move(customers[0]!.token, id, 'ACCEPTED').expect(403);
      expect(res.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { from: 'PLACED', to: 'ACCEPTED', allowed_actors: ['restaurant', 'admin'] },
      });
      expect(await statusOf(id)).toBe('PLACED');
    });

    it('forbids the restaurant from picking up and the rider from accepting', async () => {
      const ready = await makeOrder({ status: 'READY', rider: riders[0] });
      await move(restaurants[0]!.token, ready, 'PICKED_UP').expect(403);
      const placed = await makeOrder({ rider: riders[0] });
      await move(riders[0]!.token, placed, 'ACCEPTED').expect(403);
    });

    it('treats a restaurant that does not own the order as a stranger (404)', async () => {
      const id = await makeOrder();
      await move(restaurants[1]!.token, id, 'ACCEPTED').expect(404);
      expect(await statusOf(id)).toBe('PLACED');
    });

    it('treats a rider who is not the order’s rider as a stranger (404)', async () => {
      const id = await makeOrder({ status: 'READY', rider: riders[0] });
      await move(riders[1]!.token, id, 'PICKED_UP').expect(404);
    });

    it('treats another customer as a stranger (404)', async () => {
      const id = await makeOrder();
      await move(customers[1]!.token, id, 'CANCELLED').expect(404);
      expect(await statusOf(id)).toBe('PLACED');
    });

    it('requires a token', async () => {
      const id = await makeOrder();
      await http.post(`/api/orders/${id}/status`).send({ status: 'ACCEPTED' }).expect(401);
    });

    it('answers 401, and changes nothing, for a valid token whose account has been deleted', async () => {
      const gone = await prisma.user.create({
        data: { role: 'ADMIN', name: 'Gone', email: `e2e-status-${randomUUID()}@example.test`, passwordHash: '!' },
      });
      const { accessToken } = await app.get(TokenService, { strict: false }).issue({ id: gone.id, role: 'ADMIN' });
      await prisma.user.delete({ where: { id: gone.id } });

      const id = await makeOrder();
      const res = await move(accessToken, id, 'ACCEPTED').expect(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
      expect(await statusOf(id)).toBe('PLACED');
      expect(await eventsOf(id)).toHaveLength(0);
    });
  });

  describe('cancellation rules', () => {
    it('lets the customer cancel while PLACED, and stores the reason', async () => {
      const id = await makeOrder();
      const res = await move(customers[0]!.token, id, 'CANCELLED', 'Changed my mind').expect(200);
      expect(res.body).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Changed my mind' });
      expect(res.body.cancelled_at).toEqual(expect.any(String));
      const [event] = await eventsOf(id);
      expect(event!.payload).toMatchObject({ reason: 'Changed my mind', acted_as: ['customer'] });
    });

    it('stops the customer once the restaurant has accepted', async () => {
      const id = await makeOrder({ status: 'ACCEPTED' });
      await move(customers[0]!.token, id, 'CANCELLED').expect(403);
      expect(await statusOf(id)).toBe('ACCEPTED');
    });

    it('lets the restaurant cancel until READY, but not after', async () => {
      const placed = await makeOrder();
      const accepted = await makeOrder({ status: 'ACCEPTED' });
      const ready = await makeOrder({ status: 'READY' });
      await move(restaurants[0]!.token, placed, 'CANCELLED').expect(200);
      await move(restaurants[0]!.token, accepted, 'CANCELLED').expect(200);
      await move(restaurants[0]!.token, ready, 'CANCELLED').expect(403);
    });

    it('lets only an admin cancel a READY order', async () => {
      const id = await makeOrder({ status: 'READY' });
      await move(customers[0]!.token, id, 'CANCELLED').expect(403);
      await move(admin.token, id, 'CANCELLED', 'Kitchen closed').expect(200);
    });

    it('lets nobody cancel once the order is picked up', async () => {
      const id = await makeOrder({ status: 'PICKED_UP', rider: riders[0] });
      for (const actor of [customers[0]!, restaurants[0]!, riders[0]!, admin]) {
        await move(actor.token, id, 'CANCELLED').expect(409);
      }
    });
  });

  describe('the order must be ready for the move', () => {
    it('will not accept an unpaid order, and leaves it untouched', async () => {
      const id = await makeOrder({ paid: false });
      const res = await move(restaurants[0]!.token, id, 'ACCEPTED').expect(409);
      expect(res.body.error).toMatchObject({ code: 'PAYMENT_REQUIRED' });
      expect(await statusOf(id)).toBe('PLACED');
      expect(await eventsOf(id)).toHaveLength(0);
    });

    it('accepts the same order once it is paid', async () => {
      const id = await makeOrder({ paid: false });
      await move(restaurants[0]!.token, id, 'ACCEPTED').expect(409);
      await prisma.order.update({ where: { id }, data: { paymentStatus: 'PAID' } });
      await move(restaurants[0]!.token, id, 'ACCEPTED').expect(200);
    });

    it('will not pick up an order that has no rider, even for an admin', async () => {
      const id = await makeOrder({ status: 'READY' });
      const res = await move(admin.token, id, 'PICKED_UP').expect(409);
      expect(res.body.error.code).toBe('RIDER_NOT_ASSIGNED');
      expect(await statusOf(id)).toBe('READY');
    });
  });

  describe('request validation', () => {
    it.each([
      ['an unknown status', { status: 'TELEPORTED' }],
      ['a missing status', {}],
      ['a numeric status', { status: 3 }],
      ['an over-long reason', { status: 'CANCELLED', reason: 'x'.repeat(501) }],
    ])('rejects %s', async (_label, body) => {
      const id = await makeOrder();
      const res = await http.post(`/api/orders/${id}/status`).set('Authorization', `Bearer ${restaurants[0]!.token}`).send(body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(await statusOf(id)).toBe('PLACED');
    });

    it('answers 404 for an order id that is not a UUID', async () => {
      await move(admin.token, 'nope', 'ACCEPTED').expect(404);
    });
  });

  describe('concurrency', () => {
    it('lets exactly one of many simultaneous identical moves through', async () => {
      // Several rounds: a single burst can be serialized by timing and hide a race.
      for (let round = 0; round < 5; round++) {
        const id = await makeOrder();
        const results = await Promise.all(Array.from({ length: 10 }, () => move(restaurants[0]!.token, id, 'ACCEPTED')));

        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
        const losers = results.filter((r) => r.status === 409);
        expect(losers).toHaveLength(9);
        for (const loser of losers) expect(loser.body.error.code).toBe('INVALID_TRANSITION');
        expect(await eventsOf(id)).toHaveLength(1);
      }
    });

    it('gives a clear winner when accept and cancel race', async () => {
      for (let round = 0; round < 6; round++) {
        const id = await makeOrder();
        const [accept, cancel] = await Promise.all([
          move(restaurants[0]!.token, id, 'ACCEPTED'),
          move(customers[0]!.token, id, 'CANCELLED'),
        ]);

        const winners = [accept, cancel].filter((r) => r.status === 200);
        expect(winners).toHaveLength(1);
        expect([accept.status, cancel.status].sort()).toEqual([200, 409]);
        const final = await statusOf(id);
        expect(final).toBe(accept.status === 200 ? 'ACCEPTED' : 'CANCELLED');
        expect(await eventsOf(id)).toHaveLength(1);
      }
    });

    it('frees a rider’s capacity only once when two deliveries race', async () => {
      const id = await makeOrder({ status: 'PICKED_UP', rider: riders[0] });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 1, reserved: 0 } });

      const results = await Promise.all([move(riders[0]!.token, id, 'DELIVERED'), move(riders[0]!.token, id, 'DELIVERED')]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await riderRow(riders[0]!.id)).activeLoad).toBe(0);
    });

    it('handles many different orders moving at once', async () => {
      const ids = await Promise.all(Array.from({ length: 12 }, () => makeOrder()));
      const results = await Promise.all(ids.map((id) => move(restaurants[0]!.token, id, 'ACCEPTED')));
      expect(results.every((r) => r.status === 200)).toBe(true);
      for (const id of ids) expect(await statusOf(id)).toBe('ACCEPTED');
    });
  });

  describe('cancelling an order that dispatch had touched', () => {
    const offerFor = (orderId: string, riderId: string, status: 'PENDING' | 'ACCEPTED') =>
      prisma.offer.create({ data: { orderId, riderId, status, expiresAt: new Date(Date.now() + 30_000) } });

    it('cancels a pending offer and gives the rider’s reserved slot back', async () => {
      const id = await makeOrder({ status: 'READY' });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 0, reserved: 1 } });
      const offer = await offerFor(id, riders[0]!.id, 'PENDING');

      await move(admin.token, id, 'CANCELLED').expect(200);

      const after = await prisma.offer.findUniqueOrThrow({ where: { id: offer.id } });
      expect(after.status).toBe('CANCELLED');
      expect(after.respondedAt).toBeInstanceOf(Date);
      expect(await riderRow(riders[0]!.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    it('cancels an accepted offer and gives back the rider’s place in their load', async () => {
      const id = await makeOrder({ status: 'READY', rider: riders[0] });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 1, reserved: 0 } });
      const offer = await offerFor(id, riders[0]!.id, 'ACCEPTED');

      await move(admin.token, id, 'CANCELLED').expect(200);

      expect((await prisma.offer.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe('CANCELLED');
      expect(await riderRow(riders[0]!.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    it('leaves other orders’ holds on the same rider alone', async () => {
      const id = await makeOrder({ status: 'READY' });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 1, reserved: 1 } });
      await offerFor(id, riders[0]!.id, 'PENDING');

      await move(admin.token, id, 'CANCELLED').expect(200);

      // Only this order's pending slot is released; the other order's load stays.
      expect(await riderRow(riders[0]!.id)).toMatchObject({ reserved: 0, activeLoad: 1 });
    });

    it('never drives a counter below zero', async () => {
      const id = await makeOrder({ status: 'READY' });
      await prisma.rider.update({ where: { id: riders[0]!.id }, data: { activeLoad: 0, reserved: 0 } });
      await offerFor(id, riders[0]!.id, 'PENDING');

      await move(admin.token, id, 'CANCELLED').expect(200);
      expect(await riderRow(riders[0]!.id)).toMatchObject({ reserved: 0, activeLoad: 0 });
    });

    it('cancels fine when there is no offer at all', async () => {
      const id = await makeOrder({ status: 'READY' });
      await move(admin.token, id, 'CANCELLED').expect(200);
    });
  });

  it('documents both endpoints in the OpenAPI document', async () => {
    const res = await http.get('/docs-json').expect(200);
    expect(res.body.paths['/api/orders/{id}'].get).toBeDefined();
    expect(res.body.paths['/api/orders/{id}/status'].post).toBeDefined();
  });
});
