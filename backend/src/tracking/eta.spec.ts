import { haversineMeters } from '../common/geo.js';
import { ETA, type EtaInput, estimateEta } from './eta.js';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);
const MIN = 60_000;

// Restaurant at the origin, customer 3 km due north.
const pickup = { lat: 12.9, lng: 77.6 };
const dropoff = { lat: 12.9 + 3000 / 111_320, lng: 77.6 };
const north = (from: { lat: number; lng: number }, metres: number) => ({ lat: from.lat + metres / 111_320, lng: from.lng });

const TRIP_S = Math.round((haversineMeters(pickup, dropoff) * ETA.ROAD_FACTOR) / ETA.DEFAULT_SPEED_MPS);

const input = (over: Partial<EtaInput> = {}): EtaInput => ({
  status: 'PLACED',
  nowMs: NOW,
  pickup,
  dropoff,
  prepSeconds: 12 * 60,
  acceptedAtMs: null,
  pickedUpAtMs: null,
  riderAssigned: false,
  rider: null,
  ...over,
});

describe('estimateEta', () => {
  describe('the end of the journey', () => {
    it('is zero once delivered', () => {
      expect(estimateEta(input({ status: 'DELIVERED' }))).toEqual({ seconds: 0, phase: 'delivered' });
    });

    it('is null for a cancelled order: there is nothing to wait for', () => {
      expect(estimateEta(input({ status: 'CANCELLED' }))).toEqual({ seconds: null, phase: 'cancelled' });
    });
  });

  describe('before a rider is involved', () => {
    it('PLACED adds the restaurant answering, the cooking, finding a rider, the handover and the trip', () => {
      const eta = estimateEta(input({ status: 'PLACED' }));
      expect(eta.phase).toBe('awaiting_restaurant');
      expect(eta.seconds).toBe(ETA.RESTAURANT_RESPONSE_S + 12 * 60 + ETA.FIND_RIDER_S + ETA.HANDOVER_S + TRIP_S);
    });

    it('ACCEPTED counts the cooking down as time passes', () => {
      const accepted = (minutesAgo: number) =>
        estimateEta(input({ status: 'ACCEPTED', nowMs: NOW, acceptedAtMs: NOW - minutesAgo * MIN })).seconds!;
      expect(accepted(0) - accepted(5)).toBe(5 * 60);
      expect(estimateEta(input({ status: 'ACCEPTED', acceptedAtMs: NOW })).phase).toBe('preparing');
    });

    it('ACCEPTED stops counting down at zero when the kitchen is running late, rather than going negative', () => {
      const late = estimateEta(input({ status: 'ACCEPTED', acceptedAtMs: NOW - 45 * MIN })).seconds!;
      const overdue = estimateEta(input({ status: 'ACCEPTED', acceptedAtMs: NOW - 90 * MIN })).seconds!;
      expect(late).toBe(ETA.FIND_RIDER_S + ETA.HANDOVER_S + TRIP_S);
      expect(overdue).toBe(late);
    });

    it('READY with no rider yet waits for one, then handover and the trip', () => {
      const eta = estimateEta(input({ status: 'READY' }));
      expect(eta.phase).toBe('finding_rider');
      expect(eta.seconds).toBe(ETA.FIND_RIDER_S + ETA.HANDOVER_S + TRIP_S);
    });

    it('never goes up as the order moves along, for the same places', () => {
      const placed = estimateEta(input({ status: 'PLACED' })).seconds!;
      const accepted = estimateEta(input({ status: 'ACCEPTED', acceptedAtMs: NOW - 2 * MIN })).seconds!;
      const ready = estimateEta(input({ status: 'READY' })).seconds!;
      expect(placed).toBeGreaterThan(accepted);
      expect(accepted).toBeGreaterThan(ready);
    });
  });

  describe('a rider has the order and is heading to the restaurant', () => {
    const toRestaurant = (riderAt: { lat: number; lng: number } | null, speedMps?: number) =>
      estimateEta(
        input({
          status: 'READY',
          riderAssigned: true,
          rider: riderAt ? { ...riderAt, speedMps } : null,
        }),
      );

    it('adds the rider’s own distance to the restaurant, the handover and the trip', () => {
      const eta = toRestaurant(north(pickup, -2000));
      expect(eta.phase).toBe('rider_to_restaurant');
      const approach = Math.round((2000 * ETA.ROAD_FACTOR) / ETA.DEFAULT_SPEED_MPS);
      expect(Math.abs(eta.seconds! - (approach + ETA.HANDOVER_S + TRIP_S))).toBeLessThanOrEqual(2);
    });

    it('is smaller the closer the rider gets', () => {
      const far = toRestaurant(north(pickup, -3000)).seconds!;
      const near = toRestaurant(north(pickup, -1000)).seconds!;
      const arrived = toRestaurant(pickup).seconds!;
      expect(far).toBeGreaterThan(near);
      expect(near).toBeGreaterThan(arrived);
      expect(arrived).toBe(ETA.HANDOVER_S + TRIP_S);
    });

    it('uses an assumed approach time when the position is unknown or too old', () => {
      expect(toRestaurant(null).seconds).toBe(ETA.RIDER_APPROACH_UNKNOWN_S + ETA.HANDOVER_S + TRIP_S);
    });

    it('trusts a believable reported speed on the rider’s own leg', () => {
      const slow = toRestaurant(north(pickup, -2000), 3).seconds!;
      const fast = toRestaurant(north(pickup, -2000), 9).seconds!;
      expect(slow).toBeGreaterThan(fast);
    });

    it('ignores a speed so low the rider is clearly stopped, and uses the average pace', () => {
      expect(toRestaurant(north(pickup, -2000), 0).seconds).toBe(toRestaurant(north(pickup, -2000)).seconds);
      expect(toRestaurant(north(pickup, -2000), ETA.MIN_SPEED_MPS - 0.1).seconds).toBe(
        toRestaurant(north(pickup, -2000)).seconds,
      );
    });

    it('caps an impossible speed at the maximum', () => {
      expect(toRestaurant(north(pickup, -2000), 80).seconds).toBe(toRestaurant(north(pickup, -2000), ETA.MAX_SPEED_MPS).seconds);
    });

    it('does not let a rider’s reported speed change the later leg: waiting at the counter says nothing about the ride', () => {
      const stopped = toRestaurant(pickup, 0).seconds!;
      const cruising = toRestaurant(pickup, 9).seconds!;
      // Both are at the restaurant; only the approach (zero) used their speed, so the totals match.
      expect(stopped).toBe(cruising);
    });
  });

  describe('out for delivery', () => {
    const delivering = (riderAt: { lat: number; lng: number } | null, over: Partial<EtaInput> = {}) =>
      estimateEta(input({ status: 'PICKED_UP', riderAssigned: true, rider: riderAt, ...over }));

    it('is the rider’s remaining distance to the customer', () => {
      const eta = delivering(north(dropoff, -1500));
      expect(eta.phase).toBe('out_for_delivery');
      expect(Math.abs(eta.seconds! - Math.round((1500 * ETA.ROAD_FACTOR) / ETA.DEFAULT_SPEED_MPS))).toBeLessThanOrEqual(2);
    });

    it('is smaller the closer the rider gets, and about zero at the door', () => {
      const far = delivering(north(dropoff, -2500)).seconds!;
      const near = delivering(north(dropoff, -500)).seconds!;
      const door = delivering(dropoff).seconds!;
      expect(far).toBeGreaterThan(near);
      expect(near).toBeGreaterThan(door);
      expect(door).toBe(0);
    });

    it('without a position, counts the whole trip down from when it was picked up', () => {
      const justLeft = delivering(null, { pickedUpAtMs: NOW }).seconds!;
      const tenMinutesOn = delivering(null, { pickedUpAtMs: NOW - 10 * MIN }).seconds!;
      expect(justLeft).toBe(TRIP_S);
      expect(tenMinutesOn).toBe(Math.max(0, TRIP_S - 600));
    });

    it('never goes below zero', () => {
      expect(delivering(null, { pickedUpAtMs: NOW - 5 * 60 * MIN }).seconds).toBe(0);
    });
  });

  it('is always a whole number of seconds', () => {
    for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] as const) {
      const { seconds } = estimateEta(input({ status, acceptedAtMs: NOW - 1234, rider: north(pickup, -777) }));
      expect(Number.isInteger(seconds)).toBe(true);
    }
  });

  it('gives a sensible figure for a real trip: a 3 km delivery from a freshly accepted order takes 25 to 40 minutes', () => {
    const eta = estimateEta(input({ status: 'ACCEPTED', acceptedAtMs: NOW })).seconds!;
    expect(eta).toBeGreaterThan(25 * 60);
    expect(eta).toBeLessThan(40 * 60);
  });
});
