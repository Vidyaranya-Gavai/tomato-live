import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import type { RiderPosition } from '../location/location.store.js';
import { riderChannel } from '../location/location.store.js';
import { type HubListener, RESYNC } from './tracking.hub.js';
import { orderChannel } from './tracking.publisher.js';
import type { OrderContext } from './tracking.state.js';
import { type StreamDeps, TrackingStream } from './tracking.stream.js';

const START = Date.UTC(2026, 11, 25, 10, 0, 0);
const MIN_EMIT_MS = 1_000;
const HEARTBEAT_MS = 15_000;

// A response that remembers what was written to it.
class FakeResponse extends EventEmitter {
  chunks: string[] = [];
  headers: Record<string, string> = {};
  statusCode = 0;
  writableEnded = false;
  destroyed = false;
  writableNeedDrain = false;
  socket = { setNoDelay: vi.fn(), setKeepAlive: vi.fn() };

  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  flushHeaders = vi.fn();
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }

  // The events written so far, parsed. Comments and the retry hint are listed separately.
  get events() {
    return this.chunks
      .filter((chunk) => chunk.startsWith('event: '))
      .map((chunk) => {
        const [eventLine, dataLine] = chunk.split('\n');
        return { event: eventLine!.slice(7), data: JSON.parse(dataLine!.slice(6)) as Record<string, any> };
      });
  }
  get names() {
    return this.events.map((e) => e.event);
  }
  get comments() {
    return this.chunks.filter((chunk) => chunk.startsWith(':'));
  }
}

const baseContext = (over: Partial<OrderContext> = {}): OrderContext => ({
  orderId: 'order-1',
  status: 'ACCEPTED',
  paymentStatus: 'PAID',
  customerId: 'customer-1',
  restaurantOwnerId: 'owner-1',
  riderId: null,
  pickup: { lat: 12.9, lng: 77.6 },
  dropoff: { lat: 12.93, lng: 77.6 },
  prepSeconds: 720,
  acceptedAtMs: START,
  pickedUpAtMs: null,
  ...over,
});

function setup(initial: Partial<OrderContext> = {}) {
  const world = {
    ctx: baseContext(initial),
    positions: new Map<string, RiderPosition>(),
    // Who is listening to which channel, and what was let go of.
    listeners: new Map<string, HubListener>(),
    unsubscribed: [] as string[],
    loads: 0,
    loadError: undefined as Error | undefined,
    loadGate: undefined as Promise<void> | undefined,
  };

  const deps: StreamDeps = {
    subscribe: vi.fn(async (channel: string, listener: HubListener) => {
      world.listeners.set(channel, listener);
      return () => {
        world.listeners.delete(channel);
        world.unsubscribed.push(channel);
      };
    }),
    loadContext: vi.fn(async () => {
      world.loads += 1;
      if (world.loadGate) await world.loadGate;
      if (world.loadError) throw world.loadError;
      return { ...world.ctx };
    }),
    loadPosition: vi.fn(async (riderId: string) => world.positions.get(riderId) ?? null),
    now: () => Date.now(),
    offlineAfterMs: 60_000,
    heartbeatMs: HEARTBEAT_MS,
    minEmitIntervalMs: MIN_EMIT_MS,
    retryMs: 3_000,
  };

  const res = new FakeResponse();
  const onClosed = vi.fn();
  const stream = new TrackingStream('order-1', res as unknown as Response, deps, onClosed);

  const position = (lat: number, over: Partial<RiderPosition> = {}): RiderPosition => ({
    lat,
    lng: 77.6,
    updatedAtMs: Date.now(),
    recordedAtMs: Date.now(),
    ...over,
  });
  const publishPosition = (riderId: string, p: RiderPosition) =>
    world.listeners.get(riderChannel(riderId))?.(
      JSON.stringify({ lat: p.lat, lng: p.lng, recorded_at: p.recordedAtMs, ts: p.updatedAtMs, speed: p.speed }),
    );
  const nudge = () => world.listeners.get(orderChannel('order-1'))?.('1');
  // Lets queued promise callbacks run, without moving the clock.
  const settle = () => vi.advanceTimersByTimeAsync(0);

  return { world, deps, res, stream, onClosed, position, publishPosition, nudge, settle };
}

