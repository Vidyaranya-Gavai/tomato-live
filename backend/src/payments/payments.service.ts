import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AppException } from '../common/errors/app.exception.js';
import { PrismaService } from '../db/prisma.service.js';
import { paiseToDecimal } from '../orders/pricing.js';
import { TrackingPublisher } from '../tracking/tracking.publisher.js';
import { paymentSucceededSchema, type WebhookEvent } from './payments.schemas.js';

// What we did with an event. Stored on the payment_events row and returned to the provider.
export type Outcome =
  | 'PROCESSED' // the order is now PAID
  | 'ALREADY_PAID' // a different event already paid this order
  | 'ORDER_NOT_FOUND'
  | 'AMOUNT_MISMATCH' // the amount is not what the order costs: not marked paid
  | 'IGNORED'; // an event type we do not act on

export interface WebhookResult {
  status: 'processed' | 'ignored' | 'duplicate';
  // Why an event was ignored.
  reason?: Exclude<Outcome, 'PROCESSED' | 'IGNORED'> | 'UNSUPPORTED_EVENT_TYPE';
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };
const uuid = z.uuid();

// Money is compared in whole paise so 620 and "620.00" and 619.9999999 are judged
// exactly, without float surprises. Anything finer than a paisa does not match.
function toPaise(amount: number | string): number | null {
  const rupees = typeof amount === 'string' ? Number(amount) : amount;
  const paise = Math.round(rupees * 100);
  return Math.abs(rupees * 100 - paise) < 1e-6 ? paise : null;
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tracking: TrackingPublisher,
  ) {}

  // Applies one signed webhook event. Called only after the signature has been verified.
  //
  // Idempotent by the provider's event id, claimed with INSERT ... ON CONFLICT DO
  // NOTHING inside the same transaction that applies the event (the same technique as
  // order creation). The provider retries until it sees a 2xx, and may deliver twice:
  //  - the same event id again, even at the same instant, is answered "duplicate" and
  //    changes nothing;
  //  - if applying an event fails, everything rolls back including the claim, so the
  //    provider's retry is processed normally.
  // Events about a payment we cannot or should not apply (unknown order, wrong amount,
  // already paid, unsupported type) are recorded and answered 200 "ignored": the event
  // was received, and a retry would not change the answer.
  async handleEvent(event: WebhookEvent): Promise<WebhookResult> {
    const succeeded = event.type === 'payment.succeeded' ? this.parseSucceeded(event) : null;

    const result: WebhookResult = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.paymentEvent.createMany({
        data: [
          {
            id: event.id,
            type: event.type,
            orderId: succeeded?.order_id ?? '',
            amount: succeeded ? paiseToDecimal(toPaise(succeeded.amount) ?? 0) : '0.00',
            outcome: 'IGNORED',
          },
        ],
        skipDuplicates: true,
      });
      if (claim.count === 0) return { status: 'duplicate' };

      if (!succeeded) {
        return { status: 'ignored', reason: 'UNSUPPORTED_EVENT_TYPE' };
      }

      const outcome = await this.applyPayment(tx, event.id, succeeded);
      await tx.paymentEvent.update({ where: { id: event.id }, data: { outcome } });

      if (outcome === 'PROCESSED') return { status: 'processed' };
      return { status: 'ignored', reason: outcome as WebhookResult['reason'] };
    }, TX_OPTIONS);

    // A customer watching the order sees "paid" at once. Only for a payment that was applied just now.
    if (result.status === 'processed' && succeeded) await this.tracking.orderChanged(succeeded.order_id);
    return result;
  }

  private async applyPayment(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    eventId: string,
    payment: z.infer<typeof paymentSucceededSchema>,
  ): Promise<Outcome> {
    // An id that is not a UUID cannot be an order, and must not reach PostgreSQL.
    if (!uuid.safeParse(payment.order_id).success) return 'ORDER_NOT_FOUND';
    const order = await tx.order.findUnique({ where: { id: payment.order_id } });
    if (!order) return 'ORDER_NOT_FOUND';

    // The amount is checked against OUR total, never trusted on its own.
    const paid = toPaise(payment.amount);
    const owed = Math.round(Number(order.total) * 100);
    if (paid === null || paid !== owed) return 'AMOUNT_MISMATCH';

    // Compare-and-set: of two payments racing for one order, only one flips it.
    const marked = await tx.order.updateMany({
      where: { id: order.id, paymentStatus: 'PENDING' },
      data: { paymentStatus: 'PAID' },
    });
    if (marked.count === 0) return 'ALREADY_PAID';

    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'PAYMENT_RECEIVED',
        payload: { payment_event_id: eventId, amount: paiseToDecimal(paid), order_status: order.status },
      },
    });
    return 'PROCESSED';
  }

  // A signed event that is not well-formed is the provider's bug: 400, and nothing
  // is recorded, so a corrected resend is not mistaken for a duplicate.
  private parseSucceeded(event: WebhookEvent) {
    const parsed = paymentSucceededSchema.safeParse(event.data);
    if (!parsed.success) {
      throw new AppException('VALIDATION_FAILED', 'Request validation failed', {
        errors: parsed.error.issues.map((issue) => ({
          field: ['data', ...issue.path].join('.'),
          message: issue.message,
        })),
      });
    }
    return parsed.data;
  }
}
