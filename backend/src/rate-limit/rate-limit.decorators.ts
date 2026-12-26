import { SkipThrottle, Throttle, type ThrottlerGenerateKeyFunction } from '@nestjs/throttler';

// Requests per minute allowed on the routes people attack or abuse. Per caller (client IP
// for these public routes). They have their own counters, separate from the global budget.
export const LIMITS = {
  // Password guessing. 10 tries a minute is plenty for a person and hopeless for a script.
  login: 10,
  register: 30,
  // Creates up to 1000 accounts per call and needs no credentials.
  evalActors: 30,
  // A rider reports every 5 s (12 a minute). Generous, so a busy or compressed client is never
  // refused, but a runaway loop is. Its own counter: pings never spend the global budget.
  riderLocation: 120,
  // Riders poll for offers. 10 a second is far more than needed, and its own counter keeps
  // polling from using up the budget the accept and reject calls share with everything else.
  riderOffers: 600,
  // Opening a tracking stream. A person opens one per order they follow; a client that reconnects in a
  // loop is refused instead of eating the global budget.
  trackStream: 60,
  // Each question can cost several paid model calls. A person asks a handful; a script is cut off.
  supportAsk: 20,
} as const;

const WINDOW_MS = 60_000;

// One counter per route and caller. (The global budget instead shares one counter per
// caller across every route.)
const perRoute: ThrottlerGenerateKeyFunction = (context, tracker, name) =>
  `${context.getClass().name}.${context.getHandler().name}:${name}:${tracker}`;

// This route's own limit, in requests per minute per caller, replacing the global budget for it:
//   @RateLimit(LIMITS.login)
export const RateLimit = (requestsPerMinute: number) =>
  Throttle({ default: { limit: requestsPerMinute, ttl: WINDOW_MS, generateKey: perRoute } });

// No rate limit at all on this route or controller (health probes, the signed payment webhook).
export const SkipRateLimit = () => SkipThrottle();
