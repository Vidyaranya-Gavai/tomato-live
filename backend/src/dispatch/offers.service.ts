import { Injectable, Logger } from '@nestjs/common';
import { AppException } from '../common/errors/app.exception.js';
import { PrismaService } from '../db/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { OfferStatus } from '../generated/prisma/enums.js';
import { type OrderJson, toOrderJson } from '../orders/order.mapper.js';
import { TrackingPublisher } from '../tracking/tracking.publisher.js';
import { TX_OPTIONS } from './dispatch.constants.js';
import { DispatchQueue } from './dispatch.queue.js';

// What a rider sees of an offer they can still answer.
export interface OfferJson {
  offer_id: string;
  order_id: string;
  expires_at: string;
  seconds_left: number;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  total: number;
}

interface LockedOffer {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  // Whether the deadline has passed, by the database's clock at the moment it was read, and
  // if not, how long is left.
  lapsed: boolean;
  ms_left: number;
}

// What the timeout job found when it looked at an offer.
export type ExpireOutcome =
  | { outcome: 'expired' }
  // The deadline is still ahead by the database's clock (the process that scheduled the job has a
  // clock a little ahead of it): the job should look again when it really is due.
  | { outcome: 'not_due'; dueInMs: number }
  // Nothing to do: the offer was accepted, rejected, cancelled or expired already, or is gone.
  | { outcome: 'settled' };

type AcceptOutcome = { kind: 'accepted'; order: OrderJson } | { kind: 'lapsed'; orderId: string };
type RejectOutcome = { kind: 'rejected' | 'already_rejected' } | { kind: 'lapsed'; orderId: string };

const offerNotFound = () => new AppException('NOT_FOUND', 'Offer not found');

// A rider answering an offer: accept it, turn it down, or list what is waiting for an answer.
//
// Every answer is decided inside one transaction under the same locks dispatch uses, taken in the
// same order (order row, then the offer, then the rider), so an answer can never interleave with
// a dispatch, a timeout or a cancellation of the same order in a way that breaks a rule.
//
// "Has the deadline passed" is always asked of the database's clock, with clock_timestamp(): the
// offer's deadline was set by that clock, and it is the only one every process agrees on.
@Injectable()
export class OffersService {
  private readonly logger = new Logger(OffersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DispatchQueue,
    private readonly tracking: TrackingPublisher,
  ) {}

  // The rider's offers that are still open: pending and within their deadline.
  async listPending(riderId: string): Promise<OfferJson[]> {
    const rows = await this.prisma.$queryRaw<
      {
        offer_id: string;
        order_id: string;
        expires_at: Date;
        seconds_left: number;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
        total: number;
      }[]
    >`
      SELECT f.id AS offer_id, f.order_id, f.expires_at,
             EXTRACT(EPOCH FROM (f.expires_at - clock_timestamp()))::float8 AS seconds_left,
             o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total::float8 AS total
      FROM offers f
      JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = ${riderId}::uuid
        AND f.status = 'PENDING'
        AND f.expires_at > clock_timestamp()
      ORDER BY f.created_at, f.id`;

    return rows.map((row) => ({
      offer_id: row.offer_id,
      order_id: row.order_id,
      expires_at: row.expires_at.toISOString(),
      seconds_left: Math.round(row.seconds_left * 10) / 10,
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
      total: row.total,
    }));
  }

