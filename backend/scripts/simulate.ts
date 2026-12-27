// Simulator (G2): a whole city's worth of orders and moving riders, driven through the public API only.
//
//   node scripts/simulate.ts [--url=http://localhost:3000] [--riders=100] [--orders=200] [--restaurants=10]
//                            [--duration=120] [--speed=50] [--capacity=2] [--reject-rate=0.03] [--ignore-rate=0.03]
//                            [--max-wait=300] [--near=19.076,72.8777] [--secret=...]
//
// What it does:
//   1. Creates riders, restaurants and customers with POST /api/eval/actors, around --near.
//   2. Every rider runs its own loop: moves, pings its position, polls its offers, accepts (a few reject, a few let
//      the offer lapse so the 30 s timeout runs), drives to the restaurant, marks PICKED_UP, drives to the customer,
//      marks DELIVERED.
//   3. Orders are placed evenly over --duration seconds. Each one: create (some twice at once with the same
//      Idempotency-Key), pay with a signed webhook (some delivered twice), the restaurant accepts, cooks for a few
//      seconds, marks READY. Dispatch does the rest.
//   4. When every order is delivered, or --max-wait seconds after the last one was placed, it checks the results.
//
// What it checks (exit code 1 if any fails):
//   - no order was accepted by two riders (double assignment);
//   - every order's final rider is the one whose accept succeeded;
//   - a rider never holds more pending offers plus orders than its capacity;
//   - duplicate creates return the same order; duplicate webhooks are not applied twice;
//   - no 5xx responses.
//
// It runs by default around Mumbai, far from the eval hook's default centre (Pune), so leftover simulator orders can never
// be offered to anyone else's riders (dispatch searches at most 8 km). If SIM_ADMIN_EMAIL and SIM_ADMIN_PASSWORD are set,
// orders left undelivered at the end are closed by an admin, so nothing is left in play.
//
// Uses only Node built-ins (Node 24 runs this TypeScript file directly).
import { createHmac, randomUUID } from 'node:crypto';

