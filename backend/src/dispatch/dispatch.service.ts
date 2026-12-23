import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../db/prisma.service.js';
import { LocationStore } from '../location/location.store.js';
import { PresenceService } from '../location/presence.service.js';
import { CANDIDATES_PER_RING, OFFER_TIMEOUT_SLACK_MS, SEARCH_RADII_M, TX_OPTIONS } from './dispatch.constants.js';
import { DispatchQueue } from './dispatch.queue.js';

type NotNeededReason = 'order_missing' | 'not_ready' | 'has_rider' | 'live_offer';

export type DispatchResult =
  | { outcome: 'offered'; offerId: string; riderId: string; expiresAt: Date; distanceM: number }
  // The order no longer needs a rider found (or never did). The job is simply finished.
  | { outcome: 'not_needed'; reason: NotNeededReason }
  // Nobody eligible is nearby right now. The caller looks again shortly.
  | { outcome: 'no_rider' };

type OfferFailure = 'order_unavailable' | 'live_offer' | 'already_offered' | 'rider_unavailable';
type OfferAttempt = { ok: true; offerId: string; expiresAt: Date } | { ok: false; reason: OfferFailure };

// Thrown inside a transaction to roll it back when the rider turned out to be unavailable.
class RollbackOffer extends Error {
  constructor(readonly reason: OfferFailure) {
    super(reason);
  }
}

