import { Injectable } from '@nestjs/common';
import { AppException } from '../common/errors/app.exception.js';
import { LocationStore, type Ping } from './location.store.js';
import { PresenceService } from './presence.service.js';

// A device clock this far ahead is wrong. Accepting it would make every later, correct ping
// look "older" and be dropped until real time caught up.
const MAX_CLOCK_AHEAD_MS = 30_000;

@Injectable()
export class LocationService {
  constructor(
    private readonly store: LocationStore,
    private readonly presence: PresenceService,
  ) {}

  // Records a rider's ping. The common case is one atomic Redis step and nothing else.
  // PostgreSQL is touched only when the rider has just come online.
  // Returns false when the ping was dropped for being older than the one we already hold.
  async recordPing(riderId: string, ping: Ping): Promise<boolean> {
    const now = Date.now();
    if (ping.recordedAtMs > now + MAX_CLOCK_AHEAD_MS) {
      throw new AppException('VALIDATION_FAILED', 'Request validation failed', {
        errors: [{ field: 'recorded_at', message: 'Is in the future; check the device clock' }],
      });
    }

    const { accepted, cameOnline } = await this.store.record(riderId, ping, now, this.presence.offlineAfterMs);
    if (accepted && cameOnline) await this.presence.markOnline(riderId);
    return accepted;
  }

  // Puts riders at a starting position, as if each had just pinged. Used by the test hook so
  // riders it creates can be found by dispatch straight away.
  async seed(riders: { id: string; lat: number; lng: number }[]): Promise<void> {
    const now = Date.now();
    await Promise.all(
      riders.map((r) =>
        this.store.record(r.id, { lat: r.lat, lng: r.lng, recordedAtMs: now }, now, this.presence.offlineAfterMs),
      ),
    );
  }
}