// ---------------------------------------------------------------- options

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const num = (name: string, fallback: number) => {
  const raw = flag(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${name} must be a number`);
  return value;
};
const [nearLat, nearLng] = (flag('near') ?? '19.076,72.8777').split(',').map(Number);

const opt = {
  url: (flag('url') ?? process.env.API_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  riders: num('riders', 100),
  orders: num('orders', 200),
  restaurants: num('restaurants', 10),
  // Seconds over which the orders are placed.
  duration: num('duration', 120),
  // Simulated rider speed in m/s. Faster than real life, so a run finishes in minutes.
  speed: num('speed', 50),
  capacity: num('capacity', 2),
  rejectRate: num('reject-rate', 0.03),
  ignoreRate: num('ignore-rate', 0.03),
  // Seconds to wait after the last order is placed for everything to be delivered.
  maxWait: num('max-wait', 300),
  pingEverySec: num('ping-every', 3),
  pollEverySec: num('poll-every', 1.5),
  near: { lat: nearLat, lng: nearLng },
  secret: flag('secret') ?? process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
};

// ---------------------------------------------------------------- small helpers

type Point = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min: number, max: number) => min + Math.random() * (max - min);
const M_PER_DEG = 111_320;

function distanceM(a: Point, b: Point): number {
  const x = (b.lng - a.lng) * M_PER_DEG * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  const y = (b.lat - a.lat) * M_PER_DEG;
  return Math.hypot(x, y);
}

// `metres` from `from` towards `to`, or `to` itself if it is closer than that.
function stepTowards(from: Point, to: Point, metres: number): Point {
  const d = distanceM(from, to);
  if (d <= metres) return { ...to };
  const f = metres / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

function headingDeg(from: Point, to: Point): number {
  const x = (to.lng - from.lng) * Math.cos(((from.lat + to.lat) / 2) * (Math.PI / 180));
  const y = to.lat - from.lat;
  return Math.round(((Math.atan2(x, y) * 180) / Math.PI + 360) % 360);
}

function scatter(centre: Point, radiusM: number): Point {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return {
    lat: centre.lat + (r * Math.cos(t)) / M_PER_DEG,
    lng: centre.lng + (r * Math.sin(t)) / (M_PER_DEG * Math.cos(centre.lat * (Math.PI / 180))),
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
const secs = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);

// ---------------------------------------------------------------- HTTP with stats

interface RouteStats {
  count: number;
  statuses: Map<number, number>;
  latencies: number[];
}
const stats = new Map<string, RouteStats>();
// Requests that got no HTTP response at all (connection reset, DNS, timeout), with the reason.
const networkErrors: string[] = [];

interface Reply {
  status: number;
  body: any;
}

async function http(
  label: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const started = performance.now();
  let status = 0;
  let body: any = null;
  try {
    const res = await fetch(opt.url + path, {
      method,
      headers: {
        ...(options.body !== undefined || options.raw !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    const text = await res.text();
    body = text ? safeJson(text) : null;
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
    const message = (error instanceof Error ? error.message : String(error)) + cause;
    networkErrors.push(`${label}: ${message}`);
    body = { error: { code: 'NETWORK', message } };
  }
  const route: RouteStats = stats.get(label) ?? { count: 0, statuses: new Map(), latencies: [] };
  route.count += 1;
  route.statuses.set(status, (route.statuses.get(status) ?? 0) + 1);
  route.latencies.push(performance.now() - started);
  stats.set(label, route);
  return { status, body };
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------- shared state and findings

interface SimOrder {
  index: number;
  id?: string;
  customerToken: string;
  placedAt?: number;
  readyAt?: number;
  // Riders whose accept returned 200 for this order.
  acceptedBy: Set<string>;
  assignedAt?: number;
  deliveredAt?: number;
  failed?: string;
}

const orders: SimOrder[] = [];
const byId = new Map<string, SimOrder>();
const violations: string[] = [];
const notes: string[] = [];
const counters = {
  offersSeen: 0,
  accepted: 0,
  rejected: 0,
  ignored: 0,
  acceptRefused: 0,
  pickedUp: 0,
  delivered: 0,
  duplicateCreates: 0,
  duplicateWebhooks: 0,
};
let running = true;

function violation(message: string) {
  if (violations.length < 50) console.error(`  VIOLATION: ${message}`);
  violations.push(message);
}

// ---------------------------------------------------------------- riders

interface Job {
  orderId: string;
  pickup: Point;
  dropoff: Point;
  phase: 'to_pickup' | 'to_dropoff';
}

async function riderLoop(rider: { id: string; token: string }, start: Point) {
  let pos = start;
  let heading = 0;
  let wander = scatter(opt.near, 2_500);
  const jobs: Job[] = [];
  const seen = new Set<string>();
  let lastPing = 0;
  let lastPoll = 0;
  let lastMove = performance.now();
  const tickMs = 500;

  // Spread the riders' first requests out.
  await sleep(Math.random() * 1_000);

  while (running) {
    const now = performance.now();
    const dt = (now - lastMove) / 1000;
    lastMove = now;

    // Move: towards the current job's target, or wander while idle.
    const job = jobs[0];
    const target = job ? (job.phase === 'to_pickup' ? job.pickup : job.dropoff) : wander;
    const next = stepTowards(pos, target, opt.speed * dt);
    if (distanceM(pos, next) > 1) heading = headingDeg(pos, next);
    pos = next;
    if (!job && distanceM(pos, wander) < 5) wander = scatter(opt.near, 2_500);

    // Arrived at the restaurant or the customer.
    if (job && distanceM(pos, target) < 5) {
      if (job.phase === 'to_pickup') {
        const res = await http('POST status PICKED_UP', 'POST', `/api/orders/${job.orderId}/status`, {
          token: rider.token,
          body: { status: 'PICKED_UP' },
        });
        if (res.status === 200) {
          job.phase = 'to_dropoff';
          counters.pickedUp += 1;
        } else {
          notes.push(`rider ${rider.id.slice(0, 8)} could not pick up ${job.orderId.slice(0, 8)}: ${res.status} ${res.body?.error?.code}`);
          jobs.shift();
        }
      } else {
        const res = await http('POST status DELIVERED', 'POST', `/api/orders/${job.orderId}/status`, {
          token: rider.token,
          body: { status: 'DELIVERED' },
        });
        if (res.status === 200) {
          counters.delivered += 1;
          const order = byId.get(job.orderId);
          if (order) order.deliveredAt = Date.now();
        } else {
          notes.push(`rider ${rider.id.slice(0, 8)} could not deliver ${job.orderId.slice(0, 8)}: ${res.status} ${res.body?.error?.code}`);
        }
        jobs.shift();
      }
    }

    // Ping.
    if (now - lastPing >= opt.pingEverySec * 1000) {
      lastPing = now;
      await http('POST location', 'POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: pos.lat, lng: pos.lng, heading, speed: jobs.length > 0 ? opt.speed : 0 },
      });
    }

    // Poll offers and answer new ones.
    if (now - lastPoll >= opt.pollEverySec * 1000) {
      lastPoll = now;
      const res = await http('GET offers', 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      const offers: { offer_id: string; order_id: string; pickup: Point; dropoff: Point }[] = res.status === 200 ? res.body.offers : [];
      // Pending offers hold a slot each, as do the orders this rider carries. Together they must fit.
      if (offers.length + jobs.length > opt.capacity) {
        violation(`rider ${rider.id} holds ${jobs.length} order(s) and ${offers.length} pending offer(s), capacity ${opt.capacity}`);
      }
      for (const offer of offers) {
        if (seen.has(offer.offer_id)) continue;
        seen.add(offer.offer_id);
        counters.offersSeen += 1;
        const roll = Math.random();
        if (roll < opt.ignoreRate) {
          counters.ignored += 1; // let it lapse: the 30 s timeout moves the order on
          continue;
        }
        if (roll < opt.ignoreRate + opt.rejectRate) {
          await http('POST reject', 'POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/reject`, { token: rider.token });
          counters.rejected += 1;
          continue;
        }
        const accept = await http('POST accept', 'POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          token: rider.token,
        });
        if (accept.status === 200) {
          counters.accepted += 1;
          const order = byId.get(offer.order_id);
          if (order) {
            order.acceptedBy.add(rider.id);
            order.assignedAt ??= Date.now();
            if (order.acceptedBy.size > 1) violation(`order ${offer.order_id} accepted by ${order.acceptedBy.size} riders`);
          }
          jobs.push({ orderId: offer.order_id, pickup: offer.pickup, dropoff: offer.dropoff, phase: 'to_pickup' });
        } else {
          counters.acceptRefused += 1;
        }
      }
    }

    await sleep(tickMs);
  }
}

