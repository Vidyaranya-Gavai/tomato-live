import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../auth/auth.types.js';
import { haversineMeters } from '../common/geo.js';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { OrderStatus, type PaymentStatus } from '../generated/prisma/enums.js';
import { LocationStore, type RiderPosition } from '../location/location.store.js';
import { capacitiesOf } from '../orders/order-state-machine.js';
import { ETA } from '../tracking/eta.js';
import { buildState, type TrackingState } from '../tracking/tracking.state.js';
import { classifyDelay, type DelayAssessment } from './delay-classifier.js';

// Everything support and ops may say about one order, read from PostgreSQL and Redis at one moment.
// The assistant's tools, its fallback answer and GET /api/admin/delays all read this, so they cannot
// disagree with each other or with GET /api/orders/:id.
export interface OrderFacts {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  restaurant_name: string;
  rider_id: string | null;
  cancel_reason: string | null;
  created_at: string;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  rider_assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  // The live view the tracking stream sends: rider position (with staleness), ETA and phase.
  tracking: TrackingState;
  delay: DelayAssessment;
  timeline: { type: string; from: OrderStatus | null; to: OrderStatus | null; at: string }[];
}

const TIMELINE_LIMIT = 50;
// Statuses still moving, for "your current order" and the ops view.
export const ACTIVE_STATUSES: OrderStatus[] = [OrderStatus.PLACED, OrderStatus.ACCEPTED, OrderStatus.READY, OrderStatus.PICKED_UP];

const orderSelect = {
  id: true,
  customerId: true,
  riderId: true,
  status: true,
  paymentStatus: true,
  total: true,
  cancelReason: true,
  pickupLat: true,
  pickupLng: true,
  dropoffLat: true,
  dropoffLng: true,
  createdAt: true,
  acceptedAt: true,
  readyAt: true,
  pickedUpAt: true,
  deliveredAt: true,
  cancelledAt: true,
  restaurant: { select: { name: true, ownerUserId: true, avgPrepMin: true } },
  events: {
    select: { type: true, fromStatus: true, toStatus: true, createdAt: true },
    orderBy: { id: 'asc' },
    take: 500,
  },
} as const satisfies Prisma.OrderSelect;

type OrderRow = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);

