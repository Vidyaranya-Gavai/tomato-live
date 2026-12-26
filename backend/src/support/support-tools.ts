import type Anthropic from '@anthropic-ai/sdk';
import type { AuthUser } from '../auth/auth.types.js';
import { haversineMeters } from '../common/geo.js';
import type { OrderFacts, OrderFactsService } from './order-facts.service.js';

// The tools the support assistant may call. Every one reads real data through OrderFactsService and is
// scoped to the caller: an order the caller cannot see answers "not found", exactly like
// GET /api/orders/:id, so a question cannot reach someone else's order whatever it says.
//
// `strict: true` makes the model's arguments match the schema exactly.
const orderIdOnly = {
  type: 'object',
  properties: { order_id: { type: 'string', description: 'The order id (a UUID).' } },
  required: ['order_id'],
  additionalProperties: false,
} as const;

export const SUPPORT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'get_order_status',
    description:
      "The order's current status (PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED or CANCELLED), payment status, " +
      'total, restaurant, whether a rider is assigned, and when each step happened. Call this before saying anything ' +
      'about where an order is.',
    input_schema: orderIdOnly,
    strict: true,
  },
  {
    name: 'get_eta',
    description:
      'Estimated time until the order reaches the customer, in seconds and whole minutes, and which part of the ' +
      'journey the estimate is based on (phase). The only source for an arrival time.',
    input_schema: orderIdOnly,
    strict: true,
  },
  {
    name: 'get_rider_location',
    description:
      "Whether a rider is assigned, how long ago they last reported their position, whether that position is stale, " +
      'and their distance to the restaurant and to the customer.',
    input_schema: orderIdOnly,
    strict: true,
  },
  {
    name: 'classify_delay',
    description:
      'Whether the order is running late and why: a reason code (ON_TIME, PAYMENT_PENDING, RESTAURANT_SLOW_ACCEPT, ' +
      'KITCHEN_PREP_DELAY, NO_RIDER_AVAILABLE, RIDER_OFFER_TIMEOUTS, RIDER_FAR_FROM_PICKUP, RIDER_OFFLINE, ' +
      'SLOW_IN_TRANSIT, ORDER_CANCELLED) with the evidence behind it. Use it for any "why is it late" question.',
    input_schema: orderIdOnly,
    strict: true,
  },
  {
    name: 'get_order_timeline',
    description:
      "The order's event history, oldest first: status changes, payment, rider offers made, expired or declined, " +
      'rider assigned, and times no rider was available.',
    input_schema: orderIdOnly,
    strict: true,
  },
  {
    name: 'list_my_recent_orders',
    description: "The caller's five most recent orders, newest first, with status. Use it when no order id is given.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
];

export const TOOL_NAMES = SUPPORT_TOOLS.map((tool) => tool.name);

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

const km = (m: number) => Math.round(m / 100) / 10;

// Runs tools for one question on behalf of one caller. Facts are loaded once per order and reused, so every
// tool in one answer describes the same moment.
export class SupportToolbox {
  private readonly cache = new Map<string, OrderFacts | null>();
  // Orders the model actually looked at, in the order it looked.
  readonly ordersRead: string[] = [];
  readonly toolsUsed: string[] = [];

  constructor(
    private readonly user: AuthUser,
    private readonly facts: OrderFactsService,
    preloaded?: OrderFacts,
  ) {
    if (preloaded) this.cache.set(preloaded.id, preloaded);
  }

  // The facts a tool returned for this order, if any tool loaded them.
  seen(orderId: string): OrderFacts | null {
    return this.cache.get(orderId) ?? null;
  }

  async run(name: string, input: unknown): Promise<ToolOutcome> {
    if (!this.toolsUsed.includes(name)) this.toolsUsed.push(name);
    try {
      if (name === 'list_my_recent_orders') return ok(await this.recentOrders());

      const orderId = typeof input === 'object' && input !== null ? (input as { order_id?: unknown }).order_id : undefined;
      if (typeof orderId !== 'string' || orderId.trim() === '') return error('order_id is required');
      const facts = await this.load(orderId.trim());
      if (!facts) return error('Order not found for this customer');
      if (!this.ordersRead.includes(facts.id)) this.ordersRead.push(facts.id);

      switch (name) {
        case 'get_order_status':
          return ok(statusView(facts));
        case 'get_eta':
          return ok(etaView(facts));
        case 'get_rider_location':
          return ok(riderView(facts));
        case 'classify_delay':
          return ok({ order_id: facts.id, ...facts.delay });
        case 'get_order_timeline':
          return ok({ order_id: facts.id, events: facts.timeline });
        default:
          return error(`Unknown tool ${name}`);
      }
    } catch {
      // A database or Redis failure: the model is told it has no data, and must not fill the gap itself.
      return error('The order data could not be read right now');
    }
  }

  private async load(orderId: string): Promise<OrderFacts | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) return null;
    const key = orderId.toLowerCase();
    if (!this.cache.has(key)) this.cache.set(key, await this.facts.forUser(this.user, key));
    return this.cache.get(key) ?? null;
  }

  private async recentOrders() {
    const ids = await this.facts.recentIds(this.user, 5);
    const orders = await Promise.all(ids.map((id) => this.load(id)));
    return {
      orders: orders
        .filter((o): o is OrderFacts => o !== null)
        .map((o) => ({ order_id: o.id, status: o.status, restaurant: o.restaurant_name, created_at: o.created_at })),
    };
  }
}

function ok(value: unknown): ToolOutcome {
  return { content: JSON.stringify(value), isError: false };
}

function error(message: string): ToolOutcome {
  return { content: JSON.stringify({ error: message }), isError: true };
}

export function statusView(f: OrderFacts) {
  return {
    order_id: f.id,
    status: f.status,
    payment_status: f.payment_status,
    total: f.total,
    restaurant: f.restaurant_name,
    rider_assigned: f.rider_id !== null,
    cancel_reason: f.cancel_reason,
    created_at: f.created_at,
    paid_at: f.paid_at,
    accepted_at: f.accepted_at,
    ready_at: f.ready_at,
    rider_assigned_at: f.rider_assigned_at,
    picked_up_at: f.picked_up_at,
    delivered_at: f.delivered_at,
    cancelled_at: f.cancelled_at,
    now: f.tracking.updated_at,
  };
}

export function etaView(f: OrderFacts) {
  const seconds = f.tracking.eta_seconds;
  return {
    order_id: f.id,
    status: f.status,
    eta_seconds: seconds,
    eta_minutes: seconds === null ? null : Math.max(seconds === 0 ? 0 : 1, Math.round(seconds / 60)),
    eta_at: f.tracking.eta_at,
    phase: f.tracking.phase,
  };
}

export function riderView(f: OrderFacts) {
  const loc = f.tracking.rider_location;
  return {
    order_id: f.id,
    status: f.status,
    rider_assigned: f.rider_id !== null,
    position_known: loc !== null,
    last_update_seconds_ago: loc ? Math.max(0, Math.round((Date.parse(f.tracking.updated_at) - Date.parse(loc.updated_at)) / 1000)) : null,
    stale: loc ? loc.stale : null,
    distance_to_restaurant_km: loc ? km(haversineMeters(loc, f.tracking.pickup)) : null,
    distance_to_customer_km: loc ? km(haversineMeters(loc, f.tracking.dropoff)) : null,
  };
}