  // The rider takes the order.
  //
  //   in time           the offer becomes ACCEPTED, the rider's reserved slot becomes a load,
  //                     and the order gets its rider
  //   already accepted  the same answer again, changing nothing (a retry after a lost response)
  //   past its deadline the offer is expired right here, the slot given back, and the order
  //                     queued for a new rider; the rider is told 409 OFFER_EXPIRED
  //   expired earlier   409 OFFER_EXPIRED as well: the rider gets the same answer whether or not the
  //                     timeout job had already run
  //   anything else     409 OFFER_NOT_PENDING (rejected, or the order was cancelled)
  async accept(riderId: string, offerId: string): Promise<OrderJson> {
    const orderId = await this.orderOf(riderId, offerId);

    const outcome = await this.prisma.$transaction(async (tx): Promise<AcceptOutcome> => {
      await this.lockOrder(tx, orderId);
      const offer = await this.lockOffer(tx, offerId);
      if (!offer) throw offerNotFound();

      if (offer.status === 'ACCEPTED') return { kind: 'accepted', order: await this.orderJson(tx, orderId) };
      if (offer.status !== 'PENDING') throw this.notPending(offer);

      if (offer.lapsed) {
        await this.close(tx, offer, 'EXPIRED', 'OFFER_EXPIRED');
        return { kind: 'lapsed', orderId };
      }

      // Nothing else can be holding this order while a live offer for it is pending, so these
      // conditions are checks that the data is as it should be, not races to win.
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, riderId: true } });
      if (order.status !== 'READY' || order.riderId !== null) {
        throw new AppException('ORDER_ALREADY_ASSIGNED', 'This order can no longer be taken', { order_id: orderId });
      }

      const accepted = await tx.offer.updateMany({
        where: { id: offerId, status: 'PENDING' },
        data: { status: 'ACCEPTED', respondedAt: new Date() },
      });
      // The reservation becomes a load: the rider's total stays the same, so capacity cannot be exceeded.
      const moved = await tx.$executeRaw`
        UPDATE riders SET reserved = reserved - 1, active_load = active_load + 1
        WHERE id = ${riderId}::uuid AND reserved > 0`;
      const assigned = await tx.order.updateMany({
        where: { id: orderId, status: 'READY', riderId: null },
        data: { riderId },
      });
      if (accepted.count !== 1 || moved !== 1 || assigned.count !== 1) {
        // Cannot happen under the locks. Rolling back is the safe answer if it ever does.
        throw new Error(`accept of offer ${offerId} found inconsistent state (${accepted.count}/${moved}/${assigned.count})`);
      }

