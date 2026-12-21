import { createHmac } from 'node:crypto';
import {
  computeSignature,
  parseSignatureHeader,
  signWebhook,
  verifyWebhookSignature,
} from './webhook-signature.js';

const SECRET = 'whsec_aiopen_r2_test';
const NOW = 1_766_361_600;
const BODY = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"o1","amount":620}}';

const verify = (overrides: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}) =>
  verifyWebhookSignature({
    secret: SECRET,
    header: signWebhook(SECRET, BODY, NOW),
    rawBody: Buffer.from(BODY),
    nowSeconds: NOW,
    toleranceSeconds: 300,
    ...overrides,
  });

const codeOf = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe('computeSignature', () => {
  it('is HMAC-SHA256 over "<t>.<body>", as the brief specifies', () => {
    // Computed here with node's crypto directly, independent of the module under test.
    const expected = createHmac('sha256', SECRET).update(`${NOW}.${BODY}`).digest('hex');
    expect(computeSignature(SECRET, NOW, BODY)).toBe(expected);
    expect(computeSignature(SECRET, NOW, BODY)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same result for a string body and the same bytes as a Buffer', () => {
    expect(computeSignature(SECRET, NOW, Buffer.from(BODY))).toBe(computeSignature(SECRET, NOW, BODY));
  });

  it('changes when the secret, the timestamp or a single byte of the body changes', () => {
    const base = computeSignature(SECRET, NOW, BODY);
    expect(computeSignature('another-secret', NOW, BODY)).not.toBe(base);
    expect(computeSignature(SECRET, NOW + 1, BODY)).not.toBe(base);
    expect(computeSignature(SECRET, NOW, BODY.replace('620', '621'))).not.toBe(base);
  });

  it('depends on the exact bytes, not on what the JSON means', () => {
    const reformatted = JSON.stringify(JSON.parse(BODY), null, 2);
    expect(computeSignature(SECRET, NOW, reformatted)).not.toBe(computeSignature(SECRET, NOW, BODY));
  });
});

describe('parseSignatureHeader', () => {
  const sig = 'a'.repeat(64);

  it('reads the timestamp and the signature', () => {
    expect(parseSignatureHeader(`t=${NOW},v1=${sig}`)).toEqual({ timestamp: String(NOW), signatures: [sig] });
  });

  it('tolerates spaces and any order', () => {
    expect(parseSignatureHeader(` v1=${sig} , t=${NOW} `)).toEqual({ timestamp: String(NOW), signatures: [sig] });
  });

  it('collects several v1 values and ignores other schemes', () => {
    const other = 'b'.repeat(64);
    expect(parseSignatureHeader(`t=${NOW},v0=${other},v1=${sig},v1=${other}`)?.signatures).toEqual([sig, other]);
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['no timestamp', `v1=${'a'.repeat(64)}`],
    ['no signature', `t=${NOW}`],
    ['a non-numeric timestamp', `t=yesterday,v1=${'a'.repeat(64)}`],
    ['a negative timestamp', `t=-5,v1=${'a'.repeat(64)}`],
    ['a fractional timestamp', `t=1.5,v1=${'a'.repeat(64)}`],
    ['two timestamps', `t=${NOW},t=${NOW + 1},v1=${'a'.repeat(64)}`],
    ['a signature that is too short', `t=${NOW},v1=abc`],
    ['a signature that is not hex', `t=${NOW},v1=${'z'.repeat(64)}`],
    ['random text', 'hello world'],
  ])('rejects %s', (_label, header) => {
    expect(parseSignatureHeader(header)).toBeNull();
  });
});

describe('verifyWebhookSignature', () => {
  it('accepts a correctly signed, recent request', () => {
    expect(() => verify()).not.toThrow();
  });

  it('accepts a signature in upper-case hex', () => {
    const header = `t=${NOW},v1=${computeSignature(SECRET, NOW, BODY).toUpperCase()}`;
    expect(() => verify({ header })).not.toThrow();
  });

  it('accepts when any one of several signatures matches', () => {
    const good = computeSignature(SECRET, NOW, BODY);
    expect(() => verify({ header: `t=${NOW},v1=${'0'.repeat(64)},v1=${good}` })).not.toThrow();
  });

  describe('forged requests (401 INVALID_SIGNATURE)', () => {
    it('rejects a signature made with the wrong secret', () => {
      expect(codeOf(() => verify({ header: signWebhook('guessed-secret', BODY, NOW) }))).toBe('INVALID_SIGNATURE');
    });

    it('rejects a body changed after signing, even by one character', () => {
      const tampered = Buffer.from(BODY.replace('620', '621'));
      expect(codeOf(() => verify({ rawBody: tampered }))).toBe('INVALID_SIGNATURE');
    });

    it('rejects a body that means the same but is not the same bytes', () => {
      const spaced = Buffer.from(JSON.stringify(JSON.parse(BODY), null, 1));
      expect(codeOf(() => verify({ rawBody: spaced }))).toBe('INVALID_SIGNATURE');
    });

    it('rejects a signature copied onto a different timestamp', () => {
      const header = `t=${NOW + 10},v1=${computeSignature(SECRET, NOW, BODY)}`;
      expect(codeOf(() => verify({ header }))).toBe('INVALID_SIGNATURE');
    });

    it('rejects a missing or malformed header', () => {
      expect(codeOf(() => verify({ header: undefined }))).toBe('INVALID_SIGNATURE');
      expect(codeOf(() => verify({ header: 'garbage' }))).toBe('INVALID_SIGNATURE');
      expect(codeOf(() => verify({ header: `t=${NOW},v1=short` }))).toBe('INVALID_SIGNATURE');
    });

    it('rejects an all-zero signature', () => {
      expect(codeOf(() => verify({ header: `t=${NOW},v1=${'0'.repeat(64)}` }))).toBe('INVALID_SIGNATURE');
    });
  });

  describe('replayed requests (401 WEBHOOK_TIMESTAMP_OUT_OF_RANGE)', () => {
    const at = (seconds: number) => signWebhook(SECRET, BODY, seconds);

    it('rejects a genuine request that is too old', () => {
      expect(codeOf(() => verify({ header: at(NOW - 301) }))).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
      expect(codeOf(() => verify({ header: at(NOW - 86_400) }))).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
    });

    it('rejects one stamped too far in the future', () => {
      expect(codeOf(() => verify({ header: at(NOW + 301) }))).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
    });

    it('accepts right up to the edge of the window', () => {
      expect(() => verify({ header: at(NOW - 300) })).not.toThrow();
      expect(() => verify({ header: at(NOW + 300) })).not.toThrow();
    });

    it('honours a different tolerance', () => {
      expect(codeOf(() => verify({ header: at(NOW - 61), toleranceSeconds: 60 }))).toBe('WEBHOOK_TIMESTAMP_OUT_OF_RANGE');
      expect(() => verify({ header: at(NOW - 60), toleranceSeconds: 60 })).not.toThrow();
    });

    it('reports a bad signature first, so a forger learns nothing about the clock', () => {
      const header = `t=${NOW - 10_000},v1=${'0'.repeat(64)}`;
      expect(codeOf(() => verify({ header }))).toBe('INVALID_SIGNATURE');
    });
  });
});
