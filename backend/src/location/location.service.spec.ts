import { LocationService } from './location.service.js';
import type { LocationStore } from './location.store.js';
import type { PresenceService } from './presence.service.js';

function build(reply: { accepted: boolean; cameOnline: boolean }) {
  const record = vi.fn().mockResolvedValue(reply);
  const markOnline = vi.fn().mockResolvedValue(undefined);
  const service = new LocationService(
    { record } as unknown as LocationStore,
    { markOnline, offlineAfterMs: 60_000 } as unknown as PresenceService,
  );
  return { service, record, markOnline };
}

const ping = (overrides: object = {}) => ({ lat: 18.5, lng: 73.8, recordedAtMs: Date.now(), ...overrides });

describe('LocationService.recordPing', () => {
  it('touches only Redis for an ordinary ping', async () => {
    const { service, markOnline } = build({ accepted: true, cameOnline: false });
    expect(await service.recordPing('r1', ping())).toBe(true);
    expect(markOnline).not.toHaveBeenCalled();
  });

  it('writes PostgreSQL only when the rider has just come online', async () => {
    const { service, markOnline } = build({ accepted: true, cameOnline: true });
    await service.recordPing('r1', ping());
    expect(markOnline).toHaveBeenCalledExactlyOnceWith('r1');
  });

  it('does nothing more for a ping that was dropped as out of order', async () => {
    const { service, markOnline } = build({ accepted: false, cameOnline: false });
    expect(await service.recordPing('r1', ping())).toBe(false);
    expect(markOnline).not.toHaveBeenCalled();
  });

  it('does not mark a rider online on the strength of a dropped ping', async () => {
    const { service, markOnline } = build({ accepted: false, cameOnline: true });
    await service.recordPing('r1', ping());
    expect(markOnline).not.toHaveBeenCalled();
  });

  it('passes the offline window and the current time to the store', async () => {
    const { service, record } = build({ accepted: true, cameOnline: false });
    const before = Date.now();
    await service.recordPing('r1', ping());
    const [id, , now, offlineAfter] = record.mock.calls[0]!;
    expect(id).toBe('r1');
    expect(now).toBeGreaterThanOrEqual(before);
    expect(offlineAfter).toBe(60_000);
  });

  describe('device clocks', () => {
    it('accepts a time slightly ahead, within normal clock drift', async () => {
      const { service } = build({ accepted: true, cameOnline: false });
      await expect(service.recordPing('r1', ping({ recordedAtMs: Date.now() + 10_000 }))).resolves.toBe(true);
    });

    it('rejects a time far in the future, which would make every later ping look old', async () => {
      const { service, record } = build({ accepted: true, cameOnline: false });
      await expect(service.recordPing('r1', ping({ recordedAtMs: Date.now() + 60_000 }))).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { errors: [{ field: 'recorded_at' }] },
      });
      expect(record).not.toHaveBeenCalled();
    });

    it('accepts an old time: the store drops it if it is out of order', async () => {
      const { service } = build({ accepted: false, cameOnline: false });
      await expect(service.recordPing('r1', ping({ recordedAtMs: Date.now() - 3_600_000 }))).resolves.toBe(false);
    });
  });
});

describe('LocationService.seed', () => {
  it('records every rider as an immediate ping at their position', async () => {
    const { service, record } = build({ accepted: true, cameOnline: true });
    await service.seed([
      { id: 'a', lat: 1, lng: 2 },
      { id: 'b', lat: 3, lng: 4 },
    ]);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls.map((c) => [c[0], c[1].lat, c[1].lng])).toEqual([
      ['a', 1, 2],
      ['b', 3, 4],
    ]);
  });

  it('does nothing for an empty list', async () => {
    const { service, record } = build({ accepted: true, cameOnline: true });
    await service.seed([]);
    expect(record).not.toHaveBeenCalled();
  });
});
