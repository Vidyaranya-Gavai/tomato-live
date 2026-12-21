// Every error the API can return carries one of these codes. Clients branch on
// `code`, never on `message`. The status is the default HTTP status for the code.
export const ERROR_STATUS = {
  // 400
  VALIDATION_FAILED: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  BAD_REQUEST: 400,
  // 401
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  INVALID_SIGNATURE: 401,
  WEBHOOK_TIMESTAMP_OUT_OF_RANGE: 401,
  // 403
  FORBIDDEN: 403,
  // 404
  NOT_FOUND: 404,
  // 409
  INVALID_TRANSITION: 409,
  PAYMENT_REQUIRED: 409,
  RIDER_NOT_ASSIGNED: 409,
  OFFER_EXPIRED: 409,
  OFFER_NOT_PENDING: 409,
  RIDER_AT_CAPACITY: 409,
  ORDER_ALREADY_ASSIGNED: 409,
  CONFLICT: 409,
  EMAIL_ALREADY_REGISTERED: 409,
  // 413
  PAYLOAD_TOO_LARGE: 413,
  // 422
  IDEMPOTENCY_KEY_REUSED: 422,
  // 429
  RATE_LIMITED: 429,
  // 500
  INTERNAL_ERROR: 500,
  // 503
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

// The one error shape every endpoint returns.
export interface ErrorResponse {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    request_id: string;
  };
}
