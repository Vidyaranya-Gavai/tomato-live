import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app.exception.js';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../db/prisma.service.js';
import { LocationStore } from '../location/location.store.js';
import { capacitiesOf } from '../orders/order-state-machine.js';
import { TrackingHub } from './tracking.hub.js';
import type { OrderContext } from './tracking.state.js';
import { type StreamDeps, TrackingStream } from './tracking.stream.js';

const BROWSER_RETRY_MS = 3_000;

// Opens live tracking streams and keeps count of them.
@Injectable()
export class TrackingService implements OnModuleDestroy {
  private readonly logger = new Logger(TrackingService.name);
  private readonly streams = new Set<TrackingStream>();
  private readonly perUser = new Map<string, number>();
  private readonly deps: StreamDeps;
  private readonly maxPerUser: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: LocationStore,
    hub: TrackingHub,
    config: ConfigService<Env, true>,
  ) {
    this.maxPerUser = config.get('TRACK_MAX_STREAMS_PER_USER', { infer: true });
    this.deps = {
      subscribe: async (channel, listener) => {
        try {
          return await hub.subscribe(channel, listener);
        } catch (error) {
          this.logger.warn(`Could not subscribe to ${channel}: ${error instanceof Error ? error.message : error}`);
          throw new AppException('SERVICE_UNAVAILABLE', 'Live tracking is unavailable right now');
        }
      },
      loadContext: (orderId) => this.loadContext(orderId),
      loadPosition: (riderId) => this.store.get(riderId),
      now: () => Date.now(),
      offlineAfterMs: config.get('RIDER_OFFLINE_AFTER_SECONDS', { infer: true }) * 1000,
      heartbeatMs: config.get('TRACK_HEARTBEAT_SECONDS', { infer: true }) * 1000,
      minEmitIntervalMs: config.get('TRACK_MIN_EMIT_INTERVAL_MS', { infer: true }),
      retryMs: BROWSER_RETRY_MS,
    };
  }

  // Answers `res` with an event stream for the order, or throws the usual error before anything is written:
  //   404  the caller is not a party to the order (or it does not exist: the same answer, so an id cannot be probed)
  //   429  the caller already holds the most streams one user may hold on this server
  async open(user: AuthUser, orderId: string, res: Response): Promise<void> {
    const ctx = await this.loadContext(orderId);
    const capacities = ctx
      ? capacitiesOf(user, {
          customerId: ctx.customerId,
          riderId: ctx.riderId,
          restaurantOwnerId: ctx.restaurantOwnerId,
        })
      : undefined;
    if (!ctx || !capacities || capacities.size === 0) throw new AppException('NOT_FOUND', 'Order not found');

    // Claim the place now, before any await, so a burst of simultaneous requests cannot all pass the check.
    const open = this.perUser.get(user.id) ?? 0;
    if (open >= this.maxPerUser) {
      throw new AppException('RATE_LIMITED', 'Too many tracking streams are open for this account', {
        limit: this.maxPerUser,
      });
    }
    this.perUser.set(user.id, open + 1);

    const stream = new TrackingStream(orderId, res, this.deps, (closed) => this.forget(closed, user.id));
    this.streams.add(stream);
    try {
      await stream.start();
    } catch (error) {
      // Nothing was written yet, so the caller can still answer with a normal error response.
      stream.release();
      this.forget(stream, user.id);
      throw error;
    }
  }

  // Streams open on this server (for tests and diagnostics).
  get openStreams(): number {
    return this.streams.size;
  }

  // A server that is stopping must hang up its streams: the HTTP server waits for open connections before it
  // closes, and a stream never ends on its own. Clients reconnect to another instance and get a fresh snapshot.
  onModuleDestroy(): void {
    if (this.streams.size > 0) this.logger.log(`Closing ${this.streams.size} tracking stream(s)`);
    for (const stream of [...this.streams]) stream.close();
  }

  private forget(stream: TrackingStream, userId: string): void {
    if (!this.streams.delete(stream)) return;
    const left = (this.perUser.get(userId) ?? 1) - 1;
    if (left > 0) this.perUser.set(userId, left);
    else this.perUser.delete(userId);
  }

  private async loadContext(orderId: string): Promise<OrderContext | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        customerId: true,
        riderId: true,
        pickupLat: true,
        pickupLng: true,
        dropoffLat: true,
        dropoffLng: true,
        acceptedAt: true,
        pickedUpAt: true,
        restaurant: { select: { ownerUserId: true, avgPrepMin: true } },
      },
    });
    if (!order) return null;
    return {
      orderId: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      customerId: order.customerId,
      restaurantOwnerId: order.restaurant.ownerUserId,
      riderId: order.riderId,
      pickup: { lat: order.pickupLat, lng: order.pickupLng },
      dropoff: { lat: order.dropoffLat, lng: order.dropoffLng },
      prepSeconds: order.restaurant.avgPrepMin * 60,
      acceptedAtMs: order.acceptedAt?.getTime() ?? null,
      pickedUpAtMs: order.pickedUpAt?.getTime() ?? null,
    };
  }
}
