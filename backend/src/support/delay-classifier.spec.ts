import { classifyDelay, type DelayInput } from './delay-classifier.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const ago = (minutes: number) => NOW - minutes * 60_000;

// A fresh, paid order the restaurant has just accepted. Each test moves it along or holds it up.
function input(overrides: Partial<DelayInput> = {}): DelayInput {
  return {
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    nowMs: NOW,
    createdAtMs: ago(3),
    paidAtMs: ago(2),
    acceptedAtMs: ago(1),
    readyAtMs: null,
    riderAssignedAtMs: null,
    pickedUpAtMs: null,
    deliveredAtMs: null,
    cancelReason: null,
    prepSeconds: 15 * 60,
    tripSeconds: 10 * 60,
    noRiderEvents: 0,
    missedOffers: 0,
    riderSilent: false,
    riderToPickupM: null,
    ...overrides,
  };
}

describe('classifyDelay', () => {
  it('calls an order on time while every step is within its usual time', () => {
    const result = classifyDelay(input());
    expect(result).toMatchObject({ reason: 'ON_TIME', is_delayed: false, stage: null, overrun_seconds: 0 });
    expect(result.evidence[0]).toMatch(/within its usual time/);
  });

  it('blames payment when a placed order has not been paid', () => {
    const result = classifyDelay(
      input({ status: 'PLACED', paymentStatus: 'PENDING', createdAtMs: ago(12), paidAtMs: null, acceptedAtMs: null }),
    );
    expect(result).toMatchObject({ reason: 'PAYMENT_PENDING', is_delayed: true, stage: 'payment', overrun_seconds: 7 * 60 });
    expect(result.evidence[0]).toBe('Payment has not arrived 12 min after the order was placed (usually within 5 min).');
  });

  it('blames the restaurant when a paid order waits too long to be accepted', () => {
    const result = classifyDelay(input({ status: 'PLACED', createdAtMs: ago(10), paidAtMs: ago(9), acceptedAtMs: null }));
    expect(result).toMatchObject({ reason: 'RESTAURANT_SLOW_ACCEPT', stage: 'restaurant_accept', overrun_seconds: 4 * 60 });
  });

  it('blames the kitchen when preparation runs past the usual time plus grace', () => {
    // 15 min usual + 5 min grace = 20 min; it has been 26.
    const result = classifyDelay(input({ createdAtMs: ago(30), paidAtMs: ago(29), acceptedAtMs: ago(26) }));
    expect(result).toMatchObject({ reason: 'KITCHEN_PREP_DELAY', stage: 'kitchen', overrun_seconds: 6 * 60 });
    expect(result.evidence[0]).toBe('The kitchen has taken 26 min so far to prepare the order (usually within 20 min).');
  });

  it('reports no rider available when dispatch keeps finding nobody free', () => {
    const result = classifyDelay(
      input({ status: 'READY', createdAtMs: ago(28), paidAtMs: ago(27), acceptedAtMs: ago(25), readyAtMs: ago(12), noRiderEvents: 3 }),
    );
    expect(result).toMatchObject({ reason: 'NO_RIDER_AVAILABLE', stage: 'dispatch' });
    expect(result.evidence).toContain('No free rider was in range 3 times.');
  });

  it('reports offer timeouts when riders were found but let the offers lapse', () => {
    const result = classifyDelay(
      input({
        status: 'READY',
        createdAtMs: ago(28),
        paidAtMs: ago(27),
        acceptedAtMs: ago(25),
        readyAtMs: ago(12),
        noRiderEvents: 1,
        missedOffers: 4,
      }),
    );
    expect(result.reason).toBe('RIDER_OFFER_TIMEOUTS');
    expect(result.evidence).toContain('4 rider offers ran out or were declined.');
  });

  it('blames a slow pickup and says how far the rider is', () => {
    const result = classifyDelay(
      input({
        status: 'READY',
        createdAtMs: ago(50),
        paidAtMs: ago(49),
        acceptedAtMs: ago(48),
        readyAtMs: ago(30),
        riderAssignedAtMs: ago(28),
        riderToPickupM: 4_200,
      }),
    );
    expect(result).toMatchObject({ reason: 'RIDER_FAR_FROM_PICKUP', stage: 'pickup', overrun_seconds: 13 * 60 });
    expect(result.evidence).toContain('The rider is 4.2 km from the restaurant.');
  });

  it('flags a silent rider carrying the order even before the leg runs late', () => {
    const result = classifyDelay(
      input({
        status: 'PICKED_UP',
        acceptedAtMs: ago(2),
        readyAtMs: ago(2),
        riderAssignedAtMs: ago(2),
        pickedUpAtMs: ago(1),
        riderSilent: true,
      }),
    );
    expect(result).toMatchObject({ reason: 'RIDER_OFFLINE', is_delayed: true, stage: 'transit', overrun_seconds: 0 });
    expect(result.evidence[0]).toMatch(/not sent a location update/);
  });

  it('blames the ride when transit runs past the stretched travel time', () => {
    // 10 min trip x 1.5 + 5 min grace = 20 min; it has been 32.
    const result = classifyDelay(
      input({
        status: 'PICKED_UP',
        createdAtMs: ago(55),
        paidAtMs: ago(54),
        acceptedAtMs: ago(50),
        readyAtMs: ago(40),
        riderAssignedAtMs: ago(39),
        pickedUpAtMs: ago(32),
      }),
    );
    // The kitchen leg (accepted 50 min ago, ready 40 min ago) took 10 min, well within its time.
    expect(result).toMatchObject({ reason: 'SLOW_IN_TRANSIT', stage: 'transit', overrun_seconds: 12 * 60 });
  });

  it('picks the leg with the largest overrun for a finished order, in the past tense', () => {
    const result = classifyDelay(
      input({
        status: 'DELIVERED',
        createdAtMs: ago(90),
        paidAtMs: ago(89),
        acceptedAtMs: ago(88),
        readyAtMs: ago(48), // kitchen took 40 min against 20: 20 min over
        riderAssignedAtMs: ago(46),
        pickedUpAtMs: ago(40),
        deliveredAtMs: ago(15), // ride took 25 min against 20: 5 min over
      }),
    );
    expect(result).toMatchObject({ reason: 'KITCHEN_PREP_DELAY', stage: 'kitchen', overrun_seconds: 20 * 60 });
    expect(result.evidence[0]).toBe('The kitchen took 40 min to prepare the order (usually within 20 min).');
  });

  it('calls a delivered order on time when nothing ran over', () => {
    const result = classifyDelay(
      input({ status: 'DELIVERED', readyAtMs: ago(1), riderAssignedAtMs: ago(1), pickedUpAtMs: ago(1), deliveredAtMs: NOW }),
    );
    expect(result.reason).toBe('ON_TIME');
    expect(result.evidence[0]).toBe('Every step of the order was within its usual time.');
  });

  it('reports a cancelled order as cancelled, with the reason', () => {
    const result = classifyDelay(input({ status: 'CANCELLED', cancelReason: 'Restaurant closed early' }));
    expect(result).toEqual({
      reason: 'ORDER_CANCELLED',
      is_delayed: false,
      stage: null,
      overrun_seconds: 0,
      evidence: ['The order was cancelled: Restaurant closed early.'],
    });
  });

  it('does not invent a running leg from a missing timestamp', () => {
    // Accepted, but the payment event was never recorded: payment counts as instant, not as still running.
    const result = classifyDelay(input({ createdAtMs: ago(60), paidAtMs: null, acceptedAtMs: ago(59) }));
    expect(result.reason).not.toBe('PAYMENT_PENDING');
  });

  it('gives the same answer for the same order every time', () => {
    const order = input({ status: 'READY', readyAtMs: ago(12), missedOffers: 2, noRiderEvents: 2 });
    expect(classifyDelay(order)).toEqual(classifyDelay(order));
  });
});
