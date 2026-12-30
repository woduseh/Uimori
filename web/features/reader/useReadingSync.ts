import { readerLocation, THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ReaderTarget } from '../../../core/reader-target.js';
import type { ReadingPosition } from '../../../core/reading-state.js';
import { browserClientId } from '../../lib/browser-client.js';
import { personalWorkspaceEndpoints as endpoints } from '#contracts';
import { callEndpoint, definiteRejection } from '../../lib/api.js';
import { readReadingPosition } from '../story/story-storage.js';
import { readOptionalStorage, writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

function positionIdentity(position: ReadingPosition): string {
  const target = position.target;
  return JSON.stringify([
    target.chatId,
    target.sourceId,
    target.representation,
    target.contentHash ?? null,
    target.blockAnchor ?? null,
    target.offsetRatio ?? null,
  ]);
}

export function captureReaderLocation(
  reader: HTMLElement,
  chatId: string,
  article?: HTMLElement
): ReaderTarget | null {
  return targetAtReaderLocation(chatId, readerLocation(reader, article));
}

export function targetAtReaderLocation(
  chatId: string,
  location: ReturnType<typeof readerLocation>
): ReaderTarget | null {
  if (!location?.source.dataset.sourceId) return null;
  const { source, block, top } = location;
  const rect = block?.getBoundingClientRect();
  const anchor = block?.dataset.blockAnchor?.split(' ')[0];
  return {
    chatId,
    sourceId: source.dataset.sourceId!,
    representation: source.dataset.representation === 'translation' ? 'translation' : 'original',
    ...(source.dataset.contentHash ? { contentHash: source.dataset.contentHash } : {}),
    ...(anchor
      ? {
          blockAnchor: anchor,
          offsetRatio: rect
            ? Math.max(0, Math.min(1, (top - rect.top) / Math.max(1, rect.height)))
            : 0,
        }
      : {}),
  };
}

export function useReadingSync(options: {
  chatId: string;
  reader: RefObject<HTMLDivElement | null>;
  storageKey: string;
  capture: (target: HTMLElement | null) => ReaderTarget | null;
  onResume: (target: ReaderTarget) => void;
}) {
  const [clientId] = useState(browserClientId);
  const key = options.chatId;
  const current = useRef(options);
  current.current = options;
  const acknowledged = useRef(new Map<string, string>());
  const [state, setState] = useState<{
    key: string;
    own: ReadingPosition | null;
    other: ReadingPosition | null;
  }>({ key: '', own: null, other: null });
  const actions = useRef<{
    key: string;
    remember: (target: ReaderTarget) => void;
    offer: (target: ReaderTarget, revision: number) => void;
    flushScroll: () => boolean;
  } | null>(null);
  const pending = useRef<ReaderTarget | null>(null);
  const flushScroll = useCallback(() => actions.current?.flushScroll() ?? false, []);
  const remember = useCallback((target: ReaderTarget) => {
    if (actions.current?.key === target.chatId) actions.current.remember(target);
    else pending.current = target;
  }, []);
  useEffect(() => {
    const { chatId } = current.current;
    if (!chatId) return;
    let alive = true,
      loaded = false,
      saving = false,
      revision = 0;
    let dirty: ReaderTarget | null = null;
    let retryRevision: number | undefined;
    let touched = false;
    let userUntil = 0;
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingScroll: { target: HTMLElement; user: boolean } | undefined;
    let loading: Promise<void> | null = null;
    const controller = new AbortController();
    const load = (): Promise<void> => {
      if (loading) return loading;
      loading = (async () => {
        try {
          const value = await callEndpoint(
            endpoints.readReadingPositions,
            { chatId, clientId },
            AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
          );
          if (!alive) return;
          // A missing response may hide a successful save or a newer save in another tab.
          if (retryRevision !== undefined && (value.own?.revision ?? 0) > retryRevision)
            dirty = null;
          retryRevision = undefined;
          revision = Math.max(revision, value.own?.revision ?? 0);
          loaded = true;
          setState({ key, ...value });
        } catch {}
      })().finally(() => {
        loading = null;
      });
      return loading;
    };
    const save = async () => {
      if (!dirty || saving || !loaded) return;
      const target = dirty;
      const previousRevision = revision;
      dirty = null;
      saving = true;
      let acceptedRevision: number | undefined;
      try {
        const saved = await callEndpoint(
          endpoints.saveReadingPosition,
          { chatId, clientId, target },
          AbortSignal.timeout(5000)
        );
        revision = Math.max(revision, saved.revision);
        acceptedRevision = saved.revision;
        if (alive) setState((old) => (old.key === key ? { ...old, own: saved } : old));
      } catch (cause) {
        if (definiteRejection(cause)) return;
        loaded = false;
        if (!dirty) {
          dirty = target;
          retryRevision = previousRevision;
        }
      } finally {
        saving = false;
        if (
          acceptedRevision !== undefined &&
          dirty &&
          (!alive || document.visibilityState === 'hidden')
        ) {
          if (revision > acceptedRevision) {
            dirty = null;
          } else if (!alive && actions.current?.key === key) {
            actions.current.offer(dirty, acceptedRevision);
            dirty = null;
          } else void save();
        }
      }
    };
    const resync = () => {
      void load().then(() => {
        if (alive) return save();
      });
    };
    const markRead = (target: ReaderTarget) => {
      touched = true;
      dirty = target;
      retryRevision = undefined;
    };
    const rememberTarget = (target: ReaderTarget) => {
      markRead(target);
      if (loaded) void save();
      else if (navigator.onLine) resync();
    };
    const offerTarget = (target: ReaderTarget, previousRevision: number) => {
      if (!alive || touched) return;
      const ready = loading ?? (loaded ? Promise.resolve() : load());
      void ready.then(() => {
        if (!alive || touched || !loaded || revision > previousRevision) return;
        revision = previousRevision;
        rememberTarget(target);
      });
    };
    const seeking = (event: Event) =>
      event.target instanceof Element && event.target.closest('.scene-progress');
    const input = (event: Event) => {
      const node = current.current.reader.current;
      if (node && (event.composedPath().includes(node) || seeking(event)))
        userUntil = performance.now() + 2500;
    };
    const keyboard = (event: KeyboardEvent) => {
      if (seeking(event)) {
        userUntil = performance.now() + 2500;
        return;
      }
      if (
        !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key) ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement
      )
        return;
      userUntil = performance.now() + 2500;
    };
    const captureScroll = () => {
      clearTimeout(scrollTimer);
      scrollTimer = undefined;
      if (!pendingScroll) return false;
      const { target, user } = pendingScroll;
      pendingScroll = undefined;
      const { chatId: currentChat, reader, capture } = current.current;
      if (currentChat !== chatId || !reader.current?.contains(target)) return false;
      const captured = capture(target);
      if (user && captured) markRead(captured);
      return true;
    };
    const scroll = (event: Event) => {
      const node = current.current.reader.current;
      if (!node) return;
      const target = event.target;
      let body: HTMLElement | null = null;
      if (target !== node) {
        if (
          !(target instanceof HTMLElement) ||
          !('uimoriBodyScroll' in target.dataset) ||
          !node.contains(target) ||
          !target.matches(THEME_BODY_SCROLL_SELECTOR)
        )
          return;
        body = target;
      }
      pendingScroll = {
        target: body ?? node,
        user: performance.now() <= userUntil && document.visibilityState === 'visible',
      };
      scrollTimer ??= setTimeout(captureScroll, 150);
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') {
        captureScroll();
        void save();
      } else resync();
    };
    const online = () => {
      if (document.visibilityState === 'visible') resync();
    };
    const pagehide = () => {
      if (!captureScroll() && current.current.chatId === chatId) current.current.capture(null);
      void save();
    };
    actions.current = {
      key,
      remember: rememberTarget,
      offer: offerTarget,
      flushScroll: captureScroll,
    };
    if (pending.current?.chatId === chatId) {
      markRead(pending.current);
      pending.current = null;
    }
    resync();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !dirty) return;
      if (loaded) void save();
      else if (navigator.onLine) resync();
    }, 10_000);
    document.addEventListener('scroll', scroll, { capture: true, passive: true });
    for (const type of ['wheel', 'touchmove', 'pointerdown'])
      document.addEventListener(type, input, { capture: true, passive: true });
    document.addEventListener('keydown', keyboard, true);
    document.addEventListener('visibilitychange', visibility);
    addEventListener('online', online);
    addEventListener('pagehide', pagehide);
    return () => {
      captureScroll();
      alive = false;
      controller.abort();
      clearInterval(timer);
      void save();
      if (actions.current?.key === key) actions.current = null;
      document.removeEventListener('scroll', scroll, true);
      for (const type of ['wheel', 'touchmove', 'pointerdown'])
        document.removeEventListener(type, input, true);
      document.removeEventListener('keydown', keyboard, true);
      document.removeEventListener('visibilitychange', visibility);
      removeEventListener('online', online);
      removeEventListener('pagehide', pagehide);
    };
  }, [key, clientId]);
  const other =
    state.key === key && state.other && (!state.own || state.other.updatedAt > state.own.updatedAt)
      ? state.other
      : null;
  const candidate =
    other ??
    (state.key === key && !readReadingPosition(options.storageKey)?.source ? state.own : null);
  const acknowledgmentKey = storageKeys.readingSuggestion(key);
  let acknowledgedIdentity = acknowledged.current.get(key);
  if (acknowledgedIdentity === undefined)
    acknowledgedIdentity = readOptionalStorage('session', acknowledgmentKey) ?? undefined;
  const resume =
    candidate && positionIdentity(candidate) !== acknowledgedIdentity ? candidate : null;
  const acknowledge = () => {
    if (!resume) return;
    const identity = positionIdentity(resume);
    acknowledged.current.set(key, identity);
    writeOptionalStorage('session', acknowledgmentKey, identity);
    setState((old) => ({ ...old }));
  };
  return {
    flushScroll,
    remember,
    other: resume,
    resumeOrigin: other ? ('other-device' as const) : ('saved' as const),
    resumeLabel: other ? '다른 기기에서 이어 읽기' : '저장된 위치에서 이어 읽기',
    resumeOther: () => {
      if (resume) {
        acknowledge();
        current.current.onResume(resume.target);
      }
    },
    dismiss: acknowledge,
  };
}
