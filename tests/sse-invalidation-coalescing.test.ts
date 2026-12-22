import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import {
  autoTranslationDefaults,
  saveAutoTranslationDefaults,
} from '../server/execution/auto-translation-defaults.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import {
  loreContextDefaults,
  updateLoreContextDefaults,
} from '../server/story/lore-context-defaults.js';
import type { VolatileChange } from '../server/store.js';
import { libraryChangedKey } from '../web/lib/api.js';
import {
  resourceFrame,
  resourceFrameScope,
  settingsFrame,
  settingsFrameScope,
} from '../web/lib/live-frames.js';
import type { LiveFrame, LiveSignal } from '../web/lib/live-stream.js';
import { attachSseInvalidationBridge, queryKeys } from '../web/lib/query-client.js';
import { createTestStore } from './fixtures/story.js';

function createMockBridgeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    target: {
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener !== 'function') return;
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener !== 'function') return;
        listeners.get(type)?.delete(listener);
      },
    } as Pick<Window, 'addEventListener' | 'removeEventListener'>,
    dispatch(type: string, event: Event) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

function createBridgeHarness(options?: {
  coalesceMs?: number;
  spacingMs?: number;
  hidden?: () => boolean;
}) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
  const signalListeners = new Set<(signal: LiveSignal) => void>();
  const mockTarget = createMockBridgeTarget();
  const detach = attachSseInvalidationBridge(qc, {
    stream: {
      state: () => 'open',
      subscribe: (_filter, cb) => {
        signalListeners.add(cb);
        return () => {
          signalListeners.delete(cb);
        };
      },
    },
    hidden: options?.hidden ?? (() => false),
    target: mockTarget.target,
    coalesceMs: options?.coalesceMs,
    spacingMs: options?.spacingMs,
  });

  const emit = (signal: LiveSignal) => {
    for (const listener of signalListeners) listener(signal);
  };

  return {
    qc,
    emit,
    dispatchTarget: mockTarget.dispatch,
    cleanup() {
      detach();
      qc.clear();
    },
  };
}

