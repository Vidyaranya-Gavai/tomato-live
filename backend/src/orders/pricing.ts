import { AppException } from '../common/errors/app.exception.js';
import type { CreateOrderBody } from './orders.schemas.js';

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface PricedOrder {
  items: OrderItem[];
  // The order total in paise (1/100 rupee), so sums never carry float error.
  totalPaise: number;
}

// Decimal(10,2) holds up to 99,999,999.99.
const MAX_TOTAL_PAISE = 9_999_999_999;

const toPaise = (rupees: number) => Math.round(rupees * 100);

// The total is computed here from the line items, never read from the client when
// the items are priced. Without priced items, an explicit `total` is used so an
// order can still be placed; with neither, the total is 0.
export function priceOrder(body: Pick<CreateOrderBody, 'items' | 'total'>): PricedOrder {
  const items: OrderItem[] = (body.items ?? []).map((item) => ({
    name: item.name ?? 'Item',
    quantity: item.quantity ?? item.qty ?? 1,
    price: item.price ?? 0,
  }));

  const fromItems = items.reduce((sum, item) => sum + toPaise(item.price) * item.quantity, 0);
  const totalPaise = fromItems > 0 ? fromItems : toPaise(body.total ?? 0);

  if (totalPaise > MAX_TOTAL_PAISE) {
    throw new AppException('VALIDATION_FAILED', 'Request validation failed', {
      errors: [{ field: 'total', message: 'Order total is too large' }],
    });
  }
  return { items, totalPaise };
}

// "5997" -> "59.97", the exact decimal string PostgreSQL's numeric(10,2) takes.
export const paiseToDecimal = (paise: number) => (paise / 100).toFixed(2);
