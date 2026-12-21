import { PasswordService } from './password.service.js';

describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await passwords.hash('correct horse battery');
    await expect(passwords.verify('correct horse battery', hash)).resolves.toBe(true);
    await expect(passwords.verify('correct horse battery!', hash)).resolves.toBe(false);
    await expect(passwords.verify('', hash)).resolves.toBe(false);
  });

  it('never stores the password and salts every hash differently', async () => {
    const a = await passwords.hash('same-password');
    const b = await passwords.hash('same-password');
    expect(a).not.toContain('same-password');
    expect(a).not.toBe(b);
    await expect(passwords.verify('same-password', a)).resolves.toBe(true);
    await expect(passwords.verify('same-password', b)).resolves.toBe(true);
  });

  it('records its cost parameters so they can be raised later', async () => {
    const hash = await passwords.hash('x');
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  });

  it('returns false, not an error, when there is no stored hash', async () => {
    await expect(passwords.verify('anything', undefined)).resolves.toBe(false);
  });

  it('does the same hashing work for an unknown user as for a known one', async () => {
    const hash = await passwords.hash('pw');
    await passwords.verify('pw', hash); // warm up, including the lazily created dummy hash
    await passwords.verify('pw', undefined);

    const time = async (fn: () => Promise<unknown>) => {
      const start = performance.now();
      for (let i = 0; i < 5; i++) await fn();
      return performance.now() - start;
    };
    const known = await time(() => passwords.verify('wrong', hash));
    const unknown = await time(() => passwords.verify('wrong', undefined));
    // Both run a full scrypt. A short-circuit for "no user" would make this near zero.
    expect(unknown).toBeGreaterThan(known * 0.4);
  });

  it.each([
    ['an empty value', ''],
    ['a placeholder', '!'],
    ['an unknown scheme', 'bcrypt$10$abc$def'],
    ['missing fields', 'scrypt$16384$8'],
    ['non-numeric parameters', 'scrypt$a$b$c$c2FsdA==$aGFzaA=='],
  ])('rejects %s as a stored hash without throwing', async (_label, stored) => {
    await expect(passwords.verify('whatever', stored)).resolves.toBe(false);
  });

  it('refuses a stored hash that demands absurd memory', async () => {
    const tampered = 'scrypt$1073741824$8$1$c2FsdHNhbHRzYWx0c2FsdA==$aGFzaGhhc2hoYXNo';
    await expect(passwords.verify('whatever', tampered)).resolves.toBe(false);
  });
});