// ---------------------------------------------------------------- orders

function signed(orderId: string, amount: number, eventId = `evt_sim_${randomUUID()}`) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const ts = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', opt.secret).update(`${ts}.${raw}`).digest('hex');
  return { raw, headers: { 'x-signature': `t=${ts},v1=${signature}` }, eventId };
}

async function orderFlow(order: SimOrder, restaurant: { id: string; token: string }, startAfterMs: number) {
  await sleep(startAfterMs);
  const key = randomUUID();
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Sim thali', qty: 1 + (order.index % 3), price: 180 }] };
  const create = () =>
    http('POST orders', 'POST', '/api/orders', { token: order.customerToken, body, headers: { 'idempotency-key': key } });

  // Every 10th order is sent twice at once with the same key: both must get the same order.
  let created: Reply;
  if (order.index % 10 === 0) {
    const [a, b] = await Promise.all([create(), create()]);
    counters.duplicateCreates += 1;
    if (a.body?.id && b.body?.id && a.body.id !== b.body.id) violation(`same Idempotency-Key gave two orders: ${a.body.id}, ${b.body.id}`);
    created = a.status === 201 || a.status === 200 ? a : b;
  } else {
    created = await create();
  }
  if (!created.body?.id) {
    order.failed = `create ${created.status} ${created.body?.error?.code ?? ''}`;
    return;
  }
  order.id = created.body.id;
  order.placedAt = Date.now();
  byId.set(created.body.id, order);
  const orderId: string = created.body.id;
  const amount = Number(created.body.total);

  // Pay. Every 10th webhook is delivered twice (the same event id), as a provider retrying would.
  const payment = signed(orderId, amount);
  const paid = await http('POST webhook', 'POST', '/api/payments/webhook', { raw: payment.raw, headers: payment.headers });
  if (paid.status !== 200) {
    order.failed = `payment ${paid.status} ${JSON.stringify(paid.body)}`;
    return;
  }
  if (order.index % 10 === 5) {
    const again = signed(orderId, amount, payment.eventId);
    const replay = await http('POST webhook (replay)', 'POST', '/api/payments/webhook', { raw: again.raw, headers: again.headers });
    counters.duplicateWebhooks += 1;
    if (replay.status !== 200 || replay.body?.status !== 'duplicate') {
      violation(`replayed webhook for ${orderId} was not reported as a duplicate: ${replay.status} ${JSON.stringify(replay.body)}`);
    }
  }

  const move = async (status: string) =>
    http(`POST status ${status}`, 'POST', `/api/orders/${orderId}/status`, { token: restaurant.token, body: { status } });
  const accepted = await move('ACCEPTED');
  if (accepted.status !== 200) {
    order.failed = `accept ${accepted.status} ${accepted.body?.error?.code ?? ''}`;
    return;
  }
  await sleep(rand(2_000, 8_000)); // cooking
  const ready = await move('READY');
  if (ready.status !== 200) {
    order.failed = `ready ${ready.status} ${ready.body?.error?.code ?? ''}`;
    return;
  }
  order.readyAt = Date.now();
}