      await tx.orderEvent.create({
        data: { orderId, type: 'RIDER_ASSIGNED', actorId: riderId, payload: { offer_id: offerId, rider_id: riderId } },
      });
      return { kind: 'accepted', order: await this.orderJson(tx, orderId) };
    }, TX_OPTIONS);

    if (outcome.kind === 'lapsed') {
      await this.requeue(outcome.orderId);
      throw new AppException('OFFER_EXPIRED', 'This offer ran out before it was accepted', { offer_id: offerId });
    }
    // The customer sees who is coming. (Also sent when an accept is repeated; one extra reload is harmless.)
    await this.tracking.orderChanged(orderId);
    return outcome.order;
  }

  // The rider turns the offer down. The slot is given back at once and the order goes to the next
  // rider straight away, instead of after the 30 seconds an unanswered offer would take.
  // Repeating it is harmless.
  async reject(riderId: string, offerId: string): Promise<void> {
    const orderId = await this.orderOf(riderId, offerId);

    const outcome = await this.prisma.$transaction(async (tx): Promise<RejectOutcome> => {
      await this.lockOrder(tx, orderId);
      const offer = await this.lockOffer(tx, offerId);
      if (!offer) throw offerNotFound();

      if (offer.status === 'REJECTED') return { kind: 'already_rejected' };
      if (offer.status !== 'PENDING') throw this.notPending(offer);

      if (offer.lapsed) {
        await this.close(tx, offer, 'EXPIRED', 'OFFER_EXPIRED');
        return { kind: 'lapsed', orderId };
      }
      await this.close(tx, offer, 'REJECTED', 'OFFER_REJECTED');
      return { kind: 'rejected' };
    }, TX_OPTIONS);

    if (outcome.kind === 'lapsed') {
      await this.requeue(outcome.orderId);
      throw new AppException('OFFER_EXPIRED', 'This offer ran out before it was answered', { offer_id: offerId });
    }
    if (outcome.kind === 'rejected') await this.requeue(orderId);
  }

  // What the timeout job does when an offer's deadline comes round: if the rider has not answered,
  // the offer is expired, their reserved slot given back, and the order queued for the next rider.
  // If the rider did answer (or the order was cancelled) in the meantime, nothing happens.
  //
  // It takes the same locks, in the same order, as accept, reject and cancel, so whichever of them
  // gets there first decides, and the others see its result. The deadline is judged by the
  // database's clock, as in accept: this can be called early or late and still do the right thing.
  async expire(offerId: string): Promise<ExpireOutcome> {
    const known = await this.prisma.offer.findUnique({ where: { id: offerId }, select: { orderId: true } });
    if (!known) return { outcome: 'settled' };

    const result = await this.prisma.$transaction(async (tx): Promise<ExpireOutcome> => {
      await this.lockOrder(tx, known.orderId);
      const offer = await this.lockOffer(tx, offerId);
      if (!offer || offer.status !== 'PENDING') return { outcome: 'settled' };
      if (!offer.lapsed) return { outcome: 'not_due', dueInMs: offer.ms_left };

      await this.close(tx, offer, 'EXPIRED', 'OFFER_EXPIRED');
      return { outcome: 'expired' };
    }, TX_OPTIONS);

    if (result.outcome === 'expired') await this.requeue(known.orderId);
    return result;
  }

  // Which order an offer is for, provided it is this rider's. Someone else's offer, or one that
  // does not exist, is the same "not found" so ids cannot be probed. (The order has to be known
  // before locking, because the order is locked first.)
  private async orderOf(riderId: string, offerId: string): Promise<string> {
    const offer = await this.prisma.offer.findUnique({ where: { id: offerId }, select: { orderId: true, riderId: true } });
    if (!offer || offer.riderId !== riderId) throw offerNotFound();
    return offer.orderId;
  }

  private async lockOrder(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
  }

  private async lockOffer(tx: Prisma.TransactionClient, offerId: string): Promise<LockedOffer | undefined> {
    const [offer] = await tx.$queryRaw<LockedOffer[]>`
      SELECT id, order_id, rider_id, status::text AS status,
             expires_at <= clock_timestamp() AS lapsed,
             GREATEST(0, EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::float8 AS ms_left
      FROM offers WHERE id = ${offerId}::uuid FOR UPDATE`;
    return offer;
  }

  // Ends a pending offer and gives the rider's reserved slot back.
  private async close(
    tx: Prisma.TransactionClient,
    offer: LockedOffer,
    status: 'EXPIRED' | 'REJECTED',
    event: 'OFFER_EXPIRED' | 'OFFER_REJECTED',
  ): Promise<void> {
    const closed = await tx.offer.updateMany({
      where: { id: offer.id, status: 'PENDING' },
      data: { status, respondedAt: new Date() },
    });
    if (closed.count !== 1) throw new Error(`offer ${offer.id} was not pending when it was closed`);

    // Never below zero (the CHECK constraint would refuse it), so skip rather than fail.
    await tx.rider.updateMany({ where: { id: offer.rider_id, reserved: { gt: 0 } }, data: { reserved: { decrement: 1 } } });
    await tx.orderEvent.create({
      data: { orderId: offer.order_id, type: event, actorId: event === 'OFFER_REJECTED' ? offer.rider_id : null, payload: { offer_id: offer.id, rider_id: offer.rider_id } },
    });
  }

  private notPending(offer: LockedOffer): AppException {
    // An offer the timeout has already closed is answered exactly like one that has only just run out.
    if (offer.status === 'EXPIRED') {
      return new AppException('OFFER_EXPIRED', 'This offer ran out before it was answered', { offer_id: offer.id });
    }
    return new AppException('OFFER_NOT_PENDING', `This offer is ${offer.status.toLowerCase()}, so it can no longer be answered`, {
      offer_id: offer.id,
      status: offer.status,
    });
  }

  private async orderJson(tx: Prisma.TransactionClient, orderId: string): Promise<OrderJson> {
    return toOrderJson(await tx.order.findUniqueOrThrow({ where: { id: orderId } }));
  }

  // The offer is already closed and committed, so a queue that is down must not undo that or fail
  // the rider's request. The recovery sweep queues READY orders that have no rider.
  private async requeue(orderId: string): Promise<void> {
    try {
      await this.queue.enqueueDispatch(orderId);
    } catch (error) {
      this.logger.warn(
        `Could not queue dispatch for order ${orderId}; the recovery sweep will pick it up: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
