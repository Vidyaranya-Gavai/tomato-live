import { factsFor } from '../../test/support/order-facts.fixture.js';
import { asksWhy, fallbackAnswer } from './fallback-answer.js';
import { ungroundedClaims } from './grounding.js';
import type { OrderStatus } from '../generated/prisma/enums.js';

describe('fallbackAnswer', () => {
  it('tells the caller how to name an order when none was found', () => {
    expect(fallbackAnswer('where is my order?', null)).toMatch(/could not find an order.*order_id/);
  });

  it('answers "where is my order?" with the status and the ETA, and no delay talk when on time', () => {
    const answer = fallbackAnswer('where is my order?', factsFor('ACCEPTED'));
    expect(answer).toBe('Spice Route has accepted your order and is preparing it. Estimated arrival: about 12 min.');
  });

  it('says the order is on time when asked why it is late and it is not', () => {
    const answer = fallbackAnswer('why is it taking so long?', factsFor('ACCEPTED'));
    expect(answer).toContain('It is not running late. Every step so far is within its usual time.');
  });

  it('explains a delay with the classifier reason and its evidence', () => {
    const facts = factsFor('READY', {
      delay: {
        reason: 'NO_RIDER_AVAILABLE',
        is_delayed: true,
        stage: 'dispatch',
        overrun_seconds: 300,
        evidence: ['Finding a rider has taken 10 min so far (usually within 5 min).', 'No free rider was in range 3 times.'],
      },
    });
    const answer = fallbackAnswer('why is my order late?', facts);
    expect(answer).toBe(
      'Your order is ready at Spice Route and we are assigning a rider to it. It is late because no rider has been free nearby. ' +
        'Finding a rider has taken 10 min so far (usually within 5 min). No free rider was in range 3 times. ' +
        'Estimated arrival: about 12 min.',
    );
  });

  it('mentions a delay even when the question did not ask why', () => {
    const facts = factsFor('ACCEPTED', {
      delay: { reason: 'KITCHEN_PREP_DELAY', is_delayed: true, stage: 'kitchen', overrun_seconds: 360, evidence: ['x.'] },
    });
    expect(fallbackAnswer('where is my order?', facts)).toContain('the kitchen is taking longer than usual');
  });

  it('warns when the rider has stopped reporting a position', () => {
    const facts = factsFor('PICKED_UP');
    facts.tracking.rider_location = { ...facts.tracking.rider_location!, stale: true };
    expect(fallbackAnswer('where is my order?', facts)).toContain('we have not had a location update');
  });

  it('gives the cancel reason and no ETA for a cancelled order', () => {
    const answer = fallbackAnswer('where is my order?', factsFor('CANCELLED'));
    expect(answer).toBe('Your order from Spice Route was cancelled: Restaurant closed early.');
  });

  it('says a delivered order was delivered, without an ETA', () => {
    const answer = fallbackAnswer('was it late?', factsFor('DELIVERED'));
    expect(answer).toBe('Your order from Spice Route was delivered just now. It was delivered on time.');
  });

  it.each<OrderStatus>(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'])(
    'never claims a step a %s order has not reached',
    (status) => {
      for (const question of ['where is my order?', 'why is it late?']) {
        const facts = factsFor(status);
        expect(ungroundedClaims(fallbackAnswer(question, facts), facts)).toEqual([]);
      }
    },
  );

  it('recognises "why" questions', () => {
    expect(asksWhy('Why is my order late?')).toBe(true);
    expect(asksWhy('It is still not here')).toBe(true);
    expect(asksWhy('Where is my order?')).toBe(false);
  });
});
