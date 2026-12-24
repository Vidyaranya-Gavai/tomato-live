import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { signWebhook } from '../src/payments/webhook-signature.js';
import { RedisService } from '../src/redis/redis.service.js';
import { TrackingHub } from '../src/tracking/tracking.hub.js';
import { orderChannel } from '../src/tracking/tracking.publisher.js';
import { TrackingService } from '../src/tracking/tracking.service.js';
import { DispatchWorld, type Point, dispatchViolations } from './support/dispatch-world.js';
import { SseClient } from './support/sse-client.js';

// The worker is on (PROCESS_ROLE=all) so the journey test goes through the real dispatch. Streams reload
// every 60 s here (the heartbeat tests have their own file), so everything the tests see comes from the
// announcements and pings themselves, not from a reload by the clock.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'all';
  process.env.QUEUE_PREFIX = 'tomato-e2e-track';
  process.env.DISPATCH_RETRY_SECONDS = '1';
  process.env.TRACK_HEARTBEAT_SECONDS = '60';
  process.env.TRACK_MIN_EMIT_INTERVAL_MS = '300';
  process.env.TRACK_MAX_STREAMS_PER_USER = '4';
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(check: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await sleep(50);
  }
}

type Person = { id: string; token: string };

// A running copy of the whole application, listening on a real port.
async function listen(app: INestApplication): Promise<string> {
  await app.listen(0, '127.0.0.1');
  return `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
}

describe('live order tracking (e2e)', { timeout: 30_000 }, () => {
  let world: DispatchWorld;
  let base: string;
  const clients: SseClient[] = [];
  const extraApps: INestApplication[] = [];

  beforeAll(async () => {
    world = await DispatchWorld.start();
    base = await listen(world.app);
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const app of extraApps.splice(0)) await app.close();
  });

  afterAll(async () => {
    await world.prisma.paymentEvent.deleteMany({ where: { orderId: { in: world.orderIds } } });
    await world.cleanup();
  });

  const http = () => request(world.app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const trackUrl = (orderId: string, query = '', root = base) => `${root}/api/orders/${orderId}/track${query}`;

  async function track(orderId: string, token: string, root = base): Promise<SseClient> {
    const client = await SseClient.open(trackUrl(orderId, '', root), { headers: bearer(token) });
    clients.push(client);
    return client;
  }
  // Connects and waits for the first message, which every successful connection starts with.
  async function follow(orderId: string, token: string, root = base): Promise<SseClient> {
    const client = await track(orderId, token, root);
    expect(client.status).toBe(200);
    await client.waitFor('the snapshot', (e) => e.event === 'snapshot');
    return client;
  }

  const setStatus = (token: string, orderId: string, status: string, root = http()) =>
    root.post(`/api/orders/${orderId}/status`).set(bearer(token)).send({ status });
  const ping = (rider: Person, at: Point, extra: object = {}) =>
    http().post(`/api/riders/${rider.id}/location`).set(bearer(rider.token)).send({ lat: at.lat, lng: at.lng, ...extra }).expect(204);
  const listOffers = async (rider: Person) =>
    (await http().get(`/api/riders/${rider.id}/offers`).set(bearer(rider.token)).expect(200)).body.offers as {
      offer_id: string;
      order_id: string;
    }[];

  const south = (p: Point, metres: number) => DispatchWorld.north(p, -metres);

  // ------------------------------------------------------------------------------------------------ access

  describe('who may follow an order', () => {
    it('refuses a request with no token, in the standard error format', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const client = await track(orderId, '');
      const anonymous = await SseClient.open(trackUrl(orderId));
      clients.push(anonymous);

      expect(anonymous.status).toBe(401);
      expect(JSON.parse(anonymous.body).error).toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(client.status).toBe(401);
    });

    it('refuses a token that does not verify', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const client = await track(orderId, 'not.a.jwt');
      expect(client.status).toBe(401);
      expect(JSON.parse(client.body).error.code).toBe('UNAUTHENTICATED');
    });

    it.each([
      ['an id that is not a UUID', 'not-a-uuid'],
      ['an order that does not exist', randomUUID()],
    ])('answers 404 for %s', async (_name, id) => {
      const client = await track(id, await world.customerToken());
      expect(client.status).toBe(404);
      expect(JSON.parse(client.body).error).toMatchObject({ code: 'NOT_FOUND', message: 'Order not found' });
    });

    it('answers a stranger exactly as it answers for an order that does not exist', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const stranger = await world.stranger();
      const real = await track(orderId, stranger.token);
      const missing = await track(randomUUID(), stranger.token);

      expect(real.status).toBe(404);
      expect(JSON.parse(real.body).error.code).toBe(JSON.parse(missing.body).error.code);
      expect(JSON.parse(real.body).error.message).toBe(JSON.parse(missing.body).error.message);
    });

    it('lets the customer, the restaurant, the assigned rider and an admin follow it, and nobody else', async () => {
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 500));
      const otherRider = await world.rider(south(p, 800));
      const orderId = await world.order(p, { status: 'READY', riderId: rider.id });

      const allowed = [await world.customerToken(), await world.restaurantToken(), rider.token, await world.adminToken()];
      for (const token of allowed) {
        const client = await track(orderId, token);
        expect(client.status).toBe(200);
        expect(client.headers.get('content-type')).toContain('text/event-stream');
      }
      const refused = [otherRider.token, (await world.stranger('RESTAURANT')).token, (await world.stranger()).token];
      for (const token of refused) expect((await track(orderId, token)).status).toBe(404);
    });

    it('accepts the token in the query string, as a browser EventSource must send it', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const token = await world.customerToken();
      for (const name of ['access_token', 'token']) {
        const client = await SseClient.open(trackUrl(orderId, `?${name}=${token}`));
        clients.push(client);
        expect(client.status).toBe(200);
        await client.waitFor('the snapshot', (e) => e.event === 'snapshot');
      }
    });

    it('does not take a query-string token on any other route', async () => {
      const orderId = await world.order(DispatchWorld.arena());
      const token = await world.customerToken();
      await http().get(`/api/orders/${orderId}`).query({ access_token: token }).expect(401);
    });
  });

  // ------------------------------------------------------------------------------------------------ the stream

  describe('the stream', () => {
    it('starts with a reconnect hint and a snapshot of the whole picture, and is not buffered by proxies', async () => {
      const p = DispatchWorld.arena();
      const orderId = await world.order(p, { status: 'ACCEPTED', acceptedAt: new Date() });
      const client = await follow(orderId, await world.customerToken());

      expect(client.retry).toBe(3000);
      expect(client.headers.get('cache-control')).toContain('no-cache');
      expect(client.headers.get('x-accel-buffering')).toBe('no');
      expect(client.names).toEqual(['snapshot']);
      expect(client.events[0]!.data).toMatchObject({
        order_id: orderId,
        status: 'ACCEPTED',
        payment_status: 'PAID',
        rider_id: null,
        rider_location: null,
        phase: 'preparing',
        pickup: { lat: p.lat, lng: p.lng },
      });
      expect(client.events[0]!.data.eta_seconds).toBeGreaterThan(0);
      expect(Date.parse(client.events[0]!.data.eta_at)).toBeGreaterThan(Date.now());
    });

    it('follows an order from the kitchen to the door: status, rider, position and a shrinking ETA', async () => {
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 2_000));
      const orderId = await world.order(p, { status: 'ACCEPTED', acceptedAt: new Date() });
      const customer = await follow(orderId, await world.customerToken());

      // The restaurant has it ready: customers see it, and dispatch offers it to the rider.
      await setStatus(await world.restaurantToken(), orderId, 'READY').expect(200);
      const ready = await customer.waitFor('status READY', (e) => e.event === 'status' && e.data.status === 'READY');
      expect(ready.data.phase).toBe('finding_rider');

      const offer = await eventually(async () => (await listOffers(rider)).find((o) => o.order_id === orderId));
      await http().post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`).set(bearer(rider.token)).expect(200);

      // The customer is told who is coming, with where they are right now.
      const assigned = await customer.waitFor('rider_assigned', (e) => e.event === 'rider_assigned');
      expect(assigned.data).toMatchObject({
        rider_id: rider.id,
        phase: 'rider_to_restaurant',
        rider_location: { stale: false },
      });
      expect(assigned.data.rider_location.lat).toBeCloseTo(south(p, 2_000).lat, 5);

      // The rider rides towards the restaurant: every ping reaches the customer, and the ETA only goes down.
      const etas = [assigned.data.eta_seconds as number];
      for (const metres of [1_500, 1_000, 500, 100]) {
        const at = south(p, metres);
        await ping(rider, at);
        const seen = await customer.waitFor(`the position ${metres} m out`, (e) => e.event === 'location' && Math.abs(e.data.rider_location.lat - at.lat) < 1e-7);
        etas.push(seen.data.eta_seconds);
      }
      for (let i = 1; i < etas.length; i++) expect(etas[i]).toBeLessThan(etas[i - 1]!);

      // Picked up: the estimate is now the ride to the customer alone, which is shorter.
      await setStatus(rider.token, orderId, 'PICKED_UP').expect(200);
      const pickedUp = await customer.waitFor('status PICKED_UP', (e) => e.event === 'status' && e.data.status === 'PICKED_UP');
      expect(pickedUp.data.phase).toBe('out_for_delivery');
      expect(pickedUp.data.eta_seconds).toBeLessThan(etas[etas.length - 1]!);

      const ride = [pickedUp.data.eta_seconds as number];
      for (const metres of [500, 900, 1_100]) {
        const at = DispatchWorld.north(p, metres);
        await ping(rider, at);
        const seen = await customer.waitFor(`the position ${metres} m on`, (e) => e.event === 'location' && Math.abs(e.data.rider_location.lat - at.lat) < 1e-7 && e.data.phase === 'out_for_delivery');
        ride.push(seen.data.eta_seconds);
      }
      for (let i = 1; i < ride.length; i++) expect(ride[i]).toBeLessThan(ride[i - 1]!);
      // The drop-off is about 1.1 km north of the restaurant, so at 1.1 km the rider is at the door.
      expect(ride[ride.length - 1]!).toBeLessThan(60);

      // Delivered: the last status, then "end", and the server closes the stream.
      await setStatus(rider.token, orderId, 'DELIVERED').expect(200);
      const delivered = await customer.waitFor('status DELIVERED', (e) => e.event === 'status' && e.data.status === 'DELIVERED');
      expect(delivered.data).toMatchObject({ eta_seconds: 0, phase: 'delivered' });
      await customer.waitForEnd();

      expect(customer.names.filter((n) => n !== 'location')).toEqual([
        'snapshot',
        'status',
        'rider_assigned',
        'status',
        'status',
        'end',
      ]);
      expect(customer.events.at(-1)!.data).toEqual({ order_id: orderId, status: 'DELIVERED' });
      expect(await dispatchViolations(world.prisma, { riderIds: [rider.id], orderIds: [orderId] })).toEqual([]);
    });

    it('is told when the order is paid', async () => {
      const orderId = await world.order(DispatchWorld.arena(), { status: 'PLACED', paymentStatus: 'PENDING' });
      const customer = await follow(orderId, await world.customerToken());
      expect(customer.events[0]!.data).toMatchObject({ payment_status: 'PENDING', phase: 'awaiting_restaurant' });

      const secret = world.app.get(ConfigService).get<string>('PAYMENT_WEBHOOK_SECRET')!;
      const body = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 100 },
      });
      await http()
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', signWebhook(secret, body, Math.floor(Date.now() / 1000)))
        .send(body)
        .expect(200);

      const paid = await customer.waitFor('payment', (e) => e.event === 'payment');
      expect(paid.data).toMatchObject({ payment_status: 'PAID', status: 'PLACED' });
    });

    it.each([
      ['an admin cancels it', 'admin'],
      ['the restaurant cancels it', 'restaurant'],
    ])('tells the customer and then ends when %s', async (_name, who) => {
      const p = DispatchWorld.arena();
      const orderId = await world.order(p, { status: who === 'admin' ? 'READY' : 'ACCEPTED' });
      const customer = await follow(orderId, await world.customerToken());

      const token = who === 'admin' ? await world.adminToken() : await world.restaurantToken();
      await http().post(`/api/orders/${orderId}/status`).set(bearer(token)).send({ status: 'CANCELLED', reason: 'out of stock' }).expect(200);

      const cancelled = await customer.waitFor('status CANCELLED', (e) => e.event === 'status' && e.data.status === 'CANCELLED');
      expect(cancelled.data).toMatchObject({ eta_seconds: null, eta_at: null, phase: 'cancelled' });
      await customer.waitForEnd();
      expect(customer.names.at(-1)).toBe('end');
    });

    it.each(['DELIVERED', 'CANCELLED'] as const)('gives the final state and ends straight away for an order already %s', async (status) => {
      const orderId = await world.order(DispatchWorld.arena(), { status });
      const client = await track(orderId, await world.customerToken());
      expect(client.status).toBe(200);
      await client.waitForEnd();
      expect(client.names).toEqual(['snapshot', 'end']);
      expect(client.events[1]!.data).toEqual({ order_id: orderId, status });
    });

    it('starts a reconnecting customer from the order as it is now, with nothing replayed', async () => {
      const p = DispatchWorld.arena();
      const orderId = await world.order(p, { status: 'ACCEPTED' });
      const first = await follow(orderId, await world.customerToken());
      await setStatus(await world.restaurantToken(), orderId, 'READY').expect(200);
      await first.waitFor('status READY', (e) => e.event === 'status');
      first.close();

      const second = await follow(orderId, await world.customerToken());
      expect(second.names).toEqual(['snapshot']);
      expect(second.events[0]!.data.status).toBe('READY');
    });

    it('shows a rider who has gone quiet at their last spot, marked stale', async () => {
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 700), { silentForMs: 90_000 });
      const orderId = await world.order(p, { status: 'READY', riderId: rider.id });
      const customer = await follow(orderId, await world.customerToken());

      expect(customer.events[0]!.data).toMatchObject({
        rider_id: rider.id,
        phase: 'rider_to_restaurant',
        rider_location: { stale: true },
      });
    });

    it('persists the promised arrival time when the restaurant accepts, and not before', async () => {
      const orderId = await world.order(DispatchWorld.arena(), { status: 'PLACED' });
      const before = await http().get(`/api/orders/${orderId}`).set(bearer(await world.customerToken())).expect(200);
      expect(before.body.eta_seconds).toBeNull();

      const accepted = await setStatus(await world.restaurantToken(), orderId, 'ACCEPTED').expect(200);
      expect(accepted.body.eta_seconds).toBeGreaterThan(10 * 60);
      const again = await http().get(`/api/orders/${orderId}`).set(bearer(await world.customerToken())).expect(200);
      expect(again.body.eta_seconds).toBe(accepted.body.eta_seconds);

      // Fixed at that moment: moving on does not rewrite it.
      await setStatus(await world.restaurantToken(), orderId, 'READY').expect(200);
      const ready = await http().get(`/api/orders/${orderId}`).set(bearer(await world.customerToken())).expect(200);
      expect(ready.body.eta_seconds).toBe(accepted.body.eta_seconds);
    });
  });

  // ------------------------------------------------------------------------------------------------ pings

  describe('rider positions', () => {
    async function riding() {
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 2_000));
      const orderId = await world.order(p, { status: 'READY', riderId: rider.id });
      const customer = await follow(orderId, await world.customerToken());
      return { p, rider, orderId, customer };
    }

    it('turns a burst of pings into a few messages, the last of which is the rider’s final position', async () => {
      const { p, rider, customer } = await riding();
      const started = Date.now();
      let last = south(p, 2_000);
      for (let i = 1; i <= 30; i++) {
        last = south(p, 2_000 - i * 50);
        await ping(rider, last);
      }
      const elapsed = Date.now() - started;

      await customer.waitFor('the final position', (e) => e.event === 'location' && Math.abs(e.data.rider_location.lat - last.lat) < 1e-7);
      const locations = customer.events.filter((e) => e.event === 'location');
      // One now, then at most one per interval; far fewer than the 30 pings.
      expect(locations.length).toBeLessThanOrEqual(Math.ceil(elapsed / 300) + 2);
      expect(locations.length).toBeLessThan(30);
      // And each message is the whole picture.
      for (const e of locations) expect(e.data).toMatchObject({ order_id: customer.events[0]!.data.order_id, status: 'READY' });
    });

    it('does not pass on the pings of a rider who is not on this order', async () => {
      const { p, customer } = await riding();
      const other = await world.rider(south(p, 600));
      for (let i = 0; i < 5; i++) await ping(other, south(p, 600 - i * 10));
      await sleep(800);
      expect(customer.names).toEqual(['snapshot']);
    });

    it('ignores a delayed ping from before the latest one, and tells the rider nothing is wrong', async () => {
      const { p, rider, customer } = await riding();
      const now = Date.now();
      await ping(rider, south(p, 1_000), { recorded_at: now });
      await customer.waitFor('the newest position', (e) => e.event === 'location');
      const seen = customer.events.length;

      await ping(rider, south(p, 1_900), { recorded_at: now - 10_000 });
      await sleep(800);
      expect(customer.events).toHaveLength(seen);
    });
  });

  // ------------------------------------------------------------------------------------------------ connections

  describe('connections', () => {
    it('lets go of its Redis subscriptions when the customer hangs up', async () => {
      const hub = world.app.get(TrackingHub);
      const service = world.app.get(TrackingService);
      const redis = world.app.get(RedisService);
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 500));
      const orderId = await world.order(p, { status: 'READY', riderId: rider.id });
      // Earlier tests hung up a moment ago; wait until the server has finished letting go of them.
      await eventually(() => world.app.get(TrackingService).openStreams === 0 && hub.channelCount === 0);
      const channels = hub.channelCount;
      const streams = service.openStreams;

      const customer = await follow(orderId, await world.customerToken());
      expect(service.openStreams).toBe(streams + 1);
      expect(hub.channelCount).toBe(channels + 2); // the order, and its rider
      expect(await redis.pubsub('NUMSUB', orderChannel(orderId))).toEqual([orderChannel(orderId), 1]);

      customer.close();
      await eventually(() => service.openStreams === streams && hub.channelCount === channels);
      await eventually(async () => ((await redis.pubsub('NUMSUB', orderChannel(orderId))) as [string, number])[1] === 0);
    });

    it('shares one Redis subscription between everyone following the same order', async () => {
      const hub = world.app.get(TrackingHub);
      const p = DispatchWorld.arena();
      const orderId = await world.order(p, { status: 'ACCEPTED' });
      await eventually(() => world.app.get(TrackingService).openStreams === 0 && hub.channelCount === 0);
      const before = hub.channelCount;

      const viewers = [await follow(orderId, await world.customerToken()), await follow(orderId, await world.restaurantToken()), await follow(orderId, await world.adminToken())];
      expect(hub.channelCount).toBe(before + 1);

      await setStatus(await world.restaurantToken(), orderId, 'READY').expect(200);
      for (const viewer of viewers) await viewer.waitFor('status READY', (e) => e.event === 'status');
    });

    it('limits how many streams one user can hold open, then admits another once one closes', async () => {
      const token = await world.customerToken();
      const service = world.app.get(TrackingService);
      const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });

      const open = [];
      for (let i = 0; i < 4; i++) open.push(await follow(orderId, token));

      const refused = await track(orderId, token);
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body).error).toMatchObject({ code: 'RATE_LIMITED', details: { limit: 4 } });

      // Another user is not affected by this one's streams.
      await follow(orderId, await world.restaurantToken());

      const before = service.openStreams;
      open[0]!.close();
      await eventually(() => service.openStreams < before);
      await follow(orderId, token);
    });

    it('counts a burst of simultaneous connections against the limit, so they cannot all slip through', async () => {
      const token = await world.customerToken();
      const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
      const attempts = await Promise.all(Array.from({ length: 12 }, () => track(orderId, token)));
      const statuses = attempts.map((a) => a.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(4);
      expect(statuses.filter((s) => s === 429)).toHaveLength(8);
    });
  });

  // ------------------------------------------------------------------------------------------------ several servers

  describe('with more than one server', () => {
    async function secondServer() {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const app = moduleRef.createNestApplication({ rawBody: true });
      setupApp(app);
      await app.init();
      extraApps.push(app);
      return { app, root: await listen(app) };
    }

    it('delivers what one server handles to a customer connected to another', async () => {
      const p = DispatchWorld.arena();
      const rider = await world.rider(south(p, 2_000));
      const orderId = await world.order(p, { status: 'ACCEPTED' });
      const { root } = await secondServer();

      // The customer is on the second server; the restaurant and rider talk to the first.
      const customer = await follow(orderId, await world.customerToken(), root);
      await world.prisma.order.update({ where: { id: orderId }, data: { riderId: rider.id } });
      await setStatus(await world.restaurantToken(), orderId, 'READY').expect(200);
      await customer.waitFor('status READY', (e) => e.event === 'status' && e.data.status === 'READY');
      const assigned = await customer.waitFor('the rider', (e) => e.data.rider_id === rider.id);
      expect(assigned.data.rider_location).not.toBeNull();

      const at = south(p, 900);
      await ping(rider, at);
      const moved = await customer.waitFor('the position', (e) => e.event === 'location' && Math.abs(e.data.rider_location.lat - at.lat) < 1e-7);
      expect(moved.data.eta_seconds).toBeGreaterThan(0);
    });

    it('hangs up on every open stream when a server shuts down, so it can stop promptly', async () => {
      const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
      const { app, root } = await secondServer();
      const viewers = [await follow(orderId, await world.customerToken(), root), await follow(orderId, await world.adminToken(), root)];

      const started = Date.now();
      await app.close();
      extraApps.splice(extraApps.indexOf(app), 1);
      for (const viewer of viewers) await viewer.waitForEnd(2_000);
      // Without the hang-up it would wait for these connections forever.
      expect(Date.now() - started).toBeLessThan(8_000);

      // The same customer on the first server is unaffected.
      const still = await follow(orderId, await world.customerToken());
      expect(still.ended).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------ redis drops

  describe('when the connection to Redis drops', () => {
    it('reloads on reconnecting, so a change made in the meantime is not lost', async () => {
      const hub = world.app.get(TrackingHub);
      const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
      const customer = await follow(orderId, await world.customerToken());

      // Cut the subscriber connection, change the order while nobody is listening (and announce nothing,
      // as would happen if the publisher could not reach Redis either), and let ioredis reconnect.
      (hub as unknown as { subscriber: { disconnect(reconnect: boolean): void } }).subscriber.disconnect(true);
      await world.prisma.order.update({ where: { id: orderId }, data: { status: 'READY', readyAt: new Date() } });

      // The heartbeat is 60 s here, so only the reload on reconnecting can explain this arriving.
      const seen = await customer.waitFor('status READY after the reconnect', (e) => e.event === 'status' && e.data.status === 'READY', 8_000);
      expect(seen.data.phase).toBe('finding_rider');

      // And it is subscribed again: an announcement still reaches the stream.
      await world.prisma.order.update({ where: { id: orderId }, data: { status: 'PICKED_UP', riderId: null } });
      await world.app.get(RedisService).publish(orderChannel(orderId), '1');
      await customer.waitFor('status PICKED_UP', (e) => e.event === 'status' && e.data.status === 'PICKED_UP');
    });
  });
});
