import type { OrderStatus, PaymentStatus } from '../../src/generated/prisma/enums.js';
import type { DelayAssessment } from '../../src/support/delay-classifier.js';
import type { OrderFacts } from '../../src/support/order-facts.service.js';
import type { EtaPhase } from '../../src/tracking/eta.js';

// A believable OrderFacts for unit tests: the timestamps of every step up to `status` are filled in, a
// minute apart, and nothing later is. Override any field (or the tracking / delay parts) per test.
export const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const PHASE: Record<OrderStatus, EtaPhase> = {
  PLACED: 'awaiting_restaurant',
  ACCEPTED: 'preparing',
  READY: 'finding_rider',
  PICKED_UP: 'out_for_delivery',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const ON_TIME: DelayAssessment = {
  reason: 'ON_TIME',
  is_delayed: false,
  stage: null,
  overrun_seconds: 0,
  evidence: ['Every step so far is within its usual time.'],
};

export type FactsOverrides = Partial<Omit<OrderFacts, 'tracking' | 'delay'>> & {
  tracking?: Partial<OrderFacts['tracking']>;
  delay?: Partial<DelayAssessment>;
};

export function factsFor(status: OrderStatus, overrides: FactsOverrides = {}): OrderFacts {
  const steps: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
  const reached = status === 'CANCELLED' ? 1 : steps.indexOf(status) + 1;
  const paid = status !== 'PLACED' || overrides.payment_status === 'PAID';
  const hasRider = status === 'PICKED_UP' || status === 'DELIVERED' || (status === 'READY' && overrides.rider_id != null);
  const id = overrides.id ?? '11111111-1111-4111-8111-111111111111';
  const paymentStatus: PaymentStatus = overrides.payment_status ?? (paid ? 'PAID' : 'PENDING');
  const riderId = overrides.rider_id !== undefined ? overrides.rider_id : hasRider ? '22222222-2222-4222-8222-222222222222' : null;
  const { tracking, delay, ...rest } = overrides;

  return {
    id,
    status,
    payment_status: paymentStatus,
    total: 450,
    restaurant_name: 'Spice Route',
    rider_id: riderId,
    cancel_reason: status === 'CANCELLED' ? 'Restaurant closed early' : null,
    created_at: at(30),
    paid_at: paymentStatus === 'PAID' ? at(29) : null,
    accepted_at: reached >= 2 ? at(28) : null,
    ready_at: reached >= 3 ? at(15) : null,
    rider_assigned_at: riderId ? at(14) : null,
    picked_up_at: reached >= 4 ? at(8) : null,
    delivered_at: reached >= 5 ? at(1) : null,
    cancelled_at: status === 'CANCELLED' ? at(2) : null,
    tracking: {
      order_id: id,
      status,
      payment_status: paymentStatus,
      rider_id: riderId,
      rider_location: riderId
        ? { lat: 18.53, lng: 73.85, updated_at: new Date(NOW - 5_000).toISOString(), stale: false }
        : null,
      eta_seconds: status === 'DELIVERED' ? 0 : status === 'CANCELLED' ? null : 720,
      eta_at: status === 'CANCELLED' ? null : new Date(NOW + 720_000).toISOString(),
      phase: riderId && status === 'READY' ? 'rider_to_restaurant' : PHASE[status],
      pickup: { lat: 18.52, lng: 73.85 },
      dropoff: { lat: 18.55, lng: 73.88 },
      updated_at: new Date(NOW).toISOString(),
      ...tracking,
    },
    delay: status === 'CANCELLED'
      ? { reason: 'ORDER_CANCELLED', is_delayed: false, stage: null, overrun_seconds: 0, evidence: ['The order was cancelled.'], ...delay }
      : { ...ON_TIME, ...delay },
    timeline: [{ type: 'ORDER_PLACED', from: null, to: 'PLACED', at: at(30) }],
    ...rest,
  };
}