function createObservedQuery<T>(
  qc: QueryClient,
  queryKey: readonly unknown[],
  queryFn: (ctx: { signal: AbortSignal }) => Promise<T>,
  initialData: T
) {
  const observer = new QueryObserver<T>(qc, {
    queryKey,
    queryFn,
    initialData,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const unsubscribe = observer.subscribe(() => {});
  return { observer, unsubscribe };
}

describe('SSE invalidation coalescing and scoped keys', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('narrative turn burst causes 0 aborted refetches and coalesces duplicate query invalidations per burst', async () => {
    const harness = createBridgeHarness({ coalesceMs: 25, spacingMs: 100 });
    const chatId = 'chat-turn-burst-1';
    const fetches = new Map<string, number>();
    let aborts = 0;

    const trackedKeys: Array<[string, readonly unknown[]]> = [
      ['workControls', queryKeys.workControls(chatId)],
      ['workState', queryKeys.workState(chatId, null)],
      ['activityFeed', queryKeys.activityFeed],
      ['narrativeLedger', queryKeys.narrativeLedger(chatId, null)],
      ['narrativeSourceEvents', queryKeys.narrativeSourceEvents(chatId, 'src-1')],
      ['narrativeEyes', queryKeys.narrativeEyes(chatId, 'ent-1', null)],
      ['narrativeFrame', queryKeys.narrativeFrame(chatId)],
      ['requestPreview', queryKeys.requestPreview('main')],
    ];

    const unsubscribes = trackedKeys.map(([name, key]) => {
      fetches.set(name, 0);
      return createObservedQuery(
        harness.qc,
        key,
        ({ signal }) =>
          new Promise<string>((resolve, reject) => {
            fetches.set(name, (fetches.get(name) ?? 0) + 1);
            signal.addEventListener('abort', () => {
              aborts++;
              reject(new DOMException('Aborted', 'AbortError'));
            });
            setTimeout(() => resolve(`${name}-ok`), 15);
          }),
        `${name}-initial`
      ).unsubscribe;
    });

    try {
      const burst: LiveFrame[] = [
        { event: 'chats', seq: 1, chatId, kind: 'run.queued', entityId: 'run-1' },
        { event: 'chats', seq: 2, chatId, kind: 'run.running', entityId: 'run-1' },
        { event: 'chats', seq: 3, chatId, kind: 'narrative.ledger.updated', entityId: 'led-1' },
        { event: 'chats', seq: 4, chatId, kind: 'narrative.ledger.updated', entityId: 'led-2' },
        { event: 'chats', seq: 5, chatId, kind: 'narrative.ledger.updated', entityId: 'led-3' },
        { event: 'chats', seq: 6, chatId, kind: 'job.queued', entityId: 'job-1' },
        { event: 'chats', seq: 7, chatId, kind: 'source.ready', entityId: 'src-1' },
        { event: 'chats', seq: 8, chatId, kind: 'run.completed', entityId: 'run-1' },
      ];
      for (const frame of burst) harness.emit(frame);

      await vi.waitFor(() => {
        for (const [name] of trackedKeys) {
          expect(fetches.get(name)).toBe(1);
        }
      });

      // Wait briefly to confirm no trailing or duplicate refetches occur after the single burst settles.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(aborts).toBe(0);
      for (const [name] of trackedKeys) {
        expect(fetches.get(name), `expected exactly 1 refetch for ${name}`).toBe(1);
      }
    } finally {
      for (const unsub of unsubscribes) unsub();
      harness.cleanup();
    }
  });

  test('invalidation arriving while a query is in flight does not abort it and triggers exactly one trailing refetch', async () => {
    const harness = createBridgeHarness({ coalesceMs: 10, spacingMs: 50 });
    const chatId = 'chat-inflight-1';
    let version = 0;
    let aborts = 0;
    let fetchCount = 0;
    const resolvers: Array<(value: string) => void> = [];

    const { observer, unsubscribe } = createObservedQuery(
      harness.qc,
      queryKeys.narrativeLedger(chatId, null),
      ({ signal }) =>
        new Promise<string>((resolve, reject) => {
          fetchCount++;
          const snapshot = `v${version}`;
          signal.addEventListener('abort', () => {
            aborts++;
            reject(new DOMException('Aborted', 'AbortError'));
          });
          resolvers.push(() => resolve(snapshot));
        }),
      'v0'
    );

    try {
      // First burst starts fetch #1 for version 1.
      version = 1;
      harness.emit({
        event: 'chats',
        seq: 1,
        chatId,
        kind: 'narrative.ledger.updated',
        entityId: 'led-1',
      });
      await vi.waitFor(() => expect(fetchCount).toBe(1));

      // While fetch #1 is still in flight, newer invalidations arrive for version 2 and version 3.
      version = 2;
      harness.emit({
        event: 'chats',
        seq: 2,
        chatId,
        kind: 'narrative.ledger.updated',
        entityId: 'led-2',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      version = 3;
      harness.emit({
        event: 'chats',
        seq: 3,
        chatId,
        kind: 'run.completed',
        entityId: 'run-1',
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      // In-flight fetch #1 must NOT have been aborted and no concurrent duplicate fetch started.
      expect(aborts).toBe(0);
      expect(fetchCount).toBe(1);

      // Settle fetch #1; bridge must schedule exactly one trailing refetch capturing version 3.
      resolvers.shift()!('v1');
      await vi.waitFor(() => expect(fetchCount).toBe(2));
      expect(aborts).toBe(0);

      resolvers.shift()!('v3');
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('v3'));

      // Confirm no extra refetches after trailing fetch settles.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fetchCount).toBe(2);
      expect(aborts).toBe(0);
    } finally {
      unsubscribe();
      harness.cleanup();
    }
  });

  test('editing auto-translation, chat generation, or lore-context defaults does not invalidate acpStatus, codexRuntime, or agentCliUpdates', async () => {
    const store = createTestStore();
    const emitted: VolatileChange[] = [];
    const harness = createBridgeHarness({ coalesceMs: 10, spacingMs: 0 });
    store.observeInvalidations((name) => {
      emitted.push(name);
      harness.emit({ event: 'invalidate', name });
    });

    const fetches = new Map<string, number>();
    const tracked: Array<[string, readonly unknown[]]> = [
      ['autoTranslationDefaults', queryKeys.autoTranslationDefaults],
      ['chatGenerationDefaults', queryKeys.chatGenerationDefaults],
      ['loreContextDefaults', queryKeys.loreContextDefaults],
      ['acpStatus', queryKeys.acpStatus],
      ['codexRuntime', queryKeys.codexRuntime],
      ['agentCliUpdates', queryKeys.agentCliUpdates],
      ['storyBoardPins', queryKeys.storyBoardPins('c1', undefined, 'r1')],
      ['requestPreview', queryKeys.requestPreview('main')],
    ];
    const unsubscribes = tracked.map(([name, key]) => {
      fetches.set(name, 0);
      return createObservedQuery(
        harness.qc,
        key,
        async () => {
          fetches.set(name, (fetches.get(name) ?? 0) + 1);
          return `${name}-${fetches.get(name)}`;
        },
        `${name}-0`
      ).unsubscribe;
    });

    try {
      const currentAuto = autoTranslationDefaults(store.db);
      saveAutoTranslationDefaults(store, {
        expectedRevision: currentAuto.revision,
        autoTranslate: !currentAuto.autoTranslate,
      });
      await vi.waitFor(() => expect(fetches.get('autoTranslationDefaults')).toBe(1));
      expect(emitted.at(-1)).toBe('settings:auto-translation-defaults');
      expect(fetches.get('acpStatus')).toBe(0);
      expect(fetches.get('codexRuntime')).toBe(0);
      expect(fetches.get('agentCliUpdates')).toBe(0);
      expect(fetches.get('chatGenerationDefaults')).toBe(0);
      expect(fetches.get('loreContextDefaults')).toBe(0);

      const currentGen = chatGenerationDefaults(store.db);
      saveChatGenerationDefaults(store, {
        expectedRevision: currentGen.revision,
        maxCalls: currentGen.maxCalls,
        storyUi: !currentGen.storyUi,
        storyUiStyle: currentGen.storyUiStyle,
        autoRefusalRetryEnabled: currentGen.autoRefusalRetryEnabled,
        autoRefusalMaxRetries: currentGen.autoRefusalMaxRetries,
      });
      await vi.waitFor(() => expect(fetches.get('chatGenerationDefaults')).toBe(1));
      await vi.waitFor(() => expect(fetches.get('storyBoardPins')).toBe(1));
      expect(emitted.at(-1)).toBe('settings:chat-generation-defaults');
      expect(fetches.get('acpStatus')).toBe(0);
      expect(fetches.get('codexRuntime')).toBe(0);
      expect(fetches.get('agentCliUpdates')).toBe(0);

      const { revision: loreRevision, ...lorePolicy } = loreContextDefaults(store);
      updateLoreContextDefaults(store, {
        ...lorePolicy,
        expectedRevision: loreRevision,
        enabled: !lorePolicy.enabled,
      });
      await vi.waitFor(() => expect(fetches.get('loreContextDefaults')).toBe(1));
      expect(emitted.at(-1)).toBe('settings:lore-context-defaults');
      expect(fetches.get('acpStatus')).toBe(0);
      expect(fetches.get('codexRuntime')).toBe(0);
      expect(fetches.get('agentCliUpdates')).toBe(0);

      // Bare 'settings' frame remains a full-fanout fallback.
      harness.emit({ event: 'invalidate', name: 'settings' });
      await vi.waitFor(() => {
        expect(fetches.get('acpStatus')).toBe(1);
        expect(fetches.get('codexRuntime')).toBe(1);
        expect(fetches.get('agentCliUpdates')).toBe(1);
      });
    } finally {
      for (const unsub of unsubscribes) unsub();
      harness.cleanup();
    }
  });

  test('same-tab resource save coalesces uimori-resource-saved with SSE resources while second tab still refreshes via SSE or storage', async () => {
    const tab1 = createBridgeHarness({ coalesceMs: 30, spacingMs: 100 });
    const tab2 = createBridgeHarness({ coalesceMs: 30, spacingMs: 100 });

    const tab1Fetches = new Map<string, number>();
    const tab2Fetches = new Map<string, number>();
    const keys: Array<[string, readonly unknown[]]> = [
      ['library', queryKeys.library],
      ['narrativeGraph', queryKeys.narrativeGraph('content-1')],
      ['narrativeEyes', queryKeys.narrativeEyes('chat-1', 'ent-1', null)],
      ['storyBoardPins', queryKeys.storyBoardPins('chat-1', undefined, 'rev-1')],
      ['requestPreview', queryKeys.requestPreview('main')],
    ];

    const unsubs = [
      ...keys.map(([name, key]) => {
        tab1Fetches.set(name, 0);
        return createObservedQuery(
          tab1.qc,
          key,
          async () => {
            tab1Fetches.set(name, (tab1Fetches.get(name) ?? 0) + 1);
            return `t1-${name}`;
          },
          `t1-${name}-0`
        ).unsubscribe;
      }),
      ...keys.map(([name, key]) => {
        tab2Fetches.set(name, 0);
        return createObservedQuery(
          tab2.qc,
          key,
          async () => {
            tab2Fetches.set(name, (tab2Fetches.get(name) ?? 0) + 1);
            return `t2-${name}`;
          },
          `t2-${name}-0`
        ).unsubscribe;
      }),
    ];

    try {
      // Tab 1: local uimori-resource-saved followed closely by SSE resources:content.
      tab1.dispatchTarget('uimori-resource-saved', new Event('uimori-resource-saved'));
      tab1.emit({ event: 'invalidate', name: 'resources:content' });

      // Tab 2: receives SSE resources:content and cross-tab storage event.
      tab2.emit({ event: 'invalidate', name: 'resources:content' });
      tab2.dispatchTarget(
        'storage',
        Object.assign(new Event('storage'), { key: libraryChangedKey })
      );

      await vi.waitFor(() => {
        for (const [name] of keys) {
          expect(tab1Fetches.get(name)).toBe(1);
          expect(tab2Fetches.get(name)).toBe(1);
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      for (const [name] of keys) {
        expect(tab1Fetches.get(name), `tab1 ${name} should refetch once`).toBe(1);
        expect(tab2Fetches.get(name), `tab2 ${name} should refetch once`).toBe(1);
      }
    } finally {
      for (const unsub of unsubs) unsub();
      tab1.cleanup();
      tab2.cleanup();
    }
  });

  test('scoped resource emitters avoid invalidating unrelated query families while bare resources remains full fanout', async () => {
    const store = createTestStore();
    const emitted: VolatileChange[] = [];
    const harness = createBridgeHarness({ coalesceMs: 10, spacingMs: 0 });
    store.observeInvalidations((name) => {
      emitted.push(name);
      harness.emit({ event: 'invalidate', name });
    });

    const fetches = new Map<string, number>();
    const tracked: Array<[string, readonly unknown[]]> = [
      ['library', queryKeys.library],
      ['libraryOrganization', queryKeys.libraryOrganization],
      ['narrativeGraph', queryKeys.narrativeGraph('c1')],
      ['promptPreset', queryKeys.promptPreset('p1', 1)],
      ['archivedContents', queryKeys.archivedContents(['c1'])],
      ['storyBoardPins', queryKeys.storyBoardPins('chat-1', undefined, 'r1')],
      ['requestPreview', queryKeys.requestPreview('main')],
      ['chatOptions', queryKeys.chatOptions('chat-1')],
      ['assetGuidanceTargets', queryKeys.assetGuidanceTargets('chat-1')],
    ];
    const unsubscribes = tracked.map(([name, key]) => {
      fetches.set(name, 0);
      return createObservedQuery(
        harness.qc,
        key,
        async () => {
          fetches.set(name, (fetches.get(name) ?? 0) + 1);
          return `${name}-${fetches.get(name)}`;
        },
        `${name}-0`
      ).unsubscribe;
    });

    try {
      // Organization edit emits resources:organization and only invalidates library + libraryOrganization.
      store.libraryOrganization.createFolder({
        category: 'bot',
        title: '테스트 폴더',
      });
      await vi.waitFor(() => expect(fetches.get('libraryOrganization')).toBe(1));
      await vi.waitFor(() => expect(fetches.get('library')).toBe(1));
      expect(emitted).toContain('resources:organization');
      expect(fetches.get('narrativeGraph')).toBe(0);
      expect(fetches.get('promptPreset')).toBe(0);
      expect(fetches.get('archivedContents')).toBe(0);
      expect(fetches.get('storyBoardPins')).toBe(0);
      expect(fetches.get('requestPreview')).toBe(0);
      expect(fetches.get('chatOptions')).toBe(0);
      expect(fetches.get('assetGuidanceTargets')).toBe(0);

      // Content deletion emits resources:content + resources:archive.
      const bot = store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: '삭제 대상 봇',
        description: '',
        work: createEmptyNativeWork(),
      });
      emitted.length = 0;
      deleteLibraryItem(store, 'content', bot.id, { expectedRevision: bot.revision });
      await vi.waitFor(() => expect(fetches.get('archivedContents')).toBe(1));
      expect(emitted).toContain('resources:content');
      expect(emitted).toContain('resources:archive');
      expect(fetches.get('promptPreset')).toBe(0);

      // Bare 'resources' frame remains a full-fanout fallback.
      harness.emit({ event: 'invalidate', name: 'resources' });
      await vi.waitFor(() => expect(fetches.get('promptPreset')).toBe(1));
    } finally {
      for (const unsub of unsubscribes) unsub();
      harness.cleanup();
    }
  });

  test('live-frames scoped helpers match bare, scoped, and unknown future scopes safely', () => {
    expect(settingsFrame({ event: 'invalidate', name: 'settings' })).toBe(true);
    expect(settingsFrameScope({ event: 'invalidate', name: 'settings' })).toBe('all');
    expect(
      settingsFrameScope({ event: 'invalidate', name: 'settings:lore-context-defaults' })
    ).toBe('lore-context-defaults');
    expect(settingsFrameScope({ event: 'invalidate', name: 'settings:future-scope' })).toBe('all');
    expect(settingsFrameScope({ event: 'invalidate', name: 'models' })).toBeNull();

    expect(resourceFrame({ event: 'invalidate', name: 'resources' })).toBe(true);
    expect(resourceFrameScope({ event: 'invalidate', name: 'resources' })).toBe('all');
    expect(resourceFrameScope({ event: 'invalidate', name: 'resources:organization' })).toBe(
      'organization'
    );
    expect(resourceFrameScope({ event: 'invalidate', name: 'resources:future-scope' })).toBe('all');
    expect(resourceFrameScope({ event: 'invalidate', name: 'chats' })).toBeNull();
  });

  test('useReaderLoader does not call loadLibrary on profile.updated', () => {
    const source = readFileSync(
      join(process.cwd(), 'web/features/story/useReaderLoader.ts'),
      'utf8'
    );
    expect(source).not.toMatch(/profile\.updated[\s\S]*loadLibrary/u);
    expect(source).not.toMatch(/\bloadLibrary\b/u);
  });
});
