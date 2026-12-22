import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { haversineMeters } from '../src/common/geo.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { LocationStore } from '../src/location/location.store.js';
import { ACTOR_RADIUS_M } from '../src/eval/eval.service.js';

// Runs against the real Postgres in .env, which must have EVAL_ENDPOINTS_ENABLED=true.
// Everything it creates is removed afterwards, by id.
describe('eval actors (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  const userIds: string[] = [];
  const riderIds: string[] = [];
  const restaurantIds: string[] = [];
  const near = { lat: 18.5204, lng: 73.8567 };

  async function createActors(body: object) {
    const res = await http.post('/api/eval/actors').send(body).expect(201);
    riderIds.push(...res.body.riders.map((r: { id: string }) => r.id));
    userIds.push(...res.body.riders.map((r: { id: string }) => r.id), ...res.body.customers.map((c: { id: string }) => c.id));
    restaurantIds.push(...res.body.restaurants.map((r: { id: string }) => r.id));
    return res.body;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    const owners = await prisma.restaurant.findMany({ where: { id: { in: restaurantIds } }, select: { ownerUserId: true } });
    const allUsers = [...userIds, ...owners.map((o) => o.ownerUserId)];
    await prisma.restaurant.deleteMany({ where: { id: { in: restaurantIds } } });
    await prisma.rider.deleteMany({ where: { id: { in: allUsers } } });
    await prisma.user.deleteMany({ where: { id: { in: allUsers } } });
    await app.get(LocationStore).remove(riderIds);
    await app.close();
  });

  it('returns the exact shape from the brief', async () => {
    const body = await createActors({ riders: 2, restaurants: 2, customers: 3, near, rider_capacity: 2 });

    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(2);
    expect(body.restaurants).toHaveLength(2);
    expect(body.customers).toHaveLength(3);
    for (const rider of body.riders) {
      expect(rider).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 2 });
    }
    for (const actor of [...body.restaurants, ...body.customers]) {
      expect(actor).toEqual({ id: expect.any(String), token: expect.any(String) });
    }
  });

  it('creates the rows: riders ONLINE with the requested capacity, restaurants at their own id', async () => {
    const body = await createActors({ riders: 3, restaurants: 2, customers: 1, near, rider_capacity: 3 });

    const riders = await prisma.rider.findMany({ where: { id: { in: body.riders.map((r: { id: string }) => r.id) } } });
    expect(riders).toHaveLength(3);
    for (const rider of riders) {
      expect(rider).toMatchObject({ capacity: 3, status: 'ONLINE', activeLoad: 0, reserved: 0 });
      expect(rider.lastOnlineAt).toBeInstanceOf(Date);
    }

    const restaurants = await prisma.restaurant.findMany({
      where: { id: { in: body.restaurants.map((r: { id: string }) => r.id) } },
      include: { owner: true },
    });
    expect(restaurants).toHaveLength(2);
    for (const restaurant of restaurants) expect(restaurant.owner.role).toBe('RESTAURANT');
  });

  it('puts each rider at their position where dispatch looks for riders, so they can be found at once', async () => {
    const body = await createActors({ riders: 8, near });
    const store = app.get(LocationStore);

    const found = await store.nearest(near, ACTOR_RADIUS_M * 1.05, 500, Date.now(), 60_000);
    const foundIds = found.map((f) => f.riderId);
    for (const rider of body.riders) expect(foundIds).toContain(rider.id);

    // The position in Redis is the position they were placed at.
    const rows = await prisma.rider.findMany({ where: { id: { in: body.riders.map((r: { id: string }) => r.id) } } });
    expect(rows.every((r) => r.status === 'ONLINE')).toBe(true);
    for (const rider of body.riders) {
      const position = await store.get(rider.id);
      expect(haversineMeters(near, position!)).toBeLessThanOrEqual(ACTOR_RADIUS_M * 1.01);
    }
  });

  it('places every actor within 2 km of `near`', async () => {
    const body = await createActors({ riders: 20, restaurants: 10, customers: 20, near });

    const customers = await prisma.user.findMany({ where: { id: { in: body.customers.map((c: { id: string }) => c.id) } } });
    const restaurants = await prisma.restaurant.findMany({ where: { id: { in: body.restaurants.map((r: { id: string }) => r.id) } } });
    for (const c of customers) {
      expect(haversineMeters(near, { lat: c.defaultLat!, lng: c.defaultLng! })).toBeLessThanOrEqual(ACTOR_RADIUS_M * 1.01);
    }
    for (const r of restaurants) {
      expect(haversineMeters(near, { lat: r.lat, lng: r.lng })).toBeLessThanOrEqual(ACTOR_RADIUS_M * 1.01);
    }
    // They are spread out, not stacked on one point.
    expect(new Set(customers.map((c) => c.defaultLat)).size).toBe(customers.length);
  });

  it('hands back tokens that work, with the right role and identity', async () => {
    const body = await createActors({ riders: 1, restaurants: 1, customers: 1, near });

    const asRider = await http.get('/api/auth/me').set('Authorization', `Bearer ${body.riders[0].token}`).expect(200);
    expect(asRider.body).toMatchObject({ id: body.riders[0].id, role: 'RIDER' });

    const asCustomer = await http.get('/api/auth/me').set('Authorization', `Bearer ${body.customers[0].token}`).expect(200);
    expect(asCustomer.body).toMatchObject({ id: body.customers[0].id, role: 'CUSTOMER' });

    // The restaurant's token is its owner's, so it signs in as the owning user.
    const asRestaurant = await http.get('/api/auth/me').set('Authorization', `Bearer ${body.restaurants[0].token}`).expect(200);
    expect(asRestaurant.body.role).toBe('RESTAURANT');
    const restaurant = await prisma.restaurant.findUniqueOrThrow({ where: { id: body.restaurants[0].id } });
    expect(restaurant.ownerUserId).toBe(asRestaurant.body.id);
  });

  it('creates accounts that cannot sign in with a password', async () => {
    const body = await createActors({ customers: 1, near });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: body.customers[0].id } });
    for (const password of ['!', '', 'password', user.passwordHash]) {
      await http.post('/api/auth/login').send({ email: user.email, password: password || 'x' }).expect(401);
    }
  });

  it('works for the size of the scale test (100 riders, 300 customers) in one call', async () => {
    const started = Date.now();
    const body = await createActors({ riders: 100, restaurants: 20, customers: 300, near, rider_capacity: 2 });
    expect(body.riders).toHaveLength(100);
    expect(body.customers).toHaveLength(300);
    expect(new Set(body.riders.map((r: { id: string }) => r.id)).size).toBe(100);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('defaults to capacity 2 and handles an empty request', async () => {
    const body = await createActors({ riders: 1, near });
    expect(body.riders[0].capacity).toBe(2);

    const empty = await http.post('/api/eval/actors').send({}).expect(201);
    expect(empty.body).toEqual({ riders: [], restaurants: [], customers: [] });
  });

  it('creates nothing when the request is invalid', async () => {
    // Scoped to eval accounts: other test files create ordinary users in parallel.
    const evalUsers = () => prisma.user.count({ where: { email: { endsWith: '@eval.local' } } });
    const before = await evalUsers();
    await http.post('/api/eval/actors').send({ riders: 5, customers: -1 }).expect(400);
    expect(await evalUsers()).toBe(before);
  });
});