@Injectable()
export class OrderFactsService {
  private readonly offlineAfterMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: LocationStore,
    config: ConfigService<Env, true>,
  ) {
    this.offlineAfterMs = config.get('RIDER_OFFLINE_AFTER_SECONDS', { infer: true }) * 1000;
  }

  // The order's facts, or null when the caller is not a party to it (or it does not exist: the same answer,
  // as everywhere else in the API, so an id cannot be probed).
  async forUser(user: AuthUser, orderId: string): Promise<OrderFacts | null> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, select: orderSelect });
    if (!order) return null;
    const parties = { customerId: order.customerId, riderId: order.riderId, restaurantOwnerId: order.restaurant.ownerUserId };
    if (capacitiesOf(user, parties).size === 0) return null;
    return this.build(order, Date.now());
  }

  // The caller's latest orders, newest first: their own as a customer, their restaurant's, the ones they
  // ride, or anyone's for an admin.
  async recentIds(user: AuthUser, limit: number, activeOnly = false): Promise<string[]> {
    const rows = await this.prisma.order.findMany({
      where: {
        ...this.scope(user),
        ...(activeOnly && { status: { in: ACTIVE_STATUSES } }),
      },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  // Facts for many orders at once (the ops view). Admin only: no visibility check here.
  async many(orderIds: string[]): Promise<OrderFacts[]> {
    if (orderIds.length === 0) return [];
    const orders = await this.prisma.order.findMany({ where: { id: { in: orderIds } }, select: orderSelect });
    const now = Date.now();
    return Promise.all(orders.map((order) => this.build(order, now)));
  }

  // Active orders, oldest first: the ones most likely to be late.
  async activeIds(limit: number): Promise<string[]> {
    const rows = await this.prisma.order.findMany({
      where: { status: { in: ACTIVE_STATUSES } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  private scope(user: AuthUser) {
    switch (user.role) {
      case 'ADMIN':
        return {};
      case 'RESTAURANT':
        return { restaurant: { ownerUserId: user.id } };
      case 'RIDER':
        return { riderId: user.id };
      default:
        return { customerId: user.id };
    }
  }

  private async build(order: OrderRow, nowMs: number): Promise<OrderFacts> {
    const position: RiderPosition | null = order.riderId ? await this.store.get(order.riderId) : null;
    const pickup = { lat: order.pickupLat, lng: order.pickupLng };
    const dropoff = { lat: order.dropoffLat, lng: order.dropoffLng };
    const prepSeconds = order.restaurant.avgPrepMin * 60;

    const tracking = buildState(
      {
        orderId: order.id,
        status: order.status,
        paymentStatus: order.paymentStatus,
        customerId: order.customerId,
        restaurantOwnerId: order.restaurant.ownerUserId,
        riderId: order.riderId,
        pickup,
        dropoff,
        prepSeconds,
        acceptedAtMs: order.acceptedAt?.getTime() ?? null,
        pickedUpAtMs: order.pickedUpAt?.getTime() ?? null,
      },
      position,
      nowMs,
      this.offlineAfterMs,
    );

    const events = order.events;
    const first = (type: string) => events.find((e) => e.type === type)?.createdAt ?? null;
    const last = (type: string) => events.findLast((e) => e.type === type)?.createdAt ?? null;
    const count = (...types: string[]) => events.filter((e) => types.includes(e.type)).length;
    const paidAt = first('PAYMENT_RECEIVED');
    const riderAssignedAt = order.riderId ? last('RIDER_ASSIGNED') : null;
    // A rider with no RIDER_ASSIGNED event (set by hand, or older data) was assigned by the time the order was
    // ready at the latest. The classifier needs a time to know the order is past dispatch; the facts report only
    // what the events show.
    const assignedForDelay = order.riderId ? (riderAssignedAt ?? order.readyAt ?? order.acceptedAt ?? order.createdAt) : null;
    const riderSilent = order.riderId !== null && (tracking.rider_location === null || tracking.rider_location.stale);

    const delay = classifyDelay({
      status: order.status,
      paymentStatus: order.paymentStatus,
      nowMs,
      createdAtMs: order.createdAt.getTime(),
      paidAtMs: paidAt?.getTime() ?? null,
      acceptedAtMs: order.acceptedAt?.getTime() ?? null,
      readyAtMs: order.readyAt?.getTime() ?? null,
      riderAssignedAtMs: assignedForDelay?.getTime() ?? null,
      pickedUpAtMs: order.pickedUpAt?.getTime() ?? null,
      deliveredAtMs: order.deliveredAt?.getTime() ?? null,
      cancelReason: order.cancelReason,
      prepSeconds,
      tripSeconds: (haversineMeters(pickup, dropoff) * ETA.ROAD_FACTOR) / ETA.DEFAULT_SPEED_MPS,
      noRiderEvents: count('NO_RIDER_AVAILABLE'),
      missedOffers: count('OFFER_EXPIRED', 'OFFER_REJECTED'),
      riderSilent,
      riderToPickupM: position ? haversineMeters(position, pickup) : null,
    });

    return {
      id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      total: Number(order.total),
      restaurant_name: order.restaurant.name,
      rider_id: order.riderId,
      cancel_reason: order.cancelReason,
      created_at: order.createdAt.toISOString(),
      paid_at: iso(paidAt),
      accepted_at: iso(order.acceptedAt),
      ready_at: iso(order.readyAt),
      rider_assigned_at: iso(riderAssignedAt),
      picked_up_at: iso(order.pickedUpAt),
      delivered_at: iso(order.deliveredAt),
      cancelled_at: iso(order.cancelledAt),
      tracking,
      delay,
      // The latest entries: on a long-running order the early ones matter least.
      timeline: events.slice(-TIMELINE_LIMIT).map((e) => ({
        type: e.type,
        from: e.fromStatus,
        to: e.toStatus,
        at: e.createdAt.toISOString(),
      })),
    };
  }
}

