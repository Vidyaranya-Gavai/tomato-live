import type { OrderStatus } from '../generated/prisma/enums.js';
import type { OrderFacts } from './order-facts.service.js';

// The last check before a model-written answer reaches the customer: it must not claim the order has
// reached a step the database says it has not. "Your order has been delivered" for an order still in the
// kitchen is exactly the invented status the brief forbids, so an answer that makes such a claim is thrown
// away and the template answer (built from the same data) is sent instead.
//
// Only affirmative claims count. "It hasn't been picked up yet", "it will be delivered in 10 minutes" and
// "once it is ready" are fine; "it was picked up" is not, unless it was. Over-strict is the safe direction here: a false alarm costs
// a plainer answer, never a wrong one.

const STATUS_TOKENS: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

const CLAIMS: { status: OrderStatus; pattern: RegExp }[] = [
  { status: 'ACCEPTED', pattern: /\b(?:has|have|had)\s+been\s+accepted\b|\b(?:was|is|got)\s+accepted\b|\brestaurant\s+(?:has\s+)?accepted\b/i },
  {
    status: 'READY',
    pattern: /\b(?:is|was)\s+(?:now\s+)?ready\b|\b(?:has|have)\s+been\s+prepared\b|\b(?:is|was)\s+prepared\b/i,
  },
  {
    status: 'PICKED_UP',
    pattern:
      /\b(?:has|have|had)\s+been\s+picked\s+up\b|\b(?:was|is|got)\s+picked\s+up\b|\b(?:has|have|had)\s+picked\s+up\b|\bpicked\s+up\s+your\b|\b(?:is|was)\s+out\s+for\s+delivery\b|\bon\s+(?:its|the)\s+way\s+to\s+you\b/i,
  },
  { status: 'DELIVERED', pattern: /\b(?:has|have|had)\s+been\s+delivered\b|\b(?:was|is|got)\s+delivered\b|\b(?:order|food)\s+(?:has\s+)?arrived\b/i },
  { status: 'CANCELLED', pattern: /\b(?:has|have|had)\s+been\s+cancell?ed\b|\b(?:was|is|got)\s+cancell?ed\b/i },
];

// Every status the order has been in, now or before.
export function reachedStatuses(f: OrderFacts): Set<OrderStatus> {
  const reached = new Set<OrderStatus>(['PLACED', f.status]);
  if (f.accepted_at) reached.add('ACCEPTED');
  if (f.ready_at) reached.add('READY');
  if (f.picked_up_at) reached.add('PICKED_UP');
  if (f.delivered_at) reached.add('DELIVERED');
  if (f.cancelled_at) reached.add('CANCELLED');
  return reached;
}

// Every status `answer` says an order has reached.
export function claimedStatuses(answer: string): Set<OrderStatus> {
  const claimed = new Set<OrderStatus>();
  for (const token of STATUS_TOKENS) {
    // Internal codes written out, e.g. "status PICKED_UP". Case-sensitive: "ready" in prose is checked below.
    if (new RegExp(`\\b${token}\\b`).test(answer)) claimed.add(token);
  }
  for (const { status, pattern } of CLAIMS) {
    const all = new RegExp(pattern.source, 'gi');
    for (const match of answer.matchAll(all)) {
      if (!conditional(answer.slice(0, match.index))) {
        claimed.add(status);
        break;
      }
    }
  }
  return claimed;
}

// "Once it is picked up, ..." and "when it is ready" talk about a step to come, not one that happened. True
// when the clause leading up to a match (back to the last sentence or clause break) opens with such a word.
const CONDITIONAL = /\b(?:once|when|whenever|after|until|till|before|if|as\s+soon\s+as)\b/i;
function conditional(before: string): boolean {
  const clause = before.split(/[.!?;,:]/).pop() ?? '';
  return CONDITIONAL.test(clause);
}

// The statuses `answer` claims that the order never reached. Empty means the answer is consistent. With no
// order at all, any claim is ungrounded.
export function ungroundedClaims(answer: string, f: OrderFacts | null): OrderStatus[] {
  const reached = f ? reachedStatuses(f) : new Set<OrderStatus>();
  return [...claimedStatuses(answer)].filter((status) => !reached.has(status));
}
