import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RedisService } from '../redis/redis.service.js';

export type HubListener = (message: string) => void;

// Delivered to every listener when the connection to Redis comes back after a drop. Messages published
// while it was down are lost, so listeners should reload what they show. (Never a real payload: those
// are JSON objects.)
export const RESYNC = '__resync__';

const ERROR_LOG_INTERVAL_MS = 10_000;

interface Channel {
  listeners: Set<HubListener>;
  // Settles when Redis has confirmed the subscription.
  ready: Promise<void>;
}

// One Redis subscriber connection per process, shared by every open tracking stream.
//
// Redis does the fan-out between processes (a ping handled by one server reaches a customer connected to
// another); this class does the last step inside the process. A channel is subscribed when its first stream
// opens and dropped when its last one closes, so Redis carries one subscription per channel that anyone is
// watching, not one per customer. The connection is made on first use, so a process that never serves a
// tracking stream (a worker) never opens it.
@Injectable()
export class TrackingHub implements OnModuleDestroy {
  private readonly logger = new Logger(TrackingHub.name);
  private subscriber?: Redis;
  private readonly channels = new Map<string, Channel>();
  private connectedBefore = false;
  private lastErrorLogAt = 0;

  constructor(private readonly redis: RedisService) {}

  // Starts listening to `channel`. Resolves once Redis confirms, so nothing published afterwards is missed.
  // Returns the function that stops listening.
  async subscribe(channel: string, listener: HubListener): Promise<() => void> {
    let entry = this.channels.get(channel);
    if (!entry) {
      const created: Channel = { listeners: new Set(), ready: Promise.resolve() };
      created.ready = this.client()
        .subscribe(channel)
        .then(() => undefined)
        .catch((error: unknown) => {
          // Nobody is listening, so forget the channel: the next stream tries again.
          if (this.channels.get(channel) === created) this.channels.delete(channel);
          throw error;
        });
      this.channels.set(channel, created);
      entry = created;
    }
    entry.listeners.add(listener);
    try {
      await entry.ready;
    } catch (error) {
      entry.listeners.delete(listener);
      throw error;
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.release(channel, listener);
    };
  }

  // How many channels are being listened to (for tests and diagnostics).
  get channelCount(): number {
    return this.channels.size;
  }

  async onModuleDestroy(): Promise<void> {
    const subscriber = this.subscriber;
    this.subscriber = undefined;
    this.channels.clear();
    if (!subscriber) return;
    try {
      await subscriber.quit();
    } catch {
      subscriber.disconnect();
    }
  }

  private release(channel: string, listener: HubListener): void {
    const entry = this.channels.get(channel);
    if (!entry) return;
    entry.listeners.delete(listener);
    if (entry.listeners.size > 0) return;
    this.channels.delete(channel);
    this.subscriber?.unsubscribe(channel).catch((error: unknown) => {
      this.logger.warn(`Could not unsubscribe from ${channel}: ${error instanceof Error ? error.message : error}`);
    });
  }

  private client(): Redis {
    if (this.subscriber) return this.subscriber;
    // A connection in subscriber mode can run nothing else, so it cannot be the app's usual one.
    const subscriber = this.redis.duplicate();
    this.subscriber = subscriber;

    subscriber.on('message', (channel: string, message: string) => this.deliver(channel, message));
    // ioredis resubscribes to every channel by itself after a reconnect. What it cannot recover is what was
    // published in between, hence the resync.
    subscriber.on('ready', () => {
      if (this.connectedBefore) this.resync();
      this.connectedBefore = true;
    });
    subscriber.on('error', (error: Error) => {
      const now = Date.now();
      if (now - this.lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
      this.lastErrorLogAt = now;
      this.logger.warn(`Redis subscriber problem: ${error.message || (error as NodeJS.ErrnoException).code || error.name}`);
    });
    return subscriber;
  }

  private deliver(channel: string, message: string): void {
    const entry = this.channels.get(channel);
    if (!entry) return;
    // One stream failing must never stop the others from being told.
    for (const listener of [...entry.listeners]) this.call(listener, message);
  }

  private resync(): void {
    for (const entry of this.channels.values()) {
      for (const listener of [...entry.listeners]) this.call(listener, RESYNC);
    }
  }

  private call(listener: HubListener, message: string): void {
    try {
      listener(message);
    } catch (error) {
      this.logger.warn(`A tracking listener failed: ${error instanceof Error ? error.message : error}`);
    }
  }
}
