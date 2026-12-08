import { type EndpointInput, readerEndpoints } from '#contracts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { canDismissReaderRun } from '../../../core/reader-conversation.js';
import { paragraphPosition, type ReaderTarget } from '../../../core/reader-target.js';
import { displayTranslationJob, latestTranslation } from '../../../core/translation-display.js';
import type { Chat, ReaderDetail } from '../../../core/types.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { highlightSearchQueryInElement, markArrivalWhenShown } from '../../ui/arrival-mark.js';
import { parseOwnJson } from '../../lib/json.js';
import { appQueryClient, queryKeys } from '../../lib/query-client.js';
import { liveStream } from '../../lib/live-stream.js';
import { readPresentationChoice } from '../../lib/presentation-settings.js';
import { type ReaderResponse, restoreReaderBlockText } from '../reader/reader-blocks.js';
import type { ReaderNavigation, ReaderNavigationAction } from '../reader/reader-navigation.js';
import {
  type ReaderNavigationPosition,
  retainReaderNavigation,
} from '../reader/reader-navigation-scroll.js';
import { createReaderSync } from '../reader/reader-sync.js';
import { storageKeys } from '../../lib/storage-keys.js';
import {
  clearReadingPosition,
  type ReadingPosition,
  readReadingPosition,
  writeViewCache,
} from './story-storage.js';
import {
  localReadingBlock,
  readerLocation,
  THEME_BODY_SCROLL_SELECTOR,
} from '../settings/theme-body-scroll.js';
import {
  captureReaderLocation,
  targetAtReaderLocation,
  useReadingSync,
} from '../reader/useReadingSync.js';

export type ReaderViewStatus =
  | { status: 'idle' }
  | { status: 'loading'; key: string; epoch: number }
  | { status: 'ready'; key: string; epoch: number }
  | { status: 'error'; key: string; epoch: number; error: string };

const readReader = async (input: EndpointInput<typeof readerEndpoints.readReader>) =>
  restoreReaderBlockText(
    (await callEndpoint(readerEndpoints.readReader, input)) as unknown as ReaderResponse
  );

const MAX_READER_CACHE_ENTRIES = 24;
const PREFETCH_FRESH_MS = 30_000;

type ReaderCacheEntry = {
  detail: ReaderDetail;
  cachedAt: number;
};

const readerLruCache = new Map<string, ReaderCacheEntry>();
const inFlightPrefetches = new Map<string, Promise<void>>();
let cacheEvictionGeneration = 0;

const READER_PAGE_SIZES = [5, 15, 30] as const;

function currentReaderPageSize(): number {
  return readPresentationChoice(storageKeys.readerPageSize, READER_PAGE_SIZES, 5);
}

function readerCacheKey(chatId: string, sourceId: string, limit = currentReaderPageSize()) {
  return limit === 5 ? `${chatId}:${sourceId}` : `${chatId}:${sourceId}:l${limit}`;
}

function touchReaderCacheEntry(key: string, entry: ReaderCacheEntry) {
  readerLruCache.delete(key);
  readerLruCache.set(key, entry);
  while (readerLruCache.size > MAX_READER_CACHE_ENTRIES) {
    const oldest = readerLruCache.keys().next().value;
    if (oldest === undefined) break;
    readerLruCache.delete(oldest);
  }
}

function storeCachedReader(key: string, detail: ReaderDetail) {
  touchReaderCacheEntry(key, { detail, cachedAt: Date.now() });
}

function findCachedReader(
  chatId: string,
  sourceId: string,
  limit = currentReaderPageSize()
): ReaderCacheEntry | null {
  if (!chatId) return null;
  const exactKey = readerCacheKey(chatId, sourceId, limit);
  const exact = readerLruCache.get(exactKey);
  if (exact) {
    touchReaderCacheEntry(exactKey, exact);
    return exact;
  }
  if (!sourceId) return null;
  const prefix = `${chatId}:`;
  const limitSuffix = limit === 5 ? '' : `:l${limit}`;
  for (const [key, entry] of readerLruCache) {
    const matchesLimit = limit === 5 ? !/:l\d+$/u.test(key) : key.endsWith(limitSuffix);
    if (matchesLimit && key.startsWith(prefix) && entry.detail.reader.order.includes(sourceId)) {
      touchReaderCacheEntry(key, entry);
      return entry;
    }
  }
  return null;
}

