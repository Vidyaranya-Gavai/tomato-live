import { canonicalJson, hashRequest, parseIdempotencyKey } from './idempotency.js';

describe('parseIdempotencyKey', () => {
  it('accepts a UUID and other printable keys, trimming the edges', () => {
    expect(parseIdempotencyKey('3f2b8c1e-7a44-4a06-9d0e-5b9f3c1d2a10')).toBe('3f2b8c1e-7a44-4a06-9d0e-5b9f3c1d2a10');
    expect(parseIdempotencyKey('  order-2026/12/22#1  ')).toBe('order-2026/12/22#1');
    expect(parseIdempotencyKey('x'.repeat(255))).toHaveLength(255);
  });

  it.each([undefined, '', '   '])('requires the header (%j)', (raw) => {
    expect(() => parseIdempotencyKey(raw)).toThrow(/header is required/);
  });

  it.each([
    ['too long', 'x'.repeat(256)],
    ['inner spaces', 'two words'],
    ['a newline', 'line1\nline2'],
    ['non-ASCII text', 'ключ'],
  ])('rejects a key with %s', (_label, raw) => {
    expect(() => parseIdempotencyKey(raw)).toThrow(/Request validation failed/);
  });

  it('uses the IDEMPOTENCY_KEY_REQUIRED code when missing and VALIDATION_FAILED when malformed', () => {
    const code = (raw: string | undefined) => {
      try {
        parseIdempotencyKey(raw);
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(code(undefined)).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(code('a b')).toBe('VALIDATION_FAILED');
  });
});

describe('canonicalJson / hashRequest', () => {
  it('ignores object key order, at any depth', () => {
    const a = { b: 2, a: { y: [1, 2], x: 1 } };
    const b = { a: { x: 1, y: [1, 2] }, b: 2 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(hashRequest(a)).toBe(hashRequest(b));
  });

  it('keeps array order, because reordered items are a different request', () => {
    expect(hashRequest({ items: ['a', 'b'] })).not.toBe(hashRequest({ items: ['b', 'a'] }));
  });

  it('tells different values apart, including types', () => {
    expect(hashRequest({ qty: 1 })).not.toBe(hashRequest({ qty: 2 }));
    expect(hashRequest({ qty: 1 })).not.toBe(hashRequest({ qty: '1' }));
    expect(hashRequest({ a: null })).not.toBe(hashRequest({}));
  });

  it('treats an undefined field as absent', () => {
    expect(hashRequest({ a: 1, b: undefined })).toBe(hashRequest({ a: 1 }));
  });

  it('cannot be fooled by crafted strings that mimic structure', () => {
    expect(hashRequest({ a: '","b":"1' })).not.toBe(hashRequest({ a: '', b: '1' }));
  });

  it('produces a 64-character hex SHA-256', () => {
    expect(hashRequest({ any: 'thing' })).toMatch(/^[0-9a-f]{64}$/);
  });
});
