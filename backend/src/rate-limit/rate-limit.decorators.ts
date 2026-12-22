import { SkipThrottle, Throttle, type ThrottlerGenerateKeyFunction } from '@nestjs/throttler';

// Requests per minute allowed on the routes people attack or abuse. Per caller (client IP
// for these public routes). They have their own counters, separate from the global budget.
export const LIMITS = {
  // Password guessing. 10 tries a minute is plenty for a person and hopeless for a script.
  login: 10,
  register: 30,
  // Creates up to 1000 accounts per call and needs no credentials.
  evalActors: 30,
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