export function evictChatReaderCache(chatId?: string) {
  cacheEvictionGeneration += 1;
  if (!chatId) {
    readerLruCache.clear();
    return;
  }
  const prefix = `${chatId}:`;
  for (const key of [...readerLruCache.keys()]) {
    if (key.startsWith(prefix)) readerLruCache.delete(key);
  }
}

export function evictMissingChatReaderCaches(validChatIds: Set<string>) {
  for (const key of [...readerLruCache.keys()]) {
    const sep = key.indexOf(':');
    const chatId = sep === -1 ? key : key.slice(0, sep);
    if (!validChatIds.has(chatId)) {
      cacheEvictionGeneration += 1;
      readerLruCache.delete(key);
    }
  }
}

export function prefetchReaderPage(chatId: string, sourceId = '') {
  if (!chatId || typeof document === 'undefined' || document.hidden) return;
  const limit = currentReaderPageSize();
  const key = readerCacheKey(chatId, sourceId, limit);
  const existing = findCachedReader(chatId, sourceId, limit);
  if (existing && Date.now() - existing.cachedAt < PREFETCH_FRESH_MS) return;
  if (inFlightPrefetches.has(key)) return;
  const generation = cacheEvictionGeneration;
  const task = readReader({
    chatId,
    source: sourceId,
    ...(limit !== 5 ? { limit } : {}),
  })
    .then((detail) => {
      if (cacheEvictionGeneration === generation) storeCachedReader(key, detail);
    })
    .catch(() => {})
    .finally(() => {
      inFlightPrefetches.delete(key);
    });
  inFlightPrefetches.set(key, task);
}

export function prefetchChatReader(chatId: string) {
  if (!chatId) return;
  const saved = readReadingPosition(storageKeys.readingPosition(chatId));
  prefetchReaderPage(chatId, saved?.source || '');
}

function scheduleIdlePrefetch(work: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const idle = (
    window as Window & {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    }
  ).requestIdleCallback;
  if (typeof idle === 'function') {
    const id = idle(work, { timeout: 1_500 });
    return () =>
      (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id);
  }
  const timer = window.setTimeout(work, 150);
  return () => window.clearTimeout(timer);
}

export type ReadingSourceStore = {
  get: () => string;
  set: (sourceId: string) => void;
  subscribe: (listener: () => void) => () => void;
};

function changedParagraphPosition(detail: ReaderDetail, target: ReaderTarget, paragraph: number) {
  const source = detail.sources.find((item) => item.id === target.sourceId);
  if (!source) return null;
  if (target.representation === 'original')
    return source.blocks?.length ? paragraphPosition(source.text, source.blocks, paragraph) : null;
  const job = displayTranslationJob(source, latestTranslation(source, detail.jobs));
  const text = job?.result?.text;
  const blocks = job?.translationLayout?.blocks;
  return typeof text === 'string' && blocks?.length
    ? paragraphPosition(text, blocks, paragraph)
    : null;
}

