import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { vi } from 'vitest';

// A one-second offline window and a one-second sweep, so the real timer can be watched.
vi.hoisted(() => {
  process.env.RIDER_OFFLINE_AFTER_SECONDS = '1';
  process.env.PRESENCE_SWEEP_INTERVAL_SECONDS = '1';
  process.env.PROCESS_ROLE = 'all';
});

import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LASTSEEN_KEY, LocationStore } from '../src/location/location.store.js';
import { RedisService } from '../src/redis/redis.service.js';

// The sweeper running on its own timer inside the real app: nobody calls sweep().
describe('the presence sweeper on its own schedule (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let store: LocationStore;
  let http: ReturnType<typeof request>;
  let rider: { id: string; token: string };
  let customerId: string;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const status = async () => (await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).status;
  const inRedis = async () => (await redis.zscore(LASTSEEN_KEY, rider.id)) !== null;
  const ping = () =>
    http.post(`/api/riders/${rider.id}/location`).set('Authorization', `Bearer ${rider.token}`).send({ lat: 18.5, lng: 73.8 }).expect(204);

  // Polls until a condition holds, so the test waits only as long as it needs to.
  async function until(condition: () => Promise<boolean>, timeoutMs = 6_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await condition()) return true;
      await sleep(150);
    }
    return false;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    store = app.get(LocationStore);
    http = request(app.getHttpServer());

    const actors = await http.post('/api/eval/actors').send({ riders: 1, customers: 1 }).expect(201);
    rider = actors.body.riders[0];
    customerId = actors.body.customers[0].id;
  });

  afterAll(async () => {
    await store.remove([rider.id]);
    await prisma.rider.deleteMany({ where: { id: rider.id } });
    await prisma.user.deleteMany({ where: { id: { in: [rider.id, customerId] } } });
    await app.close();
  });

  it('marks a rider offline by itself once they stop pinging, and back online when they resume', async () => {
    await ping();
    expect(await status()).toBe('ONLINE');
    expect(await inRedis()).toBe(true);

    // Silence. The sweeper, not the test, must notice.
    expect(await until(async () => (await status()) === 'OFFLINE')).toBe(true);
    expect(await inRedis()).toBe(false);

    await ping();
    expect(await status()).toBe('ONLINE');
    expect(await inRedis()).toBe(true);
  });

  it('leaves a rider who keeps pinging online across several sweeps', async () => {
    const until = Date.now() + 3_500;
    while (Date.now() < until) {
      await ping();
      await sleep(300);
    }
    expect(await status()).toBe('ONLINE');
    expect(await inRedis()).toBe(true);
  });
});
