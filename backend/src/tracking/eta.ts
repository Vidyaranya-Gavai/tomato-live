import { haversineMeters, type LatLng } from '../common/geo.js';
import type { OrderStatus } from '../generated/prisma/enums.js';

// Where an order is in its journey, as far as the arrival estimate is concerned.
export type EtaPhase =
  | 'awaiting_restaurant' // PLACED: the restaurant has not accepted yet
  | 'preparing' // ACCEPTED: the kitchen is cooking
  | 'finding_rider' // READY, nobody has taken it yet
  | 'rider_to_restaurant' // READY, a rider is on the way to collect it
  | 'out_for_delivery' // PICKED_UP
  | 'delivered'
  | 'cancelled';

export interface Eta {
  // Seconds until the food arrives. 0 once delivered, null for a cancelled order.
  seconds: number | null;
  phase: EtaPhase;
}

// The assumptions behind the estimate, in one place. There is no road network here, so a trip is the
// straight-line distance stretched by a detour factor, driven at a typical city pace. The numbers are
// deliberately plain: an estimate that is within a few minutes and always moves the right way as the rider
// approaches is what a customer needs.
export const ETA = {
  // Roads are longer than the straight line between two points.
  ROAD_FACTOR: 1.3,
  // About 20 km/h door to door: traffic, turns and stops included.
  DEFAULT_SPEED_MPS: 5.5,
  // A rider reporting less than this is stopped at a light or waiting, not travelling at that pace, so
  // their reported speed says nothing about the trip. Above the maximum is a GPS glitch.
  MIN_SPEED_MPS: 2.8,
  MAX_SPEED_MPS: 11,
  // PLACED and paid: how long the restaurant usually takes to accept.
  RESTAURANT_RESPONSE_S: 120,
  // From READY until a rider is standing at the restaurant, when none has been assigned yet.
  FIND_RIDER_S: 180,
  // A rider has the order but we have no recent position for them.
  RIDER_APPROACH_UNKNOWN_S: 120,
  // Time at the counter: checking the order, bagging it, setting off.
  HANDOVER_S: 90,
} as const;

export interface EtaInput {
  status: OrderStatus;
  nowMs: number;
  pickup: LatLng;
  dropoff: LatLng;
  // How long the restaurant usually needs to prepare an order.
  prepSeconds: number;
  acceptedAtMs: number | null;
  pickedUpAtMs: number | null;
  riderAssigned: boolean;
  // Where the rider is now, and how fast they say they are going (m/s). Null when we have no position or
  // it is too old to trust (a rider silent for a minute is treated as offline): the estimate then falls
  // back to averages instead of pretending to know where they are.
  rider: (LatLng & { speedMps?: number }) | null;
}

const seconds = (n: number) => Math.max(0, Math.round(n));

function travelSeconds(from: LatLng, to: LatLng, speedMps: number): number {
  return (haversineMeters(from, to) * ETA.ROAD_FACTOR) / speedMps;
}

// A rider's own reported pace when it is believable, otherwise the average.
function paceOf(rider: EtaInput['rider']): number {
  const speed = rider?.speedMps;
  if (speed === undefined || speed < ETA.MIN_SPEED_MPS) return ETA.DEFAULT_SPEED_MPS;
  return Math.min(speed, ETA.MAX_SPEED_MPS);
}

// When the order will reach the customer, counted in seconds from now.
//
//   PLACED       restaurant answers + cooking + finding a rider + handover + the trip
//   ACCEPTED     what is left of the cooking time + finding a rider + handover + the trip
//   READY        a rider on the way: their distance to the restaurant + handover + the trip
//                no rider yet: the average time to find one + handover + the trip
//   PICKED_UP    the rider's distance to the customer
//
// Only the rider's CURRENT leg uses their live position and speed. Later legs use the average pace: a
// rider waiting at the counter reports a speed of zero, which says nothing about the ride to come.
export function estimateEta(input: EtaInput): Eta {
  const { status, nowMs, pickup, dropoff, rider } = input;
  const trip = travelSeconds(pickup, dropoff, ETA.DEFAULT_SPEED_MPS);

  switch (status) {
    case 'DELIVERED':
      return { seconds: 0, phase: 'delivered' };
    case 'CANCELLED':
      return { seconds: null, phase: 'cancelled' };

    case 'PLACED':
      return {
        seconds: seconds(ETA.RESTAURANT_RESPONSE_S + input.prepSeconds + ETA.FIND_RIDER_S + ETA.HANDOVER_S + trip),
        phase: 'awaiting_restaurant',
      };

    case 'ACCEPTED': {
      const cooked = input.acceptedAtMs === null ? 0 : (nowMs - input.acceptedAtMs) / 1000;
      const cookingLeft = Math.max(0, input.prepSeconds - cooked);
      return { seconds: seconds(cookingLeft + ETA.FIND_RIDER_S + ETA.HANDOVER_S + trip), phase: 'preparing' };
    }

    case 'READY': {
      if (!input.riderAssigned) {
        return { seconds: seconds(ETA.FIND_RIDER_S + ETA.HANDOVER_S + trip), phase: 'finding_rider' };
      }
      const approach = rider
        ? travelSeconds(rider, pickup, paceOf(rider))
        : ETA.RIDER_APPROACH_UNKNOWN_S;
      return { seconds: seconds(approach + ETA.HANDOVER_S + trip), phase: 'rider_to_restaurant' };
    }

    case 'PICKED_UP': {
      if (rider) return { seconds: seconds(travelSeconds(rider, dropoff, paceOf(rider))), phase: 'out_for_delivery' };
      // No position: the whole trip, less the time already spent on it.
      const ridden = input.pickedUpAtMs === null ? 0 : (nowMs - input.pickedUpAtMs) / 1000;
      return { seconds: seconds(Math.max(0, trip - ridden)), phase: 'out_for_delivery' };
    }
  }
}
