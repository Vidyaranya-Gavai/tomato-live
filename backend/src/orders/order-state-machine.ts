import type { AuthUser } from '../auth/auth.types.js';
import type { OrderStatus } from '../generated/prisma/enums.js';

// The whole order lifecycle in one table. The service reads it and nothing else
// decides what is allowed, so changing a rule means changing one line here.
//
//   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
//      \          \          \
//       +----------+----------+--> CANCELLED
//
// DELIVERED and CANCELLED are final.

// Who the caller is in relation to THIS order. A user may be several at once.
export type Capacity = 'customer' | 'restaurant' | 'rider' | 'admin';

// Conditions on the order itself, beyond who is asking.
export type Requirement = 'payment' | 'rider';

export interface TransitionRule {
  from: OrderStatus;
  to: OrderStatus;
  // Any one of these capacities may make the move.
  by: readonly Capacity[];
  requires?: readonly Requirement[];
}

export const TRANSITION_RULES: readonly TransitionRule[] = [
  // The restaurant may only accept an order that has been paid for.
  { from: 'PLACED', to: 'ACCEPTED', by: ['restaurant', 'admin'], requires: ['payment'] },
  { from: 'ACCEPTED', to: 'READY', by: ['restaurant', 'admin'] },
  // A pick-up needs a rider who was assigned by dispatch.
  { from: 'READY', to: 'PICKED_UP', by: ['rider', 'admin'], requires: ['rider'] },
  { from: 'PICKED_UP', to: 'DELIVERED', by: ['rider', 'admin'] },

  // Cancellation: the later the order, the fewer people can stop it.
  { from: 'PLACED', to: 'CANCELLED', by: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', by: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', by: ['admin'] },
];

export function findRule(from: OrderStatus, to: OrderStatus): TransitionRule | undefined {
  return TRANSITION_RULES.find((rule) => rule.from === from && rule.to === to);
}

// The states an order can move to from `from`, whoever is asking.
export function allowedNext(from: OrderStatus): OrderStatus[] {
  return TRANSITION_RULES.filter((rule) => rule.from === from).map((rule) => rule.to);
}

export const isFinal = (status: OrderStatus) => allowedNext(status).length === 0;

export interface OrderParties {
  customerId: string;
  restaurantOwnerId: string;
  riderId: string | null;
}

// How `user` relates to the order. An empty set means the order is none of their
// business, and callers treat it as "not found".
export function capacitiesOf(user: AuthUser, order: OrderParties): Set<Capacity> {
  const capacities = new Set<Capacity>();
  if (user.id === order.customerId) capacities.add('customer');
  if (user.id === order.restaurantOwnerId) capacities.add('restaurant');
  if (order.riderId !== null && user.id === order.riderId) capacities.add('rider');
  if (user.role === 'ADMIN') capacities.add('admin');
  return capacities;
}
