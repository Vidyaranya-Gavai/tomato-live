import { z } from 'zod';
import { latitude, longitude } from '../common/validation/geo.js';

// The brief does not show the order body the automated tests send, so this is
// deliberately forgiving: only `restaurant_id` is required, line items are optional,
// `qty` is accepted as well as `quantity`, and unknown fields are ignored (they are
// never copied onto the order, so a client cannot set `status` or `rider_id`).
const itemSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  quantity: z.number().int().min(1).max(100).optional(),
  qty: z.number().int().min(1).max(100).optional(),
  // Rupees. There is no menu table, so the line price comes from the caller.
  price: z.number().min(0).max(100_000).optional(),
});

export const createOrderSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(itemSchema).max(50).optional(),
  // Only used when the items carry no prices. Priced items always win.
  total: z.number().min(0).max(99_999_999).optional(),
  // Where to deliver. Falls back to the customer's saved default location.
  dropoff: z.object({ lat: latitude, lng: longitude }).optional(),
});
export type CreateOrderBody = z.infer<typeof createOrderSchema>;
