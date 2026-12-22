import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { vi } from 'vitest';

// Switch the limiter on with a small global budget BEFORE the app is imported: the
// configuration is read once, when AppModule loads. (The e2e config turns limiting off
// for every other suite.)
vi.hoisted(() => {
  process.env.RATE_LIMIT_ENABLED = 'true';
  process.env.RATE_LIMIT_PER_MINUTE = '8';
});

import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LocationStore } from '../src/location/location.store.js';
import { LIMITS } from '../src/rate-limit/rate-limit.decorators.js';
import { RedisService } from '../src/redis/redis.service.js';
import { signWebhook } from '../src/payments/webhook-signature.js';

const GLOBAL_LIMIT = 8;

// Runs against the real Postgres and Redis in .env. Each test takes a fresh fake client
// address (via X-Forwarded-For, with one trusted proxy) or a fresh user, so counters from
// earlier tests or earlier runs never interfere.
describe('rate limiting (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let http: ReturnType<typeof request>;

  const created = { userIds: [] as string[], restaurantIds: [] as string[], riderIds: [] as string[] };
  const fakeIp = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;

  const actors = async (counts: { customers?: number; restaurants?: number; riders?: number }) => {
    const res = await http.post('/api/eval/actors').set('X-Forwarded-For', fakeIp()).send({ ...counts, near: { lat: 18.5, lng: 73.8 } }).expect(201);
    created.userIds.push(...res.body.customers.map((c: { id: string }) => c.id));
    created.riderIds.push(...res.body.riders.map((r: { id: string }) => r.id));
    created.restaurantIds.push(...res.body.restaurants.map((r: { id: string }) => r.id));
    return res.body as {
      customers: { id: string; token: string }[];
      restaurants: { id: string; token: string }[];
      riders: { id: string; token: string }[];
    };
  };

  const me = (token: string, ip = '203.0.113.9') =>
    http.get('/api/auth/me').set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', ip);

  async function deleteCounters() {
    const keys = await redis.keys('rl:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // rawBody, as in main.ts: the payment webhook needs the exact request bytes.
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app, { trustProxyHops: 1 });
    await app.init();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    const owners = await prisma.restaurant.findMany({ where: { id: { in: created.restaurantIds } }, select: { ownerUserId: true } });
    const users = [...created.userIds, ...created.riderIds, ...owners.map((o) => o.ownerUserId)];
    await app.get(LocationStore).remove(created.riderIds);
    await prisma.restaurant.deleteMany({ where: { id: { in: created.restaurantIds } } });
    await prisma.rider.deleteMany({ where: { id: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'e2e-ratelimit-' } } });
    await deleteCounters();
    await app.close();
  });

  describe('the global budget (per signed-in user)', () => {
    it('allows the budget, shows what is left, then answers 429 in the standard format', async () => {
      const { customers } = await actors({ customers: 1 });
      const token = customers[0]!.token;

      for (let used = 1; used <= GLOBAL_LIMIT; used++) {
        const res = await me(token).expect(200);
        expect(res.headers['x-ratelimit-limit']).toBe(String(GLOBAL_LIMIT));
        expect(res.headers['x-ratelimit-remaining']).toBe(String(GLOBAL_LIMIT - used));
      }

      const blocked = await me(token).expect(429);
      expect(blocked.body.error).toMatchObject({
        code: 'RATE_LIMITED',
        message: expect.stringMatching(/^Too many requests\. Try again in \d+ seconds$/),
        details: { limit: GLOBAL_LIMIT, window_seconds: 60, retry_after_seconds: expect.any(Number) },
        request_id: expect.stringMatching(/^req_/),
      });
      const wait = Number(blocked.headers['retry-after']);
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(60);
      expect(blocked.body.error.details.retry_after_seconds).toBe(wait);
    });

    it('keeps refusing until the block ends, without counting the refused requests', async () => {
      const { customers } = await actors({ customers: 1 });
      const token = customers[0]!.token;
      for (let i = 0; i < GLOBAL_LIMIT + 1; i++) await me(token);
      for (let i = 0; i < 5; i++) await me(token).expect(429);

      const counter = await redis.get(`rl:default:default:user:${customers[0]!.id}:hits`);
      expect(counter).toBe(String(GLOBAL_LIMIT + 1));
    });

    it('is one budget across all routes, not one per route', async () => {
      const { customers } = await actors({ customers: 1 });
      const token = customers[0]!.token;
      const orderRoute = () => http.get(`/api/orders/${randomUUID()}`).set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', '203.0.113.9');

      for (let i = 0; i < GLOBAL_LIMIT / 2; i++) await me(token).expect(200);
      for (let i = 0; i < GLOBAL_LIMIT / 2; i++) await orderRoute().expect(404);

      // 4 + 4 requests spent the budget; the next one fails on either route.
      await me(token).expect(429);
      await orderRoute().expect(429);
    });

    it('counts each user separately, even from the same address', async () => {
      const { customers } = await actors({ customers: 2 });
      const [busy, quiet] = customers;
      const sameIp = '203.0.113.50';

      for (let i = 0; i < GLOBAL_LIMIT + 1; i++) await me(busy!.token, sameIp);
      await me(busy!.token, sameIp).expect(429);

      const res = await me(quiet!.token, sameIp).expect(200);
      expect(res.headers['x-ratelimit-remaining']).toBe(String(GLOBAL_LIMIT - 1));
    });

    it('tells the user the real wait in the Retry-After header of every refused request', async () => {
      const { customers } = await actors({ customers: 1 });
      for (let i = 0; i < GLOBAL_LIMIT + 1; i++) await me(customers[0]!.token);
      const again = await me(customers[0]!.token).expect(429);
      expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    });
  });

  describe('sign-in (per client address)', () => {
    const email = `e2e-ratelimit-${randomUUID()}@example.test`;
    const password = 'a-good-password';
    const login = (ip: string, pw = 'wrong-password') =>
      http.post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password: pw });

    beforeAll(async () => {
      await http
        .post('/api/auth/register')
        .set('X-Forwarded-For', fakeIp())
        .send({ role: 'CUSTOMER', name: 'Rate Limit', email, password })
        .expect(201);
    });

    it(`stops password guessing after ${LIMITS.login} attempts a minute`, async () => {
      const ip = fakeIp();
      for (let i = 0; i < LIMITS.login; i++) await login(ip).expect(401);

      const blocked = await login(ip).expect(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(blocked.body.error.details.limit).toBe(LIMITS.login);
      expect(blocked.headers['retry-after']).toBeDefined();
    });

    it('refuses even the correct password once the limit is hit', async () => {
      const ip = fakeIp();
      for (let i = 0; i < LIMITS.login; i++) await login(ip).expect(401);
      await login(ip, password).expect(429);
    });

    it('lets the correct password in while still under the limit', async () => {
      const ip = fakeIp();
      for (let i = 0; i < LIMITS.login - 1; i++) await login(ip).expect(401);
      await login(ip, password).expect(200);
    });

    it('does not punish other addresses', async () => {
      const guesser = fakeIp();
      for (let i = 0; i <= LIMITS.login; i++) await login(guesser);
      await login(guesser).expect(429);
      await login(fakeIp(), password).expect(200);
    });

    it('has its own counter, separate from the global budget', async () => {
      const ip = fakeIp();
      for (let i = 0; i < GLOBAL_LIMIT + 2; i++) await login(ip).expect(401); // more than the global 8
    });
  });

  describe('sign-up and the test hook (per client address)', () => {
    it(`limits sign-up to ${LIMITS.register} a minute per address`, async () => {
      const ip = fakeIp();
      const bad = () => http.post('/api/auth/register').set('X-Forwarded-For', ip).send({});
      for (let i = 0; i < LIMITS.register; i++) await bad().expect(400);
      const blocked = await bad().expect(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      await http.post('/api/auth/register').set('X-Forwarded-For', fakeIp()).send({}).expect(400);
    });

    it(`limits the eval hook to ${LIMITS.evalActors} a minute per address`, async () => {
      const ip = fakeIp();
      const empty = () => http.post('/api/eval/actors').set('X-Forwarded-For', ip).send({});
      for (let i = 0; i < LIMITS.evalActors; i++) await empty().expect(201);
      await empty().expect(429);
      await http.post('/api/eval/actors').set('X-Forwarded-For', fakeIp()).send({}).expect(201);
    });
  });

  describe('location pings (per rider, their own budget)', () => {
    const ping = (rider: { id: string; token: string }) =>
      http
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .set('X-Forwarded-For', '203.0.113.9')
        .send({ lat: 18.5, lng: 73.8 });

    it(`allows ${LIMITS.riderLocation} pings a minute, then answers 429`, async () => {
      const { riders } = await actors({ riders: 1 });
      const rider = riders[0]!;

      for (let i = 0; i < LIMITS.riderLocation; i++) {
        const res = await ping(rider);
        if (res.status !== 204) throw new Error(`ping ${i + 1} got ${res.status}`);
      }
      const blocked = await ping(rider).expect(429);
      expect(blocked.body.error).toMatchObject({ code: 'RATE_LIMITED', details: { limit: LIMITS.riderLocation } });
    });

    it('does not spend the rider’s global request budget', async () => {
      const { riders } = await actors({ riders: 1 });
      const rider = riders[0]!;
      for (let i = 0; i < GLOBAL_LIMIT * 2; i++) await ping(rider).expect(204); // more than the global 8

      const res = await me(rider.token).expect(200);
      expect(res.headers['x-ratelimit-remaining']).toBe(String(GLOBAL_LIMIT - 1));
    });

    it('counts each rider separately', async () => {
      const { riders } = await actors({ riders: 2 });
      for (let i = 0; i <= LIMITS.riderLocation; i++) await ping(riders[0]!);
      await ping(riders[0]!).expect(429);
      await ping(riders[1]!).expect(204);
    });
  });

  describe('never limited', () => {
    it('does not limit health probes', async () => {
      const ip = fakeIp();
      for (let i = 0; i < GLOBAL_LIMIT * 4; i++) {
        const res = await http.get('/health').set('X-Forwarded-For', ip).expect(200);
        expect(res.headers['x-ratelimit-limit']).toBeUndefined();
      }
    });

    it('does not limit the payment webhook, so a genuine payment is never refused', async () => {
      const ip = fakeIp();
      const body = JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 1 } });
      for (let i = 0; i < GLOBAL_LIMIT * 4; i++) {
        // Wrongly signed on purpose: the answer must be 401 every time, never 429.
        const res = await http
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Forwarded-For', ip)
          .set('X-Signature', signWebhook('wrong-secret', body, Math.floor(Date.now() / 1000)))
          .send(body);
        expect(res.status).toBe(401);
      }
    });

    it('does not limit the docs', async () => {
      for (let i = 0; i < GLOBAL_LIMIT * 2; i++) await http.get('/docs-json').set('X-Forwarded-For', '203.0.113.77').expect(200);
    });
  });

  it('counts clients by their real address behind a proxy, not the proxy’s', async () => {
    const [a, b] = [fakeIp(), fakeIp()];
    const attempt = (ip: string) => http.post('/api/auth/login').set('X-Forwarded-For', ip).send({ email: 'nobody@example.test', password: 'x' });
    for (let i = 0; i <= LIMITS.login; i++) await attempt(a);

    expect((await attempt(a)).status).toBe(429);
    expect((await attempt(b)).status).toBe(401);
  });

  it('documents the 429 response on the limited endpoints', async () => {
    const res = await http.get('/docs-json').expect(200);
    for (const path of ['/api/auth/login', '/api/auth/register', '/api/eval/actors']) {
      expect(res.body.paths[path].post.responses['429']).toBeDefined();
    }
  });
});
