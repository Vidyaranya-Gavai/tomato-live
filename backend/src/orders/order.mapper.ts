import type { Order } from '../generated/prisma/client.js';
import type { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';
import type { OrderItem } from './pricing.js';

// What the API returns for an order. Always includes id, status and total.
export interface OrderJson {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  restaurant_id: string;
  customer_id: string;
  rider_id: string | null;
  items: OrderItem[];
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  eta_seconds: number | null;
  cancel_reason: string | null;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export function toOrderJson(order: Order): OrderJson {
  return {
    id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    // numeric(10,2) -> number. Safe: two decimals and well under 2^53.
    total: Number(order.total),
    restaurant_id: order.restaurantId,
    customer_id: order.customerId,
    rider_id: order.riderId,
    items: order.items as unknown as OrderItem[],
    pickup: { lat: order.pickupLat, lng: order.pickupLng },
    dropoff: { lat: order.dropoffLat, lng: order.dropoffLng },
    eta_seconds: order.etaSeconds,
    cancel_reason: order.cancelReason,
    created_at: order.createdAt.toISOString(),
    accepted_at: iso(order.acceptedAt),
    ready_at: iso(order.readyAt),
    picked_up_at: iso(order.pickedUpAt),
    delivered_at: iso(order.deliveredAt),
    cancelled_at: iso(order.cancelledAt),
  };
}
