import type { RiderPosition } from '../location/location.store.js';
import { buildState, classify, type OrderContext, parsePosition, type TrackingState } from './tracking.state.js';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);
const OFFLINE_MS = 60_000;

const ctx = (over: Partial<OrderContext> = {}): OrderContext => ({
  orderId: 'order-1',
  status: 'READY',
  paymentStatus: 'PAID',
  customerId: 'customer-1',
  restaurantOwnerId: 'owner-1',
  riderId: 'rider-1',
  pickup: { lat: 12.9, lng: 77.6 },
  dropoff: { lat: 12.93, lng: 77.6 },
  prepSeconds: 720,
  acceptedAtMs: NOW - 15 * 60_000,
  pickedUpAtMs: null,
  ...over,
});

const position = (over: Partial<RiderPosition> = {}): RiderPosition => ({
  lat: 12.89,
  lng: 77.6,
  updatedAtMs: NOW - 2_000,
  recordedAtMs: NOW - 2_000,
  ...over,
});

describe('buildState', () => {
  it('describes the order and, once there is a rider with a position, where they are', () => {
    const state = buildState(ctx(), position({ heading: 90, speed: 6 }), NOW, OFFLINE_MS);
    expect(state).toMatchObject({
      order_id: 'order-1',
      status: 'READY',
      payment_status: 'PAID',
      rider_id: 'rider-1',
      phase: 'rider_to_restaurant',
      rider_location: { lat: 12.89, lng: 77.6, heading: 90, speed: 6, stale: false },
    });
    expect(state.rider_location!.updated_at).toBe(new Date(NOW - 2_000).toISOString());
    expect(state.updated_at).toBe(new Date(NOW).toISOString());
  });

  it('gives the arrival time as now plus the estimate', () => {
    const state = buildState(ctx(), position(), NOW, OFFLINE_MS);
    expect(Date.parse(state.eta_at!)).toBe(NOW + state.eta_seconds! * 1000);
  });

  it('shows no rider position until a rider is assigned, even if a stray position is supplied', () => {
    const state = buildState(ctx({ riderId: null }), position(), NOW, OFFLINE_MS);
    expect(state.rider_location).toBeNull();
    expect(state.phase).toBe('finding_rider');
  });

  it('shows no position for an assigned rider we have not heard from', () => {
    const state = buildState(ctx(), null, NOW, OFFLINE_MS);
    expect(state.rider_location).toBeNull();
    expect(state.phase).toBe('rider_to_restaurant');
  });

  describe('a rider who has gone quiet', () => {
    const quiet = position({ updatedAtMs: NOW - OFFLINE_MS - 1 });

    it('is still shown at the last known spot, marked stale', () => {
      expect(buildState(ctx(), quiet, NOW, OFFLINE_MS).rider_location).toMatchObject({ lat: 12.89, stale: true });
    });

    it('is not used for the estimate: it falls back to the assumed approach time', () => {
      const withStale = buildState(ctx(), quiet, NOW, OFFLINE_MS);
      const withNothing = buildState(ctx(), null, NOW, OFFLINE_MS);
      expect(withStale.eta_seconds).toBe(withNothing.eta_seconds);
    });

    it('counts a ping exactly at the limit as still fresh', () => {
      const edge = position({ updatedAtMs: NOW - OFFLINE_MS });
      expect(buildState(ctx(), edge, NOW, OFFLINE_MS).rider_location!.stale).toBe(false);
    });
  });

  it('leaves out heading and speed the rider did not send', () => {
    const state = buildState(ctx(), position(), NOW, OFFLINE_MS);
    expect(state.rider_location).not.toHaveProperty('heading');
    expect(state.rider_location).not.toHaveProperty('speed');
  });

  it('ends cleanly for a delivered order: zero seconds, arriving now', () => {
    const state = buildState(ctx({ status: 'DELIVERED' }), position(), NOW, OFFLINE_MS);
    expect(state).toMatchObject({ eta_seconds: 0, phase: 'delivered', eta_at: new Date(NOW).toISOString() });
  });

  it('has no ETA at all for a cancelled order', () => {
    const state = buildState(ctx({ status: 'CANCELLED' }), null, NOW, OFFLINE_MS);
    expect(state).toMatchObject({ eta_seconds: null, eta_at: null, phase: 'cancelled' });
  });
});

