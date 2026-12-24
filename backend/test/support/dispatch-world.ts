import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/app.setup.js';
import { TokenService } from '../../src/auth/token.service.js';
import { PrismaService } from '../../src/db/prisma.service.js';
import { DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE } from '../../src/dispatch/dispatch.constants.js';
import type { OrderStatus } from '../../src/generated/prisma/enums.js';
import { LocationService } from '../../src/location/location.service.js';
import { LocationStore } from '../../src/location/location.store.js';

const METRES_PER_DEGREE_LAT = 111_320;

export interface Point {
  lat: number;
  lng: number;
}

// A small city for one dispatch suite: one customer, one restaurant, and as many riders and
// orders as a test asks for, all created straight in the database so a test can put a rider at an
// exact distance from the pickup or give them exactly the load it needs. Everything is
// removed again by cleanup().
//
// Each call to arena() returns a place 55 km from every other, so riders left in Redis by one
// test can never be found by another test's search (the widest search is 8 km).
export class DispatchWorld {
  private static arenaCount = 0;

  readonly riderIds: string[] = [];
  readonly orderIds: string[] = [];
  // Riders given a load or reservations by hand have counters with no offers or orders behind
  // them, so the bookkeeping check (see dispatchViolations) must not hold them to it.
  private readonly handSet = new Set<string>();
  private readonly userIds: string[] = [];
  private readonly restaurantIds: string[] = [];
  private customerId?: string;
  private restaurantId?: string;
  private restaurantOwnerId?: string;
  private adminId?: string;

  private constructor(
    readonly app: INestApplication,
    readonly prisma: PrismaService,
    readonly store: LocationStore,
    private readonly location: LocationService,
    private readonly tokens: TokenService,
  ) {}

  // Builds the application. The suite sets the environment (PROCESS_ROLE, QUEUE_PREFIX, timings)
  // beforehand, with vi.hoisted, because configuration is read once at boot.
  static async start(configure?: (builder: TestingModuleBuilder) => TestingModuleBuilder): Promise<DispatchWorld> {
    const builder = Test.createTestingModule({ imports: [AppModule] });
    const moduleRef = await (configure ? configure(builder) : builder).compile();
    const app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    await app.init();
    const world = new DispatchWorld(
      app,
      app.get(PrismaService),
      app.get(LocationStore),
      app.get(LocationService),
      app.get(TokenService),
    );
    await world.createPeople();
    return world;
  }

  // A fresh place to run one test in.
  static arena(): Point {
    DispatchWorld.arenaCount += 1;
    return { lat: 20 + DispatchWorld.arenaCount * 0.5, lng: 75 };
  }

  // The point `metresNorth` metres north of `origin`.
  static north(origin: Point, metresNorth: number): Point {
    return { lat: origin.lat + metresNorth / METRES_PER_DEGREE_LAT, lng: origin.lng };
  }

  private async createPeople(): Promise<void> {
    const customerId = randomUUID();
    const ownerId = randomUUID();
    const restaurantId = randomUUID();
    await this.prisma.user.createMany({
      data: [
        { id: customerId, role: 'CUSTOMER', name: 'Dispatch Customer', email: `e2e-dispatch-c-${customerId}@test.local`, passwordHash: '!' },
        { id: ownerId, role: 'RESTAURANT', name: 'Dispatch Owner', email: `e2e-dispatch-o-${ownerId}@test.local`, passwordHash: '!' },
      ],
    });
    await this.prisma.restaurant.create({
      data: { id: restaurantId, ownerUserId: ownerId, name: 'Dispatch Kitchen', lat: 0, lng: 0 },
    });
    this.userIds.push(customerId, ownerId);
    this.restaurantIds.push(restaurantId);
    this.customerId = customerId;
    this.restaurantId = restaurantId;
    this.restaurantOwnerId = ownerId;
  }

