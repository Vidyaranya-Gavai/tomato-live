import { createHash } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../common/errors/app.exception.js';

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const REPLAY_HEADER = 'Idempotent-Replayed';

// Printable ASCII with no spaces, at most 255 characters (a UUID is the usual choice).
const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

export function parseIdempotencyKey(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw new AppException('IDEMPOTENCY_KEY_REQUIRED', `The ${IDEMPOTENCY_HEADER} header is required`);
  }
  const key = raw.trim();
  if (!KEY_PATTERN.test(key)) {
    throw new AppException('VALIDATION_FAILED', 'Request validation failed', {
      errors: [
        { field: IDEMPOTENCY_HEADER, message: 'Must be 1 to 255 printable characters with no spaces' },
      ],
    });
  }
  return key;
}

// `@IdempotencyKey() key: string`: the validated header, or the error before the handler runs.
export const IdempotencyKey = createParamDecorator((_data: unknown, ctx: ExecutionContext): string =>
  parseIdempotencyKey(ctx.switchToHttp().getRequest<Request>().header(IDEMPOTENCY_HEADER)),
);

// JSON with object keys sorted, so {"a":1,"b":2} and {"b":2,"a":1} are the same
// request. Array order is kept: reordering items is a different order.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashRequest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
