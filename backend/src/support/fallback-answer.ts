import type { DelayReason } from './delay-classifier.js';
import type { OrderFacts } from './order-facts.service.js';

// The answer sent when the model is not used or cannot be trusted: no API key, the provider is down or slow,
// it refused, or its answer failed the grounding check. Built only from the order's facts, so it is always
// true, just plainer than the model's.

const WHY_WORDS = /\b(why|late|delay(?:ed)?|slow|long|taking|stuck|wait(?:ing)?|still)\b/i;

export function asksWhy(question: string): boolean {
  return WHY_WORDS.test(question);
}

const ago = (iso: string, nowIso: string) => {
  const min = Math.max(0, Math.round((Date.parse(nowIso) - Date.parse(iso)) / 60_000));
  return min <= 1 ? 'just now' : `${min} min ago`;
};

function whereItIs(f: OrderFacts): string {
  const from = f.restaurant_name;
  const now = f.tracking.updated_at;
  switch (f.status) {
    case 'PLACED':
      return f.payment_status === 'PAID'
        ? `Your order from ${from} is paid and waiting for the restaurant to accept it.`
        : `Your order from ${from} is placed and waiting for payment.`;
    case 'ACCEPTED':
      return `${from} has accepted your order and is preparing it.`;
    case 'READY':
      if (f.rider_id === null) return `Your order is ready at ${from} and we are assigning a rider to it.`;
      return f.tracking.rider_location?.stale === false
        ? `A rider has your order and is heading to ${from} to collect it.`
        : `A rider has your order and is heading to ${from} to collect it, but we have not had a location update from them in the last minute.`;
    case 'PICKED_UP':
      return f.tracking.rider_location?.stale === false
        ? 'Your rider has picked up your order and is on the way to you.'
        : 'Your rider has picked up your order and is on the way to you, but we have not had a location update from them in the last minute.';
    case 'DELIVERED':
      return `Your order from ${from} was delivered ${ago(f.delivered_at ?? now, now)}.`;
    case 'CANCELLED':
      return f.cancel_reason ? `Your order from ${from} was cancelled: ${f.cancel_reason}.` : `Your order from ${from} was cancelled.`;
  }
}

function eta(f: OrderFacts): string | null {
  const s = f.tracking.eta_seconds;
  if (s === null || f.status === 'DELIVERED' || f.status === 'CANCELLED') return null;
  return `Estimated arrival: about ${Math.max(1, Math.round(s / 60))} min.`;
}

const REASON_LEAD: Record<DelayReason, string> = {
  ON_TIME: 'It is not running late.',
  PAYMENT_PENDING: 'It is waiting on payment.',
  RESTAURANT_SLOW_ACCEPT: 'It is late because the restaurant is slow to accept it.',
  KITCHEN_PREP_DELAY: 'It is late because the kitchen is taking longer than usual.',
  NO_RIDER_AVAILABLE: 'It is late because no rider has been free nearby.',
  RIDER_OFFER_TIMEOUTS: 'It is late because the riders offered the order did not take it in time.',
  RIDER_FAR_FROM_PICKUP: 'It is late because the rider is taking longer than usual to reach the restaurant.',
  RIDER_OFFLINE: 'The rider has stopped sending location updates, which may delay it.',
  SLOW_IN_TRANSIT: 'It is late because the ride to you is taking longer than usual.',
  ORDER_CANCELLED: 'It was cancelled, so it will not be delivered.',
};

function delay(f: OrderFacts, asked: boolean): string | null {
  const d = f.delay;
  if (d.reason === 'ORDER_CANCELLED') return null; // whereItIs already says so
  if (!d.is_delayed) {
    if (!asked) return null;
    return f.status === 'DELIVERED' ? 'It was delivered on time.' : `${REASON_LEAD.ON_TIME} ${d.evidence[0] ?? ''}`.trim();
  }
  return [REASON_LEAD[d.reason], ...d.evidence].join(' ');
}

export function fallbackAnswer(question: string, f: OrderFacts | null): string {
  if (!f) {
    return 'I could not find an order on your account. If you have an order id, send it as order_id and I will look it up.';
  }
  const asked = asksWhy(question);
  return [whereItIs(f), delay(f, asked), eta(f)].filter((part): part is string => Boolean(part)).join(' ');
}