  // A rider. By default online, capacity 2, nothing carried, and heard from just now at `at`.
  // `silentForMs` makes their last ping that long ago; `at: null` means no position at all.
  async rider(
    at: Point | null,
    options: {
      capacity?: number;
      status?: 'ONLINE' | 'OFFLINE';
      activeLoad?: number;
      reserved?: number;
      silentForMs?: number;
    } = {},
  ): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    await this.prisma.user.create({
      data: { id, role: 'RIDER', name: 'Dispatch Rider', email: `e2e-dispatch-r-${id}@test.local`, passwordHash: '!' },
    });
    await this.prisma.rider.create({
      data: {
        id,
        capacity: options.capacity ?? 2,
        status: options.status ?? 'ONLINE',
        activeLoad: options.activeLoad ?? 0,
        reserved: options.reserved ?? 0,
      },
    });
    this.userIds.push(id);
    this.riderIds.push(id);
    if (options.activeLoad || options.reserved) this.handSet.add(id);
    if (at && !options.silentForMs) {
      await this.location.seed([{ id, lat: at.lat, lng: at.lng }]);
    } else if (at) {
      const heardAt = Date.now() - options.silentForMs!;
      await this.store.record(id, { lat: at.lat, lng: at.lng, recordedAtMs: heardAt }, heardAt, 60_000);
    }
    return { id, token: (await this.tokens.issue({ id, role: 'RIDER' })).accessToken };
  }

  // An order with its pickup at `pickup`, by default already READY and paid for, with no rider.
  async order(
    pickup: Point,
    options: { status?: OrderStatus; riderId?: string; paymentStatus?: 'PENDING' | 'PAID'; acceptedAt?: Date } = {},
  ): Promise<string> {
    const order = await this.prisma.order.create({
      data: {
        customerId: this.customerId!,
        restaurantId: this.restaurantId!,
        riderId: options.riderId ?? null,
        status: options.status ?? 'READY',
        paymentStatus: options.paymentStatus ?? 'PAID',
        acceptedAt: options.acceptedAt,
        items: [{ name: 'Test dish', quantity: 1, price: 100 }],
        total: 100,
        pickupLat: pickup.lat,
        pickupLng: pickup.lng,
        dropoffLat: pickup.lat + 0.01,
        dropoffLng: pickup.lng,
      },
    });
    this.orderIds.push(order.id);
    return order.id;
  }

  // The riders whose counters must match their offers and orders.
  get checkedRiderIds(): string[] {
    return this.riderIds.filter((id) => !this.handSet.has(id));
  }

  customerToken = async (): Promise<string> =>
    (await this.tokens.issue({ id: this.customerId!, role: 'CUSTOMER' })).accessToken;

  restaurantToken = async (): Promise<string> =>
    (await this.tokens.issue({ id: this.restaurantOwnerId!, role: 'RESTAURANT' })).accessToken;

  // Another signed-in user who has nothing to do with this world's orders (a different customer, say).
  async stranger(role: 'CUSTOMER' | 'RIDER' | 'RESTAURANT' = 'CUSTOMER'): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    await this.prisma.user.create({
      data: { id, role, name: 'Dispatch Stranger', email: `e2e-dispatch-s-${id}@test.local`, passwordHash: '!' },
    });
    this.userIds.push(id);
    return { id, token: (await this.tokens.issue({ id, role })).accessToken };
  }

  // An admin, created on first use. (Only admins may cancel an order that is already READY.)
  async adminToken(): Promise<string> {
    if (!this.adminId) {
      this.adminId = randomUUID();
      await this.prisma.user.create({
        data: { id: this.adminId, role: 'ADMIN', name: 'Dispatch Admin', email: `e2e-dispatch-a-${this.adminId}@test.local`, passwordHash: '!' },
      });
      this.userIds.push(this.adminId);
    }
    return (await this.tokens.issue({ id: this.adminId, role: 'ADMIN' })).accessToken;
  }

  // Stops the queues and empties them. A worker still running while rows are deleted can add one
  // back (an order event, an offer) and make the deletes fail on a foreign key, which leaves the
  // whole suite's data behind. So: pause, let jobs already running finish, then discard the rest.
  private async quiesceQueues(): Promise<void> {
    for (const name of [DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE]) {
      const queue = this.app.get<Queue>(getQueueToken(name));
      await queue.pause();
      const deadline = Date.now() + 5_000;
      while ((await queue.getActiveCount()) > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await queue.obliterate({ force: true });
    }
  }

  // Removes everything this world created. Each step runs even if an earlier one failed, so one
  // problem cannot leave the rest of the data behind in the shared database.
  async cleanup(): Promise<void> {
    const failures: unknown[] = [];
    const step = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        failures.push(error);
      }
    };

    await step(() => this.quiesceQueues());
    await step(() => this.store.remove(this.riderIds));
    await step(() => this.prisma.orderEvent.deleteMany({ where: { orderId: { in: this.orderIds } } }));
    await step(() => this.prisma.offer.deleteMany({ where: { orderId: { in: this.orderIds } } }));
    await step(() => this.prisma.order.deleteMany({ where: { id: { in: this.orderIds } } }));
    await step(() => this.prisma.rider.deleteMany({ where: { id: { in: this.riderIds } } }));
    await step(() => this.prisma.restaurant.deleteMany({ where: { id: { in: this.restaurantIds } } }));
    await step(() => this.prisma.idempotencyKey.deleteMany({ where: { customerId: { in: this.userIds } } }));
    await step(() => this.prisma.user.deleteMany({ where: { id: { in: this.userIds } } }));
    await step(() => this.app.close());

    if (failures.length > 0) throw new AggregateError(failures, 'cleanup of the dispatch test data failed');
  }
}

