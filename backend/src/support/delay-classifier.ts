import type { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';

// Why an order is late, for ops and for the support assistant. Deterministic on purpose: the same order
// always gets the same answer, it can be tested, and every reason comes with the numbers behind it. The
// language model never decides the reason; it only puts this one into words.
export const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_PENDING',
  'RESTAURANT_SLOW_ACCEPT',
  'KITCHEN_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_OFFER_TIMEOUTS',
  'RIDER_FAR_FROM_PICKUP',
  'RIDER_OFFLINE',
  'SLOW_IN_TRANSIT',
  'ORDER_CANCELLED',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

// The legs of an order's journey, in order. Each starts when the previous one ends.
export type Stage = 'payment' | 'restaurant_accept' | 'kitchen' | 'dispatch' | 'pickup' | 'transit';

// How long each leg usually takes before we call it late. Generous: a delay should be real before ops is
// told about it, and a customer is told "on time" unless something is clearly behind.
export const DELAY_BUDGET = {
  // Paying after placing the order.
  PAYMENT_S: 5 * 60,
  // The restaurant accepting a paid order.
  RESTAURANT_ACCEPT_S: 5 * 60,
  // On top of the restaurant's own average preparation time.
  KITCHEN_GRACE_S: 5 * 60,
  // From READY until a rider has accepted the offer (a few 30 s offers, plus retries).
  DISPATCH_S: 5 * 60,
  // From accepting the offer until the rider has the food.
  PICKUP_S: 15 * 60,
  // The ride itself: the expected travel time, stretched, plus slack.
  TRANSIT_FACTOR: 1.5,
  TRANSIT_GRACE_S: 5 * 60,
  // Below this, a rider is close to the restaurant, so a slow pickup is not about distance.
  FAR_FROM_PICKUP_M: 2_000,
} as const;

export interface DelayInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  nowMs: number;
  createdAtMs: number;
  paidAtMs: number | null;
  acceptedAtMs: number | null;
  readyAtMs: number | null;
  riderAssignedAtMs: number | null;
  pickedUpAtMs: number | null;
  deliveredAtMs: number | null;
  cancelReason: string | null;
  // The restaurant's usual preparation time.
  prepSeconds: number;
  // Expected travel time from the restaurant to the customer.
  tripSeconds: number;
  // Times dispatch looked and found no free rider in range (NO_RIDER_AVAILABLE events).
  noRiderEvents: number;
  // Offers that ran out or were declined (OFFER_EXPIRED and OFFER_REJECTED events).
  missedOffers: number;
  // An assigned rider whose last position is older than the offline limit, or who never sent one.
  riderSilent: boolean;
  // The assigned rider's distance to the restaurant, when known.
  riderToPickupM: number | null;
}

export interface DelayAssessment {
  reason: DelayReason;
  is_delayed: boolean;
  // The leg the reason is about. Null when on time or cancelled.
  stage: Stage | null;
  // How far past its usual time that leg is (or was). 0 when on time.
  overrun_seconds: number;
  // The facts behind the reason, as short sentences a person can read.
  evidence: string[];
}

interface StageWindow {
  stage: Stage;
  startMs: number | null;
  endMs: number | null;
  budgetS: number;
}

const minutes = (s: number) => Math.max(1, Math.round(s / 60));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function stagesOf(input: DelayInput): StageWindow[] {
  // Paid without a recorded payment event (an admin acceptance, older data): payment took no measurable time.
  const paidAt = input.paidAtMs ?? (input.paymentStatus === 'PAID' ? input.createdAtMs : null);
  return [
    { stage: 'payment', startMs: input.createdAtMs, endMs: paidAt, budgetS: DELAY_BUDGET.PAYMENT_S },
    {
      stage: 'restaurant_accept',
      startMs: paidAt,
      endMs: input.acceptedAtMs,
      budgetS: DELAY_BUDGET.RESTAURANT_ACCEPT_S,
    },
    {
      stage: 'kitchen',
      startMs: input.acceptedAtMs,
      endMs: input.readyAtMs,
      budgetS: input.prepSeconds + DELAY_BUDGET.KITCHEN_GRACE_S,
    },
    { stage: 'dispatch', startMs: input.readyAtMs, endMs: input.riderAssignedAtMs, budgetS: DELAY_BUDGET.DISPATCH_S },
    { stage: 'pickup', startMs: input.riderAssignedAtMs, endMs: input.pickedUpAtMs, budgetS: DELAY_BUDGET.PICKUP_S },
    {
      stage: 'transit',
      startMs: input.pickedUpAtMs,
      endMs: input.deliveredAtMs,
      budgetS: input.tripSeconds * DELAY_BUDGET.TRANSIT_FACTOR + DELAY_BUDGET.TRANSIT_GRACE_S,
    },
  ];
}

// The leg the order is in right now, if it is still moving.
function currentStage(input: DelayInput): Stage | null {
  switch (input.status) {
    case 'PLACED':
      return input.paymentStatus === 'PAID' ? 'restaurant_accept' : 'payment';
    case 'ACCEPTED':
      return 'kitchen';
    case 'READY':
      return input.riderAssignedAtMs === null ? 'dispatch' : 'pickup';
    case 'PICKED_UP':
      return 'transit';
    default:
      return null;
  }
}

