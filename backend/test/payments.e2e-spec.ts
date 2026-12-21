import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { signWebhook } from '../src/payments/webhook-signature.js';

// Runs against the real Postgres and Redis in .env, which must have
// EVAL_ENDPOINTS_ENABLED=true. Plays the part of the payment provider: it signs
// requests with the shared secret and sends the exact bytes it signed.
describe('payment webhook (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;
  let secret: string;

  let customer: { id: string; token: string };
  let restaurant: { id: string; token: string };
  const eventIds: string[] = [];

  const items = [{ name: 'Paneer Tikka', quantity: 2, price: 250 }]; // total 500

  const now = () => Math.floor(Date.now() / 1000);

  // The body the provider would send, as the exact string it signs.
  function eventBody(orderId: string, amount: number | string, opts: { id?: string; type?: string } = {}) {
    const id = opts.id ?? `evt_${randomUUID()}`;
    eventIds.push(id);
    return JSON.stringify({ id, type: opts.type ?? 'payment.succeeded', data: { order_id: orderId, amount } });
  }

  function post(rawBody: string, header?: string) {
    const req = http.post('/api/payments/webhook').set('Content-Type', 'application/json');
    if (header !== undefined) req.set('X-Signature', header);
    return req.send(rawBody);
  }

  // Signed correctly, by default with the right secret and the current time.
  const sendSigned = (rawBody: string, opts: { secret?: string; timestamp?: number } = {}) =>
    post(rawBody, signWebhook(opts.secret ?? secret, rawBody, opts.timestamp ?? now()));

  async function makeOrder(total?: { items?: object[] }) {
    const res = await http
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ restaurant_id: restaurant.id, items: total?.items ?? items })
      .expect(201);
    return res.body.id as string;
  }

  const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
  const paymentEvents = (orderId: string) => prisma.orderEvent.count({ where: { orderId, type: 'PAYMENT_RECEIVED' } });
  const accept = (orderId: string) =>
    http.post(`/api/orders/${orderId}/status`).set('Authorization', `Bearer ${restaurant.token}`).send({ status: 'ACCEPTED' });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // rawBody keeps the exact bytes the signature is computed over, as main.ts does.
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());
    secret = app.get(ConfigService).getOrThrow<string>('PAYMENT_WEBHOOK_SECRET');

    const actors = await http
      .post('/api/eval/actors')
      .send({ restaurants: 1, customers: 1, near: { lat: 18.5204, lng: 73.8567 } })
      .expect(201);
    customer = actors.body.customers[0];
    restaurant = actors.body.restaurants[0];
  });

  afterAll(async () => {
    const owner = await prisma.restaurant.findUnique({ where: { id: restaurant.id }, select: { ownerUserId: true } });
    const users = [customer.id, ...(owner ? [owner.ownerUserId] : [])];
    await prisma.paymentEvent.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.orderEvent.deleteMany({ where: { order: { customerId: customer.id } } });
    await prisma.order.deleteMany({ where: { customerId: customer.id } });
    await prisma.idempotencyKey.deleteMany({ where: { customerId: customer.id } });
    await prisma.restaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await app.close();
  });

  describe('a valid payment', () => {
    it('marks the order PAID, records it, and lets the restaurant accept', async () => {
      const id = await makeOrder();
      expect((await accept(id)).status).toBe(409); // not paid yet

      const res = await sendSigned(eventBody(id, 500)).expect(200);
      expect(res.body).toEqual({ status: 'processed' });

      expect((await orderRow(id)).paymentStatus).toBe('PAID');
      expect(await paymentEvents(id)).toBe(1);
      const event = await prisma.orderEvent.findFirstOrThrow({ where: { orderId: id, type: 'PAYMENT_RECEIVED' } });
      expect(event.payload).toMatchObject({ amount: '500.00', order_status: 'PLACED' });

      const accepted = await accept(id).expect(200);
      expect(accepted.body).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
    });

    it('does not change the order’s status by itself, only whether it is paid', async () => {
      const id = await makeOrder();
      await sendSigned(eventBody(id, 500)).expect(200);
      expect((await orderRow(id)).status).toBe('PLACED');
    });

    it('is shown to the customer as payment_status PAID', async () => {
      const id = await makeOrder();
      await sendSigned(eventBody(id, 500)).expect(200);
      const res = await http.get(`/api/orders/${id}`).set('Authorization', `Bearer ${customer.token}`).expect(200);
      expect(res.body.payment_status).toBe('PAID');
    });

    it('needs no bearer token: the signature is the credential', async () => {
      const id = await makeOrder();
      await sendSigned(eventBody(id, 500)).expect(200);
    });

    it('accepts the amount as a number or as a numeric string', async () => {
      const a = await makeOrder({ items: [{ name: 'x', quantity: 1, price: 349.5 }] });
      const b = await makeOrder({ items: [{ name: 'x', quantity: 1, price: 349.5 }] });
      await sendSigned(eventBody(a, 349.5)).expect(200, { status: 'processed' });
      await sendSigned(eventBody(b, '349.50')).expect(200, { status: 'processed' });
    });

    it('verifies the exact bytes sent, whatever their formatting', async () => {
      const id = await makeOrder();
      const eventId = `evt_${randomUUID()}`;
      eventIds.push(eventId);
      // Unusual spacing and key order: only a check over the raw bytes survives this.
      const raw = `{\n  "data": { "amount": 500,\n "order_id": "${id}" },\n\n  "type": "payment.succeeded",   "id": "${eventId}"\n}\n`;
      await sendSigned(raw).expect(200, { status: 'processed' });
    });
  });

  describe('forged requests', () => {
    it('rejects a signature made with the wrong secret, and changes nothing', async () => {
      const id = await makeOrder();
      const body = eventBody(id, 500);
      const res = await sendSigned(body, { secret: 'a-guessed-secret' }).expect(401);

      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
      expect(await prisma.paymentEvent.count({ where: { orderId: id } })).toBe(0);
    });

    it('rejects a request with no signature header', async () => {
      const id = await makeOrder();
      const res = await post(eventBody(id, 500)).expect(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
    });

    it.each([
      ['garbage', 'not-a-signature'],
      ['a signature with no timestamp', `v1=${'a'.repeat(64)}`],
      ['a timestamp with no signature', `t=${Math.floor(Date.now() / 1000)}`],
      ['an all-zero signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`],
    ])('rejects %s', async (_label, header) => {
      const id = await makeOrder();
      const res = await post(eventBody(id, 500), header).expect(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('rejects a body changed after it was signed', async () => {
      const id = await makeOrder();
      const signedFor = eventBody(id, 1); // really paid 1 rupee...
      const header = signWebhook(secret, signedFor, now());
      const tampered = signedFor.replace('"amount":1', '"amount":500'); // ...edited to look like 500
      const res = await post(tampered, header).expect(401);

      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
    });

    it('rejects a signature taken from one event and attached to another', async () => {
      const first = await makeOrder();
      const second = await makeOrder();
      const header = signWebhook(secret, eventBody(first, 500), now());
      await post(eventBody(second, 500), header).expect(401);
      expect((await orderRow(second)).paymentStatus).toBe('PENDING');
    });

    it('rejects a forged request before it looks at the body', async () => {
      // Not even a valid event shape: without a good signature it is 401, never 400.
      const res = await post('{"nonsense":true}', `t=${now()},v1=${'1'.repeat(64)}`).expect(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });
  });

  describe('replayed requests', () => {
    it('rejects a genuine request whose timestamp is too old', async () => {
      const id = await makeOrder();
      const res = await sendSigned(eventBody(id, 500), { timestamp: now() - 400 }).expect(401);
      expect(res.body.error.code).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
    });

    it('rejects one stamped too far in the future', async () => {
      const id = await makeOrder();
      const res = await sendSigned(eventBody(id, 500), { timestamp: now() + 400 }).expect(401);
      expect(res.body.error.code).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
    });

    it('accepts a request a few minutes old, inside the window', async () => {
      const id = await makeOrder();
      await sendSigned(eventBody(id, 500), { timestamp: now() - 240 }).expect(200);
    });

    it('cannot be fixed by changing the timestamp, because it is part of the signature', async () => {
      const id = await makeOrder();
      const body = eventBody(id, 500);
      const old = now() - 1000;
      const oldHeader = signWebhook(secret, body, old);
      // Keep the old signature, claim it is fresh.
      const refreshed = oldHeader.replace(`t=${old}`, `t=${now()}`);
      const res = await post(body, refreshed).expect(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('answers a second delivery of the same event with "duplicate" and changes nothing more', async () => {
      const id = await makeOrder();
      const body = eventBody(id, 500);

      const first = await sendSigned(body).expect(200);
      const second = await sendSigned(body).expect(200);
      const third = await sendSigned(body).expect(200);

      expect(first.body).toEqual({ status: 'processed' });
      expect(second.body).toEqual({ status: 'duplicate' });
      expect(third.body).toEqual({ status: 'duplicate' });
      expect(await paymentEvents(id)).toBe(1);
    });

    it('treats a re-signed redelivery of the same event id as a duplicate too', async () => {
      const id = await makeOrder();
      const body = eventBody(id, 500);
      await sendSigned(body, { timestamp: now() - 10 }).expect(200, { status: 'processed' });
      await sendSigned(body, { timestamp: now() }).expect(200, { status: 'duplicate' });
    });

    it('processes exactly once when the same event arrives many times at once', async () => {
      const id = await makeOrder();
      const body = eventBody(id, 500);

      const results = await Promise.all(Array.from({ length: 15 }, () => sendSigned(body)));

      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.status === 'processed')).toHaveLength(1);
      expect(results.filter((r) => r.body.status === 'duplicate')).toHaveLength(14);
      expect(await paymentEvents(id)).toBe(1);
      expect(await prisma.paymentEvent.count({ where: { orderId: id } })).toBe(1);
    });

    it('pays an order once even when two different events for it arrive together', async () => {
      const id = await makeOrder();
      const [a, b] = await Promise.all([sendSigned(eventBody(id, 500)), sendSigned(eventBody(id, 500))]);

      const statuses = [a.body.status, b.body.status].sort();
      expect(statuses).toEqual(['ignored', 'processed']);
      expect([a.body, b.body].find((r) => r.status === 'ignored').reason).toBe('ALREADY_PAID');
      expect(await paymentEvents(id)).toBe(1);
    });
  });

  describe('payments we cannot apply (recorded, answered 200 "ignored")', () => {
    it('does not mark an order paid when the amount is wrong', async () => {
      const id = await makeOrder();
      const res = await sendSigned(eventBody(id, 100)).expect(200);

      expect(res.body).toEqual({ status: 'ignored', reason: 'AMOUNT_MISMATCH' });
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
      expect((await accept(id)).status).toBe(409); // still cannot be accepted
      const row = await prisma.paymentEvent.findFirstOrThrow({ where: { orderId: id } });
      expect(row.outcome).toBe('AMOUNT_MISMATCH');
    });

    it.each([
      ['a little too much', 500.01],
      ['a little too little', 499.99],
      ['zero', 0],
      ['finer than a paisa', 500.001],
    ])('does not accept an amount that is %s', async (_label, amount) => {
      const id = await makeOrder();
      const res = await sendSigned(eventBody(id, amount)).expect(200);
      expect(res.body.reason).toBe('AMOUNT_MISMATCH');
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
    });

    it('records but ignores a payment for an order that does not exist', async () => {
      const missing = randomUUID();
      const res = await sendSigned(eventBody(missing, 500)).expect(200);
      expect(res.body).toEqual({ status: 'ignored', reason: 'ORDER_NOT_FOUND' });
      expect(await prisma.paymentEvent.count({ where: { orderId: missing } })).toBe(1);
    });

    it('treats an order id that is not a UUID as not found, not as a server error', async () => {
      const res = await sendSigned(eventBody('order-123', 500)).expect(200);
      expect(res.body.reason).toBe('ORDER_NOT_FOUND');
    });

    it('ignores event types it does not act on', async () => {
      const id = await makeOrder();
      const res = await sendSigned(eventBody(id, 500, { type: 'payment.failed' })).expect(200);
      expect(res.body).toEqual({ status: 'ignored', reason: 'UNSUPPORTED_EVENT_TYPE' });
      expect((await orderRow(id)).paymentStatus).toBe('PENDING');
    });

    it('still records payment for an order that was cancelled meanwhile, without reviving it', async () => {
      const id = await makeOrder();
      await http.post(`/api/orders/${id}/status`).set('Authorization', `Bearer ${customer.token}`).send({ status: 'CANCELLED' }).expect(200);

      await sendSigned(eventBody(id, 500)).expect(200, { status: 'processed' });
      const row = await orderRow(id);
      expect(row.status).toBe('CANCELLED');
      expect(row.paymentStatus).toBe('PAID'); // the money did arrive
    });
  });

  describe('malformed but correctly signed events', () => {
    it.each([
      ['no event id', JSON.stringify({ type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 1 } })],
      ['no type', JSON.stringify({ id: 'evt_x', data: {} })],
      ['a payment with no order_id', JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { amount: 5 } })],
      ['a payment with no amount', JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: 'o1' } })],
      ['a negative amount', JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: 'o1', amount: -5 } })],
      ['a text amount', JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: 'o1', amount: 'lots' } })],
    ])('answers 400 for %s, and records nothing', async (_label, raw) => {
      const res = await sendSigned(raw).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(await prisma.paymentEvent.count({ where: { id: 'evt_x' } })).toBe(0);
    });

    it('lets a corrected resend through, since the failed attempt left no trace', async () => {
      const id = await makeOrder();
      const eventId = `evt_${randomUUID()}`;
      eventIds.push(eventId);
      const bad = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: id } });
      await sendSigned(bad).expect(400);
      const good = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: id, amount: 500 } });
      await sendSigned(good).expect(200, { status: 'processed' });
    });

    it('answers 400 for a body that is not JSON, in the standard error format', async () => {
      const res = await post('{"id":', signWebhook(secret, '{"id":', now())).expect(400);
      expect(res.body.error.code).toBe('BAD_REQUEST');
    });
  });

  it('documents the endpoint and its signature header in the OpenAPI document', async () => {
    const res = await http.get('/docs-json').expect(200);
    const post = res.body.paths['/api/payments/webhook'].post;
    expect(post.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'X-Signature', in: 'header', required: true })]),
    );
    expect(post.security).toBeUndefined();
  });
});
