import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasAnyDirtyWork,
  resetDirtyRegistryForTests,
  setDirtyState,
  subscribeDirtyWork,
} from '../web/lib/dirty-registry.js';
import {
  createLiveStream,
  liveDelay,
  type LiveEnvironment,
  type LiveSignal,
  type LiveSource,
} from '../web/lib/live-stream.js';
import {
  openResponseStreamChannel,
  watchResponseStream,
} from '../web/lib/response-stream-bridge.js';
import { readPersistentDraft, storageKeys, writePersistentDraft } from '../web/lib/storage-keys.js';
import {
  clearRequestDraft,
  flushPendingRequestTextWrites,
  readRequestText,
  scheduleRequestTextWrite,
} from '../web/features/story/request-image-draft.js';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  failAllWrites = false;

  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.failAllWrites) throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    this.map.set(key, value);
  }
}

describe('dirty-registry', () => {
  afterEach(() => {
    resetDirtyRegistryForTests();
  });

  it('tracks multiple dirty editors and notifies subscribers accurately', () => {
    const changes: boolean[] = [];
    const unsubscribe = subscribeDirtyWork(() => changes.push(hasAnyDirtyWork()));

    expect(hasAnyDirtyWork()).toBe(false);
    setDirtyState('editor-a', true);
    expect(hasAnyDirtyWork()).toBe(true);
    setDirtyState('editor-b', true);
    expect(hasAnyDirtyWork()).toBe(true);
    setDirtyState('editor-a', false);
    expect(hasAnyDirtyWork()).toBe(true);
    setDirtyState('editor-b', false);
    expect(hasAnyDirtyWork()).toBe(false);

    expect(changes).toEqual([true, true, true, false]);
    unsubscribe();
  });
});

describe('persistent draft fallback safety & debounced composer writes', () => {
  let local: MemoryStorage;
  let session: MemoryStorage;
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;

  beforeEach(() => {
    vi.useFakeTimers();
    local = new MemoryStorage();
    session = new MemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  });

  afterEach(() => {
    flushPendingRequestTextWrites();
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocal, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: originalSession,
      configurable: true,
    });
  });

  it('preserves existing localStorage draft when both local and session writes fail', () => {
    const key = storageKeys.draft('chat-safe');
    local.setItem(key, 'previous good draft');
    expect(local.getItem(key)).toBe('previous good draft');

    local.failAllWrites = true;
    session.failAllWrites = true;
    expect(writePersistentDraft(key, 'x'.repeat(200_010))).toBe('memory');
    expect(local.getItem(key)).toBe('previous good draft');
    expect(readPersistentDraft(key)).toBe('previous good draft');
    clearRequestDraft(key);
  });

  it('keeps the most recent text in this page when neither storage accepts writes', () => {
    const key = storageKeys.draft('chat-quota');
    for (const k of ['a', 'b', 'c', 'd']) local.setItem(storageKeys.draft(k), k);
    local.failAllWrites = session.failAllWrites = true;
    scheduleRequestTextWrite(key, 'still typing');
    flushPendingRequestTextWrites(key);
    expect(readRequestText(key)).toBe('still typing');
    for (const k of ['a', 'b', 'c', 'd']) expect(local.getItem(storageKeys.draft(k))).toBe(k);
    expect(hasAnyDirtyWork()).toBe(true);
    clearRequestDraft(key);
    expect(hasAnyDirtyWork()).toBe(false);
  });

  it('debounces rapid composer writes while keeping readRequestText immediately consistent', () => {
    const key = storageKeys.draft('chat-debounce');
    scheduleRequestTextWrite(key, 'a');
    scheduleRequestTextWrite(key, 'ab');
    scheduleRequestTextWrite(key, 'abc');

    expect(readRequestText(key)).toBe('abc');
    expect(session.getItem(key)).toBeNull();

    vi.advanceTimersByTime(300);
    expect(session.getItem(key)).toBe('abc');

    clearRequestDraft(key);
    expect(readRequestText(key)).toBe('');
    expect(session.getItem(key)).toBeNull();
  });
});