describe('classify: which event a change deserves', () => {
  const base = (): TrackingState => buildState(ctx(), position(), NOW, OFFLINE_MS);
  const later = (over: Partial<OrderContext>, pos: RiderPosition | null = position(), plus = 0) =>
    buildState(ctx(over), pos, NOW + plus, OFFLINE_MS);

  it('sends nothing when nothing the customer can see has changed', () => {
    expect(classify(base(), base())).toBeNull();
  });

  it('calls a new order status "status"', () => {
    expect(classify(base(), later({ status: 'PICKED_UP' }))).toBe('status');
  });

  it('calls a newly assigned rider "rider_assigned"', () => {
    expect(classify(buildState(ctx({ riderId: null }), null, NOW, OFFLINE_MS), base())).toBe('rider_assigned');
  });

  it('calls a payment "payment"', () => {
    const unpaid = buildState(ctx({ status: 'PLACED', paymentStatus: 'PENDING', riderId: null }), null, NOW, OFFLINE_MS);
    const paid = buildState(ctx({ status: 'PLACED', paymentStatus: 'PAID', riderId: null }), null, NOW, OFFLINE_MS);
    expect(classify(unpaid, paid)).toBe('payment');
  });

  it('calls a moved rider "location"', () => {
    expect(classify(base(), later({}, position({ lat: 12.895 })))).toBe('location');
  });

  it('calls a rider who has gone quiet "location" too: the customer should see the position is old', () => {
    const quiet = position({ updatedAtMs: NOW - OFFLINE_MS - 1 });
    expect(classify(base(), later({}, quiet))).toBe('location');
  });

  it('does not call a ping from the same spot a location change', () => {
    const again = position({ updatedAtMs: NOW - 500, recordedAtMs: NOW - 500 });
    expect(classify(base(), later({}, again))).toBeNull();
  });

  it('calls a countdown that moved on its own "eta"', () => {
    // Accepted just now, so there is cooking time left to count down.
    const accepted = (plus: number) =>
      buildState(ctx({ status: 'ACCEPTED', riderId: null, acceptedAtMs: NOW }), null, NOW + plus, OFFLINE_MS);
    expect(classify(accepted(0), accepted(15_000))).toBe('eta');
  });

  it('names the most important change when several happen at once', () => {
    const before = buildState(ctx({ status: 'ACCEPTED', riderId: null }), null, NOW, OFFLINE_MS);
    const after = buildState(ctx({ status: 'READY', riderId: 'rider-1' }), position(), NOW + 5_000, OFFLINE_MS);
    expect(classify(before, after)).toBe('status');
  });
});

describe('parsePosition', () => {
  it('reads what the ping script publishes', () => {
    const message = JSON.stringify({ lat: 12.9, lng: 77.6, heading: 10, speed: 5, accuracy: 8, recorded_at: 1000, ts: 2000 });
    expect(parsePosition(message)).toEqual({
      lat: 12.9,
      lng: 77.6,
      heading: 10,
      speed: 5,
      accuracy: 8,
      recordedAtMs: 1000,
      updatedAtMs: 2000,
    });
  });

  it('copes with the optional fields being absent', () => {
    const parsed = parsePosition(JSON.stringify({ lat: 1, lng: 2, ts: 5 }));
    expect(parsed).toMatchObject({ lat: 1, lng: 2, updatedAtMs: 5, recordedAtMs: 5 });
    expect(parsed?.heading).toBeUndefined();
  });

  it.each([
    ['not json', 'nope'],
    ['json that is not an object', '42'],
    ['null', 'null'],
    ['no latitude', JSON.stringify({ lng: 2, ts: 5 })],
    ['a text latitude', JSON.stringify({ lat: '1', lng: 2, ts: 5 })],
    ['no timestamp', JSON.stringify({ lat: 1, lng: 2 })],
    ['the resync marker', '__resync__'],
  ])('refuses %s', (_name, message) => {
    expect(parsePosition(message)).toBeNull();
  });
});
