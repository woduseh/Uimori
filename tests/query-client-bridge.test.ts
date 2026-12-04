import { focusManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  attachSseInvalidationBridge,
  createCoalescedFocusSetup,
  queryKeys,
} from '../web/lib/query-client.js';
import {
  createLiveStream,
  type LiveFrame,
  type LiveSignal,
  type LiveSource,
} from '../web/lib/live-stream.js';

function createFakeTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  const target: Pick<Window, 'addEventListener' | 'removeEventListener'> & {
    dispatch(type: string, event?: Event): void;
  } = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = typeof listener === 'function' ? listener : (e: Event) => listener.handleEvent(e);
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const fn = typeof listener === 'function' ? listener : (e: Event) => listener.handleEvent(e);
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: Event = { type } as Event) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
  };
  return target;
}

function createFakeLiveHarness() {
  let hidden = false;
  let online = true;
  const envListeners = new Map<string, Set<() => void>>();
  const sources: Array<
    LiveSource & {
      emit(type: string, data: unknown): void;
      open(): void;
      closed: boolean;
    }
  > = [];

  const stream = createLiveStream({
    connect() {
      const handlers = new Map<string, Set<(event: MessageEvent) => void>>();
      const source = {
        readyState: 1,
        closed: false,
        onopen: null as ((event: Event) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        onmessage: null as ((event: MessageEvent) => void) | null,
        addEventListener(type: string, listener: (event: MessageEvent) => void) {
          let set = handlers.get(type);
          if (!set) {
            set = new Set();
            handlers.set(type, set);
          }
          set.add(listener);
        },
        close() {
          this.closed = true;
          this.readyState = 2;
        },
        open() {
          this.onopen?.({ type: 'open' } as Event);
        },
        emit(type: string, data: unknown) {
          const event = { data: JSON.stringify(data) } as MessageEvent;
          for (const listener of [...(handlers.get(type) ?? [])]) listener(event);
        },
      };
      sources.push(source);
      return source;
    },
    hidden: () => hidden,
    online: () => online,
    listen(event, listener) {
      let set = envListeners.get(event);
      if (!set) {
        set = new Set();
        envListeners.set(event, set);
      }
      set.add(listener);
    },
  });

  return {
    stream,
    get latestSource() {
      return sources.at(-1);
    },
    get hidden() {
      return hidden;
    },
    setHidden(next: boolean) {
      hidden = next;
      for (const listener of [...(envListeners.get('visibilitychange') ?? [])]) listener();
    },
    setOnline(next: boolean) {
      online = next;
      const name = next ? 'online' : 'offline';
      for (const listener of [...(envListeners.get(name) ?? [])]) listener();
    },
  };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('query-client focus deduplication and SSE invalidation bridge', () => {
  test('returning to a visible tab fetches library and chats once without aborting in-flight queries', async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const target = createFakeTarget();
    const doc = {
      hidden: false,
      get visibilityState() {
        return this.hidden ? 'hidden' : 'visible';
      },
    };
    vi.stubGlobal('document', doc);

    const harness = createFakeLiveHarness();
    await Promise.resolve();
    harness.latestSource!.open();
    harness.latestSource!.emit('live', {
      instanceId: 'srv-1',
      chatsSeq: 1,
      helperSeq: 1,
      invalidations: 0,
    });
    expect(harness.stream.state()).toBe('open');

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { staleTime: 30_000, retry: 0, refetchOnWindowFocus: true },
      },
    });
    queryClient.mount();
    cleanups.push(() => {
      queryClient.unmount();
      queryClient.clear();
    });

    focusManager.setEventListener(
      createCoalescedFocusSetup({ now: () => now, coalesceMs: 250, target, doc })
    );
    cleanups.push(() => focusManager.setEventListener(() => undefined));

    const detachBridge = attachSseInvalidationBridge(queryClient, {
      stream: harness.stream,
      hidden: () => doc.hidden,
      target,
    });
    cleanups.push(detachBridge);

    let libraryAborts = 0;
    let chatsAborts = 0;
    const fetchLibrary = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        libraryAborts++;
      });
      return new Promise<string>((resolve) => {
        setTimeout(() => resolve('library-v'), 50);
      });
    });
    const fetchChats = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        chatsAborts++;
      });
      return new Promise<string>((resolve) => {
        setTimeout(() => resolve('chats-v'), 50);
      });
    });

    const libraryObserver = new QueryObserver(queryClient, {
      queryKey: queryKeys.library,
      queryFn: fetchLibrary,
      refetchOnWindowFocus: 'always',
    });
    const chatsObserver = new QueryObserver(queryClient, {
      queryKey: queryKeys.chats,
      queryFn: fetchChats,
    });
    const unsubLibrary = libraryObserver.subscribe(() => {});
    const unsubChats = chatsObserver.subscribe(() => {});
    cleanups.push(unsubLibrary, unsubChats);

    // Initial boot load finishes cleanly
    await vi.advanceTimersByTimeAsync(60);
    expect(fetchLibrary).toHaveBeenCalledTimes(1);
    expect(fetchChats).toHaveBeenCalledTimes(1);

    // User switches away for 35s (> 30s staleTime)
    doc.hidden = true;
    harness.setHidden(true);
    target.dispatch('visibilitychange');
    now += 35_000;
    await vi.advanceTimersByTimeAsync(35_000);

    // User returns to the tab: visibilitychange -> liveStream 'visible' -> window focus 5ms later
    doc.hidden = false;
    harness.setHidden(false);
    target.dispatch('visibilitychange');
    now += 5;
    await vi.advanceTimersByTimeAsync(5);
    target.dispatch('focus');

    // Finish the in-flight refetch
    await vi.advanceTimersByTimeAsync(100);

    expect(fetchLibrary).toHaveBeenCalledTimes(2);
    expect(fetchChats).toHaveBeenCalledTimes(2);
    expect(libraryAborts).toBe(0);
    expect(chatsAborts).toBe(0);
  });

  test('standalone window focus refreshes refetchOnWindowFocus:"always" queries once and ignores hidden tabs', async () => {
    let now = 5_000;
    const target = createFakeTarget();
    const doc = {
      hidden: false,
      get visibilityState() {
        return this.hidden ? 'hidden' : 'visible';
      },
    };
    vi.stubGlobal('document', doc);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: 0, refetchOnWindowFocus: true } },
    });
    queryClient.mount();
    cleanups.push(() => {
      queryClient.unmount();
      queryClient.clear();
    });

    focusManager.setEventListener(
      createCoalescedFocusSetup({ now: () => now, coalesceMs: 250, target, doc })
    );
    cleanups.push(() => focusManager.setEventListener(() => undefined));

    const fetchOutline = vi.fn(async () => ({ nodes: [] }));
    const observer = new QueryObserver(queryClient, {
      queryKey: queryKeys.outline('chat-1'),
      queryFn: fetchOutline,
      refetchOnWindowFocus: 'always',
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
    expect(fetchOutline).toHaveBeenCalledTimes(1);

    // Standalone OS window focus (no visibilitychange) triggers once
    target.dispatch('focus');
    await vi.waitFor(() => expect(fetchOutline).toHaveBeenCalledTimes(2));

    // Rapid duplicate focus within 250ms is coalesced
    now += 100;
    target.dispatch('focus');
    await Promise.resolve();
    expect(fetchOutline).toHaveBeenCalledTimes(2);

    // Focus while hidden is ignored
    now += 500;
    doc.hidden = true;
    target.dispatch('focus');
    await Promise.resolve();
    expect(fetchOutline).toHaveBeenCalledTimes(2);
  });

  test('visible while SSE stream is down marks fresh queries stale once for focusManager without double-fetching', async () => {
    let now = 10_000;
    const target = createFakeTarget();
    const doc = {
      hidden: false,
      get visibilityState() {
        return this.hidden ? 'hidden' : 'visible';
      },
    };
    vi.stubGlobal('document', doc);

    const listeners = new Set<(signal: LiveSignal) => void>();
    const stream = {
      state: () => 'down' as const,
      subscribe: (
        _match: (frame: LiveFrame) => boolean,
        onSignal: (signal: LiveSignal) => void
      ) => {
        listeners.add(onSignal);
        return () => listeners.delete(onSignal);
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: 0, refetchOnWindowFocus: true } },
    });
    queryClient.mount();
    cleanups.push(() => {
      queryClient.unmount();
      queryClient.clear();
    });

    focusManager.setEventListener(
      createCoalescedFocusSetup({ now: () => now, coalesceMs: 250, target, doc })
    );
    cleanups.push(() => focusManager.setEventListener(() => undefined));

    cleanups.push(
      attachSseInvalidationBridge(queryClient, {
        stream,
        hidden: () => doc.hidden,
        target,
      })
    );

    const fetchChats = vi.fn(async () => ['a']);
    const observer = new QueryObserver(queryClient, {
      queryKey: queryKeys.chats,
      queryFn: fetchChats,
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
    expect(fetchChats).toHaveBeenCalledTimes(1);

    // Tab goes hidden and returns immediately (still within 30s staleTime), while stream is down
    doc.hidden = true;
    target.dispatch('visibilitychange');
    doc.hidden = false;
    for (const listener of listeners) listener('visible');
    // Bridge marked stale with refetchType:'none' — no fetch fired yet
    expect(fetchChats).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(queryKeys.chats)?.isInvalidated).toBe(true);

    // focusManager visibilitychange fires right after -> single refetch!
    target.dispatch('visibilitychange');
    now += 5;
    target.dispatch('focus');
    await vi.waitFor(() => expect(fetchChats).toHaveBeenCalledTimes(2));
  });

  test('SSE frames invalidate only targeted keys, defer fetches while hidden, and throttle helper bursts', async () => {
    vi.useFakeTimers();
    const target = createFakeTarget();
    let isHidden = false;
    const listeners = new Set<(signal: LiveSignal) => void>();
    const stream = {
      state: () => 'open' as const,
      subscribe: (
        _match: (frame: LiveFrame) => boolean,
        onSignal: (signal: LiveSignal) => void
      ) => {
        listeners.add(onSignal);
        return () => listeners.delete(onSignal);
      },
    };
    const emit = (signal: LiveSignal) => {
      for (const listener of listeners) listener(signal);
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: 0 } },
    });
    cleanups.push(() => queryClient.clear());
    cleanups.push(
      attachSseInvalidationBridge(queryClient, {
        stream,
        hidden: () => isHidden,
        target,
        spacingMs: 200,
      })
    );

    const fetchThemes = vi.fn(async () => ['light']);
    const fetchChats = vi.fn(async () => ['chat-1']);
    const fetchOutline = vi.fn(async () => ({ nodes: [] }));
    const fetchTaskActivity = vi.fn(async () => ({ items: [] }));

    cleanups.push(
      new QueryObserver(queryClient, {
        queryKey: queryKeys.themes,
        queryFn: fetchThemes,
      }).subscribe(() => {}),
      new QueryObserver(queryClient, {
        queryKey: queryKeys.chats,
        queryFn: fetchChats,
      }).subscribe(() => {}),
      new QueryObserver(queryClient, {
        queryKey: queryKeys.outline('chat-1'),
        queryFn: fetchOutline,
      }).subscribe(() => {}),
      new QueryObserver(queryClient, {
        queryKey: queryKeys.helperActivity('task-1'),
        queryFn: fetchTaskActivity,
      }).subscribe(() => {})
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchThemes).toHaveBeenCalledTimes(1);
    expect(fetchChats).toHaveBeenCalledTimes(1);
    expect(fetchOutline).toHaveBeenCalledTimes(1);
    expect(fetchTaskActivity).toHaveBeenCalledTimes(1);

    // Themes invalidation touches ONLY themes
    emit({ event: 'invalidate', name: 'themes', seq: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchThemes).toHaveBeenCalledTimes(2);
    expect(fetchChats).toHaveBeenCalledTimes(1);
    expect(fetchOutline).toHaveBeenCalledTimes(1);

    // Outline frame touches ONLY that chat's outline
    emit({
      event: 'chats',
      seq: 2,
      chatId: 'chat-1',
      kind: 'outline.updated',
      entityId: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchOutline).toHaveBeenCalledTimes(2);
    expect(fetchChats).toHaveBeenCalledTimes(1);

    // Hidden tab: frame marks stale without fetching in the background
    isHidden = true;
    emit({ event: 'invalidate', name: 'themes', seq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchThemes).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryState(queryKeys.themes)?.isInvalidated).toBe(true);

    // Burst of 5 helper frames throttles into leading + single trailing invalidation
    isHidden = false;
    for (let i = 1; i <= 5; i++) {
      emit({
        event: 'helper',
        seq: i,
        conversationId: 'conv-1',
        taskId: 'task-1',
        kind: 'tool.progress',
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTaskActivity).toHaveBeenCalledTimes(2); // leading
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchTaskActivity).toHaveBeenCalledTimes(3); // single trailing coalesced
  });

  test('initial live handshake records tails without emitting a redundant boot resync, whereas reconnect drift emits resync', async () => {
    const harness = createFakeLiveHarness();
    const signals: LiveSignal[] = [];
    cleanups.push(
      harness.stream.subscribe(
        () => true,
        (signal) => signals.push(signal)
      )
    );

    await Promise.resolve();
    harness.latestSource!.open();
    harness.latestSource!.emit('live', {
      instanceId: 'srv-1',
      chatsSeq: 10,
      helperSeq: 4,
      invalidations: 2,
    });
    expect(signals).toEqual([]);

    // Reconnect with changed sequence emits resync
    harness.latestSource!.emit('live', {
      instanceId: 'srv-1',
      chatsSeq: 11,
      helperSeq: 4,
      invalidations: 2,
    });
    expect(signals).toEqual(['resync']);
  });

  test('SSE bridge invalidates illustrationGalleryPrefix on illustration, deletion, branch, and chat list frames', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    const listeners = new Set<(signal: LiveSignal) => void>();
    const target = createFakeTarget();
    const emit = (signal: LiveSignal) => {
      for (const listener of [...listeners]) listener(signal);
    };

    const detach = attachSseInvalidationBridge(queryClient, {
      stream: {
        state: () => 'open',
        subscribe(_match, listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      hidden: () => false,
      target,
    });
    cleanups.push(detach, () => queryClient.clear());

    const fetchGallery = vi.fn().mockResolvedValue({ items: [] });
    const galleryObserver = new QueryObserver(queryClient, {
      queryKey: queryKeys.illustrationGallery({ chatId: 'chat-1' }),
      queryFn: fetchGallery,
    });
    cleanups.push(galleryObserver.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchGallery).toHaveBeenCalledTimes(1);

    for (const signal of [
      {
        event: 'chats' as const,
        seq: 1,
        chatId: 'chat-1',
        kind: 'illustration.completed',
        entityId: 'job-1',
      },
      {
        event: 'chats' as const,
        seq: 2,
        chatId: 'chat-1',
        kind: 'illustration-layout.updated',
        entityId: 'src-1',
      },
      {
        event: 'chats' as const,
        seq: 3,
        chatId: 'chat-1',
        kind: 'source.deleted',
        entityId: 'src-1',
      },
      { event: 'invalidate' as const, name: 'chats' as const, seq: 1 },
    ]) {
      emit(signal);
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(fetchGallery).toHaveBeenCalledTimes(5);
  });

  test('bookmarks.updated and source.deleted invalidate only the matching chat bookmarks query', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const listeners = new Set<(signal: LiveSignal) => void>();
    const emit = (signal: LiveSignal) => {
      for (const listener of listeners) listener(signal);
    };
    const stream = {
      subscribe: (_filter: unknown, listener: (signal: LiveSignal) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      state: () => 'open' as const,
    };
    const fakeWindow = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    cleanups.push(
      attachSseInvalidationBridge(queryClient, {
        stream,
        hidden: () => false,
        target: fakeWindow,
      })
    );

    const fetchChat1 = vi.fn().mockResolvedValue([]);
    const fetchChat2 = vi.fn().mockResolvedValue([]);
    cleanups.push(
      new QueryObserver(queryClient, {
        queryKey: queryKeys.bookmarks('chat-1'),
        queryFn: fetchChat1,
      }).subscribe(() => {})
    );
    cleanups.push(
      new QueryObserver(queryClient, {
        queryKey: queryKeys.bookmarks('chat-2'),
        queryFn: fetchChat2,
      }).subscribe(() => {})
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchChat1).toHaveBeenCalledTimes(1);
    expect(fetchChat2).toHaveBeenCalledTimes(1);

    emit({
      event: 'chats',
      seq: 1,
      chatId: 'chat-1',
      kind: 'bookmarks.updated',
      entityId: 'bm-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchChat1).toHaveBeenCalledTimes(2);
    expect(fetchChat2).toHaveBeenCalledTimes(1);

    emit({
      event: 'chats',
      seq: 2,
      chatId: 'chat-1',
      kind: 'source.deleted',
      entityId: 'src-1',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchChat1).toHaveBeenCalledTimes(3);
    expect(fetchChat2).toHaveBeenCalledTimes(1);
  });
});
