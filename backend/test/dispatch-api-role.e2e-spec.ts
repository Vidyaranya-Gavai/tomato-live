import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { DISPATCH_QUEUE } from '../src/dispatch/dispatch.constants.js';
import { DispatchQueue } from '../src/dispatch/dispatch.queue.js';
import { DispatchWorld, dispatchViolations } from './support/dispatch-world.js';

// A process started with PROCESS_ROLE=api serves requests and queues work; it never does the work.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'api';
  process.env.QUEUE_PREFIX = 'tomato-e2e-dispatch-api';
});

describe('dispatch on an API-only process (e2e)', () => {
  let world: DispatchWorld;
  let dispatchQueue: Queue;

  const setStatus = (orderId: string, token: string, status: string) =>
    request(world.app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status });

  beforeAll(async () => {
    world = await DispatchWorld.start();
    dispatchQueue = world.app.get(getQueueToken(DISPATCH_QUEUE));
  });

  afterAll(async () => {
    await world.cleanup();
  });

  it('queues a dispatch job when an order becomes READY, and leaves it for a worker', async () => {
    const pickup = DispatchWorld.arena();
    const rider = await world.rider(DispatchWorld.north(pickup, 300));
    const orderId = await world.order(pickup, { status: 'ACCEPTED' });

    const res = await setStatus(orderId, await world.restaurantToken(), 'READY').expect(200);
    expect(res.body.status).toBe('READY');

    const job = await dispatchQueue.getJob(`dispatch-${orderId}`);
    expect(job).toBeDefined();
    expect(job!.data).toEqual({ orderId });
    expect(await job!.getState()).toBe('waiting');

    // No worker lives in this process, so nothing happens to the order.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await dispatchQueue.getJob(`dispatch-${orderId}`)).toBeDefined();
    expect(await world.prisma.offer.count({ where: { orderId } })).toBe(0);
    expect((await world.prisma.rider.findUniqueOrThrow({ where: { id: rider.id } })).reserved).toBe(0);
  });

  it('queues nothing for the other status changes', async () => {
    const pickup = DispatchWorld.arena();
    const orderId = await world.order(pickup, { status: 'ACCEPTED' });

    await setStatus(orderId, await world.restaurantToken(), 'CANCELLED').expect(200);

    expect(await dispatchQueue.getJob(`dispatch-${orderId}`)).toBeUndefined();
  });

  it('an order already queued is not queued again', async () => {
    const orderId = await world.order(DispatchWorld.arena());
    const queue = world.app.get(DispatchQueue);

    await queue.enqueueDispatch(orderId);
    await queue.enqueueDispatch(orderId);

    const jobs = await dispatchQueue.getJobs(['waiting']);
    expect(jobs.filter((job) => job.data.orderId === orderId)).toHaveLength(1);
  });

  afterEach(async () => {
    expect(
      await dispatchViolations(world.prisma, { riderIds: world.checkedRiderIds, orderIds: world.orderIds }),
    ).toEqual([]);
  });
});

describe('dispatch when the queue is unavailable (e2e)', () => {
  let world: DispatchWorld;

  beforeAll(async () => {
    world = await DispatchWorld.start((builder) =>
      builder.overrideProvider(DispatchQueue).useValue({
        enqueueDispatch: vi.fn().mockRejectedValue(new Error('Redis is down')),
        scheduleOfferTimeout: vi.fn(),
      }),
    );
  });

  afterAll(async () => {
    await world.cleanup();
  });

  // The order really is READY by then; failing the request would tell the restaurant it was not,
  // and the recovery sweep queues the dispatch later.
  it('still moves the order to READY', async () => {
    const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });

    const res = await request(world.app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${await world.restaurantToken()}`)
      .send({ status: 'READY' })
      .expect(200);

    expect(res.body.status).toBe('READY');
    expect((await world.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('READY');
  });
});
