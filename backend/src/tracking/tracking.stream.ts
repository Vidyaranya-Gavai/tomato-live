import { Logger } from '@nestjs/common';
import type { Response } from 'express';
import { type RiderPosition, riderChannel } from '../location/location.store.js';
import { isFinal } from '../orders/order-state-machine.js';
import { sseComment, sseEvent, sseRetry } from './sse.js';
import { RESYNC, type HubListener } from './tracking.hub.js';
import { orderChannel } from './tracking.publisher.js';
import {
  buildState,
  classify,
  type OrderContext,
  parsePosition,
  type TrackingEventKind,
  type TrackingState,
} from './tracking.state.js';

// What a stream needs from the rest of the app. Passed in so the stream can be tested with fakes.
export interface StreamDeps {
  subscribe(channel: string, listener: HubListener): Promise<() => void>;
  loadContext(orderId: string): Promise<OrderContext | null>;
  loadPosition(riderId: string): Promise<RiderPosition | null>;
  now(): number;
  // A position older than this is shown as the last known spot but not used for the estimate.
  offlineAfterMs: number;
  // How often a quiet stream proves it is alive and reloads what it shows (see start()).
  heartbeatMs: number;
  // Location and estimate updates are sent at most this often; a burst of pings becomes one message.
  minEmitIntervalMs: number;
  // Hint to a browser for how long to wait before it reconnects.
  retryMs: number;
}

// One customer following one order: a single open HTTP response that we write server-sent events to.
//
// Where the data comes from:
//   - the order (status, payment, which rider) is read from PostgreSQL, at the start and again whenever
//     someone announces a change to it (TrackingPublisher), and at every heartbeat;
//   - the rider's position arrives as messages published by the ping script, and is read from Redis once
//     when the stream starts or the rider changes.
// Every message carries the full state, not a delta. A message is sent only when something the customer can
// see actually changed.
//
// Why heartbeats reload: Redis pub/sub does not store messages, so a nudge that was missed (a Redis blip,
// a restart) would otherwise leave the customer looking at an old status until the next change. Reloading
// every heartbeat bounds that to one heartbeat, and it is also what makes the ETA count down when nothing
// else is happening.
export class TrackingStream {
  private readonly logger = new Logger(TrackingStream.name);
  private ctx!: OrderContext;
  private position: RiderPosition | null = null;
  private last?: TrackingState;
  private lastEventAt = 0;

  private started = false;
  private closed = false;
  private refreshing = false;
  // A change was announced while a reload was running or before the stream was ready: reload again.
  private dirty = false;