function reasonFor(stage: Stage, input: DelayInput): DelayReason {
  switch (stage) {
    case 'payment':
      return 'PAYMENT_PENDING';
    case 'restaurant_accept':
      return 'RESTAURANT_SLOW_ACCEPT';
    case 'kitchen':
      return 'KITCHEN_PREP_DELAY';
    case 'dispatch':
      // Riders were found but let the offers run out or declined them, more often than nobody was free.
      return input.missedOffers > 0 && input.missedOffers >= input.noRiderEvents ? 'RIDER_OFFER_TIMEOUTS' : 'NO_RIDER_AVAILABLE';
    case 'pickup':
      if (input.riderSilent && currentStage(input) === 'pickup') return 'RIDER_OFFLINE';
      return 'RIDER_FAR_FROM_PICKUP';
    case 'transit':
      if (input.riderSilent && currentStage(input) === 'transit') return 'RIDER_OFFLINE';
      return 'SLOW_IN_TRANSIT';
  }
}

function describe(reason: DelayReason, elapsedS: number, budgetS: number, ongoing: boolean, input: DelayInput): string[] {
  const took = ongoing ? `has taken ${minutes(elapsedS)} min so far` : `took ${minutes(elapsedS)} min`;
  const usual = `(usually within ${minutes(budgetS)} min)`;
  switch (reason) {
    case 'PAYMENT_PENDING':
      return [ongoing ? `Payment has not arrived ${minutes(elapsedS)} min after the order was placed ${usual}.` : `Payment ${took} ${usual}.`];
    case 'RESTAURANT_SLOW_ACCEPT':
      return [`The restaurant ${took} to accept the paid order ${usual}.`];
    case 'KITCHEN_PREP_DELAY':
      return [`The kitchen ${took} to prepare the order ${usual}.`];
    case 'NO_RIDER_AVAILABLE':
    case 'RIDER_OFFER_TIMEOUTS': {
      const out = [`Finding a rider ${took} ${usual}.`];
      if (input.noRiderEvents > 0) out.push(`No free rider was in range ${plural(input.noRiderEvents, 'time')}.`);
      if (input.missedOffers > 0) out.push(`${plural(input.missedOffers, 'rider offer')} ran out or ${input.missedOffers === 1 ? 'was' : 'were'} declined.`);
      return out;
    }
    case 'RIDER_FAR_FROM_PICKUP': {
      const out = [`The rider ${took} to collect the order ${usual}.`];
      if (input.riderToPickupM !== null && ongoing) {
        out.push(`The rider is ${(input.riderToPickupM / 1000).toFixed(1)} km from the restaurant.`);
      }
      return out;
    }
    case 'RIDER_OFFLINE':
      return [
        'The rider has not sent a location update in over a minute, so we cannot see where they are.',
        ...(elapsedS > budgetS ? [`This leg ${took} ${usual}.`] : []),
      ];
    case 'SLOW_IN_TRANSIT':
      return [`The ride to the customer ${took} ${usual}.`];
    default:
      return [];
  }
}

export function classifyDelay(input: DelayInput): DelayAssessment {
  if (input.status === 'CANCELLED') {
    return {
      reason: 'ORDER_CANCELLED',
      is_delayed: false,
      stage: null,
      overrun_seconds: 0,
      evidence: [input.cancelReason ? `The order was cancelled: ${input.cancelReason}.` : 'The order was cancelled.'],
    };
  }

  const now = currentStage(input);
  let worst: { window: StageWindow; elapsedS: number; overrunS: number; ongoing: boolean } | null = null;

  for (const window of stagesOf(input)) {
    if (window.startMs === null) continue;
    const ongoing = window.endMs === null;
    // A leg with no end that the order is not in means a missing record, not a leg still running.
    if (ongoing && window.stage !== now) continue;
    const elapsedS = Math.max(0, ((window.endMs ?? input.nowMs) - window.startMs) / 1000);
    const overrunS = elapsedS - window.budgetS;
    if (overrunS > 0 && (worst === null || overrunS > worst.overrunS)) {
      worst = { window, elapsedS, overrunS, ongoing };
    }
  }

  // A rider carrying the order who has gone quiet is a problem even before the leg runs over.
  if (input.riderSilent && (now === 'pickup' || now === 'transit') && worst?.window.stage !== now) {
    const window = stagesOf(input).find((w) => w.stage === now)!;
    const elapsedS = Math.max(0, (input.nowMs - (window.startMs ?? input.nowMs)) / 1000);
    return {
      reason: 'RIDER_OFFLINE',
      is_delayed: true,
      stage: now,
      overrun_seconds: Math.max(0, Math.round(elapsedS - window.budgetS)),
      evidence: describe('RIDER_OFFLINE', elapsedS, window.budgetS, true, input),
    };
  }

  if (!worst) {
    return {
      reason: 'ON_TIME',
      is_delayed: false,
      stage: null,
      overrun_seconds: 0,
      evidence: [input.status === 'DELIVERED' ? 'Every step of the order was within its usual time.' : 'Every step so far is within its usual time.'],
    };
  }

  const reason = reasonFor(worst.window.stage, input);
  return {
    reason,
    is_delayed: true,
    stage: worst.window.stage,
    overrun_seconds: Math.round(worst.overrunS),
    evidence: describe(reason, worst.elapsedS, worst.window.budgetS, worst.ongoing, input),
  };
}
