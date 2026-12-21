import { haversineMeters, randomPointNear } from './geo.js';

describe('haversineMeters', () => {
  it('is zero for the same point', () => {
    expect(haversineMeters({ lat: 18.52, lng: 73.85 }, { lat: 18.52, lng: 73.85 })).toBe(0);
  });

  it('matches a known distance (Pune to Mumbai is about 120 km)', () => {
    const km = haversineMeters({ lat: 18.5204, lng: 73.8567 }, { lat: 19.076, lng: 72.8777 }) / 1000;
    expect(km).toBeGreaterThan(115);
    expect(km).toBeLessThan(125);
  });

  it('is symmetric', () => {
    const a = { lat: 12.97, lng: 77.59 };
    const b = { lat: 13.08, lng: 80.27 };
    expect(haversineMeters(a, b)).toBeCloseTo(haversineMeters(b, a), 6);
  });

  it('measures one degree of latitude as about 111 km', () => {
    const km = haversineMeters({ lat: 10, lng: 50 }, { lat: 11, lng: 50 }) / 1000;
    expect(km).toBeGreaterThan(110.5);
    expect(km).toBeLessThan(111.8);
  });
});

describe('randomPointNear', () => {
  const centre = { lat: 18.5204, lng: 73.8567 };

  it('never lands outside the radius, at any latitude', () => {
    for (const lat of [0, 18.5, 60, 80]) {
      const c = { lat, lng: 73.85 };
      for (let i = 0; i < 2000; i++) {
        expect(haversineMeters(c, randomPointNear(c, 2000))).toBeLessThanOrEqual(2000 * 1.002);
      }
    }
  });

  it('spreads points over the whole disc rather than bunching at the centre', () => {
    const distances = Array.from({ length: 4000 }, () => haversineMeters(centre, randomPointNear(centre, 2000)));
    const mean = distances.reduce((sum, d) => sum + d, 0) / distances.length;
    // Uniform over a disc: mean distance is 2/3 of the radius (1333 m).
    expect(mean).toBeGreaterThan(1250);
    expect(mean).toBeLessThan(1420);
    expect(distances.filter((d) => d > 1800).length).toBeGreaterThan(400);
  });

  it('is deterministic with an injected random source', () => {
    const seq = [0.25, 0.5];
    let i = 0;
    const next = () => seq[i++ % seq.length]!;
    const a = randomPointNear(centre, 1000, next);
    i = 0;
    expect(randomPointNear(centre, 1000, next)).toEqual(a);
  });
});
