import { z } from 'zod';
import { latitude, longitude } from '../common/validation/geo.js';

// Per-request ceiling. The endpoint is public while the flag is on, so this
// stops one call from creating an unbounded number of accounts.
const MAX_ACTORS = 1000;
const count = z.number().int().min(0).max(MAX_ACTORS);

// Used when the caller sends no `near`.
export const DEFAULT_CENTRE = { lat: 18.5204, lng: 73.8567 };

export const createActorsSchema = z.object({
  riders: count.default(0),
  restaurants: count.default(0),
  customers: count.default(0),
  // Actors are scattered within ACTOR_RADIUS_M of this point.
  near: z.object({ lat: latitude, lng: longitude }).default(DEFAULT_CENTRE),
  // How many orders each rider can carry at once.
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
export type CreateActorsBody = z.infer<typeof createActorsSchema>;
