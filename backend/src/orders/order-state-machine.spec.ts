import { OrderStatus } from '../generated/prisma/enums.js';
import { allowedNext, capacitiesOf, findRule, isFinal, TRANSITION_RULES } from './order-state-machine.js';

const ALL = Object.values(OrderStatus);

// The brief's lifecycle, written out independently of the rule table.
const LEGAL: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

describe('order state machine', () => {
  describe('which moves are legal', () => {
    // Every one of the 36 (from, to) pairs, so an extra or missing rule fails a named case.
    const pairs = ALL.flatMap((from) => ALL.map((to) => [from, to] as const));

    it.each(pairs)('%s -> %s', (from, to) => {
      expect(findRule(from, to) !== undefined).toBe(LEGAL[from].includes(to));
    });

    it('has exactly the legal moves and no others', () => {
      expect(TRANSITION_RULES).toHaveLength(Object.values(LEGAL).flat().length);
    });

    it('lists the allowed next states in order', () => {
      for (const from of ALL) expect(allowedNext(from)).toEqual(LEGAL[from]);
    });

    it('never moves an order backwards or sideways: nothing leads to PLACED', () => {
      expect(TRANSITION_RULES.some((rule) => rule.to === 'PLACED')).toBe(false);
    });

    it('treats DELIVERED and CANCELLED as final', () => {
      expect(isFinal('DELIVERED')).toBe(true);
      expect(isFinal('CANCELLED')).toBe(true);
      for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] as const) expect(isFinal(status)).toBe(false);
    });

    it('does not allow an order to cancel once it has been picked up', () => {
      expect(findRule('PICKED_UP', 'CANCELLED')).toBeUndefined();
      expect(findRule('DELIVERED', 'CANCELLED')).toBeUndefined();
    });

    it('lets every non-final state reach DELIVERED or CANCELLED (no dead ends)', () => {
      const reachesEnd = (status: (typeof ALL)[number], seen = new Set<string>()): boolean => {
        if (isFinal(status)) return true;
        if (seen.has(status)) return false;
        seen.add(status);
        return allowedNext(status).some((next) => reachesEnd(next, seen));
      };
      for (const status of ALL) expect(reachesEnd(status)).toBe(true);
    });
  });

  describe('who may make each move', () => {
    const by = (from: OrderStatus, to: OrderStatus) => [...findRule(from, to)!.by].sort();

    it('lets the restaurant (or an admin) accept and ready an order, not the customer or rider', () => {
      expect(by('PLACED', 'ACCEPTED')).toEqual(['admin', 'restaurant']);
      expect(by('ACCEPTED', 'READY')).toEqual(['admin', 'restaurant']);
    });

    it('lets the assigned rider (or an admin) pick up and deliver', () => {
      expect(by('READY', 'PICKED_UP')).toEqual(['admin', 'rider']);
      expect(by('PICKED_UP', 'DELIVERED')).toEqual(['admin', 'rider']);
    });

    it('narrows who may cancel as the order progresses', () => {
      expect(by('PLACED', 'CANCELLED')).toEqual(['admin', 'customer', 'restaurant']);
      expect(by('ACCEPTED', 'CANCELLED')).toEqual(['admin', 'restaurant']);
      expect(by('READY', 'CANCELLED')).toEqual(['admin']);
    });

    it('requires payment to accept, and an assigned rider to pick up', () => {
      expect(findRule('PLACED', 'ACCEPTED')!.requires).toEqual(['payment']);
      expect(findRule('READY', 'PICKED_UP')!.requires).toEqual(['rider']);
      expect(findRule('ACCEPTED', 'READY')!.requires).toBeUndefined();
    });
  });

  describe('capacitiesOf', () => {
    const order = { customerId: 'cust', restaurantOwnerId: 'owner', riderId: 'rider-1' };
    const user = (id: string, role: 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN') => ({ id, role });

    it('recognises each party by their relation to the order', () => {
      expect([...capacitiesOf(user('cust', 'CUSTOMER'), order)]).toEqual(['customer']);
      expect([...capacitiesOf(user('owner', 'RESTAURANT'), order)]).toEqual(['restaurant']);
      expect([...capacitiesOf(user('rider-1', 'RIDER'), order)]).toEqual(['rider']);
      expect([...capacitiesOf(user('someone', 'ADMIN'), order)]).toEqual(['admin']);
    });

    it('gives strangers no capacity, even with a matching role', () => {
      expect(capacitiesOf(user('other-customer', 'CUSTOMER'), order).size).toBe(0);
      expect(capacitiesOf(user('other-restaurant', 'RESTAURANT'), order).size).toBe(0);
      expect(capacitiesOf(user('other-rider', 'RIDER'), order).size).toBe(0);
    });

    it('does not make a rider the order’s rider before one is assigned', () => {
      const unassigned = { ...order, riderId: null };
      expect(capacitiesOf(user('rider-1', 'RIDER'), unassigned).size).toBe(0);
    });

    it('combines capacities when one person plays several parts', () => {
      const same = { customerId: 'x', restaurantOwnerId: 'x', riderId: 'x' };
      expect([...capacitiesOf(user('x', 'ADMIN'), same)].sort()).toEqual(['admin', 'customer', 'restaurant', 'rider']);
    });
  });
});
