import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { visibleTranslationJob } from '../../../core/translation-display.js';
import type { Job, Source } from '../../../core/types.js';
import { writeOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { registerSceneInteraction } from './reader-interaction-hub.js';
import type { ReaderNavigationTarget } from './reader-navigation.js';
import { deriveSceneRepresentation } from './scene-representation.js';
import type { ReaderMode } from './scene-text-draft.js';
import {
  type AnchorPosition,
  currentAnchor,
  initialMode,
  restoreScrollAnchor,
  selectionInside,
} from './source-reader-dom.js';
import type { SourceReaderEnv } from './SourceReaderEnvContext.js';
import { useSceneTextEditing } from './useSceneTextEditing.js';

export function useSceneReading({
  source,
  jobs,
  readerTarget,
  translationRequestPending,
  onEditingChange,
}: {
  source: Source;
  jobs: readonly Job[];
  readerTarget?: ReaderNavigationTarget;
  translationRequestPending: boolean;
  onEditingChange: SourceReaderEnv['onEditingChange'];
}) {
  const container = useRef<HTMLElement>(null);
  const restoreAnchor = useRef<AnchorPosition | undefined>(undefined);
  const [mode, setMode] = useState<ReaderMode>(() =>
    initialMode(source.id, !!visibleTranslationJob(source, jobs)?.result)
  );

  const representation = useMemo(
    () => deriveSceneRepresentation({ source, jobs, mode, translationRequestPending }),
    [source, jobs, mode, translationRequestPending]
  );
  const { displayTranslation, translationActive } = representation;
  const editorSession = useSceneTextEditing({
    source,
    displayTranslation,
    mode,
    container,
    onEditingChange,
  });
  const { editor } = editorSession;
  const interacted = useRef(false);
  const [requestEditing, setRequestEditing] = useState(false);
  const onRequestEditing = useCallback(
    (editing: boolean) => {
      if (editing) interacted.current = true;
      setRequestEditing(editing);
      onEditingChange?.(`${source.id}:request`, editing);
    },
    [onEditingChange, source.id]
  );

  useEffect(() => {
    const node = container.current;
    const onVisible = readerTarget?.onVisible;
    if (!node || !onVisible || readerTarget.representation !== mode) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      onVisible();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [mode, readerTarget]);

  const appliedTarget = useRef<ReaderNavigationTarget | undefined>(undefined);
  const targetTranslationAvailable = !!displayTranslation?.result;
  const translationPreviouslyAvailable = useRef(targetTranslationAvailable);
  const [translationReady, setTranslationReady] = useState(false);
  const sceneVisible = useRef(false);

  useEffect(() => {
    const justCompleted = !translationPreviouslyAvailable.current && targetTranslationAvailable;
    translationPreviouslyAvailable.current = targetTranslationAvailable;
    if (!justCompleted || readerTarget?.sourceId === source.id) return;
    try {
      if (sessionStorage.getItem(storageKeys.readerMode(source.id))) return;
      if (localStorage.getItem(storageKeys.readingLanguage) === 'original') return;
    } catch {
      return;
    }
    const node = container.current;
    if (sceneVisible.current && (interacted.current || editor || (node && selectionInside(node)))) {
      setTranslationReady(true);
      return;
    }
    restoreAnchor.current = currentAnchor(container.current);
    setMode('translation');
  }, [readerTarget?.sourceId, source.id, targetTranslationAvailable, editor]);
  useEffect(() => {
    if (translationActive) interacted.current = false;
  }, [translationActive]);
  useEffect(() => {
    const node = container.current;
    const scrollport = node?.closest<HTMLElement>('[data-reader-scrollport]');
    if (!node || !scrollport) return;
    return registerSceneInteraction(
      scrollport,
      node,
      () => {
        interacted.current = true;
      },
      (visible) => {
        sceneVisible.current = visible;
      }
    );
  }, []);
  useLayoutEffect(() => {
    if (appliedTarget.current === readerTarget) return;
    appliedTarget.current = readerTarget;
    if (readerTarget?.sourceId === source.id)
      setMode(
        readerTarget.representation === 'translation' && targetTranslationAvailable
          ? 'translation'
          : 'original'
      );
  }, [readerTarget, source.id, targetTranslationAvailable]);
  useEffect(() => {
    if (editor) interacted.current = true;
  }, [editor]);

  const previousHash = useRef(source.hash);
  useLayoutEffect(() => {
    if (previousHash.current === source.hash) return;
    previousHash.current = source.hash;
    if (!targetTranslationAvailable) setMode('original');
  }, [source.hash, targetTranslationAvailable]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore the captured scroll anchor after a reader mode or source hash change.
  useLayoutEffect(() => {
    const previous = restoreAnchor.current;
    restoreAnchor.current = undefined;
    if (!previous) return;
    restoreScrollAnchor(container.current, previous);
  }, [mode, source.hash, displayTranslation?.translationLayout?.textHash]);

  const switchMode = (next: ReaderMode) => {
    setTranslationReady(false);
    if (next === mode) return;
    restoreAnchor.current = currentAnchor(container.current);
    setMode(next);
    writeOptionalStorage('session', storageKeys.readerMode(source.id), next);
  };
  return {
    container,
    mode,
    representation,
    editorSession,
    requestEditing,
    onRequestEditing,
    switchMode,
    translationReady,
    restoreAnchor,
  };
}
