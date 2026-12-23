export const DISPATCH_QUEUE = 'dispatch';
export const OFFER_TIMEOUT_QUEUE = 'offer-timeout';

export const DISPATCH_JOB = 'dispatch-order';
export const OFFER_TIMEOUT_JOB = 'expire-offer';

// How far from the restaurant dispatch looks, nearest ring first. The first ring that holds an
// eligible rider decides who is offered the order, so a wider search only happens when it must.
export const SEARCH_RADII_M = [3_000, 5_000, 8_000] as const;

// Riders read from the location store per ring. Wider than the number we ever need, because
// riders who are full or have already been offered this order are filtered out afterwards.
export const CANDIDATES_PER_RING = 100;

// Job ids make a second request for the same thing a no-op while the first is still queued:
// however many places ask for dispatch of an order, at most one job per order exists at a time.
// (A hyphen, not a colon: BullMQ rejects colons in custom ids.)
export const dispatchJobId = (orderId: string) => `dispatch-${orderId}`;
export const offerTimeoutJobId = (offerId: string) => `offer-timeout-${offerId}`;

export interface DispatchJobData {
  orderId: string;
  // Set once "no rider available" has been recorded for this wait, so a long wait is one
  // timeline entry rather than one per retry.
  waitingRecorded?: boolean;
}

export interface OfferTimeoutJobData {
  offerId: string;
}

// The slack added to the offer's deadline before the timeout job runs, so the job does not wake
// up a few milliseconds early and find the offer not yet expired.
export const OFFER_TIMEOUT_SLACK_MS = 250;

// How long past its deadline a pending offer may sit before the recovery sweep expires it. The
// timeout job normally does it within a fraction of a second; this is the margin it is given first.
export const STALE_OFFER_GRACE_SECONDS = 5;

// How long an Idempotency-Key is remembered. A retry after this creates a new order.
export const IDEMPOTENCY_KEY_TTL_HOURS = 24;

// Rows handled per query in one sweep, so a backlog is worked through in slices.
export const RECOVERY_BATCH_SIZE = 500;

// Transaction limits, same as the order lifecycle: wait for a pooled connection, then for the work.
export const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };
