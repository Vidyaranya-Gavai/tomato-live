export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const METRES_PER_DEGREE_LAT = 111_320;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

// Straight-line ("as the crow flies") distance in metres.
export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

// A point chosen uniformly over the disc of `radiusM` metres around `centre`.
// (Taking the square root of the random radius keeps the points from bunching
// at the centre.) `random` is injectable so tests can be deterministic.
export function randomPointNear(centre: LatLng, radiusM: number, random: () => number = Math.random): LatLng {
  const distance = radiusM * Math.sqrt(random());
  const bearing = 2 * Math.PI * random();
  const dLat = (distance * Math.cos(bearing)) / METRES_PER_DEGREE_LAT;
  const dLng = (distance * Math.sin(bearing)) / (METRES_PER_DEGREE_LAT * Math.cos(toRadians(centre.lat)));
  return { lat: centre.lat + dLat, lng: centre.lng + dLng };
}
