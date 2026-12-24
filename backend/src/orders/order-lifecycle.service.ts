import { Injectable, Logger } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app.exception.js';
import { PrismaService } from '../db/prisma.service.js';
import { DispatchQueue } from '../dispatch/dispatch.queue.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { OrderStatus } from '../generated/prisma/enums.js';
import { estimateEta } from '../tracking/eta.js';
import { TrackingPublisher } from '../tracking/tracking.publisher.js';
import { allowedNext, capacitiesOf, findRule } from './order-state-machine.js';
import { type OrderJson, toOrderJson } from './order.mapper.js';
import type { ChangeStatusBody } from './orders.schemas.js';

const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

// The column that records when an order entered each state.
const TIMESTAMP_FIELD = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const;

const orderNotFound = () => new AppException('NOT_FOUND', 'Order not found');

const withOwner = { restaurant: { select: { ownerUserId: true, avgPrepMin: true } } } as const;

@Injectable()
export class OrderLifecycleService {
  private readonly logger = new Logger(OrderLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatchQueue: DispatchQueue,
    private readonly tracking: TrackingPublisher,
  ) {}

  // An order is visible to its customer, its restaurant's owner, its assigned rider
  // and admins. For anyone else it does not exist, so a stranger cannot even
  // confirm that an id is real.
  async getOrder(user: AuthUser, orderId: string): Promise<OrderJson> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, include: withOwner });
    if (!order || capacitiesOf(user, this.parties(order)).size === 0) throw orderNotFound();
    return toOrderJson(order);
  }

  // Moves an order to `body.status` if the state machine allows it and the caller
  // may do it. The checks run in this order, and each answers differently:
  //   1. caller cannot see the order        -> 404
  //   2. no such move from the current state -> 409 INVALID_TRANSITION
  //   3. caller may not make this move       -> 403 FORBIDDEN
  //   4. the order is not ready for it       -> 409 PAYMENT_REQUIRED / RIDER_NOT_ASSIGNED
  //
  // Concurrency: the update is a compare-and-set, "UPDATE ... WHERE id = ? AND
  // status = <the status we just read>". Of two simultaneous requests only one
  // matches a row; the other updates nothing and is answered 409. No locks held
  // between the read and the write are needed.
  //
  // Lock order (also followed by dispatch): order row, then offers, then riders.
  // Taking them in one order everywhere is what prevents deadlocks.
  async changeStatus(user: AuthUser, orderId: string, body: ChangeStatusBody): Promise<OrderJson> {
    const to = body.status;

    const updated = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: orderId }, include: withOwner });
      const capacities = order ? capacitiesOf(user, this.parties(order)) : undefined;
      if (!order || !capacities || capacities.size === 0) throw orderNotFound();

      const from = order.status;
      const rule = findRule(from, to);
      if (!rule) throw this.invalidTransition(from, to);

      const actingAs = rule.by.filter((capacity) => capacities.has(capacity));
      if (actingAs.length === 0) {
        throw new AppException('FORBIDDEN', 'You are not allowed to make this change to the order', {
          from,
          to,
          allowed_actors: rule.by,
        });
      }

      const needsPayment = rule.requires?.includes('payment') ?? false;
      const needsRider = rule.requires?.includes('rider') ?? false;
      if (needsPayment && order.paymentStatus !== 'PAID') {
        throw new AppException('PAYMENT_REQUIRED', 'The order has not been paid for yet', { order_id: order.id });
      }
      if (needsRider && !order.riderId) {
        throw new AppException('RIDER_NOT_ASSIGNED', 'No rider has been assigned to this order yet', {
          order_id: order.id,
        });
      }

      const now = new Date();
      const data: Prisma.OrderUpdateManyMutationInput = { status: to };
      data[TIMESTAMP_FIELD[to as keyof typeof TIMESTAMP_FIELD]] = now;
      if (to === 'CANCELLED' && body.reason) data.cancelReason = body.reason;
      // The arrival time promised when the restaurant takes the order. It stays on the order as it was then,
      // so "is this late?" can later be answered by comparing it with what happened. (The live estimate that
      // keeps moving is on the tracking stream.)
      if (to === 'ACCEPTED') {
        data.etaSeconds = estimateEta({
          status: 'ACCEPTED',
          nowMs: now.getTime(),
          pickup: { lat: order.pickupLat, lng: order.pickupLng },
          dropoff: { lat: order.dropoffLat, lng: order.dropoffLng },
          prepSeconds: order.restaurant.avgPrepMin * 60,
          acceptedAtMs: now.getTime(),
          pickedUpAtMs: null,
          riderAssigned: false,
          rider: null,
        }).seconds;
      }

      // The compare-and-set. The extra conditions re-check what we relied on above.
      const moved = await tx.order.updateMany({
        where: {
          id: orderId,
          status: from,
          ...(needsPayment && { paymentStatus: 'PAID' as const }),
          ...(needsRider && { riderId: order.riderId }),
        },
        data,
      });
      if (moved.count === 0) {
        // Someone else changed the order between our read and our write.
        const current = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
        throw this.invalidTransition(current?.status ?? from, to);
      }

      try {
        await tx.orderEvent.create({
          data: {
            orderId,
            type: 'STATUS_CHANGED',
            fromStatus: from,
            toStatus: to,
            actorId: user.id,
            payload: { acted_as: actingAs, ...(body.reason && { reason: body.reason }) },
          },
        });
      } catch (error) {
        // A valid token for an account that has since been deleted (possible for an admin,
        // who is not tied to the order by a foreign key). Throwing rolls the whole move back.
        if ((error as { code?: string }).code === 'P2003') {
          throw new AppException('UNAUTHENTICATED', 'Account no longer exists');
        }
        throw error;
      }

      if (to === 'DELIVERED' && order.riderId) await this.freeRiderCapacity(tx, order.riderId, 'activeLoad');
      if (to === 'CANCELLED') await this.releaseRiderHold(tx, orderId);

      const updated = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      return toOrderJson(updated);
    }, TX_OPTIONS);

    // Customers following the order see the change at once. Like dispatch below, this runs only after the commit.
    await this.tracking.orderChanged(orderId);

    // A READY order needs a rider. This runs after the transaction has committed, so the worker
    // that picks the job up is certain to see the order as READY. The request only queues the
    // work and returns; it never waits for a rider to be found.
    if (to === 'READY') await this.requestDispatch(orderId);
    return updated;
  }

  // The order is already READY and committed, so a queue that is down must not fail the request
  // or undo anything. The recovery sweep finds READY orders that have no rider and queues them.
  private async requestDispatch(orderId: string): Promise<void> {
    try {
      await this.dispatchQueue.enqueueDispatch(orderId);
    } catch (error) {
      this.logger.warn(
        `Could not queue dispatch for order ${orderId}; the recovery sweep will pick it up: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  // A cancelled order must not keep a rider's capacity tied up. Any live offer is
  // cancelled, and the capacity it held is given back: a pending offer holds a
  // reserved slot, an accepted one holds a place in the rider's load.
  private async releaseRiderHold(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
    // One statement: lock the live offers (waiting for a rider's in-flight accept
    // to finish, then seeing its result), cancel them, and report what each was.
    const released = await tx.$queryRaw<{ rider_id: string; previous_status: 'PENDING' | 'ACCEPTED' }[]>`
      WITH live AS (
        SELECT id, rider_id, status
        FROM offers
        WHERE order_id = ${orderId}::uuid AND status IN ('PENDING', 'ACCEPTED')
        FOR UPDATE
      )
      UPDATE offers o
      SET status = 'CANCELLED', responded_at = now()
      FROM live
      WHERE o.id = live.id
      RETURNING live.rider_id AS rider_id, live.status::text AS previous_status`;

    for (const offer of released) {
      await this.freeRiderCapacity(tx, offer.rider_id, offer.previous_status === 'PENDING' ? 'reserved' : 'activeLoad');
    }
  }

  // Never goes below zero: the CHECK constraint would reject it, so skip instead.
  private async freeRiderCapacity(
    tx: Prisma.TransactionClient,
    riderId: string,
    counter: 'activeLoad' | 'reserved',
  ): Promise<void> {
    await tx.rider.updateMany({
      where: { id: riderId, [counter]: { gt: 0 } },
      data: { [counter]: { decrement: 1 } },
    });
  }

  private invalidTransition(from: OrderStatus, to: OrderStatus): AppException {
    return new AppException('INVALID_TRANSITION', `Cannot move order from ${from} to ${to}`, {
      from,
      to,
      allowed: allowedNext(from),
    });
  }

  private parties(order: { customerId: string; riderId: string | null; restaurant: { ownerUserId: string } }) {
    return {
      customerId: order.customerId,
      riderId: order.riderId,
      restaurantOwnerId: order.restaurant.ownerUserId,
    };
  }
}
