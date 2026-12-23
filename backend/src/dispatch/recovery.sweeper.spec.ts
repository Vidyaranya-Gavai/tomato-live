import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import type { RecoveryResult, RecoveryService } from './recovery.service.js';
import { RecoverySweeper } from './recovery.sweeper.js';

const nothing: RecoveryResult = { expiredOffers: 0, requeuedOrders: 0, purgedKeys: 0 };

function build(opts: { role?: string; sweep?: () => Promise<RecoveryResult> } = {}) {
  const sweep = vi.fn(opts.sweep ?? (async () => nothing));
  const config = {
    get: (key: string) => ({ PROCESS_ROLE: opts.role ?? 'all', RECOVERY_SWEEP_INTERVAL_SECONDS: 15 })[key],
  } as unknown as ConfigService<Env, true>;
  const sweeper = new RecoverySweeper({ sweep } as unknown as RecoveryService, config);
  return { sweeper, sweep };
}

describe('RecoverySweeper', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sweeps on the configured interval', async () => {
    vi.useFakeTimers();
    const { sweeper, sweep } = build();
    sweeper.onApplicationBootstrap();

    await vi.advanceTimersByTimeAsync(14_999);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sweep).toHaveBeenCalledTimes(3);
    sweeper.onModuleDestroy();
  });

  it.each(['all', 'worker'])('runs in a %s process', async (role) => {
    vi.useFakeTimers();
    const { sweeper, sweep } = build({ role });
    sweeper.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sweep).toHaveBeenCalled();
    sweeper.onModuleDestroy();
  });

  it('does not run in an api-only process', async () => {
    vi.useFakeTimers();
    const { sweeper, sweep } = build({ role: 'api' });
    sweeper.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('stops when the app shuts down', async () => {
    vi.useFakeTimers();
    const { sweeper, sweep } = build();
    sweeper.onApplicationBootstrap();
    sweeper.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('skips a run while the previous one is still going, so slow sweeps cannot pile up', async () => {
    let finish!: () => void;
    const { sweeper, sweep } = build({ sweep: () => new Promise<RecoveryResult>((resolve) => (finish = () => resolve(nothing))) });

    const first = sweeper.tick();
    await sweeper.tick();
    await sweeper.tick();
    expect(sweep).toHaveBeenCalledTimes(1);

    finish();
    await first;
    const next = sweeper.tick();
    finish();
    await next;
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('survives a failing sweep and tries again next time', async () => {
    let calls = 0;
    const { sweeper, sweep } = build({
      sweep: async () => {
        if (++calls === 1) throw new Error('redis down');
        return nothing;
      },
    });

    await expect(sweeper.tick()).resolves.toBeUndefined();
    await expect(sweeper.tick()).resolves.toBeUndefined();
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
