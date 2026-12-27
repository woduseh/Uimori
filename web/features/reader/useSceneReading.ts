import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { visibleTranslationJob } from '../../../core/translation-display.js';
import type { Job, Source } from '../../../core/types.js';
import { writeOptionalStorage } from '../../lib/optional-storage.js';
import { readReadingLanguage } from '../../lib/presentation-settings.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { readerViewport } from '../settings/theme-body-scroll.js';
import { useOptionalPresentation } from '../workspace/PresentationContext.js';
import { registerSceneInteraction } from './reader-interaction-hub.js';
import type { ReaderNavigationTarget } from './reader-navigation.js';
import { deriveSceneRepresentation } from './scene-representation.js';
import type { ReaderMode } from './scene-text-draft.js';
import {
  type AnchorPosition,
  currentAnchor,
  initialMode,
  restoreScrollAnchor,
  savedMode,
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
  const beforeSwitch = useRef<AnchorPosition | undefined>(undefined);
  const returnPoint = useRef<{ anchor: AnchorPosition; index: number; top: number } | undefined>(
    undefined
  );
  const readingLanguage = useOptionalPresentation()?.readingLanguage ?? readReadingLanguage();
  const [mode, setMode] = useState<ReaderMode>(() =>
    initialMode(source.id, !!visibleTranslationJob(source, jobs)?.result, readingLanguage)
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

  const requestedMode =
    readerTarget?.sourceId === source.id ? readerTarget.representation : undefined;
  useEffect(() => {
    const node = container.current;
    const onVisible = readerTarget?.onVisible;
    if (!node || !onVisible || (requestedMode && requestedMode !== mode)) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      onVisible();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [mode, readerTarget, requestedMode]);

  const appliedTarget = useRef<ReaderNavigationTarget | undefined>(undefined);
  const targetTranslationAvailable = !!displayTranslation?.result;
  const translationPreviouslyAvailable = useRef(targetTranslationAvailable);
  const [translationReady, setTranslationReady] = useState(false);
  const sceneVisible = useRef(false);

  const previousLanguage = useRef(readingLanguage);
  useLayoutEffect(() => {
    if (editor || requestEditing || previousLanguage.current === readingLanguage) return;
    previousLanguage.current = readingLanguage;
    if (requestedMode || savedMode(source.id)) return;
    setTranslationReady(false);
    if (!targetTranslationAvailable || mode === readingLanguage) return;
    // All scenes can change height together. Only the current passage owns the scroll position.
    const node = container.current;
    const reader = node?.closest<HTMLElement>('[data-reader-scrollport]');
    if (sceneVisible.current && reader && readerViewport(reader)?.source === node)
      restoreAnchor.current = currentAnchor(node);
    setMode(readingLanguage);
  }, [
    readingLanguage,
    editor,
    requestEditing,
    requestedMode,
    source.id,
    targetTranslationAvailable,
    mode,
  ]);

  useEffect(() => {
    const justCompleted = !translationPreviouslyAvailable.current && targetTranslationAvailable;
    translationPreviouslyAvailable.current = targetTranslationAvailable;
    if (!justCompleted || requestedMode || readingLanguage === 'original' || savedMode(source.id))
      return;
    const node = container.current;
    if (
      editor ||
      requestEditing ||
      (sceneVisible.current && (interacted.current || (node && selectionInside(node))))
    ) {
      setTranslationReady(true);
      return;
    }
    if (sceneVisible.current) restoreAnchor.current = currentAnchor(node);
    setMode('translation');
  }, [
    requestedMode,
    readingLanguage,
    source.id,
    targetTranslationAvailable,
    editor,
    requestEditing,
  ]);
  useEffect(() => {
    if (translationActive) interacted.current = false;
  }, [translationActive]);
  const switchMode = (next: ReaderMode) => {
    setTranslationReady(false);
    if (next === mode) return;
    const here = currentAnchor(container.current);
    const back = returnPoint.current;
    // Mapping between unequal paragraph counts is lossy. For an immediate
    // round trip reuse the exact anchor, unless the reader moved meanwhile.
    restoreAnchor.current =
      here && back && here.index === back.index && Math.abs(here.top - back.top) < 1
        ? back.anchor
        : here;
    beforeSwitch.current = here;
    setMode(next);
    writeOptionalStorage('session', storageKeys.readerMode(source.id), next);
  };
  // The navigator switches saved text in place. Never route this shortcut
  // through the header action, which can also start a new translation.
  const toggleTranslation = useStableHandler(() => {
    if (representation.validTranslation && !editor && !requestEditing)
      switchMode(mode === 'original' ? 'translation' : 'original');
  });
  useEffect(() => {
    const node = container.current;
    const scrollport = node?.closest<HTMLElement>('[data-reader-scrollport]');
    if (!node || !scrollport) return;
    return registerSceneInteraction(scrollport, node, {
      onInteract() {
        interacted.current = true;
      },
      onVisibilityChange(visible) {
        sceneVisible.current = visible;
      },
      toggleTranslation,
    });
  }, [toggleTranslation]);
  useLayoutEffect(() => {
    if (appliedTarget.current === readerTarget || editor || requestEditing) return;
    // A completion notification may arrive before the reader cache refreshes.
    if (requestedMode === 'translation' && !targetTranslationAvailable) return;
    appliedTarget.current = readerTarget;
    if (requestedMode) setMode(requestedMode);
  }, [readerTarget, requestedMode, targetTranslationAvailable, editor, requestEditing]);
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
    const restored = previous && restoreScrollAnchor(container.current, previous);
    const from = beforeSwitch.current;
    beforeSwitch.current = undefined;
    returnPoint.current = from && restored && { anchor: from, ...restored };
  }, [mode, source.hash, displayTranslation?.translationLayout?.textHash]);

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
