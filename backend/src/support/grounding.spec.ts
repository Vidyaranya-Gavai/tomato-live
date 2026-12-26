import { factsFor } from '../../test/support/order-facts.fixture.js';
import { claimedStatuses, reachedStatuses, ungroundedClaims } from './grounding.js';

describe('grounding', () => {
  it('counts every step an order has passed through as reached', () => {
    expect([...reachedStatuses(factsFor('PICKED_UP'))].sort()).toEqual(['ACCEPTED', 'PICKED_UP', 'PLACED', 'READY']);
    expect([...reachedStatuses(factsFor('CANCELLED'))].sort()).toEqual(['CANCELLED', 'PLACED']);
  });

  it.each([
    ['Your order has been delivered.', 'DELIVERED'],
    ['Good news, your food has arrived!', 'DELIVERED'],
    ['Your rider picked up your order a few minutes ago.', 'PICKED_UP'],
    ['It is out for delivery.', 'PICKED_UP'],
    ['Your order is on its way to you.', 'PICKED_UP'],
    ['Your order is ready and waiting for a rider.', 'READY'],
    ['The restaurant accepted your order.', 'ACCEPTED'],
    ['Your order was cancelled.', 'CANCELLED'],
    ['The status is PICKED_UP.', 'PICKED_UP'],
    ['Your order was picked up after a short wait.', 'PICKED_UP'],
    ['If you were wondering, your order has been delivered.', 'DELIVERED'],
  ])('reads "%s" as claiming %s', (answer, status) => {
    expect(claimedStatuses(answer)).toContain(status);
  });

  it.each([
    "Your order hasn't been picked up yet.",
    'It will be delivered in about 12 minutes.',
    'The kitchen is still preparing it; it is not ready yet.',
    'Your order is being prepared.',
    'Once it is picked up, the rider should reach you in about 15 minutes.',
    'A rider will be assigned as soon as it is ready.',
  ])('does not read "%s" as a claim', (answer) => {
    expect([...claimedStatuses(answer)]).toEqual([]);
  });

  it('rejects a delivery claim for an order still in the kitchen', () => {
    expect(ungroundedClaims('Your order has been delivered.', factsFor('ACCEPTED'))).toEqual(['DELIVERED']);
  });

  it('rejects a pickup claim for an order still waiting for a rider', () => {
    expect(ungroundedClaims('Your rider has picked up your order.', factsFor('READY'))).toEqual(['PICKED_UP']);
  });

  it('accepts claims about steps the order really passed', () => {
    const answer = 'The restaurant accepted your order, it was picked up 8 minutes ago and is on its way to you.';
    expect(ungroundedClaims(answer, factsFor('PICKED_UP'))).toEqual([]);
  });

  it('treats any claim as ungrounded when there is no order at all', () => {
    expect(ungroundedClaims('Your order was delivered.', null)).toEqual(['DELIVERED']);
    expect(ungroundedClaims('I could not find an order on your account.', null)).toEqual([]);
  });
});
