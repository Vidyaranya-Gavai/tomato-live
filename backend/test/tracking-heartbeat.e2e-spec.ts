import type { AddressInfo } from 'node:net';
import { DispatchWorld, type Point } from './support/dispatch-world.js';
import { SseClient } from './support/sse-client.js';

// Streams reload every second here, so what depends on the clock can be seen within a test. (The other
// tracking suite uses a 60 s heartbeat, so that everything it sees comes from announcements and pings.)
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'api';
  process.env.QUEUE_PREFIX = 'tomato-e2e-trackhb';
  process.env.TRACK_HEARTBEAT_SECONDS = '1';
  process.env.TRACK_MIN_EMIT_INTERVAL_MS = '100';
});

describe('live order tracking: the heartbeat (e2e)', { timeout: 30_000 }, () => {
  let world: DispatchWorld;
  let base: string;
  const clients: SseClient[] = [];

  beforeAll(async () => {
    world = await DispatchWorld.start();
    await world.app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(world.app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });

  afterAll(async () => {
    await world.cleanup();
  });

  async function follow(orderId: string): Promise<SseClient> {
    const client = await SseClient.open(`${base}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${await world.customerToken()}` },
    });
    clients.push(client);
    expect(client.status).toBe(200);
    await client.waitFor('the snapshot', (e) => e.event === 'snapshot');
    return client;
  }

  const south = (p: Point, metres: number) => DispatchWorld.north(p, -metres);

  it('keeps a quiet stream alive with a comment every heartbeat', async () => {
    const p = DispatchWorld.arena();
    const rider = await world.rider(south(p, 800));
    // A rider who has the order and is not moving: nothing changes, so nothing to send but the keepalive.
    const orderId = await world.order(p, { status: 'READY', riderId: rider.id });
    const customer = await follow(orderId);

    await eventually(() => customer.comments.length >= 3, 6_000);
    expect(customer.comments.every((c) => c === 'keepalive')).toBe(true);
    expect(customer.names).toEqual(['snapshot']);
  });

  it('counts the estimate down by itself while the kitchen is cooking', async () => {
    const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED', acceptedAt: new Date() });
    const customer = await follow(orderId);
    const first = (await customer.nextEvent('eta')).data;
    const second = (await customer.nextEvent('eta')).data;

    expect(first.phase).toBe('preparing');
    // About a second apart, so the ETA is about a second lower.
    const drop = first.eta_seconds - second.eta_seconds;
    expect(drop).toBeGreaterThanOrEqual(1);
    expect(drop).toBeLessThanOrEqual(3);
  });

  it('notices a change nobody announced, at the next heartbeat', async () => {
    const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
    const customer = await follow(orderId);

    // The database changes and no announcement is made, as if the publish had been lost.
    await world.prisma.order.update({ where: { id: orderId }, data: { status: 'READY', readyAt: new Date() } });

    const seen = await customer.waitFor('status READY', (e) => e.event === 'status' && e.data.status === 'READY', 4_000);
    expect(seen.data.phase).toBe('finding_rider');
  });

  it('stops sending anything once the customer has gone', async () => {
    const orderId = await world.order(DispatchWorld.arena(), { status: 'ACCEPTED' });
    const customer = await follow(orderId);
    customer.close();
    const seen = customer.events.length + customer.comments.length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(customer.events.length + customer.comments.length).toBe(seen);
  });
});

async function eventually(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