// ---------------------------------------------------------------- run

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

async function main() {
  console.log(`Simulating against ${opt.url}`);
  console.log(
    `  ${opt.riders} riders (capacity ${opt.capacity}, ${opt.speed} m/s), ${opt.restaurants} restaurants, ${opt.orders} orders over ${opt.duration} s, ` +
      `around ${opt.near.lat},${opt.near.lng}; ${Math.round(opt.rejectRate * 100)}% of offers rejected, ${Math.round(opt.ignoreRate * 100)}% left to lapse`,
  );

  const actors = await http('POST eval/actors', 'POST', '/api/eval/actors', {
    body: {
      riders: opt.riders,
      restaurants: opt.restaurants,
      customers: opt.orders,
      near: opt.near,
      rider_capacity: opt.capacity,
    },
  });
  if (actors.status !== 201) throw new Error(`POST /api/eval/actors failed: ${actors.status} ${JSON.stringify(actors.body)}`);
  const { riders, restaurants, customers } = actors.body as {
    riders: { id: string; token: string }[];
    restaurants: { id: string; token: string }[];
    customers: { id: string; token: string }[];
  };
  console.log(`  created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  const t0 = Date.now();
  const riderLoops = riders.map((r) => riderLoop(r, scatter(opt.near, 2_500)));

  // Place the orders evenly over the duration.
  const gap = (opt.duration * 1000) / Math.max(1, opt.orders);
  for (let i = 0; i < opt.orders; i++) {
    orders.push({ index: i, customerToken: customers[i].token, acceptedBy: new Set() });
  }
  const flows = orders.map((o, i) => orderFlow(o, restaurants[i % restaurants.length], i * gap));

  // Progress, every 10 s, until everything is delivered or the wait runs out.
  const progress = setInterval(() => {
    const placed = orders.filter((o) => o.id).length;
    const ready = orders.filter((o) => o.readyAt).length;
    const assigned = orders.filter((o) => o.acceptedBy.size > 0).length;
    console.log(
      `  t=${Math.round((Date.now() - t0) / 1000)}s placed ${placed}, ready ${ready}, assigned ${assigned}, picked up ${counters.pickedUp}, ` +
        `delivered ${counters.delivered}, offers ${counters.offersSeen} (accepted ${counters.accepted}, rejected ${counters.rejected}, ` +
        `left to lapse ${counters.ignored}, refused ${counters.acceptRefused})`,
    );
  }, 10_000);

  await Promise.all(flows);
  const lastPlaced = Date.now();
  const live = () => orders.filter((o) => o.id && !o.failed && !o.deliveredAt).length;
  while (live() > 0 && Date.now() - lastPlaced < opt.maxWait * 1000) await sleep(1_000);
  running = false;
  clearInterval(progress);
  await Promise.all(riderLoops);
  const elapsedS = Math.round((Date.now() - t0) / 1000);

  // ---- verify against the server's own view of every order
  console.log('\nChecking every order with GET /api/orders/:id ...');
  const final = new Map<string, any>();
  await pool(
    orders.filter((o) => o.id),
    20,
    async (o) => {
      const res = await http('GET order', 'GET', `/api/orders/${o.id}`, { token: o.customerToken });
      if (res.status === 200) final.set(o.id!, res.body);
    },
  );
  const byStatus = new Map<string, number>();
  for (const o of orders) {
    if (!o.id) continue;
    const server = final.get(o.id);
    if (!server) continue;
    byStatus.set(server.status, (byStatus.get(server.status) ?? 0) + 1);
    if (o.acceptedBy.size === 1) {
      const [rider] = [...o.acceptedBy];
      if (server.rider_id !== rider) violation(`order ${o.id}: accepted by ${rider} but the server says rider ${server.rider_id}`);
    }
    if (o.acceptedBy.size === 0 && server.rider_id) {
      violation(`order ${o.id}: the server names rider ${server.rider_id}, but no accept succeeded`);
    }
  }

  // ---- clean up what is still in play, if an admin is available
  const leftovers = orders.filter((o) => o.id && !['DELIVERED', 'CANCELLED'].includes(final.get(o.id)?.status));
  if (leftovers.length > 0) {
    const email = process.env.SIM_ADMIN_EMAIL;
    const password = process.env.SIM_ADMIN_PASSWORD;
    if (email && password) {
      const login = await http('POST auth/login', 'POST', '/api/auth/login', { body: { email, password } });
      const admin = login.body?.access_token as string | undefined;
      if (admin) {
        await pool(leftovers, 10, async (o) => {
          const status = final.get(o.id!)?.status;
          const to = status === 'PICKED_UP' ? 'DELIVERED' : 'CANCELLED';
          await http('POST status (cleanup)', 'POST', `/api/orders/${o.id}/status`, {
            token: admin,
            body: { status: to, ...(to === 'CANCELLED' && { reason: 'Simulator cleanup' }) },
          });
        });
        console.log(`  closed ${leftovers.length} unfinished order(s) as admin`);
      } else {
        console.log(`  admin login failed (${login.status}); ${leftovers.length} order(s) left in play`);
      }
    } else {
      console.log(`  ${leftovers.length} order(s) still in play; set SIM_ADMIN_EMAIL and SIM_ADMIN_PASSWORD to close them`);
    }
  }

  // ---- report
  const assignWait = orders.filter((o) => o.readyAt && o.assignedAt).map((o) => o.assignedAt! - o.readyAt!);
  const endToEnd = orders.filter((o) => o.placedAt && o.deliveredAt).map((o) => o.deliveredAt! - o.placedAt!);
  const failed = orders.filter((o) => o.failed);
  const serverErrors = [...stats.entries()].flatMap(([label, s]) =>
    [...s.statuses.entries()].filter(([code]) => code >= 500).map(([code, n]) => `${label}: ${n} x ${code}`),
  );
  const limited = [...stats.entries()].flatMap(([label, s]) => (s.statuses.get(429) ? [`${label}: ${s.statuses.get(429)} x 429`] : []));
  for (const e of serverErrors) violation(`server error: ${e}`);
  const totalRequests = [...stats.values()].reduce((sum, s) => sum + s.count, 0);
  // A few dropped connections over thousands of requests are the network; more than 0.5% means the server was down.
  if (networkErrors.length > totalRequests * 0.005) {
    violation(`${networkErrors.length} of ${totalRequests} requests got no response`);
  }

  console.log(`\n=== Result after ${elapsedS} s ===`);
  console.log(`Orders: ${orders.length} requested, ${orders.filter((o) => o.id).length} placed, ${failed.length} failed before READY`);
  console.log(`Final status: ${[...byStatus.entries()].map(([s, n]) => `${s} ${n}`).join(', ')}`);
  console.log(
    `Offers: ${counters.offersSeen} seen, ${counters.accepted} accepted, ${counters.rejected} rejected, ${counters.ignored} left to lapse, ` +
      `${counters.acceptRefused} accepts refused`,
  );
  console.log(`READY -> rider assigned: p50 ${secs(percentile(assignWait, 50))}, p95 ${secs(percentile(assignWait, 95))}, max ${secs(percentile(assignWait, 100))}`);
  console.log(`Placed -> delivered:     p50 ${secs(percentile(endToEnd, 50))}, p95 ${secs(percentile(endToEnd, 95))}, max ${secs(percentile(endToEnd, 100))}`);
  console.log(`Idempotency: ${counters.duplicateCreates} duplicate creates, ${counters.duplicateWebhooks} replayed webhooks`);
  console.log('\nRequests (count, p50, p95, statuses):');
  for (const [label, s] of [...stats.entries()].sort()) {
    const codes = [...s.statuses.entries()].map(([c, n]) => `${c || 'ERR'}x${n}`).join(' ');
    console.log(
      `  ${label.padEnd(26)} ${String(s.count).padStart(6)}  ${percentile(s.latencies, 50)!.toFixed(0).padStart(5)} ms ${percentile(s.latencies, 95)!
        .toFixed(0)
        .padStart(5)} ms  ${codes}`,
    );
  }
  if (limited.length > 0) console.log(`\nRate limited: ${limited.join('; ')}`);
  if (failed.length > 0) console.log(`\nFailed orders (first 5): ${failed.slice(0, 5).map((o) => o.failed).join(' | ')}`);
  if (networkErrors.length > 0) {
    console.log(`\nNo response (${networkErrors.length} of ${totalRequests} requests; first 3): ${networkErrors.slice(0, 3).join(' | ')}`);
  }
  if (notes.length > 0) console.log(`\nNotes (first 5): ${notes.slice(0, 5).join(' | ')}`);

  const undelivered = orders.filter((o) => o.id && final.get(o.id)?.status !== 'DELIVERED').length;
  console.log(`\nDouble assignments: ${violations.filter((v) => v.includes('accepted by')).length}`);
  console.log(`Capacity breaches:  ${violations.filter((v) => v.includes('capacity')).length}`);
  console.log(`Undelivered:        ${undelivered}`);
  if (violations.length > 0) {
    console.log(`\nFAIL: ${violations.length} violation(s)`);
    process.exitCode = 1;
  } else {
    console.log('\nPASS: no double assignment, no capacity breach, idempotency held, no server errors');
  }
}

main().catch((error) => {
  running = false;
  console.error(error);
  process.exitCode = 1;
});