export function useReaderLoader({
  view,
  navigation,
  reader,
  readerTarget,
  setReaderTarget,
  navigate,
  openTarget,
  setChats,
  loadChats,
  loadLibrary,
  setError,
  setCaughtError,
  setLibraryFailure,
  setNotice,
  onResetForChatChange,
}: {
  view: ReaderNavigation;
  navigation: { current: ReaderNavigation };
  reader: RefObject<HTMLDivElement | null>;
  readerTarget: ReaderTarget | null;
  setReaderTarget: React.Dispatch<React.SetStateAction<ReaderTarget | null>>;
  navigate: (action: ReaderNavigationAction) => void;
  openTarget: (target: ReaderTarget, replace?: boolean) => void;
  setChats: (updater: (old: Chat[]) => Chat[]) => void;
  loadChats: () => Promise<void>;
  loadLibrary: () => Promise<void>;
  setError: (value: string | Error | null) => void;
  setCaughtError: (cause: unknown, fallback?: string) => void;
  setLibraryFailure: (cause: unknown) => void;
  setNotice: (value: string | null) => void;
  onResetForChatChange: () => void;
}) {
  const { chat: selected, source: readSource, destination } = view;
  const viewKey = selected;
  const [loadedDetail, setDetail] = useState<ReaderDetail | null>(null);
  const [readerStatus, setReaderStatus] = useState<ReaderViewStatus>({ status: 'idle' });
  const [connected, setConnected] = useState(false);
  const [nativeInteractionRevision, setNativeInteractionRevision] = useState(0);
  const [pageSize, setPageSize] = useState(currentReaderPageSize);

  useEffect(() => {
    const onPageSize = (event: Event) => {
      const next = (event as CustomEvent<number>).detail;
      if (typeof next === 'number' && READER_PAGE_SIZES.includes(next as 5 | 15 | 30)) {
        evictChatReaderCache();
        setPageSize(next);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKeys.readerPageSize) {
        evictChatReaderCache();
        setPageSize(currentReaderPageSize());
      }
    };
    window.addEventListener('uimori:reader-page-size-changed', onPageSize);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('uimori:reader-page-size-changed', onPageSize);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const readingSourceStoreRef = useRef<ReadingSourceStore | null>(null);
  if (!readingSourceStoreRef.current) {
    let current = '';
    const listeners = new Set<() => void>();
    readingSourceStoreRef.current = {
      get: () => current,
      set: (next: string) => {
        if (current === next) return;
        current = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }
  const readingSourceStore = readingSourceStoreRef.current;

  const detail = loadedDetail?.chat.id === selected ? loadedDetail : null;
  const currentView = useRef('');
  currentView.current = viewKey;
  const refreshVersion = useRef(0);
  const restoredView = useRef('');
  const arrival = useRef<AbortController | null>(null);
  const cancelNavigationScroll = useRef<(() => void) | null>(null);
  const cancelAdjacentPrefetch = useRef<(() => void) | null>(null);
  const latestIntent = useRef<{ epoch: number; source: string } | null>(null);
  const readerQuery = useRef({ chat: '', source: '', key: '', epoch: 0 });
  const readerCache = useRef<{ key: string; detail: ReaderDetail } | null>(null);
  const readerSync = useRef<ReturnType<typeof createReaderSync> | null>(null);
  const explicitReadingIntent = useRef<{ chatId: string; sourceId: string } | null>(null);

  const savedPosition = readReadingPosition(storageKeys.readingPosition(selected));
  readerQuery.current = {
    chat: selected,
    epoch: view.epoch,
    source:
      !selected && !readSource
        ? ''
        : (savedPosition?.target === readSource ? savedPosition?.source : readSource) ||
          savedPosition?.source ||
          '',
    key: readerCacheKey(selected, readSource, pageSize),
  };

  const updateCachedDetail = useCallback((key: string, next: ReaderDetail) => {
    storeCachedReader(key, next);
    readerCache.current = { key, detail: next };
    setDetail(next);
  }, []);

  const resetCacheForDeletedChat = useCallback(
    (deletedChatId?: string) => {
      refreshVersion.current++;
      evictChatReaderCache(deletedChatId ?? currentView.current);
      readerCache.current = null;
      readingSourceStore.set('');
      setDetail(null);
      setReaderStatus({ status: 'idle' });
    },
    [readingSourceStore]
  );

  const refresh = useCallback(
    async (id: string, incremental = false) => {
      if (
        navigation.current.chat !== id ||
        readerQuery.current.chat !== id ||
        readerQuery.current.epoch !== navigation.current.epoch
      )
        return;
      if (document.hidden || navigation.current.destination !== 'story') {
        readerSync.current?.request(0, true);
        return;
      }
      const version = ++refreshVersion.current;
      const epoch = navigation.current.epoch;
      const query = readerQuery.current;
      const applicable = () => {
        if (
          navigation.current.chat !== id ||
          navigation.current.epoch !== epoch ||
          readerQuery.current.key !== query.key ||
          refreshVersion.current !== version
        )
          return false;
        if (document.hidden || navigation.current.destination !== 'story') {
          readerSync.current?.request(0, true);
          return false;
        }
        return true;
      };
      const cached = readerCache.current?.key === query.key ? readerCache.current.detail : null;
      if (!cached) setReaderStatus({ status: 'loading', key: query.key, epoch });
      try {
        const readerInput: EndpointInput<typeof readerEndpoints.readReader> = {
          chatId: id,
          source: cached?.reader?.order[0] || query.source,
          ...(pageSize !== 5 ? { limit: pageSize } : {}),
          ...(incremental && cached?.reader
            ? {
                since: cached.reader.cursor,
                known: cached.reader.order.join(','),
                ...(cached.reader.navigationUnchanged !== undefined
                  ? { navigationCursor: String(cached.reader.cursor) }
                  : {}),
              }
            : {}),
        };
        let value: ReaderDetail;
        let replacementSource: string | undefined;
        try {
          value = await readReader(readerInput);
        } catch (error) {
          if (!applicable()) return;
          if (!cached || !(error instanceof ApiError) || error.status !== 404) throw error;
          const rebasedInput: EndpointInput<typeof readerEndpoints.readReader> = {
            chatId: id,
            ...(pageSize !== 5 ? { limit: pageSize } : {}),
          };
          value = await readReader(rebasedInput);
          if (!applicable()) return;
          replacementSource =
            value.reader.navigation[
              Math.min(cached.reader.start, value.reader.navigation.length - 1)
            ]?.id ?? '';
          if (replacementSource && !value.reader.order.includes(replacementSource)) {
            value = await readReader({ ...rebasedInput, source: replacementSource });
          }
        }
        if (applicable()) {
          const changed = new Set(value.sources.map((source) => source.id));
          const available = new Map(
            [...(cached?.sources ?? []), ...value.sources].map((source) => [source.id, source])
          );
          const merged: ReaderDetail = {
            ...value,
            reader:
              value.reader.navigationUnchanged && cached
                ? { ...value.reader, navigation: cached.reader.navigation }
                : value.reader,
            assets: value.assets ?? cached?.assets ?? [],
            sources: value.reader!.order.map((itemId) => available.get(itemId)!).filter(Boolean),
            jobs: [
              ...(cached?.jobs ?? []).filter(
                (job) =>
                  !changed.has(job.sourceRevision) &&
                  value.reader!.order.includes(job.sourceRevision)
              ),
              ...value.jobs,
            ],
            illustrations: [
              ...(cached?.illustrations ?? []).filter(
                (item) =>
                  !changed.has(item.sourceRevision) &&
                  value.reader!.order.includes(item.sourceRevision)
              ),
              ...(value.illustrations ?? []),
            ],
          };
          let cacheKey = query.key;
          if (replacementSource !== undefined) {
            evictChatReaderCache(id);
            restoredView.current = '';
            clearReadingPosition(storageKeys.readingPosition(id));
            cacheKey = readerCacheKey(id, replacementSource, pageSize);
            readerQuery.current = { ...query, source: replacementSource, key: cacheKey };
            navigate({ kind: 'rebase-source', source: replacementSource });
            const url = new URL(location.href);
            if (replacementSource) url.searchParams.set('source', replacementSource);
            else url.searchParams.delete('source');
            history.replaceState(null, '', url);
          }
          storeCachedReader(cacheKey, merged);
          if (query.source && readerCacheKey(id, query.source, pageSize) !== cacheKey)
            storeCachedReader(readerCacheKey(id, query.source, pageSize), merged);
          readerCache.current = { key: cacheKey, detail: merged };
          setDetail(merged);
          cancelAdjacentPrefetch.current?.();
          const prevPage = merged.reader.previous;
          const nextPage = merged.reader.next;
          if (prevPage || nextPage) {
            cancelAdjacentPrefetch.current = scheduleIdlePrefetch(() => {
              if (navigation.current.chat !== id || navigation.current.destination !== 'story')
                return;
              if (prevPage) prefetchReaderPage(id, prevPage);
              if (nextPage) prefetchReaderPage(id, nextPage);
            });
          }
          if (
            value.runs.some(
              (run) =>
                canDismissReaderRun(run) &&
                run.snapshot.replacement &&
                cached?.runs.some(
                  (previous) =>
                    previous.id === run.id && ['queued', 'running'].includes(previous.status)
                )
            )
          )
            setNotice('다시 쓰기를 취소했어요. 기존 응답은 유지돼요.');
          setReaderStatus({
            status: 'ready',
            key: cacheKey,
            epoch: navigation.current.epoch,
          });
          setChats((old) =>
            old.some((chat) => chat.id === id)
              ? old.map((chat) => (chat.id === id ? value.chat : chat))
              : [value.chat, ...old]
          );
          return true;
        }
      } catch (error) {
        if (applicable())
          setReaderStatus({
            status: 'error',
            key: query.key,
            epoch,
            error: toUiMessage(error),
          });
        throw error;
      }
    },
    [navigate, navigation, pageSize, setChats, setNotice]
  );

  useEffect(() => {
    const warm = selected ? findCachedReader(selected, readerQuery.current.source) : null;
    if (warm && selected) {
      readerCache.current = { key: readerQuery.current.key, detail: warm.detail };
      setDetail(warm.detail);
      setReaderStatus({
        status: 'ready',
        key: readerQuery.current.key,
        epoch: navigation.current.epoch,
      });
    } else {
      readerCache.current = null;
      setDetail(null);
      setReaderStatus({ status: 'idle' });
    }
    readingSourceStore.set('');
    setError(null);
    setNotice(null);
    setConnected(false);
    onResetForChatChange();
    const live = liveStream();
    if (!selected) return;
    let alive = true;
    const sync = createReaderSync({
      refresh: (incremental) => refresh(selected, incremental),
      cursor: () => readerCache.current?.detail.reader.cursor ?? -1,
      onError: (error) => {
        if (readerCache.current?.key === readerQuery.current.key) setCaughtError(error);
      },
      active: navigation.current.destination === 'story' && !document.hidden,
    });
    readerSync.current = sync;
    const visibility = () =>
      sync.setActive(navigation.current.destination === 'story' && !document.hidden);
    document.addEventListener('visibilitychange', visibility);
    const detach = live.attachChat(selected, {
      open() {
        if (alive) setConnected(true);
      },
      error() {
        sync.disconnected();
        if (alive) setConnected(false);
      },
      message(data) {
        if (!alive || navigation.current.chat !== selected) return;
        let message: { kind: string; seq?: number; entityId?: string };
        try {
          message = parseOwnJson(data) as { kind: string; seq?: number; entityId?: string };
        } catch {
          sync.request(0, true);
          return;
        }
        if (message.kind === 'illustration-references.updated' || message.kind === 'snapshot')
          void appQueryClient.invalidateQueries({
            queryKey: queryKeys.illustrationReferences(selected),
          });
        if (
          message.kind === 'native.interaction.requested' ||
          message.kind === 'native.interaction.resolved' ||
          message.kind === 'snapshot' ||
          /^run\.(completed|failed|cancelled|interrupted)$/u.test(message.kind)
        )
          setNativeInteractionRevision((revision) => revision + 1);
        if (message.kind === 'chat.deleted') {
          evictChatReaderCache(selected);
          detach();
          void loadChats().catch((e) => {
            if (alive) setError(e);
          });
          return;
        }
        if (message.kind === 'profile.updated')
          void loadLibrary().catch((e) => {
            if (alive) setLibraryFailure(e);
          });
        sync.request(message.seq ?? 0, message.kind === 'snapshot');
      },
    });
    return () => {
      alive = false;
      cancelAdjacentPrefetch.current?.();
      cancelAdjacentPrefetch.current = null;
      sync.dispose();
      if (readerSync.current === sync) readerSync.current = null;
      document.removeEventListener('visibilitychange', visibility);
      detach();
    };
  }, [
    selected,
    refresh,
    loadChats,
    loadLibrary,
    setError,
    setCaughtError,
    setLibraryFailure,
    setNotice,
    onResetForChatChange,
    navigation,
    readingSourceStore,
  ]);

  useEffect(() => {
    readerSync.current?.setActive(destination === 'story' && !document.hidden);
  }, [destination]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Address changes and committed navigation intents reload the query held by refresh's stable refs.
  useEffect(() => {
    let alive = true;
    const epoch = view.epoch;
    if (selected && destination === 'story') {
      restoredView.current = '';
      let warmHit = readerCache.current?.key === readerQuery.current.key;
      if (!warmHit) {
        const cached = findCachedReader(selected, readerQuery.current.source);
        if (cached) {
          readerCache.current = { key: readerQuery.current.key, detail: cached.detail };
          setDetail(cached.detail);
          setReaderStatus({ status: 'ready', key: readerQuery.current.key, epoch });
          warmHit = true;
        } else {
          setDetail(null);
        }
      }
      if (document.hidden) {
        readerSync.current?.request(0, true);
        return;
      }
      const load = refresh(selected, warmHit);
      readerSync.current?.track(load);
      void load.catch((e) => {
        if (
          alive &&
          navigation.current.epoch === epoch &&
          readerCache.current?.key === readerQuery.current.key
        )
          setError(e);
      });
    }
    return () => {
      alive = false;
    };
  }, [selected, readSource, destination, view.epoch, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Leaving this navigation scope releases its resize observer, even before new content mounts.
  useLayoutEffect(
    () => () => {
      cancelNavigationScroll.current?.();
      cancelNavigationScroll.current = null;
    },
    [viewKey, readSource, destination]
  );

  const activeReadingSource = useRef<HTMLElement | null>(null);
  const capturePosition = useCallback(
    (target: HTMLElement | null) => {
      const node = reader.current;
      if (!node || !selected || navigation.current.epoch !== view.epoch) return null;
      if (target?.matches(THEME_BODY_SCROLL_SELECTOR))
        activeReadingSource.current = target.closest('[data-source-id][data-representation]');
      else if (target === node) activeReadingSource.current = null;
      const active = activeReadingSource.current;
      const preferred =
        active &&
        node.contains(active) &&
        active.getBoundingClientRect().bottom > node.getBoundingClientRect().top &&
        active.getBoundingClientRect().top < node.getBoundingClientRect().bottom
          ? active
          : undefined;
      const location = readerLocation(node, preferred);
      if (restoredView.current === viewKey) {
        const block = localReadingBlock(node, location);
        const position: ReadingPosition = {
          target: readSource,
          source: block?.closest<HTMLElement>('[data-source-id]')?.dataset.sourceId ?? '',
          anchor: block?.dataset.blockAnchor?.split(' ')[0] || '',
          offset: block
            ? block.getBoundingClientRect().top -
              (location?.scrollport ?? node).getBoundingClientRect().top
            : 0,
          top: node.scrollTop,
        };
        writeViewCache(storageKeys.readingPosition(viewKey), position);
        readingSourceStore.set(location?.source.dataset.sourceId ?? '');
      }
      return targetAtReaderLocation(selected, location);
    },
    [selected, view.epoch, viewKey, readSource, reader, navigation, readingSourceStore]
  );

  const readingSync = useReadingSync({
    chatId: destination === 'story' ? selected : '',
    reader,
    capture: capturePosition,
    storageKey: storageKeys.readingPosition(selected),
    onResume: (target) => openTarget(target),
  });

  const savePosition = useCallback(() => {
    if (!readingSync.flushScroll()) capturePosition(null);
  }, [capturePosition, readingSync.flushScroll]);

  const holdNavigationPosition = useCallback(
    (node: HTMLElement, position: ReaderNavigationPosition) => {
      cancelNavigationScroll.current?.();
      const epoch = navigation.current.epoch;
      const query = readerQuery.current.key;
      cancelNavigationScroll.current = retainReaderNavigation(
        node,
        position,
        () =>
          navigation.current.chat === selected &&
          currentView.current === viewKey &&
          navigation.current.epoch === epoch &&
          readerQuery.current.key === query &&
          reader.current === node,
        () => {
          restoredView.current = viewKey;
          const intent = explicitReadingIntent.current;
          if (intent?.chatId === selected) {
            const article = document.getElementById(`source-${intent.sourceId}`);
            if (article && node.contains(article)) {
              explicitReadingIntent.current = null;
              const target = captureReaderLocation(node, selected, article);
              if (target) readingSync.remember(target);
            }
          }
        }
      );
    },
    [selected, viewKey, readingSync.remember, navigation, reader]
  );

  useLayoutEffect(() => {
    if (
      !detail ||
      readerCache.current?.key !== readerQuery.current.key ||
      destination !== 'story' ||
      restoredView.current === viewKey ||
      !reader.current
    )
      return;
    const node = reader.current;
    const saved = readReadingPosition(storageKeys.readingPosition(viewKey));
    const epoch = navigation.current.epoch;
    const frame = requestAnimationFrame(() => {
      if (
        navigation.current.chat !== selected ||
        currentView.current !== viewKey ||
        navigation.current.epoch !== epoch ||
        reader.current !== node
      )
        return;
      const sourceTarget =
        readSource && saved?.target !== readSource
          ? document.getElementById(`source-${readSource}`)
          : null;
      const latest = latestIntent.current;
      if (
        latest?.epoch === navigation.current.epoch &&
        detail.reader.order.includes(latest.source)
      ) {
        holdNavigationPosition(node, { kind: 'end' });
        latestIntent.current = null;
      } else if (
        readerTarget?.chatId === selected &&
        readerTarget.sourceId === readSource &&
        document.getElementById(`source-${readSource}`)
      ) {
        const element = document.getElementById(`source-${readSource}`)!;
        const validHash =
          !readerTarget.contentHash || element.dataset.contentHash === readerTarget.contentHash;
        const changed =
          readerTarget.changedParagraph != null
            ? changedParagraphPosition(detail, readerTarget, readerTarget.changedParagraph)
            : null;
        const anchor = readerTarget.blockAnchor ?? changed?.anchor;
        holdNavigationPosition(node, {
          kind: 'source',
          element,
          ...(validHash && anchor
            ? readerTarget.blockAnchor
              ? { anchor, ratio: readerTarget.offsetRatio ?? 0, fallbackToSource: true }
              : { anchor, ratio: changed?.ratio, share: changed?.share, fallbackToSource: true }
            : {}),
        });
        if (!validHash) setNotice('본문이 바뀌어 해당 장면의 시작으로 이동했어요.');
        if (readerTarget.changedParagraph !== undefined || readerTarget.highlightQuery) {
          arrival.current?.abort();
          arrival.current = new AbortController();
          const signal = arrival.current.signal;
          const source = readSource;
          const highlightQuery = readerTarget.highlightQuery;
          const highlightAnchor = readerTarget.blockAnchor ?? changed?.anchor;
          const findTarget = () =>
            highlightAnchor
              ? (document.getElementById(`block-${source}-${highlightAnchor}`) ??
                document
                  .getElementById(`source-${source}`)
                  ?.querySelector(`[data-block-anchor~="${CSS.escape(highlightAnchor)}"]`) ??
                document.getElementById(`source-${source}`))
              : document.getElementById(`source-${source}`);
          markArrivalWhenShown(findTarget, signal, false);
          if (highlightQuery) {
            requestAnimationFrame(() => {
              if (signal.aborted) return;
              const container = document.getElementById(`source-${source}`);
              if (container) highlightSearchQueryInElement(container, highlightQuery, signal);
            });
          }
          setReaderTarget((current) =>
            current === readerTarget
              ? { ...current, changedParagraph: undefined, highlightQuery: undefined }
              : current
          );
        }
      } else if (sourceTarget && node.contains(sourceTarget)) {
        holdNavigationPosition(node, { kind: 'source', element: sourceTarget });
      } else {
        const article = saved?.source ? document.getElementById(`source-${saved.source}`) : null;
        if (saved?.anchor && article && node.contains(article)) {
          holdNavigationPosition(node, {
            kind: 'source',
            element: article,
            anchor: saved.anchor,
            offset: saved.offset,
            outerTop: saved.top,
          });
        } else node.scrollTop = saved?.top || 0;
      }
      restoredView.current = viewKey;
      requestAnimationFrame(() => {
        if (currentView.current === viewKey && reader.current === node)
          readingSourceStore.set(readerLocation(node)?.source.dataset.sourceId ?? '');
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    detail,
    selected,
    viewKey,
    readSource,
    destination,
    holdNavigationPosition,
    readerTarget,
    navigation,
    reader,
    setNotice,
    setReaderTarget,
    readingSourceStore,
  ]);

  const statusMatchesView =
    readerStatus.status !== 'idle' &&
    readerStatus.key === readerQuery.current.key &&
    readerStatus.epoch === view.epoch;

  return {
    detail,
    setDetail,
    updateCachedDetail,
    readerStatus,
    readerLoading: statusMatchesView && readerStatus.status === 'loading',
    readerLoadError:
      statusMatchesView && readerStatus.status === 'error' ? readerStatus.error : null,
    readingSourceStore,
    connected,
    nativeInteractionRevision,
    currentView,
    refreshVersion,
    restoredView,
    cancelNavigationScroll,
    latestIntent,
    readerQuery,
    readerCache,
    explicitReadingIntent,
    refresh,
    resetCacheForDeletedChat,
    readingSync,
    savePosition,
    holdNavigationPosition,
  };
}
