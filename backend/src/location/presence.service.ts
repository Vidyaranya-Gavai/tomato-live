import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../db/prisma.service.js';
import { LocationStore } from './location.store.js';

// Whether a rider is online has two homes. Redis is the live truth (a rider is online while
// pinging); PostgreSQL's riders.status is a durable copy that dispatch checks when it reserves
// a rider's capacity. PostgreSQL is written only when presence CHANGES, which is rare compared
// with pings, so the hot path stays out of the database.
@Injectable()
export class PresenceService {
  constructor(
    private readonly store: LocationStore,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  get offlineAfterMs(): number {
    return this.config.get('RIDER_OFFLINE_AFTER_SECONDS', { infer: true }) * 1000;
  }

  async markOnline(riderId: string): Promise<void> {
    await this.prisma.rider.updateMany({
      where: { id: riderId },
      data: { status: 'ONLINE', lastOnlineAt: new Date() },
    });
  }

  // Marks every rider silent for longer than the offline window as OFFLINE. Safe to run on
  // several instances at once: each silent rider is handed to exactly one of them.
  async sweep(): Promise<string[]> {
    const cutoffMs = Date.now() - this.offlineAfterMs;
    const swept: string[] = [];
    for (;;) {
      const batch = await this.store.sweepStale(cutoffMs);
      if (batch.length === 0) break;
      await this.markOffline(batch);
      swept.push(...batch);
    }
    return swept;
  }

  // Writes OFFLINE for riders just removed from Redis, then undoes it for anyone who pinged
  // in the meantime.
  //
  // Why the second step: between "removed from Redis" and "OFFLINE written", a rider's ping can
  // arrive. That ping sees them absent from Redis, so it writes ONLINE, and then this method
  // would overwrite it with OFFLINE while Redis shows them live. A rider who keeps pinging
  // is never again "coming online", so nothing would ever correct it. Checking Redis again
  // AFTER writing OFFLINE closes the gap: anyone back in Redis is put back ONLINE. (A ping
  // that arrives after the check finds them absent and writes ONLINE itself.)
  async markOffline(riderIds: string[]): Promise<void> {
    if (riderIds.length === 0) return;
    await this.prisma.rider.updateMany({
      where: { id: { in: riderIds }, status: 'ONLINE' },
      data: { status: 'OFFLINE' },
    });

    const back = await this.store.freshAmong(riderIds, Date.now() - this.offlineAfterMs);
    if (back.size > 0) {
      await this.prisma.rider.updateMany({
        where: { id: { in: [...back] } },
        data: { status: 'ONLINE', lastOnlineAt: new Date() },
      });
    }
  }
}
