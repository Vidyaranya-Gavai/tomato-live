import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

const N = 16_384; // CPU/memory cost: 2^14, about 16 MB and tens of milliseconds
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

// Stored as  scrypt$N$r$p$<salt base64>$<hash base64>  so the cost can be raised
// later while old hashes still verify. scrypt runs on libuv's thread pool, so
// hashing never blocks the event loop (bcryptjs, being pure JS, would).
@Injectable()
export class PasswordService {
  // A real hash of a throwaway value. Checking against it when the email is
  // unknown makes "no such user" cost the same as "wrong password".
  private dummyHash?: Promise<string>;

  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_LENGTH);
    const derived = await scryptAsync(password, salt, KEY_LENGTH, { N, r: R, p: P });
    return ['scrypt', N, R, P, salt.toString('base64'), derived.toString('base64')].join('$');
  }

  // Always does the full work, whether or not a stored hash exists.
  async verify(password: string, storedHash: string | undefined): Promise<boolean> {
    const stored = storedHash ?? (await this.getDummyHash());
    const parsed = this.parse(stored);
    if (!parsed) {
      // Unusable stored value (e.g. an account with no password). Never matches.
      return false;
    }
    const derived = await scryptAsync(password, parsed.salt, parsed.hash.length, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
    });
    const matches = timingSafeEqual(derived, parsed.hash);
    return matches && storedHash !== undefined;
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= this.hash(randomBytes(16).toString('hex'));
    return this.dummyHash;
  }

  private parse(stored: string) {
    const [scheme, n, r, p, salt, hash] = stored.split('$');
    if (scheme !== 'scrypt' || !n || !r || !p || !salt || !hash) return null;
    const params = { n: Number(n), r: Number(r), p: Number(p) };
    if (![params.n, params.r, params.p].every(Number.isInteger)) return null;
    // A tampered row must not be able to request an absurd amount of memory.
    if (params.n > 2 ** 20 || params.r > 16 || params.p > 4) return null;
    return { ...params, salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') };
  }
}
