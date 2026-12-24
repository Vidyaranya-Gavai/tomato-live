import { EventEmitter } from 'node:events';
import type { RedisService } from '../redis/redis.service.js';
import { RESYNC, TrackingHub } from './tracking.hub.js';

// Stands in for the Redis subscriber connection: it records what the hub asks of it, and the test plays
// the part of Redis by emitting messages.
class FakeSubscriber extends EventEmitter {
  subscribeCalls: string[] = [];
  unsubscribeCalls: string[] = [];
  // Held back so a test can decide when Redis "confirms".
  confirm?: () => void;
  deferConfirmation = false;
  failNext?: Error;

  subscribe = vi.fn(async (channel: string) => {
    this.subscribeCalls.push(channel);
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    if (this.deferConfirmation) await new Promise<void>((resolve) => (this.confirm = resolve));
    return this.subscribeCalls.length;
  });
  unsubscribe = vi.fn(async (channel: string) => {
    this.unsubscribeCalls.push(channel);
    return 0;
  });
  quit = vi.fn(async () => 'OK');
  disconnect = vi.fn();

  publish(channel: string, message: string) {
    this.emit('message', channel, message);
  }
}

function makeHub() {
  const subscriber = new FakeSubscriber();
  const duplicate = vi.fn(() => subscriber);
  const hub = new TrackingHub({ duplicate } as unknown as RedisService);
  return { hub, subscriber, duplicate };
}

describe('TrackingHub', () => {
  it('opens no connection until something subscribes', async () => {
    const { hub, duplicate } = makeHub();
    expect(duplicate).not.toHaveBeenCalled();
    await hub.subscribe('a', () => undefined);
    expect(duplicate).toHaveBeenCalledTimes(1);
  });

  it('delivers a message to the listeners of its channel and to nobody else', async () => {
    const { hub, subscriber } = makeHub();
    const onA = vi.fn();
    const onB = vi.fn();
    await hub.subscribe('a', onA);
    await hub.subscribe('b', onB);

    subscriber.publish('a', 'hello');
    expect(onA).toHaveBeenCalledExactlyOnceWith('hello');
    expect(onB).not.toHaveBeenCalled();
  });

  it('subscribes to Redis once per channel however many streams listen, and tells them all', async () => {
    const { hub, subscriber } = makeHub();
    const listeners = [vi.fn(), vi.fn(), vi.fn()];
    for (const listener of listeners) await hub.subscribe('a', listener);

    expect(subscriber.subscribeCalls).toEqual(['a']);
    subscriber.publish('a', 'x');
    for (const listener of listeners) expect(listener).toHaveBeenCalledExactlyOnceWith('x');
  });

  it('keeps the channel while anyone is still listening and drops it when the last listener leaves', async () => {
    const { hub, subscriber } = makeHub();
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = await hub.subscribe('a', first);
    const offSecond = await hub.subscribe('a', second);

    offFirst();
    expect(subscriber.unsubscribeCalls).toEqual([]);
    subscriber.publish('a', 'x');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();

    offSecond();
    expect(subscriber.unsubscribeCalls).toEqual(['a']);
    expect(hub.channelCount).toBe(0);
  });

  it('treats stopping twice as stopping once', async () => {
    const { hub, subscriber } = makeHub();
    const off = await hub.subscribe('a', () => undefined);
    await hub.subscribe('a', () => undefined);
    off();
    off();
    off();
    // The second listener is still there, so the channel stays.
    expect(subscriber.unsubscribeCalls).toEqual([]);
    expect(hub.channelCount).toBe(1);
  });

  it('subscribes again when a channel is wanted again after everyone left', async () => {
    const { hub, subscriber } = makeHub();
    const off = await hub.subscribe('a', () => undefined);
    off();
    await hub.subscribe('a', () => undefined);
    expect(subscriber.subscribeCalls).toEqual(['a', 'a']);
  });

  it('does not let a second stream proceed before Redis has confirmed a channel the first one asked for', async () => {
    const { hub, subscriber } = makeHub();
    subscriber.deferConfirmation = true;
    let secondReady = false;

    const first = hub.subscribe('a', () => undefined);
    const second = hub.subscribe('a', () => undefined).then(() => (secondReady = true));
    await Promise.resolve();
    expect(secondReady).toBe(false);

    subscriber.confirm!();
    await Promise.all([first, second]);
    expect(secondReady).toBe(true);
    expect(subscriber.subscribeCalls).toEqual(['a']);
  });

  it('rejects when Redis refuses, forgets the channel, and works on the next try', async () => {
    const { hub, subscriber } = makeHub();
    subscriber.failNext = new Error('connection refused');
    await expect(hub.subscribe('a', () => undefined)).rejects.toThrow('connection refused');
    expect(hub.channelCount).toBe(0);

    const listener = vi.fn();
    await hub.subscribe('a', listener);
    subscriber.publish('a', 'x');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('rejects every stream that was waiting on a failed subscription', async () => {
    const { hub, subscriber } = makeHub();
    subscriber.failNext = new Error('nope');
    const first = hub.subscribe('a', () => undefined);
    const second = hub.subscribe('a', () => undefined);
    await expect(first).rejects.toThrow('nope');
    await expect(second).rejects.toThrow('nope');
    expect(hub.channelCount).toBe(0);
  });

  it('keeps telling the other listeners when one of them throws', async () => {
    const { hub, subscriber } = makeHub();
    const after = vi.fn();
    await hub.subscribe('a', () => {
      throw new Error('broken stream');
    });
    await hub.subscribe('a', after);
    subscriber.publish('a', 'x');
    expect(after).toHaveBeenCalledOnce();
  });

  it('ignores a message for a channel nobody listens to any more', async () => {
    const { hub, subscriber } = makeHub();
    const listener = vi.fn();
    const off = await hub.subscribe('a', listener);
    off();
    subscriber.publish('a', 'late');
    expect(listener).not.toHaveBeenCalled();
  });

  describe('after the connection to Redis drops and comes back', () => {
    it('stays quiet when the connection is first established', async () => {
      const { hub, subscriber } = makeHub();
      const listener = vi.fn();
      await hub.subscribe('a', listener);
      subscriber.emit('ready');
      expect(listener).not.toHaveBeenCalled();
    });

    it('tells every listener on every channel to reload, because messages sent meanwhile are gone', async () => {
      const { hub, subscriber } = makeHub();
      const onA = vi.fn();
      const onB = vi.fn();
      await hub.subscribe('a', onA);
      await hub.subscribe('b', onB);
      subscriber.emit('ready'); // first connection
      subscriber.emit('ready'); // reconnected

      expect(onA).toHaveBeenCalledExactlyOnceWith(RESYNC);
      expect(onB).toHaveBeenCalledExactlyOnceWith(RESYNC);
    });
  });

  it('closes its connection when the app shuts down, and does nothing if it never opened one', async () => {
    const idle = makeHub();
    await idle.hub.onModuleDestroy();
    expect(idle.subscriber.quit).not.toHaveBeenCalled();

    const { hub, subscriber } = makeHub();
    await hub.subscribe('a', () => undefined);
    await hub.onModuleDestroy();
    expect(subscriber.quit).toHaveBeenCalledOnce();
    expect(hub.channelCount).toBe(0);
  });

  it('cuts the connection if a polite quit fails', async () => {
    const { hub, subscriber } = makeHub();
    subscriber.quit.mockRejectedValueOnce(new Error('already closed'));
    await hub.subscribe('a', () => undefined);
    await hub.onModuleDestroy();
    expect(subscriber.disconnect).toHaveBeenCalledOnce();
  });
});