interface Candidate {
  riderId: string;
  distanceM: number;
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: LocationStore,
    private readonly presence: PresenceService,
    private readonly queue: DispatchQueue,
    private readonly config: ConfigService<Env, true>,
  ) {}

  private get offerTimeoutSeconds(): number {
    return this.config.get('OFFER_TIMEOUT_SECONDS', { infer: true });
  }

  // Makes one offer for a READY order to the nearest rider who can take it, or reports why not.
  //
  // This is what the queue worker runs. It is safe to run any number of times, on any number of
  // workers, at the same time: whatever it does is decided under a lock on the order row, so
  // the worst a duplicate run can do is find the work already done and return "not needed".
  async dispatchOrder(orderId: string): Promise<DispatchResult> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        riderId: true,
        pickupLat: true,
        pickupLng: true,
        offers: { where: { status: { in: ['PENDING', 'ACCEPTED'] } }, select: { id: true }, take: 1 },
      },
    });
    // These are only a cheap way out before searching for riders. The answer that counts is
    // given again, under the lock, when the offer is created.
    if (!order) return { outcome: 'not_needed', reason: 'order_missing' };
    if (order.status !== 'READY') return { outcome: 'not_needed', reason: 'not_ready' };
    if (order.riderId) return { outcome: 'not_needed', reason: 'has_rider' };
    if (order.offers.length > 0) return { outcome: 'not_needed', reason: 'live_offer' };

    const pickup = { lat: order.pickupLat, lng: order.pickupLng };
    const tried = new Set<string>();

    for (const radiusM of SEARCH_RADII_M) {
      for (const candidate of await this.eligibleWithin(orderId, pickup, radiusM, tried)) {
        tried.add(candidate.riderId);
        const attempt = await this.createOffer(orderId, candidate);

        if (attempt.ok) {
          await this.scheduleTimeout(attempt.offerId, attempt.expiresAt);
          return {
            outcome: 'offered',
            offerId: attempt.offerId,
            riderId: candidate.riderId,
            expiresAt: attempt.expiresAt,
            distanceM: candidate.distanceM,
          };
        }
        // These are about the order, not the rider: no point trying anyone else.
        if (attempt.reason === 'order_unavailable') return { outcome: 'not_needed', reason: 'not_ready' };
        if (attempt.reason === 'live_offer') return { outcome: 'not_needed', reason: 'live_offer' };
        // Otherwise this rider just became unavailable (took their last slot elsewhere): next one.
      }
    }
    return { outcome: 'no_rider' };
  }

  // Riders within `radiusM` of the pickup who can be offered this order, nearest first.
  //
  // Where they are comes from Redis (and silent riders are already left out there). Whether they
  // can take another order comes from PostgreSQL: online, a free slot, and never offered this
  // order before, which is what moves an order on to the next rider after a refusal or a timeout.
  // This is a snapshot, and may be out of date by the time an offer is made, so the offer
  // transaction checks again.
  private async eligibleWithin(
    orderId: string,
    pickup: { lat: number; lng: number },
    radiusM: number,
    skip: ReadonlySet<string>,
  ): Promise<Candidate[]> {
    const nearby = await this.store.nearest(
      pickup,
      radiusM,
      CANDIDATES_PER_RING,
      Date.now(),
      this.presence.offlineAfterMs,
    );
    const ids = nearby.filter((rider) => !skip.has(rider.riderId)).map((rider) => rider.riderId);
    if (ids.length === 0) return [];

    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT r.id
      FROM riders r
      WHERE r.id = ANY(${ids}::uuid[])
        AND r.status = 'ONLINE'
        AND r.active_load + r.reserved < r.capacity
        AND NOT EXISTS (
          SELECT 1 FROM offers o WHERE o.order_id = ${orderId}::uuid AND o.rider_id = r.id
        )`;
    const eligible = new Set(rows.map((row) => row.id));
    // `nearby` is already ordered by distance; filtering keeps that order.
    return nearby.filter((rider) => eligible.has(rider.riderId) && !skip.has(rider.riderId));
  }

  // The offer transaction. Everything that must hold together is decided here, under locks:
  //
  //   1. lock the order row            one dispatcher per order at a time
  //   2. the order must still be READY, unassigned, with no live offer
  //   3. insert the offer              the partial unique index would refuse a second live offer
  //   4. reserve the rider's slot      conditional on a free slot; the CHECK constraint backs it up
  //
  // Locks are always taken in the same order (order, offers, riders) as the status endpoint,
  // accept and timeout use, which is what rules out deadlocks.
  private async createOffer(orderId: string, candidate: Candidate): Promise<OfferAttempt> {
    try {
      return await this.prisma.$transaction(async (tx): Promise<OfferAttempt> => {
        const [order] = await tx.$queryRaw<{ status: string; rider_id: string | null }[]>`
          SELECT status::text AS status, rider_id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
        if (!order || order.status !== 'READY' || order.rider_id !== null) throw new RollbackOffer('order_unavailable');

        const live = await tx.offer.findFirst({
          where: { orderId, status: { in: ['PENDING', 'ACCEPTED'] } },
          select: { id: true },
        });
        if (live) throw new RollbackOffer('live_offer');

        // The deadline is set by the database clock, which is also the clock accept checks it
        // against, so the two can never disagree about whether an offer has run out.
        // clock_timestamp(), not now(): now() is the moment the transaction began, which can be
        // well before this point if the order lock had to be waited for.
        const [offer] = await tx.$queryRaw<{ id: string; expires_at: Date }[]>`
          INSERT INTO offers (order_id, rider_id, status, expires_at)
          VALUES (${orderId}::uuid, ${candidate.riderId}::uuid, 'PENDING',
                  clock_timestamp() + make_interval(secs => ${this.offerTimeoutSeconds}::double precision))
          ON CONFLICT DO NOTHING
          RETURNING id, expires_at`;
        if (!offer) throw new RollbackOffer('already_offered');

        const reserved = await tx.$executeRaw`
          UPDATE riders
          SET reserved = reserved + 1
          WHERE id = ${candidate.riderId}::uuid
            AND status = 'ONLINE'
            AND active_load + reserved < capacity`;
        if (reserved === 0) throw new RollbackOffer('rider_unavailable');

        await tx.orderEvent.create({
          data: {
            orderId,
            type: 'OFFER_CREATED',
            payload: {
              offer_id: offer.id,
              rider_id: candidate.riderId,
              distance_m: Math.round(candidate.distanceM),
              expires_at: offer.expires_at.toISOString(),
            },
          },
        });
        return { ok: true, offerId: offer.id, expiresAt: offer.expires_at };
      }, TX_OPTIONS);
    } catch (error) {
      if (error instanceof RollbackOffer) return { ok: false, reason: error.reason };
      throw error;
    }
  }

  // After the offer is committed. If this fails (Redis briefly down) the offer simply outlives its
  // deadline until the recovery sweep expires it, so it is logged rather than failing the dispatch.
  private async scheduleTimeout(offerId: string, expiresAt: Date): Promise<void> {
    try {
      await this.queue.scheduleOfferTimeout(offerId, expiresAt.getTime() - Date.now() + OFFER_TIMEOUT_SLACK_MS);
    } catch (error) {
      this.logger.warn(`Could not schedule the timeout for offer ${offerId}: ${error instanceof Error ? error.message : error}`);
    }
  }

  // Puts "no rider available" on the order's timeline.
  async recordNoRiderAvailable(orderId: string): Promise<void> {
    try {
      await this.prisma.orderEvent.create({ data: { orderId, type: 'NO_RIDER_AVAILABLE' } });
    } catch (error) {
      // The order was deleted meanwhile (only happens when test data is cleaned up).
      if ((error as { code?: string }).code !== 'P2003') throw error;
    }
  }
}
