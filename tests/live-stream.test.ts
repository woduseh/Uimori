import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLiveStream,
  liveDelay,
  type LiveChatMessageMeta,
  type LiveEnvironment,
  type LiveSignal,
  type LiveSource,
  type LiveState,
} from '../web/lib/live-stream.js';

type FakeSource = LiveSource & {
  url: string;
  closed: boolean;
  emitOpen(): void;
  emitError(readyState?: number): void;
  emitMessage(data: string): void;
  emitEvent(type: string, data: string): void;
};

function createFakeEnvironment() {
  let isHidden = false;
  let isOnline = true;
  const sources: FakeSource[] = [];
  const listeners = new Map<string, Set<() => void>>();

  const env: LiveEnvironment = {
    connect(url: string) {
      const eventListeners = new Map<string, Set<(event: MessageEvent) => void>>();
      const source: FakeSource = {
        url,
        readyState: 0,
        closed: false,
        onopen: null,
        onerror: null,
        onmessage: null,
        addEventListener(type, listener) {
          let set = eventListeners.get(type);
          if (!set) {
            set = new Set();
            eventListeners.set(type, set);
          }
          set.add(listener);
        },
        close() {
          source.closed = true;
          source.readyState = 2;
        },
        emitOpen() {
          source.readyState = 1;
          source.onopen?.(new Event('open'));
        },
        emitError(readyState = 2) {
          source.readyState = readyState;
          source.onerror?.(new Event('error'));
        },
        emitMessage(data) {
          source.onmessage?.({ data } as MessageEvent);
        },
        emitEvent(type, data) {
          const event = { data } as MessageEvent;
          for (const listener of eventListeners.get(type) ?? []) listener(event);
        },
      };
      sources.push(source);
      return source;
    },
    hidden: () => isHidden,
    online: () => isOnline,
    listen(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
  };

  return {
    env,
    sources,
    setHidden(next: boolean) {
      isHidden = next;
    },
    setOnline(next: boolean) {
      isOnline = next;
    },
    dispatch(event: 'visibilitychange' | 'online' | 'offline') {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
}

describe('createLiveStream silence timeout and visibility recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes half-open EventSource after 40s silence and automatically reconnects', async () => {
    const fake = createFakeEnvironment();
    const states: LiveState[] = [];
    const stream = createLiveStream(fake.env);
    stream.watchState((state) => states.push(state));

    const chatErrors = vi.fn();
    const chatOpens = vi.fn();
    stream.attachChat('chat-1', {
      open: chatOpens,
      error: chatErrors,
      message: () => {},
    });

    await Promise.resolve();
    expect(fake.sources).toHaveLength(1);
    const first = fake.sources[0]!;
    first.emitOpen();
    expect(stream.state()).toBe('open');
    expect(chatOpens).toHaveBeenCalledTimes(1);

    // Keepalive resets the 40s silence window.
    vi.advanceTimersByTime(liveDelay.downAfterSilence - 5_000);
    first.emitEvent('keepalive', '');
    expect(first.closed).toBe(false);
    expect(stream.state()).toBe('open');

    // 40s of silence closes the half-open socket, transitions to down, and schedules reopen.
    vi.advanceTimersByTime(liveDelay.downAfterSilence);
    expect(first.closed).toBe(true);
    expect(chatErrors).toHaveBeenCalledTimes(1);
    expect(stream.state()).toBe('down');
    expect(fake.sources).toHaveLength(1);

    // Reopen fires after the initial backoff delay.
    vi.advanceTimersByTime(liveDelay.reopen.first);
    expect(fake.sources).toHaveLength(2);
    const second = fake.sources[1]!;
    second.emitOpen();
    expect(stream.state()).toBe('open');
    expect(chatOpens).toHaveBeenCalledTimes(2);
    expect(states).toContain('down');
  });

  it('reopens immediately when the tab becomes visible while down or awaiting reopen', async () => {
    const fake = createFakeEnvironment();
    const signals: LiveSignal[] = [];
    const stream = createLiveStream(fake.env);
    stream.subscribe(
      () => true,
      (signal) => signals.push(signal)
    );

    await Promise.resolve();
    expect(fake.sources).toHaveLength(1);
    fake.sources[0]!.emitOpen();

    // Silence triggers close + down + scheduled reopen.
    vi.advanceTimersByTime(liveDelay.downAfterSilence);
    expect(stream.state()).toBe('down');
    expect(fake.sources).toHaveLength(1);

    // Becoming visible immediately opens a fresh connection without waiting for the reopen timer.
    fake.setHidden(false);
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(2);
    expect(signals).toContain('visible');

    // Once open and healthy, another visibilitychange does not churn the live socket.
    fake.sources[1]!.emitOpen();
    expect(stream.state()).toBe('open');
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(2);
  });

  it('does not schedule reopen on silence while offline, then reconnects on online event', async () => {
    const fake = createFakeEnvironment();
    const stream = createLiveStream(fake.env);

    await Promise.resolve();
    fake.sources[0]!.emitOpen();
    fake.setOnline(false);

    vi.advanceTimersByTime(liveDelay.downAfterSilence);
    expect(fake.sources[0]!.closed).toBe(true);
    expect(stream.state()).toBe('down');

    vi.advanceTimersByTime(liveDelay.reopen.longest);
    expect(fake.sources).toHaveLength(1);

    fake.setOnline(true);
    fake.dispatch('online');
    await Promise.resolve();
    expect(fake.sources).toHaveLength(2);
  });

  it('recovers from a blackholed CONNECTING socket and pauses background retries until tab returns visible', async () => {
    const fake = createFakeEnvironment();
    const stream = createLiveStream(fake.env);

    await Promise.resolve();
    expect(fake.sources).toHaveLength(1);
    // Initial socket never fires onopen or onerror (TCP blackhole).
    vi.advanceTimersByTime(liveDelay.downAfterSilence);
    expect(fake.sources[0]!.closed).toBe(true);
    expect(stream.state()).toBe('down');

    // Visible tab automatically schedules reopen and connects a fresh socket.
    vi.advanceTimersByTime(liveDelay.reopen.first);
    expect(fake.sources).toHaveLength(2);
    fake.sources[1]!.emitOpen();
    expect(stream.state()).toBe('open');

    // While hidden, silence closes the socket without spinning background reconnect retries.
    fake.setHidden(true);
    vi.advanceTimersByTime(liveDelay.downAfterSilence);
    expect(fake.sources[1]!.closed).toBe(true);
    expect(stream.state()).toBe('down');
    vi.advanceTimersByTime(liveDelay.reopen.longest);
    expect(fake.sources).toHaveLength(2);

    // Returning to foreground immediately opens a fresh connection with reset backoff.
    fake.setHidden(false);
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(3);
  });

  it('marks only the initial snapshot as acpReattach when attaching or detaching ACP on an open chat stream', async () => {
    const fake = createFakeEnvironment();
    const stream = createLiveStream(fake.env);
    const received: Array<{ data: string; meta?: LiveChatMessageMeta }> = [];

    stream.attachChat('chat-1', {
      open: () => {},
      error: () => {},
      message: (data, meta) => received.push({ data, meta }),
    });

    await Promise.resolve();
    const first = fake.sources[0]!;
    first.emitOpen();
    first.emitEvent(
      'live',
      JSON.stringify({ instanceId: 'inst-1', chatsSeq: 5, invalidations: 1 })
    );
    first.emitMessage(JSON.stringify({ kind: 'snapshot', seq: 5 }));
    expect(received.at(-1)?.meta).toBeUndefined();

    // Attaching ACP reopens /api/events for the same live chat and marks only the initial snapshot.
    const detachAcp = stream.attachAcp('acp-1', {
      open: () => {},
      error: () => {},
      message: () => {},
    });
    await Promise.resolve();
    const second = fake.sources[1]!;
    second.emitOpen();
    second.emitEvent(
      'live',
      JSON.stringify({ instanceId: 'inst-1', chatsSeq: 5, invalidations: 1 })
    );
    second.emitMessage(JSON.stringify({ kind: 'snapshot', seq: 5 }));
    second.emitMessage(JSON.stringify({ kind: 'source.updated', seq: 6 }));
    expect(received[1]?.meta).toEqual({ acpReattach: true });
    expect(received[2]?.meta).toBeUndefined();

    // Detaching ACP also preserves acpReattach when the server instance matches.
    detachAcp();
    await Promise.resolve();
    const third = fake.sources[2]!;
    third.emitOpen();
    third.emitEvent(
      'live',
      JSON.stringify({ instanceId: 'inst-1', chatsSeq: 6, invalidations: 1 })
    );
    third.emitMessage(JSON.stringify({ kind: 'snapshot', seq: 6 }));
    expect(received[3]?.meta).toEqual({ acpReattach: true });

    // Server restart (instanceId change) or real socket error clears acpReattach.
    stream.attachAcp('acp-2', {
      open: () => {},
      error: () => {},
      message: () => {},
    });
    await Promise.resolve();
    const fourth = fake.sources[3]!;
    fourth.emitOpen();
    fourth.emitEvent(
      'live',
      JSON.stringify({ instanceId: 'inst-2', chatsSeq: 6, invalidations: 1 })
    );
    fourth.emitMessage(JSON.stringify({ kind: 'snapshot', seq: 6 }));
    expect(received[4]?.meta).toBeUndefined();
  });
});