// Breaks of the dispatch rules among the given riders and orders. Empty means all is well.
// Every dispatch test ends by asserting this is empty, whatever else it checks, because these
// are the guarantees the brief is about:
//   - an order never has two live offers
//   - a rider's `reserved` is exactly their pending offers
//   - a rider's `active_load` is exactly the undelivered orders they hold
//   - nobody is over capacity
//   - an order with a rider has that rider's accepted offer, and nobody else's
export async function dispatchViolations(
  prisma: PrismaService,
  scope: { riderIds: string[]; orderIds: string[] },
): Promise<string[]> {
  const found: string[] = [];

  const doubled = await prisma.$queryRaw<{ order_id: string; live: number }[]>`
    SELECT order_id, count(*)::int AS live
    FROM offers
    WHERE status IN ('PENDING', 'ACCEPTED') AND order_id = ANY(${scope.orderIds}::uuid[])
    GROUP BY order_id
    HAVING count(*) > 1`;
  for (const row of doubled) found.push(`order ${row.order_id} has ${row.live} live offers`);

  const riders = await prisma.$queryRaw<
    { id: string; capacity: number; reserved: number; active_load: number; pending: number; carrying: number }[]
  >`
    SELECT r.id, r.capacity, r.reserved, r.active_load,
      (SELECT count(*)::int FROM offers o WHERE o.rider_id = r.id AND o.status = 'PENDING') AS pending,
      (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS carrying
    FROM riders r
    WHERE r.id = ANY(${scope.riderIds}::uuid[])`;
  for (const r of riders) {
    if (r.reserved !== r.pending) found.push(`rider ${r.id}: reserved=${r.reserved} but ${r.pending} pending offers`);
    if (r.active_load !== r.carrying) found.push(`rider ${r.id}: active_load=${r.active_load} but carries ${r.carrying}`);
    if (r.reserved + r.active_load > r.capacity) {
      found.push(`rider ${r.id}: ${r.reserved} + ${r.active_load} is over capacity ${r.capacity}`);
    }
  }

  const unmatched = await prisma.$queryRaw<{ id: string }[]>`
    SELECT o.id
    FROM orders o
    WHERE o.id = ANY(${scope.orderIds}::uuid[])
      AND o.rider_id IS NOT NULL
      -- A cancelled order keeps the name of the rider it had; only orders still in play must match.
      AND o.status IN ('READY', 'PICKED_UP')
      AND NOT EXISTS (
        SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED'
      )`;
  for (const row of unmatched) found.push(`order ${row.id} has a rider but no accepted offer from them`);

  const stray = await prisma.$queryRaw<{ id: string }[]>`
    SELECT f.id
    FROM offers f
    JOIN orders o ON o.id = f.order_id
    WHERE f.order_id = ANY(${scope.orderIds}::uuid[])
      AND f.status = 'ACCEPTED'
      AND o.rider_id IS DISTINCT FROM f.rider_id`;
  for (const row of stray) found.push(`offer ${row.id} is accepted but its order belongs to someone else`);

  return found;
}