describe('TrackingStream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('starting', () => {
    it('answers 200 as an event stream that no proxy may buffer, then sends the reconnect hint and a snapshot', async () => {
      const { stream, res } = setup();
      await stream.start();

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      expect(res.headers['cache-control']).toContain('no-cache');
      expect(res.headers['cache-control']).toContain('no-transform');
      expect(res.headers['x-accel-buffering']).toBe('no');
      expect(res.flushHeaders).toHaveBeenCalledOnce();
      expect(res.chunks[0]).toBe('retry: 3000\n\n');
      expect(res.names).toEqual(['snapshot']);
      expect(res.events[0]!.data).toMatchObject({ order_id: 'order-1', status: 'ACCEPTED', phase: 'preparing' });
    });

    it('listens to the order before it reads it, so a change in between cannot be missed', async () => {
      const { stream, deps } = setup();
      const order: string[] = [];
      (deps.subscribe as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        order.push('subscribe');
        return () => undefined;
      });
      (deps.loadContext as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        order.push('read');
        return baseContext();
      });
      await stream.start();
      expect(order.slice(0, 2)).toEqual(['subscribe', 'read']);
    });

    it('writes nothing, and lets go of what it subscribed to, when the order cannot be read', async () => {
      const { stream, res, world, onClosed } = setup();
      world.loadError = new Error('database down');
      await expect(stream.start()).rejects.toThrow('database down');
      stream.release();

      expect(res.chunks).toEqual([]);
      expect(res.flushHeaders).not.toHaveBeenCalled();
      expect(world.unsubscribed).toEqual([orderChannel('order-1')]);
      // The caller still answers the request, so the response must not have been ended.
      expect(res.writableEnded).toBe(false);
      expect(onClosed).not.toHaveBeenCalled();
    });

    it('follows the rider from the start when one is already assigned, and shows where they are', async () => {
      const { stream, res, world, position } = setup({ status: 'READY', riderId: 'rider-1' });
      world.positions.set('rider-1', position(12.89));
      await stream.start();

      expect(world.listeners.has(riderChannel('rider-1'))).toBe(true);
      expect(res.events[0]!.data).toMatchObject({
        rider_id: 'rider-1',
        phase: 'rider_to_restaurant',
        rider_location: { lat: 12.89, stale: false },
      });
    });

    it.each(['DELIVERED', 'CANCELLED'] as const)(
      'sends the snapshot and then ends at once for an order that is already %s',
      async (status) => {
        const { stream, res, onClosed, world } = setup({ status });
        await stream.start();

        expect(res.names).toEqual(['snapshot', 'end']);
        expect(res.events[1]!.data).toEqual({ order_id: 'order-1', status });
        expect(res.writableEnded).toBe(true);
        expect(onClosed).toHaveBeenCalledOnce();
        expect(world.listeners.size).toBe(0);
      },
    );

    it('does nothing if the customer already hung up while it was starting', async () => {
      const { stream, res, world } = setup();
      const start = stream.start();
      res.emit('close');
      await start;
      expect(res.chunks).toEqual([]);
      expect(world.listeners.size).toBe(0);
    });
  });

  describe('when the order changes', () => {
    it('sends "status" with the whole state when someone announces a change', async () => {
      const { stream, res, world, nudge, settle } = setup();
      await stream.start();

      world.ctx.status = 'READY';
      nudge();
      await settle();

      expect(res.names).toEqual(['snapshot', 'status']);
      expect(res.events[1]!.data).toMatchObject({ status: 'READY', phase: 'finding_rider' });
    });

    it('sends nothing for a nudge that changed nothing visible', async () => {
      const { stream, res, nudge, settle } = setup();
      await stream.start();
      nudge();
      await settle();
      expect(res.names).toEqual(['snapshot']);
    });

    it('is not held back by the limit on position updates: status changes go out at once', async () => {
      const { stream, res, world, nudge, settle } = setup({ status: 'READY', riderId: 'rider-1' });
      await stream.start();

      world.ctx.status = 'PICKED_UP';
      nudge();
      await settle();
      // No time has passed since the snapshot, and the new status is sent anyway.
      expect(res.names).toEqual(['snapshot', 'status']);
    });

    it('starts following a rider when one is assigned, with their position, and says so', async () => {
      const { stream, res, world, nudge, settle, position } = setup({ status: 'READY' });
      await stream.start();
      expect(world.listeners.has(riderChannel('rider-1'))).toBe(false);

      world.ctx.riderId = 'rider-1';
      world.positions.set('rider-1', position(12.89));
      nudge();
      await settle();

      expect(res.names).toEqual(['snapshot', 'rider_assigned']);
      expect(res.events[1]!.data).toMatchObject({ rider_id: 'rider-1', rider_location: { lat: 12.89 } });
      expect(world.listeners.has(riderChannel('rider-1'))).toBe(true);
    });

    it('moves from one rider to another and no longer hears the first', async () => {
      const { stream, res, world, nudge, settle, publishPosition, position } = setup({ status: 'READY', riderId: 'rider-1' });
      await stream.start();
      const oldListener = world.listeners.get(riderChannel('rider-1'))!;

      world.ctx.riderId = 'rider-2';
      nudge();
      await settle();
      expect(world.unsubscribed).toContain(riderChannel('rider-1'));
      expect(world.listeners.has(riderChannel('rider-2'))).toBe(true);

      // A late message for the first rider is ignored, however it arrives.
      const before = res.events.length;
      oldListener(JSON.stringify({ lat: 1, lng: 1, ts: Date.now() }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(res.events).toHaveLength(before);

      publishPosition('rider-2', position(12.88));
      await vi.advanceTimersByTimeAsync(0);
      expect(res.names.at(-1)).toBe('location');
    });

    it('sends "payment" when the order is paid', async () => {
      const { stream, res, world, nudge, settle } = setup({ status: 'PLACED', paymentStatus: 'PENDING' });
      await stream.start();
      world.ctx.paymentStatus = 'PAID';
      nudge();
      await settle();
      expect(res.names).toEqual(['snapshot', 'payment']);
    });

    it.each(['DELIVERED', 'CANCELLED'] as const)(
      'sends the final status, then "end", then closes and lets everything go when the order is %s',
      async (status) => {
        const { stream, res, world, nudge, settle, onClosed } = setup({ status: 'PICKED_UP', riderId: 'rider-1' });
        await stream.start();

        world.ctx.status = status;
        nudge();
        await settle();

        expect(res.names).toEqual(['snapshot', 'status', 'end']);
        expect(res.events[1]!.data.status).toBe(status);
        expect(res.writableEnded).toBe(true);
        expect(onClosed).toHaveBeenCalledOnce();
        expect(world.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('reloads one at a time: changes announced during a reload are picked up by one more, not a pile of them', async () => {
      const { stream, world, nudge, settle } = setup();
      await stream.start();
      const loadsAfterStart = world.loads;

      let release!: () => void;
      world.loadGate = new Promise<void>((resolve) => (release = resolve));
      nudge();
      nudge();
      nudge();
      await settle();
      expect(world.loads - loadsAfterStart).toBe(1);

      world.loadGate = undefined;
      release();
      await settle();
      // The first reload, plus exactly one more for everything announced meanwhile.
      expect(world.loads - loadsAfterStart).toBe(2);
    });

    it('reloads when the connection to Redis came back after a drop', async () => {
      const { stream, res, world, settle } = setup();
      await stream.start();
      world.ctx.status = 'READY';
      world.listeners.get(orderChannel('order-1'))!(RESYNC);
      await settle();
      expect(res.names).toEqual(['snapshot', 'status']);
    });
  });

  describe('when the rider moves', () => {
    const riding = async () => {
      const s = setup({ status: 'READY', riderId: 'rider-1' });
      s.world.positions.set('rider-1', s.position(12.89));
      await s.stream.start();
      // Past the limit on frequent updates, so the next one goes straight out.
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS);
      return s;
    };

    it('sends "location" with the new position and an ETA that went down', async () => {
      const { res, publishPosition, position, settle } = await riding();
      const before = res.events[0]!.data.eta_seconds as number;

      publishPosition('rider-1', position(12.895));
      await settle();

      expect(res.names).toEqual(['snapshot', 'location']);
      expect(res.events[1]!.data.rider_location.lat).toBe(12.895);
      expect(res.events[1]!.data.eta_seconds).toBeLessThan(before);
    });

    it('turns a burst of pings into one message now and one with the last position after the interval', async () => {
      const { res, publishPosition, position, settle } = await riding();

      for (let i = 1; i <= 10; i++) publishPosition('rider-1', position(12.89 + i * 0.0001, { recordedAtMs: Date.now() + i }));
      await settle();
      // The first went out; the other nine wait for the interval instead of each being sent.
      expect(res.names).toEqual(['snapshot', 'location']);

      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS);
      expect(res.names).toEqual(['snapshot', 'location', 'location']);
      // And it is the LAST position, with the estimate worked out as of then.
      expect(res.events[2]!.data.rider_location.lat).toBeCloseTo(12.89 + 10 * 0.0001, 6);
    });

    it('ignores a position older than the one it already has', async () => {
      const { res, publishPosition, position, settle } = await riding();
      publishPosition('rider-1', position(12.895, { recordedAtMs: Date.now() + 10 }));
      await settle();
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS);
      const sent = res.events.length;

      // A delayed packet from before: must not move the rider backwards.
      publishPosition('rider-1', position(12.8, { recordedAtMs: Date.now() - 5_000 }));
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS * 2);
      expect(res.events).toHaveLength(sent);
    });

    it('ignores a message that is not a position', async () => {
      const { res, world, settle } = await riding();
      world.listeners.get(riderChannel('rider-1'))!('garbage');
      await settle();
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS);
      expect(res.names).toEqual(['snapshot']);
    });

    it('does not pile messages onto a client that is not reading: it skips them and catches up when it can', async () => {
      const { res, publishPosition, position, settle } = await riding();
      res.writableNeedDrain = true;

      publishPosition('rider-1', position(12.895, { recordedAtMs: Date.now() + 1 }));
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS * 3);
      expect(res.names).toEqual(['snapshot']);

      res.writableNeedDrain = false;
      await vi.advanceTimersByTimeAsync(MIN_EMIT_MS * 2);
      await settle();
      expect(res.names).toEqual(['snapshot', 'location']);
    });
  });

  describe('heartbeat', () => {
    it('says it is alive when there is nothing to report', async () => {
      const { stream, res } = setup({ status: 'READY', riderId: 'rider-1' });
      await stream.start();
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      // The rider has no position, so the countdown has nothing to tick on in this phase: just a keepalive.
      expect(res.comments).toEqual([': keepalive\n\n']);
    });

    it('counts the estimate down on its own while the kitchen cooks', async () => {
      const { stream, res } = setup({ status: 'ACCEPTED' });
      await stream.start();
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);

      expect(res.names).toEqual(['snapshot', 'eta']);
      const [first, second] = res.events.map((e) => e.data.eta_seconds as number);
      expect(first! - second!).toBeGreaterThanOrEqual(14);
      expect(res.comments).toEqual([]);
    });

    it('puts right a change nobody announced: the next heartbeat finds it', async () => {
      const { stream, res, world } = setup({ status: 'READY' });
      await stream.start();

      world.ctx.status = 'PICKED_UP'; // the database changed; the nudge was lost
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(res.names).toContain('status');
      expect(res.events.find((e) => e.event === 'status')!.data.status).toBe('PICKED_UP');
    });

    it('survives a failed reload, keeps the connection and tries again at the next heartbeat', async () => {
      const { stream, res, world } = setup({ status: 'READY', riderId: 'rider-1' });
      await stream.start();

      world.loadError = new Error('database down');
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(res.writableEnded).toBe(false);
      expect(res.comments).toEqual([': keepalive\n\n']);

      world.loadError = undefined;
      world.ctx.status = 'PICKED_UP';
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(res.names).toContain('status');
    });
  });

  describe('stopping', () => {
    it('lets everything go when the customer disconnects, and writes nothing afterwards', async () => {
      const { stream, res, world, onClosed, nudge, settle } = setup({ status: 'READY', riderId: 'rider-1' });
      await stream.start();

      res.emit('close');
      expect(onClosed).toHaveBeenCalledOnce();
      expect(world.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      const written = res.chunks.length;
      world.ctx.status = 'PICKED_UP';
      nudge();
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
      expect(res.chunks).toHaveLength(written);
      void settle;
    });

    it('ends the response when the server closes it, for example on shutdown', async () => {
      const { stream, res, onClosed } = setup();
      await stream.start();
      stream.close();
      expect(res.writableEnded).toBe(true);
      expect(onClosed).toHaveBeenCalledOnce();
    });

    it('is safe to close more than once', async () => {
      const { stream, onClosed } = setup();
      await stream.start();
      stream.close();
      stream.close();
      expect(onClosed).toHaveBeenCalledOnce();
    });
  });
});
