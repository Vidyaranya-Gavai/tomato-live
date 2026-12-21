import { withTimeout } from './with-timeout.js';

describe('withTimeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with the value when the work finishes in time', async () => {
    await expect(withTimeout(Promise.resolve(42), 1000, 'work')).resolves.toBe(42);
  });

  it('passes through the work’s own rejection', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'work')).rejects.toThrow('boom');
  });

  it('rejects with the label once the time is up', async () => {
    vi.useFakeTimers();
    const never = new Promise<never>(() => {});
    const result = withTimeout(never, 2000, 'database');
    const assertion = expect(result).rejects.toThrow('database timed out after 2000 ms');
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
  });

  it('clears its timer when the work settles first', async () => {
    vi.useFakeTimers();
    await withTimeout(Promise.resolve(1), 5000, 'work');
    expect(vi.getTimerCount()).toBe(0);
  });
});
