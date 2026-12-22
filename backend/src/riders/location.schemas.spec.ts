import { locationPingSchema, toPing } from './location.schemas.js';

const parse = (body: unknown) => locationPingSchema.safeParse(body);
const fields = (body: unknown) => {
  const result = parse(body);
  return result.success ? [] : result.error.issues.map((i) => String(i.path[0]));
};

describe('locationPingSchema', () => {
  it('accepts the simplest body', () => {
    expect(parse({ lat: 18.52, lng: 73.85 }).success).toBe(true);
  });

  it.each([
    ['lat / lng', { lat: 1, lng: 2 }],
    ['latitude / longitude', { latitude: 1, longitude: 2 }],
    ['lat / lon', { lat: 1, lon: 2 }],
    ['latitude / lng', { latitude: 1, lng: 2 }],
  ])('accepts %s', (_label, body) => {
    const result = parse(body);
    expect(result.success).toBe(true);
    expect(toPing(result.data!, 0)).toMatchObject({ lat: 1, lng: 2 });
  });

  it('prefers lat/lng over the long spellings when both are sent', () => {
    const body = parse({ lat: 1, latitude: 5, lng: 2, longitude: 6 }).data!;
    expect(toPing(body, 0)).toMatchObject({ lat: 1, lng: 2 });
  });

  it('requires both coordinates, and says which is missing', () => {
    expect(fields({})).toEqual(['lat', 'lng']);
    expect(fields({ lat: 1 })).toEqual(['lng']);
    expect(fields({ lng: 1 })).toEqual(['lat']);
  });

  it.each([
    ['latitude above 90', { lat: 90.5, lng: 0 }],
    ['latitude below -90', { lat: -91, lng: 0 }],
    ['longitude above 180', { lat: 0, lng: 181 }],
    ['a text latitude', { lat: '18.5', lng: 0 }],
    ['a null longitude', { lat: 0, lng: null }],
    ['a negative speed', { lat: 0, lng: 0, speed: -1 }],
    ['an absurd speed', { lat: 0, lng: 0, speed: 1000 }],
    ['a heading above 360', { lat: 0, lng: 0, heading: 361 }],
    ['a negative accuracy', { lat: 0, lng: 0, accuracy: -5 }],
    ['an unparseable time', { lat: 0, lng: 0, recorded_at: 'yesterday' }],
    ['a fractional epoch time', { lat: 0, lng: 0, recorded_at: 1.5 }],
  ])('rejects %s', (_label, body) => {
    expect(parse(body).success).toBe(false);
  });

  it('accepts the poles, the date line and the equator', () => {
    for (const [lat, lng] of [[90, 180], [-90, -180], [0, 0]]) expect(parse({ lat, lng }).success).toBe(true);
  });

  it('ignores fields it does not know', () => {
    const body = parse({ lat: 1, lng: 2, battery: 80, status: 'ONLINE' }).data!;
    expect(toPing(body, 0)).not.toHaveProperty('battery');
    expect(toPing(body, 0)).not.toHaveProperty('status');
  });
});

describe('toPing', () => {
  it('uses the supplied time, as an ISO string or as epoch milliseconds', () => {
    const iso = '2026-12-22T10:00:00.000Z';
    const fromIso = toPing(parse({ lat: 1, lng: 2, recorded_at: iso }).data!, 5);
    const fromMs = toPing(parse({ lat: 1, lng: 2, recorded_at: Date.parse(iso) }).data!, 5);
    expect(fromIso.recordedAtMs).toBe(Date.parse(iso));
    expect(fromMs.recordedAtMs).toBe(Date.parse(iso));
  });

  it('accepts a time zone offset', () => {
    const body = parse({ lat: 1, lng: 2, recorded_at: '2026-12-22T15:30:00+05:30' }).data!;
    expect(toPing(body, 0).recordedAtMs).toBe(Date.parse('2026-12-22T10:00:00Z'));
  });

  it('falls back to the server time when the device sends none', () => {
    expect(toPing(parse({ lat: 1, lng: 2 }).data!, 1234).recordedAtMs).toBe(1234);
  });

  it('passes the optional readings through', () => {
    const ping = toPing(parse({ lat: 1, lng: 2, heading: 90, speed: 5.5, accuracy: 8 }).data!, 0);
    expect(ping).toMatchObject({ heading: 90, speed: 5.5, accuracy: 8 });
  });
});
