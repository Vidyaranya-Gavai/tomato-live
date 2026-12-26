import request from 'supertest';
import { DispatchWorld } from './support/dispatch-world.js';

// The support endpoints against the real database and Redis, with no model configured: every answer comes
// from the template, which is built from the same facts the model's tools return. (The model path itself is
// covered by the unit tests, with a scripted client.)
vi.hoisted(() => {
  delete process.env.ANTHROPIC_API_KEY;
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe('AI support (e2e)', () => {
  let world: DispatchWorld;
  let customer: string;

  beforeAll(async () => {
    world = await DispatchWorld.start();
    customer = await world.customerToken();
  });

  afterAll(async () => {
    await world?.cleanup();
  });

  const ask = (token: string, body: object) =>
    request(world.app.getHttpServer()).post('/api/support/ask').set('Authorization', `Bearer ${token}`).send(body);

  it('answers "where is my order?" from the database, matching GET /api/orders/:id', async () => {
    const id = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED', acceptedAt: minutesAgo(2) });

    const res = await ask(customer, { question: 'Where is my order?', order_id: id }).expect(200);
    const order = await request(world.app.getHttpServer())
      .get(`/api/orders/${id}`)
      .set('Authorization', `Bearer ${customer}`)
      .expect(200);

    expect(res.body).toMatchObject({
      order_id: id,
      status: order.body.status,
      payment_status: order.body.paymentStatus ?? order.body.payment_status,
      delay: { reason: 'ON_TIME', is_delayed: false },
      source: 'fallback',
      fallback_reason: 'llm_not_configured',
    });
    expect(res.body.answer).toContain('accepted your order and is preparing it');
    expect(res.body.eta_seconds).toBeGreaterThan(0);
  });

  it('explains why an order is late, with the evidence', async () => {
    const id = await world.order(DispatchWorld.arena(), { status: 'READY', acceptedAt: minutesAgo(20) });
    await world.prisma.order.update({ where: { id }, data: { readyAt: minutesAgo(12) } });
    await world.prisma.orderEvent.createMany({
      data: [1, 2, 3].map(() => ({ orderId: id, type: 'NO_RIDER_AVAILABLE' })),
    });

    const res = await ask(customer, { message: 'Why is my order so late?', orderId: id }).expect(200);

    expect(res.body.delay).toMatchObject({ reason: 'NO_RIDER_AVAILABLE', is_delayed: true });
    expect(res.body.delay.evidence).toContain('No free rider was in range 3 times.');
    expect(res.body.answer).toContain('no rider has been free nearby');
  });

  it("hides another customer's order behind a 404", async () => {
    const id = await world.order(DispatchWorld.arena());
    const stranger = await world.stranger('CUSTOMER');
    const res = await ask(stranger.token, { question: 'Where is this order?', order_id: id }).expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it("says so when the caller has no orders and names none", async () => {
    const stranger = await world.stranger('CUSTOMER');
    const res = await ask(stranger.token, { question: 'Where is my order?' }).expect(200);
    expect(res.body).toMatchObject({ order_id: null, status: null, source: 'fallback' });
    expect(res.body.answer).toContain('could not find an order');
  });

  it('rejects a request without a question, or without a token', async () => {
    await ask(customer, { order_id: 'not-a-uuid' }).expect(400);
    await request(world.app.getHttpServer()).post('/api/support/ask').send({ question: 'hi' }).expect(401);
  });

  it('gives ops the delay reason for every active order, late ones first', async () => {
    const late = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED', acceptedAt: minutesAgo(90) });
    const admin = await world.adminToken();

    const res = await request(world.app.getHttpServer())
      .get('/api/admin/delays?limit=200')
      .set('Authorization', `Bearer ${admin}`)
      .expect(200);

    const row = res.body.orders.find((o: { order_id: string }) => o.order_id === late);
    expect(row).toMatchObject({ reason: 'KITCHEN_PREP_DELAY', is_delayed: true, stage: 'kitchen' });
    expect(res.body.counts.KITCHEN_PREP_DELAY).toBeGreaterThanOrEqual(1);
    const firstOnTime = res.body.orders.findIndex((o: { is_delayed: boolean }) => !o.is_delayed);
    const lastLate = res.body.orders.findLastIndex((o: { is_delayed: boolean }) => o.is_delayed);
    if (firstOnTime !== -1) expect(lastLate).toBeLessThan(firstOnTime);

    await request(world.app.getHttpServer()).get('/api/admin/delays').set('Authorization', `Bearer ${customer}`).expect(403);
  });
});
