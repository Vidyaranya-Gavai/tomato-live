import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LASTSEEN_KEY, LocationStore } from '../src/location/location.store.js';
import { RedisService } from '../src/redis/redis.service.js';

// Runs against the real Postgres and Redis in .env, which must have EVAL_ENDPOINTS_ENABLED=true.
describe('POST /api/riders/:id/location (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let store: LocationStore;
  let http: ReturnType<typeof request>;

  type Actor = { id: string; token: string };
  let riders: Actor[];
  let customer: Actor;
  let restaurant: Actor;
  const restaurantIds: string[] = [];

  const near = { lat: 18.5204, lng: 73.8567 };
  const report = (actor: Actor, riderId: string, body: object) =>
    http.post(`/api/riders/${riderId}/location`).set('Authorization', `Bearer ${actor.token}`).send(body);
  const inRedis = async (riderId: string) => (await redis.zscore(LASTSEEN_KEY, riderId)) !== null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    store = app.get(LocationStore);
    http = request(app.getHttpServer());

    const actors = await http.post('/api/eval/actors').send({ riders: 3, restaurants: 1, customers: 1, near }).expect(201);
    ({ riders } = actors.body);
    customer = actors.body.customers[0];
    restaurant = actors.body.restaurants[0];
    restaurantIds.push(restaurant.id);
  });

  afterAll(async () => {
    const owners = await prisma.restaurant.findMany({ where: { id: { in: restaurantIds } }, select: { ownerUserId: true } });
    const riderIds = riders.map((r) => r.id);
    const users = [...riderIds, customer.id, ...owners.map((o) => o.ownerUserId)];
    await store.remove(riderIds);
    await prisma.restaurant.deleteMany({ where: { id: { in: restaurantIds } } });
    await prisma.rider.deleteMany({ where: { id: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await app.close();
  });

  describe('a valid ping', () => {
    it('answers 204 with no body and records the position', async () => {
      const [rider] = riders;
      const res = await report(rider!, rider!.id, { lat: 18.53, lng: 73.86 }).expect(204);
      expect(res.text).toBe('');
      expect(await store.get(rider!.id)).toMatchObject({ lat: 18.53, lng: 73.86 });
    });

    it('makes the rider findable as the nearest rider', async () => {
      const rider = riders[1]!;
      await report(rider, rider.id, { lat: 18.6, lng: 73.9 }).expect(204);
      const found = await store.nearest({ lat: 18.6, lng: 73.9 }, 500, 10, Date.now(), 60_000);
      expect(found.map((f) => f.riderId)).toContain(rider.id);
    });

    it('stores heading, speed and accuracy when sent', async () => {
      const rider = riders[0]!;
      await report(rider, rider.id, { lat: 18.5, lng: 73.8, heading: 270, speed: 6.2, accuracy: 12 }).expect(204);
      expect(await store.get(rider.id)).toMatchObject({ heading: 270, speed: 6.2, accuracy: 12 });
    });

    it.each([
      ['latitude / longitude', { latitude: 18.51, longitude: 73.81 }],
      ['lat / lon', { lat: 18.51, lon: 73.81 }],
    ])('accepts %s', async (_label, body) => {
      const rider = riders[0]!;
      await report(rider, rider.id, body).expect(204);
      expect(await store.get(rider.id)).toMatchObject({ lat: 18.51, lng: 73.81 });
    });

    it('accepts recorded_at as an ISO time or as epoch milliseconds', async () => {
      const rider = riders[0]!;
      const t = Date.now();
      await report(rider, rider.id, { lat: 18.5, lng: 73.8, recorded_at: new Date(t).toISOString() }).expect(204);
      expect((await store.get(rider.id))!.recordedAtMs).toBe(t);
      await report(rider, rider.id, { lat: 18.5, lng: 73.8, recorded_at: t + 1000 }).expect(204);
      expect((await store.get(rider.id))!.recordedAtMs).toBe(t + 1000);
    });

    it('marks the rider ONLINE in the database when they come online', async () => {
      const rider = riders[2]!;
      await prisma.rider.update({ where: { id: rider.id }, data: { status: 'OFFLINE' } });
      await store.remove([rider.id]); // as if the sweeper had already marked them offline

      await report(rider, rider.id, { lat: 18.5, lng: 73.8 }).expect(204);

      expect((await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).status).toBe('ONLINE');
      expect(await inRedis(rider.id)).toBe(true);
    });

    it('handles a steady stream of pings from many riders at once', async () => {
      const results = await Promise.all(
        Array.from({ length: 60 }, (_, i) => {
          const rider = riders[i % riders.length]!;
          return report(rider, rider.id, { lat: 18.5 + i / 10_000, lng: 73.8, recorded_at: Date.now() + i });
        }),
      );
      expect(results.every((r) => r.status === 204)).toBe(true);
    });
  });

  describe('out-of-order pings', () => {
    it('ignores an older ping but still answers 204, so a delayed packet cannot move the rider back', async () => {
      const rider = riders[1]!;
      // Clearly later than anything an earlier test stored for this rider (their times can run a little ahead).
      const t = Date.now() + 5_000;
      await report(rider, rider.id, { lat: 18.7, lng: 73.9, recorded_at: t }).expect(204);
      await report(rider, rider.id, { lat: 10.0, lng: 10.0, recorded_at: t - 10_000 }).expect(204);
      expect(await store.get(rider.id)).toMatchObject({ lat: 18.7, lng: 73.9 });
    });

    it('rejects a time far in the future, which would make every later ping look old', async () => {
      const rider = riders[1]!;
      const res = await report(rider, rider.id, { lat: 18.5, lng: 73.8, recorded_at: Date.now() + 3_600_000 }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.errors[0].field).toBe('recorded_at');
    });
  });

  describe('who may report', () => {
    it('requires a token', async () => {
      await http.post(`/api/riders/${riders[0]!.id}/location`).send({ lat: 18.5, lng: 73.8 }).expect(401);
    });

    it('forbids a rider from reporting another rider’s position', async () => {
      const [a, b] = riders;
      const before = await store.get(b!.id);
      const res = await report(a!, b!.id, { lat: 1, lng: 1 }).expect(403);
      expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'You can only report your own location' });
      expect(await store.get(b!.id)).toEqual(before);
    });

    it('forbids a customer and a restaurant, which are not riders', async () => {
      for (const actor of [customer, restaurant]) {
        const res = await report(actor, actor.id, { lat: 18.5, lng: 73.8 }).expect(403);
        expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', details: { required_roles: ['RIDER'] } });
      }
    });

    it('answers 404 for an id that is not a UUID', async () => {
      const res = await report(riders[0]!, 'rider-1', { lat: 18.5, lng: 73.8 }).expect(404);
      expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Rider not found' });
    });

    it('answers 403 for a well-formed id that is someone else’s', async () => {
      await report(riders[0]!, randomUUID(), { lat: 18.5, lng: 73.8 }).expect(403);
    });
  });

  describe('request validation', () => {
    it.each([
      ['no coordinates', {}],
      ['no longitude', { lat: 18.5 }],
      ['no latitude', { lng: 73.8 }],
      ['a latitude out of range', { lat: 91, lng: 73.8 }],
      ['a longitude out of range', { lat: 18.5, lng: 181 }],
      ['text coordinates', { lat: '18.5', lng: '73.8' }],
      ['a negative speed', { lat: 18.5, lng: 73.8, speed: -3 }],
      ['an unreadable time', { lat: 18.5, lng: 73.8, recorded_at: 'noon' }],
    ])('rejects %s with VALIDATION_FAILED', async (_label, body) => {
      const rider = riders[0]!;
      const before = await store.get(rider.id);
      const res = await report(rider, rider.id, body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(await store.get(rider.id)).toEqual(before);
    });

    it('names the missing coordinate', async () => {
      const res = await report(riders[0]!, riders[0]!.id, { lat: 18.5 }).expect(400);
      expect(res.body.error.details.errors.map((e: { field: string }) => e.field)).toEqual(['lng']);
    });
  });

  it('documents the endpoint in the OpenAPI document', async () => {
    const res = await http.get('/docs-json').expect(200);
    const post = res.body.paths['/api/riders/{id}/location'].post;
    expect(post.responses['204']).toBeDefined();
    expect(post.security).toEqual([{ bearer: [] }]);
  });
});
