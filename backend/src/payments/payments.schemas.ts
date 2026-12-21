import { z } from 'zod';

// The envelope every event shares. Only what we need is required; `data` is
// checked per event type, because other types have other shapes.
export const webhookEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

// What a payment.succeeded event must carry. The amount is in rupees, the same
// unit as an order's `total`. A number or a numeric string such as "620.00" both work.
export const paymentSucceededSchema = z.object({
  order_id: z.string().min(1).max(100),
  amount: z.union([z.number().finite().nonnegative(), z.string().regex(/^\d{1,10}(\.\d{1,2})?$/)]),
});
export type PaymentSucceeded = z.infer<typeof paymentSucceededSchema>;
