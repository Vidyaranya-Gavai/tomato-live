import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LocationStore } from '../src/location/location.store.js';

// Runs against the real Postgres and Redis in .env, which must have
// EVAL_ENDPOINTS_ENABLED=true. Everything it creates is removed afterwards.
describe('POST /api/orders (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  let customers: { id: string; token: string }[];
  let restaurants: { id: string; token: string }[];
  let riders: { id: string; token: string }[];
  const extraUserIds: string[] = [];

  const items = [
    { name: 'Paneer Tikka', quantity: 2, price: 250 },
    { name: 'Naan', quantity: 4, price: 30 },
  ];
  const newKey = () => randomUUID();
  const place = (token: string, key: string | undefined, body: object) => {
    const req = http.post('/api/orders').set('Authorization', `Bearer ${token}`);
    if (key !== undefined) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const orderCount = (customerId: string) => prisma.order.count({ where: { customerId } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());

    const actors = await http
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 2, customers: 3, near: { lat: 18.5204, lng: 73.8567 } })
      .expect(201);
    ({ customers, restaurants, riders } = actors.body);
  });

  afterAll(async () => {
    const owners = await prisma.restaurant.findMany({
      where: { id: { in: restaurants.map((r) => r.id) } },
      select: { ownerUserId: true },
    });
    const customerIds = [...customers.map((c) => c.id), ...extraUserIds];
    const allUsers = [...customerIds, ...riders.map((r) => r.id), ...owners.map((o) => o.ownerUserId)];

    await prisma.orderEvent.deleteMany({ where: { order: { customerId: { in: customerIds } } } });
    await prisma.order.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.idempotencyKey.deleteMany({ where: { customerId: { in: customerIds } } });
    await prisma.restaurant.deleteMany({ where: { id: { in: restaurants.map((r) => r.id) } } });
    await prisma.rider.deleteMany({ where: { id: { in: allUsers } } });
    await prisma.user.deleteMany({ where: { id: { in: allUsers } } });
    await app.get(LocationStore).remove(riders.map((r) => r.id));
    await app.close();
  });

  describe('placing an order', () => {
    it('creates the order as PLACED and unpaid, with a server-computed total', async () => {
      const [customer] = customers;
      const res = await place(customer!.token, newKey(), { restaurant_id: restaurants[0]!.id, items }).expect(201);

      expect(res.body).toMatchObject({
        status: 'PLACED',
        payment_status: 'PENDING',
        total: 620,
        restaurant_id: restaurants[0]!.id,
        customer_id: customer!.id,
        rider_id: null,
        items,
      });
      expect(res.body.id).toEqual(expect.any(String));
      expect(res.headers['idempotent-replayed']).toBeUndefined();
    });

    it('takes pickup from the restaurant and drop-off from the customer’s saved location', async () => {
      const res = await place(customers[0]!.token, newKey(), { restaurant_id: restaurants[0]!.id, items }).expect(201);
      const restaurant = await prisma.restaurant.findUniqueOrThrow({ where: { id: restaurants[0]!.id } });
      const customer = await prisma.user.findUniqueOrThrow({ where: { id: customers[0]!.id } });

      expect(res.body.pickup).toEqual({ lat: restaurant.lat, lng: restaurant.lng });
      expect(res.body.dropoff).toEqual({ lat: customer.defaultLat, lng: customer.defaultLng });
    });

    it('uses an explicit drop-off when one is given', async () => {
      const dropoff = { lat: 18.55, lng: 73.9 };
      const res = await place(customers[0]!.token, newKey(), { restaurant_id: restaurants[0]!.id, items, dropoff }).expect(201);
      expect(res.body.dropoff).toEqual(dropoff);
    });

    it('records the order and its first timeline event in the database', async () => {
      const res = await place(customers[1]!.token, newKey(), { restaurant_id: restaurants[1]!.id, items }).expect(201);
      const row = await prisma.order.findUniqueOrThrow({ where: { id: res.body.id }, include: { events: true } });

      expect(row.status).toBe('PLACED');
      expect(Number(row.total)).toBe(620);
      expect(row.events).toHaveLength(1);
      expect(row.events[0]).toMatchObject({ type: 'ORDER_PLACED', toStatus: 'PLACED', actorId: customers[1]!.id });
    });

    it('ignores a client-supplied total when the items are priced', async () => {
      const res = await place(customers[0]!.token, newKey(), { restaurant_id: restaurants[0]!.id, items, total: 1 }).expect(201);
      expect(res.body.total).toBe(620);
    });

    it('uses the supplied total when items carry no prices, and accepts qty for quantity', async () => {
      const bare = await place(customers[0]!.token, newKey(), { restaurant_id: restaurants[0]!.id, total: 349.5 }).expect(201);
      expect(bare.body.total).toBe(349.5);

      const qty = await place(customers[0]!.token, newKey(), {
        restaurant_id: restaurants[0]!.id,
        items: [{ name: 'Dosa', qty: 3, price: 80 }],
      }).expect(201);
      expect(qty.body.total).toBe(240);
      expect(qty.body.items[0].quantity).toBe(3);
    });

    it('never lets the body set fields the server owns', async () => {
      const res = await place(customers[0]!.token, newKey(), {
        restaurant_id: restaurants[0]!.id,
        items,
        status: 'DELIVERED',
        payment_status: 'PAID',
        rider_id: riders[0]!.id,
        customer_id: customers[2]!.id,
        id: randomUUID(),
      }).expect(201);

      expect(res.body).toMatchObject({
        status: 'PLACED',
        payment_status: 'PENDING',
        rider_id: null,
        customer_id: customers[0]!.id,
      });
    });

    it('computes totals without floating-point drift', async () => {
      const res = await place(customers[0]!.token, newKey(), {
        restaurant_id: restaurants[0]!.id,
        items: [{ name: 'Thali', quantity: 3, price: 19.99 }],
      }).expect(201);
      expect(res.body.total).toBe(59.97);
    });
  });

  describe('idempotency', () => {
    it('replays the same order for the same key and body, without creating another', async () => {
      const [customer] = customers;
      const key = newKey();
      const body = { restaurant_id: restaurants[0]!.id, items };
      const before = await orderCount(customer!.id);

      const first = await place(customer!.token, key, body).expect(201);
      const second = await place(customer!.token, key, body).expect(201);
      const third = await place(customer!.token, key, body).expect(201);

      expect(second.body).toEqual(first.body);
      expect(third.body.id).toBe(first.body.id);
      expect(first.headers['idempotent-replayed']).toBeUndefined();
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(await orderCount(customer!.id)).toBe(before + 1);
    });

    it('treats a reordered body as the same request', async () => {
      const key = newKey();
      const first = await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
      const reordered = {
        items: items.map((i) => ({ price: i.price, quantity: i.quantity, name: i.name })),
        restaurant_id: restaurants[0]!.id,
      };
      const replay = await place(customers[0]!.token, key, reordered).expect(201);
      expect(replay.body.id).toBe(first.body.id);
    });

    it('ignores unknown fields when comparing bodies', async () => {
      const key = newKey();
      const first = await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
      const replay = await place(customers[0]!.token, key, {
        restaurant_id: restaurants[0]!.id,
        items,
        note: 'a field we do not use',
      }).expect(201);
      expect(replay.body.id).toBe(first.body.id);
    });

    it('answers 422 when the same key is reused with a different body, and creates nothing', async () => {
      const key = newKey();
      const before = await orderCount(customers[0]!.id);
      await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);

      const res = await place(customers[0]!.token, key, {
        restaurant_id: restaurants[0]!.id,
        items: [{ name: 'Different', quantity: 1, price: 10 }],
      }).expect(422);

      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await orderCount(customers[0]!.id)).toBe(before + 1);
    });

    it('also treats a different restaurant as a different request', async () => {
      const key = newKey();
      await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
      await place(customers[0]!.token, key, { restaurant_id: restaurants[1]!.id, items }).expect(422);
    });

    it('keeps keys private to each customer', async () => {
      const key = newKey();
      const body = { restaurant_id: restaurants[0]!.id, items };
      const a = await place(customers[0]!.token, key, body).expect(201);
      const b = await place(customers[1]!.token, key, body).expect(201);
      expect(b.body.id).not.toBe(a.body.id);
      expect(b.body.customer_id).toBe(customers[1]!.id);
    });

    it('lets exactly one of many simultaneous identical requests create the order', async () => {
      const [customer] = customers;
      const key = newKey();
      const body = { restaurant_id: restaurants[0]!.id, items };
      const before = await orderCount(customer!.id);

      const results = await Promise.all(Array.from({ length: 15 }, () => place(customer!.token, key, body)));

      expect(results.map((r) => r.status)).toEqual(Array.from({ length: 15 }, () => 201));
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      expect(results.filter((r) => r.headers['idempotent-replayed'] !== 'true')).toHaveLength(1);
      expect(await orderCount(customer!.id)).toBe(before + 1);
    });

    it('under a simultaneous race with different bodies, one wins and the rest get 422', async () => {
      const [customer] = customers;
      const key = newKey();
      const before = await orderCount(customer!.id);

      const results = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((price) =>
          place(customer!.token, key, { restaurant_id: restaurants[0]!.id, items: [{ name: 'X', quantity: 1, price }] }),
        ),
      );

      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 422)).toHaveLength(5);
      expect(await orderCount(customer!.id)).toBe(before + 1);
    });

    it('handles many different orders in parallel without interference', async () => {
      const [customer] = customers;
      const before = await orderCount(customer!.id);
      const results = await Promise.all(
        Array.from({ length: 20 }, () => place(customer!.token, newKey(), { restaurant_id: restaurants[0]!.id, items })),
      );
      expect(results.every((r) => r.status === 201)).toBe(true);
      expect(new Set(results.map((r) => r.body.id)).size).toBe(20);
      expect(await orderCount(customer!.id)).toBe(before + 20);
    });

    it('does not use up the key when the first attempt fails, so a corrected retry works', async () => {
      const [customer] = customers;
      const key = newKey();
      const missing = randomUUID();

      const failed = await place(customer!.token, key, { restaurant_id: missing, items }).expect(404);
      expect(failed.body.error.code).toBe('NOT_FOUND');
      expect(await prisma.idempotencyKey.count({ where: { customerId: customer!.id, key } })).toBe(0);

      const retried = await place(customer!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
      expect(retried.headers['idempotent-replayed']).toBeUndefined();
    });

    it('stores the request fingerprint and the response with the key', async () => {
      const key = newKey();
      const res = await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
      const row = await prisma.idempotencyKey.findUniqueOrThrow({
        where: { customerId_key: { customerId: customers[0]!.id, key } },
      });
      expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.orderId).toBe(res.body.id);
      expect(row.responseCode).toBe(201);
      expect(row.response).toEqual(res.body);
    });
  });

  describe('request validation', () => {
    it('requires the Idempotency-Key header', async () => {
      const before = await orderCount(customers[0]!.id);
      const res = await place(customers[0]!.token, undefined, { restaurant_id: restaurants[0]!.id, items }).expect(400);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      expect(await orderCount(customers[0]!.id)).toBe(before);
    });

    it('rejects a malformed Idempotency-Key', async () => {
      const res = await place(customers[0]!.token, 'has spaces', { restaurant_id: restaurants[0]!.id, items }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.errors[0].field).toBe('Idempotency-Key');
    });

    it.each([
      ['no restaurant_id', { items }],
      ['a restaurant_id that is not a uuid', { restaurant_id: 'pizza-place', items }],
      ['a negative price', { items: [{ name: 'x', price: -5 }] }],
      ['a zero quantity', { items: [{ name: 'x', price: 5, quantity: 0 }] }],
      ['a fractional quantity', { items: [{ name: 'x', price: 5, quantity: 1.5 }] }],
      ['a text price', { items: [{ name: 'x', price: 'free' }] }],
      ['items that are not a list', { items: 'two pizzas' }],
      ['an impossible drop-off latitude', { dropoff: { lat: 200, lng: 10 } }],
    ])('rejects %s', async (_label, extra) => {
      const body = { restaurant_id: restaurants[0]!.id, ...extra };
      if (_label === 'no restaurant_id') delete (body as { restaurant_id?: string }).restaurant_id;
      const before = await orderCount(customers[0]!.id);
      const res = await place(customers[0]!.token, newKey(), body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(await orderCount(customers[0]!.id)).toBe(before);
    });

    it('answers 404 for a restaurant that does not exist', async () => {
      const res = await place(customers[0]!.token, newKey(), { restaurant_id: randomUUID(), items }).expect(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Restaurant not found' });
    });

    it('asks for a drop-off when the customer has no saved location', async () => {
      const email = `e2e-orders-${randomUUID()}@example.test`;
      const registered = await http
        .post('/api/auth/register')
        .send({ role: 'CUSTOMER', name: 'No Address', email, password: 'a-good-password' })
        .expect(201);
      extraUserIds.push(registered.body.user.id);
      const token = registered.body.access_token;

      const res = await place(token, newKey(), { restaurant_id: restaurants[0]!.id, items }).expect(400);
      expect(res.body.error.details.errors[0].field).toBe('dropoff');

      await place(token, newKey(), { restaurant_id: restaurants[0]!.id, items, dropoff: { lat: 18.5, lng: 73.8 } }).expect(201);
    });

    it('does not burn the key on a validation error either', async () => {
      const key = newKey();
      await place(customers[0]!.token, key, { items }).expect(400);
      await place(customers[0]!.token, key, { restaurant_id: restaurants[0]!.id, items }).expect(201);
    });
  });

  describe('who may place orders', () => {
    const body = () => ({ restaurant_id: restaurants[0]!.id, items });

    it('requires a token', async () => {
      const res = await http.post('/api/orders').set('Idempotency-Key', newKey()).send(body()).expect(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('is for customers only', async () => {
      for (const actor of [riders[0]!, restaurants[0]!]) {
        const res = await place(actor.token, newKey(), body()).expect(403);
        expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', details: { required_roles: ['CUSTOMER'] } });
      }
    });
  });

  it('documents the endpoint and its required header in the OpenAPI document', async () => {
    const res = await http.get('/docs-json').expect(200);
    const post = res.body.paths['/api/orders'].post;
    expect(post.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true })]),
    );
    expect(post.security).toEqual([{ bearer: [] }]);
  });
});