describe('SSE resilience: pause/reopenNow, sleep wake, and corrupt frame recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function createFakeEnv() {
    let hidden = false;
    const listeners = new Map<string, Set<() => void>>();
    const sources: Array<
      LiveSource & {
        closed: boolean;
        emitOpen(): void;
        emitEvent(type: string, data: string): void;
      }
    > = [];
    const env: LiveEnvironment = {
      connect() {
        const events = new Map<string, Set<(event: MessageEvent) => void>>();
        const source = {
          readyState: 0,
          closed: false,
          onopen: null as ((event: Event) => void) | null,
          onerror: null as ((event: Event) => void) | null,
          onmessage: null as ((event: MessageEvent) => void) | null,
          addEventListener(type: string, listener: (event: MessageEvent) => void) {
            const set = events.get(type) ?? new Set();
            events.set(type, set);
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
          emitEvent(type: string, data: string) {
            for (const listener of events.get(type) ?? []) listener({ data } as MessageEvent);
          },
        };
        sources.push(source);
        return source;
      },
      hidden: () => hidden,
      online: () => true,
      listen(event, listener) {
        const set = listeners.get(event) ?? new Set();
        listeners.set(event, set);
        set.add(listener);
      },
    };
    return {
      env,
      sources,
      setHidden(v: boolean) {
        hidden = v;
      },
      dispatch(event: 'visibilitychange' | 'online' | 'offline') {
        for (const listener of listeners.get(event) ?? []) listener();
      },
    };
  }

  it('pauses SSE during re-auth, resumes with resync on reopenNow, and survives corrupt JSON frames', async () => {
    const fake = createFakeEnv();
    const signals: LiveSignal[] = [];
    const stream = createLiveStream(fake.env);
    stream.subscribe(
      () => true,
      (sig) => signals.push(sig)
    );

    await Promise.resolve();
    expect(fake.sources).toHaveLength(1);
    fake.sources[0]!.emitOpen();

    // Corrupt JSON on live/invalidate frames emits resync instead of throwing
    expect(() => fake.sources[0]!.emitEvent('live', '{broken-json')).not.toThrow();
    expect(() => fake.sources[0]!.emitEvent('invalidate', '{broken-json')).not.toThrow();
    expect(signals.filter((s) => s === 'resync')).toHaveLength(2);

    // Pause closes socket and prevents visibilitychange from opening while unauthenticated
    stream.pause();
    expect(fake.sources[0]!.closed).toBe(true);
    expect(stream.state()).toBe('down');
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(1);

    // Reopen resumes immediately and triggers resync
    stream.reopenNow();
    expect(fake.sources).toHaveLength(2);
    expect(signals.filter((s) => s === 'resync')).toHaveLength(3);

    // Simulated mobile sleep wake where socket readyState became CLOSED without firing timers
    fake.sources[1]!.emitOpen();
    fake.sources[1]!.readyState = 2;
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(3);
  });

  it('drops response-stream channel cleanly on malformed JSON instead of throwing', () => {
    const disconnected = vi.fn();
    const unwatch = watchResponseStream('main', 'run-1', {
      cursor: () => 0,
      receive: () => {},
      disconnected,
    });
    const channel = openResponseStreamChannel();
    channel.connected();
    expect(() => channel.deliver('{corrupt')).not.toThrow();
    expect(disconnected).toHaveBeenCalledTimes(1);
    channel.close();
    unwatch();
  });

  it('triggers visibility reopen when lastHeardAt exceeded silence threshold (device sleep)', async () => {
    const fake = createFakeEnv();
    createLiveStream(fake.env);
    await Promise.resolve();
    fake.sources[0]!.emitOpen();

    // Advance system time past silence threshold without running timers (OS sleep)
    vi.setSystemTime(Date.now() + liveDelay.downAfterSilence + 5_000);
    fake.dispatch('visibilitychange');
    expect(fake.sources).toHaveLength(2);
  });
});
