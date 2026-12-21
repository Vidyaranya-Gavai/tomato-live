import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppException } from '../common/errors/app.exception.js';

// The payment provider signs every webhook it sends:
//
//   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
//
// We recompute the HMAC from the secret only we and the provider know. Anyone
// without the secret cannot produce a matching value, so a match proves the
// request came from the provider and the body was not altered on the way.
// Putting the timestamp inside the signed text stops an old captured request
// from being replayed: changing `t` would change the signature.

const TIMESTAMP = /^\d{1,12}$/;
const SHA256_HEX = /^[0-9a-fA-F]{64}$/;

export interface ParsedSignatureHeader {
  // Exactly as sent. It is part of the signed text, so it must not be reformatted.
  timestamp: string;
  // A provider may send several (key rotation); one valid match is enough.
  signatures: string[];
}

export function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader | null {
  if (!header) return null;

  const timestamps: string[] = [];
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === 't') timestamps.push(value);
    else if (key === 'v1' && SHA256_HEX.test(value)) signatures.push(value);
    // Other schemes (v0, ...) are ignored, as the format allows.
  }

  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || timestamp === undefined || !TIMESTAMP.test(timestamp) || signatures.length === 0) {
    return null;
  }
  return { timestamp, signatures };
}

// Hex HMAC-SHA256 over "<timestamp>.<raw body bytes>".
export function computeSignature(secret: string, timestamp: string | number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

// A complete, valid X-Signature header value. Used by tests and the demo script.
export function signWebhook(secret: string, rawBody: Buffer | string, timestamp: number): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, rawBody)}`;
}

export interface VerifyOptions {
  secret: string;
  header: string | undefined;
  // The request body exactly as received. Parsing and re-serialising it would
  // change whitespace and key order and break the signature.
  rawBody: Buffer;
  nowSeconds: number;
  toleranceSeconds: number;
}

// Throws unless the request is authentic and recent:
//   401 INVALID_SIGNATURE                  missing, malformed or wrong signature
//   401 WEBHOOK_TIMESTAMP_OUT_OF_RANGE     genuine, but too old (or too far ahead): a replay
// The signature is checked first, so an attacker who cannot sign learns nothing
// about our clock.
export function verifyWebhookSignature({ secret, header, rawBody, nowSeconds, toleranceSeconds }: VerifyOptions): void {
  const parsed = parseSignatureHeader(header);
  if (!parsed) throw new AppException('INVALID_SIGNATURE', 'Missing or malformed X-Signature header');

  const expected = Buffer.from(computeSignature(secret, parsed.timestamp, rawBody), 'hex');
  const matches = parsed.signatures.some((candidate) => {
    const actual = Buffer.from(candidate, 'hex');
    // timingSafeEqual compares in constant time, so response time cannot be used
    // to guess a signature one character at a time. (It needs equal lengths.)
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
  if (!matches) throw new AppException('INVALID_SIGNATURE', 'Invalid webhook signature');

  const age = nowSeconds - Number(parsed.timestamp);
  if (Math.abs(age) > toleranceSeconds) {
    throw new AppException('WEBHOOK_TIMESTAMP_OUT_OF_RANGE', 'Webhook timestamp is outside the allowed window', {
      tolerance_seconds: toleranceSeconds,
    });
  }
}
