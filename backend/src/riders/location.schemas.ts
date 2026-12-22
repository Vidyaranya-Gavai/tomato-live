import { z } from 'zod';
import { latitude, longitude } from '../common/validation/geo.js';

// The brief does not show the body a rider sends, so the common spellings are all accepted:
// lat / latitude, and lng / lon / longitude. Unknown fields are ignored.
const timestamp = z.union([z.iso.datetime({ offset: true }), z.number().int().nonnegative()]);

export const locationPingSchema = z
  .object({
    lat: latitude.optional(),
    latitude: latitude.optional(),
    lng: longitude.optional(),
    lon: longitude.optional(),
    longitude: longitude.optional(),
    // Degrees clockwise from north.
    heading: z.number().min(0).max(360).optional(),
    // Metres per second.
    speed: z.number().min(0).max(100).optional(),
    // Metres: how far off the reading may be.
    accuracy: z.number().min(0).max(100_000).optional(),
    // When the device took the reading: an ISO date-time or milliseconds since epoch.
    // Defaults to now. Pings older than the last stored one are dropped.
    recorded_at: timestamp.optional(),
  })
  .superRefine((body, ctx) => {
    if (body.lat === undefined && body.latitude === undefined) {
      ctx.addIssue({ code: 'custom', path: ['lat'], message: 'Latitude is required (lat or latitude)' });
    }
    if (body.lng === undefined && body.lon === undefined && body.longitude === undefined) {
      ctx.addIssue({ code: 'custom', path: ['lng'], message: 'Longitude is required (lng, lon or longitude)' });
    }
  });
export type LocationPingBody = z.infer<typeof locationPingSchema>;

// The body as the store wants it: one spelling, one time unit.
export function toPing(body: LocationPingBody, nowMs: number) {
  return {
    lat: (body.lat ?? body.latitude)!,
    lng: (body.lng ?? body.lon ?? body.longitude)!,
    heading: body.heading,
    speed: body.speed,
    accuracy: body.accuracy,
    recordedAtMs: body.recorded_at === undefined ? nowMs : new Date(body.recorded_at).getTime(),
  };
}