  private offOrder?: () => void;
  private rider?: { id: string; off: () => void };
  private trailing?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    readonly orderId: string,
    private readonly res: Response,
    private readonly deps: StreamDeps,
    private readonly onClosed: (stream: TrackingStream) => void,
  ) {
    // The customer went away (or the connection dropped): stop work and let go of the subscriptions.
    res.on('close', () => this.close());
  }

  // Subscribes, loads the order and, only if all of that worked, answers 200 with the first message.
  // Until then nothing has been written, so a failure becomes an ordinary JSON error response.
  async start(): Promise<void> {
    // Subscribe BEFORE reading, so a change made between the read and the subscription cannot be missed.
    // (A change that lands during the read at worst causes one extra reload below.)
    this.offOrder = await this.deps.subscribe(orderChannel(this.orderId), (message) => this.onOrderMessage(message));
    if (this.closed) return this.release();
    await this.load();
    if (this.closed) return this.release();

    this.res.status(200);
    this.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    // no-transform: a proxy must not compress or rewrite the stream. X-Accel-Buffering is nginx's switch for
    // "pass each write on at once"; without it a proxied stream arrives in lumps, or not at all.
    this.res.setHeader('Cache-Control', 'no-cache, no-transform');
    this.res.setHeader('Connection', 'keep-alive');
    this.res.setHeader('X-Accel-Buffering', 'no');
    this.res.flushHeaders();
    this.res.socket?.setNoDelay(true);
    this.res.socket?.setKeepAlive(true);

    this.started = true;
    this.write(sseRetry(this.deps.retryMs));
    this.emit('snapshot', this.current());
    if (isFinal(this.last!.status)) return this.finish();

    this.heartbeat = setInterval(() => void this.onHeartbeat(), this.deps.heartbeatMs);
    this.heartbeat.unref();
    if (this.dirty) void this.refresh();
  }

  // Ends the stream from our side (shutdown, or a finished order) and tells the service it is gone.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    if (!this.res.writableEnded) this.res.end();
    this.onClosed(this);
  }

  // Lets go of everything except the response. Used when starting failed before anything was written,
  // so the caller can still answer with a normal error.
  release(): void {
    this.closed = true;
    clearTimeout(this.trailing);
    clearInterval(this.heartbeat);
    this.offOrder?.();
    this.offOrder = undefined;
    this.rider?.off();
    this.rider = undefined;
  }

  // ------------------------------------------------------------------ what arrives

  private onOrderMessage(_message: string): void {
    this.dirty = true;
    if (this.started) void this.refresh();
  }

  private onRiderMessage(riderId: string, message: string): void {
    if (this.rider?.id !== riderId || this.closed) return;
    if (message === RESYNC) return this.onOrderMessage(message);
    const position = parsePosition(message);
    if (!position) return;
    this.adopt(position);
    if (this.started) this.apply();
  }

  private async onHeartbeat(): Promise<void> {
    const before = this.lastEventAt;
    await this.refresh();
    // Nothing was sent this time, so say something: it keeps proxies from closing an "idle" connection.
    if (!this.closed && this.lastEventAt === before) this.write(sseComment('keepalive'));
  }

  // ------------------------------------------------------------------ loading

  // Reads the order, follows its rider, and picks up the rider's last position. Throws if the database
  // or Redis cannot be reached.
  private async load(): Promise<void> {
    const ctx = await this.deps.loadContext(this.orderId);
    if (!ctx) throw new Error(`order ${this.orderId} no longer exists`);
    this.ctx = ctx;
    await this.follow(ctx.riderId);
    if (ctx.riderId) {
      const stored = await this.deps.loadPosition(ctx.riderId);
      if (stored) this.adopt(stored);
    }
  }

  // Reloads and sends whatever changed. Never throws: a stream that cannot reload keeps what it has and
  // tries again at the next heartbeat. Reloads never overlap; one asked for during another runs after it.
  private async refresh(): Promise<void> {
    if (this.closed) return;
    if (this.refreshing) {
      this.dirty = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.dirty = false;
        await this.load();
        this.apply();
      } while (this.dirty && !this.closed);
    } catch (error) {
      this.logger.warn(
        `Could not reload the stream for order ${this.orderId}: ${error instanceof Error ? error.message : error}`,
      );
    } finally {
      this.refreshing = false;
    }
  }

  // Follows this rider's position, and stops following the previous one.
  private async follow(riderId: string | null): Promise<void> {
    if (this.rider?.id === riderId) return;
    this.rider?.off();
    this.rider = undefined;
    this.position = null;
    if (!riderId) return;
    const off = await this.deps.subscribe(riderChannel(riderId), (message) => this.onRiderMessage(riderId, message));
    if (this.closed) return off();
    this.rider = { id: riderId, off };
  }

  // Keeps the newer of two positions: a read from Redis and a published message can cross.
  private adopt(position: RiderPosition): void {
    const current = this.position;
    const newer =
      !current ||
      position.recordedAtMs > current.recordedAtMs ||
      (position.recordedAtMs === current.recordedAtMs && position.updatedAtMs >= current.updatedAtMs);
    if (newer) this.position = position;
  }

  // ------------------------------------------------------------------ sending

  private current(): TrackingState {
    return buildState(this.ctx, this.position, this.deps.now(), this.deps.offlineAfterMs);
  }

  // Sends the current state under the right event name, if it differs from what was last sent.
  private apply(): void {
    if (this.closed || !this.last) return;
    const next = this.current();
    const kind = classify(this.last, next);
    if (!kind) return;

    if (this.isFrequent(kind) && this.mustWait()) {
      this.scheduleTrailing();
      return;
    }
    this.emit(kind, next);
    if (isFinal(next.status)) this.finish();
  }

  // Position and estimate updates are the only ones that can arrive many times a second.
  private isFrequent(kind: TrackingEventKind): boolean {
    return kind === 'location' || kind === 'eta';
  }

  // Too soon after the last message, or the client is not keeping up with what we already sent.
  private mustWait(): boolean {
    return this.deps.now() - this.lastEventAt < this.deps.minEmitIntervalMs || this.res.writableNeedDrain;
  }

  // One more look shortly, so the last position of a burst is always sent, with the state as it is THEN.
  private scheduleTrailing(): void {
    if (this.trailing) return;
    const wait = Math.max(10, this.lastEventAt + this.deps.minEmitIntervalMs - this.deps.now());
    this.trailing = setTimeout(() => {
      this.trailing = undefined;
      this.apply();
    }, wait);
    this.trailing.unref();
  }

  private emit(kind: TrackingEventKind | 'snapshot', state: TrackingState): void {
    this.last = state;
    this.lastEventAt = this.deps.now();
    this.write(sseEvent(kind, state));
  }

  // The order is over: say so, then close, so a client knows no more is coming and does not reconnect.
  private finish(): void {
    this.write(sseEvent('end', { order_id: this.orderId, status: this.last!.status }));
    this.close();
  }

  private write(chunk: string): void {
    if (this.res.writableEnded || this.res.destroyed) return;
    this.res.write(chunk);
  }
}
