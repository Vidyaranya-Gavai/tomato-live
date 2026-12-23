import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service.js';
import {
  IDEMPOTENCY_KEY_TTL_HOURS,
  RECOVERY_BATCH_SIZE,
  STALE_OFFER_GRACE_SECONDS,
} from './dispatch.constants.js';
import { DispatchQueue } from './dispatch.queue.js';
import { OffersService } from './offers.service.js';

export interface RecoveryResult {
  expiredOffers: number;
  requeuedOrders: number;
  purgedKeys: number;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The safety net under the queue. Dispatch runs on jobs, and a job can be lost: Redis restarted
// without persistence, a queue write failed right after the database commit, or a worker died
// at the wrong moment. Nothing here is the normal path; it only finds what the normal path
// missed, and everything it finds it repairs through the same code the normal path uses:
//
//   - a pending offer well past its deadline         expired by OffersService.expire (the timeout job's code)
//   - a READY order, no rider, no live offer         dispatch queued again; a no-op while its job exists
//   - idempotency keys older than 24 hours           deleted
//
// Because every repair is idempotent and takes the usual locks, any number of instances can sweep
// at the same time, and a sweep can run while the normal path is working on the same order.
@Injectable()
export class RecoveryService {
  private readonly logger = new Logger(RecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly offers: OffersService,
    private readonly queue: DispatchQueue,
  ) {}

  // One pass. The three parts are independent: a failure in one is reported after the others ran.
  async sweep(): Promise<RecoveryResult> {
    const result: RecoveryResult = { expiredOffers: 0, requeuedOrders: 0, purgedKeys: 0 };
    const failures: unknown[] = [];
    const part = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        failures.push(error);
      }
    };

    await part(async () => void (result.expiredOffers = await this.expireStaleOffers()));
    await part(async () => void (result.requeuedOrders = await this.requeueUnattendedOrders()));
    await part(async () => void (result.purgedKeys = await this.purgeIdempotencyKeys()));

    if (failures.length > 0) throw new AggregateError(failures, 'part of the recovery sweep failed');
    return result;
  }

  // Pending offers whose deadline passed more than a few seconds ago: the timeout job did not run.
  private async expireStaleOffers(): Promise<number> {
    const stale = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id
      FROM offers
      WHERE status = 'PENDING'
        AND expires_at < clock_timestamp() - make_interval(secs => ${STALE_OFFER_GRACE_SECONDS}::double precision)
      ORDER BY expires_at
      LIMIT ${RECOVERY_BATCH_SIZE}`;

    let expired = 0;
    for (const { id } of stale) {
      try {
        if ((await this.offers.expire(id)).outcome === 'expired') expired += 1;
      } catch (error) {
        // One bad offer must not stop the rest; it is tried again next sweep.
        this.logger.warn(`Could not expire stale offer ${id}: ${errorText(error)}`);
      }
    }
    if (expired > 0) this.logger.warn(`Expired ${expired} offer(s) whose timeout job never ran`);
    return expired;
  }

  // READY orders that have no rider and no live offer are waiting for a dispatch job. If there is
  // none (waiting, running or scheduled to retry), it was lost, so queue one.
  private async requeueUnattendedOrders(): Promise<number> {
    let requeued = 0;
    let after = '00000000-0000-0000-0000-000000000000';

    for (;;) {
      const orders = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT o.id
        FROM orders o
        WHERE o.status = 'READY'
          AND o.rider_id IS NULL
          AND o.id > ${after}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status IN ('PENDING', 'ACCEPTED')
          )
        ORDER BY o.id
        LIMIT ${RECOVERY_BATCH_SIZE}`;

      for (const { id } of orders) {
        try {
          if (await this.queue.hasDispatchJob(id)) continue;
          await this.queue.enqueueDispatch(id);
          requeued += 1;
        } catch (error) {
          this.logger.warn(`Could not queue dispatch for order ${id}: ${errorText(error)}`);
        }
      }

      if (orders.length < RECOVERY_BATCH_SIZE) break;
      after = orders[orders.length - 1]!.id;
    }

    if (requeued > 0) this.logger.warn(`Queued dispatch again for ${requeued} READY order(s) that had no job`);
    return requeued;
  }

  private async purgeIdempotencyKeys(): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM idempotency_keys
      WHERE (customer_id, key) IN (
        SELECT customer_id, key
        FROM idempotency_keys
        WHERE created_at < clock_timestamp() - make_interval(hours => ${IDEMPOTENCY_KEY_TTL_HOURS}::int)
        LIMIT ${RECOVERY_BATCH_SIZE}
      )`;
  }
}
