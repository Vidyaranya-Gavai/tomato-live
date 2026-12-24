import type { LatLng } from '../common/geo.js';
import type { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';
import type { RiderPosition } from '../location/location.store.js';
import { estimateEta, type EtaPhase } from './eta.js';

// What the tracking stream needs to know about an order, read from PostgreSQL.
export interface OrderContext {
  orderId: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  customerId: string;
  restaurantOwnerId: string;
  riderId: string | null;
  pickup: LatLng;
  dropoff: LatLng;
  prepSeconds: number;
  acceptedAtMs: number | null;
  pickedUpAtMs: number | null;
}

// The body of every message on the stream. Always the whole picture, never a delta, so a client that joins
// late, reconnects, or misses a message is correct again with the next one it receives.
export interface TrackingState {
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  // The rider's last known position. Null until a rider is assigned and has reported one.
  rider_location: {
    lat: number;
    lng: number;
    heading?: number;
    speed?: number;
    // When we received it.
    updated_at: string;
    // Older than the offline limit: shown as the last known spot, but not used for the estimate.
    stale: boolean;
  } | null;
  // Seconds until delivery. 0 once delivered, null when cancelled.
  eta_seconds: number | null;
  eta_at: string | null;
  // What the estimate is based on right now (see EtaPhase).
  phase: EtaPhase;
  pickup: LatLng;
  dropoff: LatLng;
  updated_at: string;
}

export function buildState(
  ctx: OrderContext,
  position: RiderPosition | null,
  nowMs: number,
  offlineAfterMs: number,
): TrackingState {
  const known = ctx.riderId !== null ? position : null;
  const stale = known !== null && nowMs - known.updatedAtMs > offlineAfterMs;
  const fresh = known !== null && !stale ? known : null;

  const eta = estimateEta({
    status: ctx.status,
    nowMs,
    pickup: ctx.pickup,
    dropoff: ctx.dropoff,
    prepSeconds: ctx.prepSeconds,
    acceptedAtMs: ctx.acceptedAtMs,
    pickedUpAtMs: ctx.pickedUpAtMs,
    riderAssigned: ctx.riderId !== null,
    rider: fresh ? { lat: fresh.lat, lng: fresh.lng, speedMps: fresh.speed } : null,
  });

  return {
    order_id: ctx.orderId,
    status: ctx.status,
    payment_status: ctx.paymentStatus,
    rider_id: ctx.riderId,
    rider_location: known
      ? {
          lat: known.lat,
          lng: known.lng,
          ...(known.heading !== undefined && { heading: known.heading }),
          ...(known.speed !== undefined && { speed: known.speed }),
          updated_at: new Date(known.updatedAtMs).toISOString(),
          stale,
        }
      : null,
    eta_seconds: eta.seconds,
    eta_at: eta.seconds === null ? null : new Date(nowMs + eta.seconds * 1000).toISOString(),
    phase: eta.phase,
    pickup: ctx.pickup,
    dropoff: ctx.dropoff,
    updated_at: new Date(nowMs).toISOString(),
  };
}

// The name an SSE event is sent under, by what changed since the last one. Listed most important first:
// when several things changed at once, the first that applies names the event (its data is the whole state
// either way).
export type TrackingEventKind = 'status' | 'rider_assigned' | 'payment' | 'location' | 'eta';

export function classify(previous: TrackingState, next: TrackingState): TrackingEventKind | null {
  if (previous.status !== next.status) return 'status';
  if (previous.rider_id !== next.rider_id) return 'rider_assigned';
  if (previous.payment_status !== next.payment_status) return 'payment';

  const before = previous.rider_location;
  const after = next.rider_location;
  if (before?.lat !== after?.lat || before?.lng !== after?.lng || before?.stale !== after?.stale) return 'location';

  if (previous.eta_seconds !== next.eta_seconds || previous.phase !== next.phase) return 'eta';
  return null;
}

// A position as published by the ping script (see LocationStore): what a rider reported, plus when we heard it.
export function parsePosition(message: string): RiderPosition | null {
  let raw: unknown;
  try {
    raw = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const lat = number(m.lat);
  const lng = number(m.lng);
  const ts = number(m.ts);
  if (lat === undefined || lng === undefined || ts === undefined) return null;
  return {
    lat,
    lng,
    heading: number(m.heading),
    speed: number(m.speed),
    accuracy: number(m.accuracy),
    updatedAtMs: ts,
    recordedAtMs: number(m.recorded_at) ?? ts,
  };
}
