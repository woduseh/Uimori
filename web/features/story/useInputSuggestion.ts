import {
  INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS,
  INPUT_SUGGESTION_MAX_AVOID,
  INPUT_SUGGESTION_MAX_TURNS,
  readerEndpoints,
  type StoredInputSuggestionSlot,
  type StoredInputSuggestions,
  type SuggestInput,
} from '#contracts';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import type { ChatTurnFrameState } from '../../../core/narrative-ledger.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { isImeCompositionEvent } from '../../lib/keyboard-submit.js';
import { readOptionalJson, writeOptionalStorage } from '../../lib/optional-storage.js';
import { appQueryClient, queryKeys, refetchInvalidatedOnFocus } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { isModelSelectable } from '../providers/model-selection.js';
import { recordSuggestionEvent, useInputSuggestionSettings } from './input-suggestion-settings.js';
import type { StoryState } from './useStory.js';

const DELAY_MS = 2_500;

type SlotKind = 'empty' | 'draft';

type Pending = {
  key: string;
  chatId: string;
  sourceId: string;
  sourceHash: string;
  kind: SlotKind;
  expectedDraft: string;
  priorUpdatedAt: string | null;
  controller: AbortController;
};

type NoteState = {
  key: string;
  expectedDraft: string;
  note: string;
};

type StoredUiState = {
  updatedAt: string;
  draftPrefix: string;
  collapsed: boolean;
  index: number;
  dismissedStatSent?: boolean;
};

function readUiState(storageKey: string): StoredUiState | null {
  if (!storageKey) return null;
  const raw = readOptionalJson('session', storageKey, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.updatedAt !== 'string' ||
    typeof obj.draftPrefix !== 'string' ||
    typeof obj.collapsed !== 'boolean' ||
    typeof obj.index !== 'number' ||
    !Number.isInteger(obj.index) ||
    obj.index < 0
  ) {
    return null;
  }
  return {
    updatedAt: obj.updatedAt,
    draftPrefix: obj.draftPrefix,
    collapsed: obj.collapsed,
    index: obj.index,
    dismissedStatSent: obj.dismissedStatSent === true,
  };
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index));
}

function applyStoredSlotToCache(
  chatId: string,
  sourceId: string,
  sourceHash: string,
  kind: SlotKind,
  slot: StoredInputSuggestionSlot
) {
  appQueryClient.setQueryData<StoredInputSuggestions>(
    queryKeys.inputSuggestion(chatId, sourceId),
    (previous) => {
      const sameSource =
        previous && previous.sourceId === sourceId && previous.sourceHash === sourceHash;
      return {
        sourceId,
        sourceHash,
        empty: kind === 'empty' ? slot : sameSource ? previous.empty : null,
        draft: kind === 'draft' ? slot : sameSource ? previous.draft : null,
      };
    }
  );
}

export function useInputSuggestion(
  s: StoryState,
  {
    data: frame,
    refetch: refetchFrame,
    isError: frameError,
  }: Pick<UseQueryResult<ChatTurnFrameState>, 'data' | 'refetch' | 'isError'>,
  blocked: boolean,
  preferTranslation = true
) {
  const { data: settings } = useInputSuggestionSettings();
  const effectiveModelId =
    settings?.modelSource === 'follow-main'
      ? (s.detail?.profile?.pinned?.mainModel?.id ?? s.promptWorkspace?.modelRoutes.main?.id)
      : settings?.model?.id;
  const model = s.library?.models.find((item) => item.id === effectiveModelId);
  const chat = s.detail?.chat;
  const source = s.detail?.sources.find((entry) => entry.id === chat?.headRevision);
  const draftText = useSyncExternalStore(s.composerDraft.subscribe, () => s.composerDraft.read());
  const empty = !draftText;
  const draftPrefixCandidate =
    !empty &&
    draftText.trim().length > 0 &&
    [...draftText].length <= INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS;
  const baseEligible =
    !!settings &&
    settings.mode !== 'off' &&
    !!model &&
    !!s.library &&
    isModelSelectable(model, s.library.models, s.library.connections) &&
    !!chat &&
    chat.id === s.selected &&
    !!source &&
    source.chatId === chat.id &&
    source.sceneContext?.sceneEnabled !== false &&
    s.destination === 'story' &&
    !blocked &&
    !s.reuseBlocked &&
    !s.queuedRequest &&
    !s.imagesDecoding &&
    !s.draftImages.length &&
    !s.inputTranslation.busy &&
    !s.loreContextReset;
  const eligible = baseEligible && (empty || draftPrefixCandidate);
  // The reader and frame arrive independently after run.completed. Match the head:
  // the frame revision only advances when a direction or defaults change.
  const sceneOverrides = frame?.defaults.sceneOverrides;
  const waitingForFrame =
    eligible &&
    !frameError &&
    (!frame || frame.chatId !== chat.id || frame.chatHeadRevision !== source.id);
  const ready =
    eligible &&
    !!frame &&
    !frameError &&
    !waitingForFrame &&
    sceneOverrides?.[source.id]?.kind !== 'omitted' &&
    !(frame.directionActiveForHead && frame.direction?.timeAnchor);
  const waitingHead = waitingForFrame ? source.id : null;
  useEffect(() => {
    // Reuse an in-flight read, or refresh a stale cache after a missed live event.
    if (waitingHead) void refetchFrame({ cancelRefetch: false });
  }, [waitingHead, refetchFrame]);

  const storedEnabled = Boolean(
    settings &&
      settings.mode !== 'off' &&
      chat &&
      chat.id === s.selected &&
      source &&
      source.chatId === chat.id &&
      s.destination === 'story'
  );
  const storedQuery = useQuery({
    queryKey:
      chat && source
        ? queryKeys.inputSuggestion(chat.id, source.id)
        : (['input-suggestion', '', ''] as const),
    queryFn: ({ signal }) =>
      callEndpoint(
        readerEndpoints.readInputSuggestions,
        { chatId: chat!.id, sourceId: source!.id },
        signal
      ),
    enabled: storedEnabled,
    refetchOnWindowFocus: refetchInvalidatedOnFocus,
  });

  const scope: Omit<SuggestInput, 'trigger'> | null = ready
    ? {
        chatId: chat.id,
        sourceId: source.id,
        sourceHash: source.hash,
        contextRevision: source.sceneContext?.revision ?? 0,
        frameRevision: frame.revision,
        settingsRevision: chat.settingsRevision,
        suggestionRevision: settings.revision,
      }
    : null;
  const key = scope
    ? JSON.stringify([
        scope,
        s.viewEpoch,
        s.detail?.profile?.revision,
        settings?.modelSource === 'follow-main' ? s.promptWorkspace?.revision : null,
        model?.id,
        model?.revision,
        preferTranslation,
        s.sources
          .filter(
            (item) =>
              item.sceneContext?.sceneEnabled !== false &&
              sceneOverrides?.[item.id]?.kind !== 'omitted'
          )
          .slice(-INPUT_SUGGESTION_MAX_TURNS)
          .map((item) => [item.id, item.hash, item.sceneContext?.revision]),
      ])
    : '';

  const [pendingState, setPendingState] = useState<{ key: string; expectedDraft: string } | null>(
    null
  );
  const [noteState, setNoteState] = useState<NoteState | null>(null);
  const [uiByKey, setUiByKey] = useState<Record<string, StoredUiState>>({});
  const [abortedSlots, setAbortedSlots] = useState<Record<string, string | null>>({});
  const [isComposing, setIsComposing] = useState(false);

  const timer = useRef<number | null>(null);
  const pendingAuto = useRef<{ runId: string; epoch: number } | null>(null);
  const pending = useRef<Pending | null>(null);
  const composing = useRef(false);
  const runId = source?.runId;
  const submitting = s.submitting.includes(s.viewKey);
  const takeTarget = s.takeSuggestionTarget;

  const slotKind: SlotKind = empty ? 'empty' : 'draft';
  const uiStorageKey =
    chat && source ? storageKeys.inputSuggestionUi(chat.id, source.id, slotKind) : '';
  const storedData =
    storedQuery.data &&
    source &&
    storedQuery.data.sourceId === source.id &&
    storedQuery.data.sourceHash === source.hash
      ? storedQuery.data
      : null;
  const matchedSlot: StoredInputSuggestionSlot | null = !storedData
    ? null
    : empty
      ? storedData.empty
      : storedData.draft && storedData.draft.draftPrefix === draftText
        ? storedData.draft
        : null;

  const rawUi = uiStorageKey ? (uiByKey[uiStorageKey] ?? readUiState(uiStorageKey)) : null;
  const matchingUi =
    rawUi &&
    matchedSlot &&
    rawUi.updatedAt === matchedSlot.updatedAt &&
    rawUi.draftPrefix === matchedSlot.draftPrefix
      ? rawUi
      : null;

  const abortBaseline = uiStorageKey ? abortedSlots[uiStorageKey] : undefined;
  const suppressedByAbort = Boolean(
    matchedSlot &&
      abortBaseline !== undefined &&
      matchedSlot.updatedAt !== abortBaseline &&
      !matchingUi
  );

  const setSlotUi = useStableHandler((targetKey: string, next: StoredUiState) => {
    if (!targetKey) return;
    writeOptionalStorage('session', targetKey, JSON.stringify(next));
    setUiByKey((prev) => ({ ...prev, [targetKey]: next }));
  });

  const clearAbortedSlot = useStableHandler((targetKey: string) => {
    if (!targetKey) return;
    setAbortedSlots((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  });

  // Persist suppression when a request aborted by user typing finishes on the server anyway.
  useEffect(() => {
    if (!suppressedByAbort || !matchedSlot || !uiStorageKey) return;
    setSlotUi(uiStorageKey, {
      updatedAt: matchedSlot.updatedAt,
      draftPrefix: matchedSlot.draftPrefix,
      collapsed: true,
      index: clampIndex(matchedSlot.activeIndex, matchedSlot.items.length),
      dismissedStatSent: true,
    });
    clearAbortedSlot(uiStorageKey);
  }, [suppressedByAbort, matchedSlot, uiStorageKey, setSlotUi, clearAbortedSlot]);

  const busy =
    pendingState !== null && pendingState.key === key && pendingState.expectedDraft === draftText;
  const validSlot = ready && matchedSlot ? matchedSlot : null;
  const isCollapsed = !validSlot || suppressedByAbort || matchingUi?.collapsed === true;
  const visibleSlot = validSlot && !isCollapsed && !busy && !isComposing ? validSlot : null;
  const activeIndex = validSlot
    ? clampIndex(matchingUi ? matchingUi.index : validSlot.activeIndex, validSlot.items.length)
    : 0;
  const savedCount = validSlot && isCollapsed && !busy && !isComposing ? validSlot.items.length : 0;
  const note =
    !busy && noteState && noteState.key === key && noteState.expectedDraft === draftText
      ? noteState.note
      : undefined;

  const cancelTimer = useStableHandler(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  });

  const cancelAuto = useStableHandler(() => {
    cancelTimer();
    pendingAuto.current = null;
    if (waitingForFrame && !!runId) takeTarget(runId, settings.revision);
  });

  const abortPending = useStableHandler((suppressArrival: boolean) => {
    const active = pending.current;
    if (!active) return;
    pending.current = null;
    active.controller.abort();
    setPendingState(null);
    if (suppressArrival) {
      const targetUiKey = storageKeys.inputSuggestionUi(
        active.chatId,
        active.sourceId,
        active.kind
      );
      setAbortedSlots((prev) => ({ ...prev, [targetUiKey]: active.priorUpdatedAt }));
    }
    recordSuggestionEvent('discarded');
  });

  const currentForDraft = useStableHandler(
    (expectedKey: string, expectedDraft: string, requireVisible = true) => {
      const field = s.input.current;
      return (
        !!expectedKey &&
        expectedKey === key &&
        (!requireVisible || !document.hidden) &&
        !composing.current &&
        !!field &&
        field.value === expectedDraft &&
        s.composerDraft.read() === expectedDraft &&
        !field.closest('form[hidden]')
      );
    }
  );

  const dismiss = useStableHandler(() => {
    cancelTimer();
    if (pending.current) {
      abortPending(true);
    }
    if (visibleSlot && uiStorageKey) {
      const alreadyDismissed =
        matchingUi?.updatedAt === visibleSlot.updatedAt && matchingUi.dismissedStatSent === true;
      setSlotUi(uiStorageKey, {
        updatedAt: visibleSlot.updatedAt,
        draftPrefix: visibleSlot.draftPrefix,
        collapsed: true,
        index: activeIndex,
        dismissedStatSent: true,
      });
      if (!alreadyDismissed) recordSuggestionEvent('dismissed');
    }
    setNoteState(null);
  });

  const reopen = useStableHandler(() => {
    if (!validSlot || !uiStorageKey) return;
    clearAbortedSlot(uiStorageKey);
    setNoteState(null);
    setSlotUi(uiStorageKey, {
      updatedAt: validSlot.updatedAt,
      draftPrefix: validSlot.draftPrefix,
      collapsed: false,
      index: activeIndex,
      dismissedStatSent: matchingUi?.dismissedStatSent ?? false,
    });
    s.input.current?.focus({ preventScroll: true });
  });

  const request = useStableHandler(
    async (
      trigger: SuggestInput['trigger'],
      options?: { avoid?: string[]; draftPrefix?: string; isReroll?: boolean }
    ) => {
      cancelTimer();
      pendingAuto.current = null;
      const expectedDraft = trigger === 'manual' ? (options?.draftPrefix ?? '') : '';
      const targetKind: SlotKind = expectedDraft.length > 0 ? 'draft' : 'empty';
      const existingSlot =
        targetKind === 'empty'
          ? (storedData?.empty ?? null)
          : storedData?.draft && storedData.draft.draftPrefix === expectedDraft
            ? storedData.draft
            : null;
      if (
        !scope ||
        pending.current ||
        (!options?.isReroll && existingSlot) ||
        !currentForDraft(key, expectedDraft, true) ||
        document.querySelector('dialog[open]')
      )
        return;

      const targetUiKey = storageKeys.inputSuggestionUi(scope.chatId, scope.sourceId, targetKind);
      clearAbortedSlot(targetUiKey);

      const call: Pending = {
        key,
        chatId: scope.chatId,
        sourceId: scope.sourceId,
        sourceHash: scope.sourceHash,
        kind: targetKind,
        expectedDraft,
        priorUpdatedAt: existingSlot?.updatedAt ?? null,
        controller: new AbortController(),
      };
      pending.current = call;
      setNoteState(null);
      setPendingState({ key, expectedDraft });
      let items: string[] = [];
      let storedSlot: StoredInputSuggestionSlot | null = null;
      let message = '이번에는 떠오르는 제안이 없어요.';
      try {
        const result = await callEndpoint(
          readerEndpoints.suggestInput,
          {
            ...scope,
            trigger,
            preferTranslation,
            ...(options?.avoid?.length ? { avoid: options.avoid } : {}),
            ...(trigger === 'manual' && expectedDraft.trim() ? { draftPrefix: expectedDraft } : {}),
          },
          call.controller.signal
        );
        items = result.suggestions.length
          ? result.suggestions
          : result.suggestion
            ? [result.suggestion]
            : [];
        storedSlot = result.stored ?? null;
      } catch (error) {
        message = toUiMessage(error, '다음 입력을 제안하지 못했어요.');
      }
      if (pending.current !== call) return;
      pending.current = null;
      setPendingState(null);

      const canPresent =
        currentForDraft(call.key, call.expectedDraft, false) &&
        !document.querySelector('dialog[open]');

      if (!items.length) {
        if (storedSlot) {
          applyStoredSlotToCache(
            call.chatId,
            call.sourceId,
            call.sourceHash,
            call.kind,
            storedSlot
          );
        }
        recordSuggestionEvent('discarded');
        if (trigger === 'manual' && currentForDraft(call.key, call.expectedDraft, false)) {
          setNoteState({ key: call.key, expectedDraft: call.expectedDraft, note: message });
        }
        return;
      }

      const finalSlot: StoredInputSuggestionSlot = storedSlot ?? {
        draftPrefix: call.expectedDraft,
        items,
        activeIndex: 0,
        updatedAt: new Date().toISOString(),
      };
      applyStoredSlotToCache(call.chatId, call.sourceId, call.sourceHash, call.kind, finalSlot);

      if (!canPresent) {
        setSlotUi(targetUiKey, {
          updatedAt: finalSlot.updatedAt,
          draftPrefix: finalSlot.draftPrefix,
          collapsed: true,
          index: clampIndex(finalSlot.activeIndex, finalSlot.items.length),
          dismissedStatSent: false,
        });
        recordSuggestionEvent('discarded');
        return;
      }

      setSlotUi(targetUiKey, {
        updatedAt: finalSlot.updatedAt,
        draftPrefix: finalSlot.draftPrefix,
        collapsed: false,
        index: clampIndex(finalSlot.activeIndex, finalSlot.items.length),
        dismissedStatSent: false,
      });
      recordSuggestionEvent('shown');
    }
  );

  const hasStoredEmpty = useStableHandler(() => Boolean(storedData?.empty));

  const canDismissOnEscape = useStableHandler(() =>
    Boolean(
      visibleSlot ||
        pending.current ||
        timer.current !== null ||
        pendingAuto.current ||
        waitingForFrame ||
        note
    )
  );

  const scheduleAuto = useStableHandler((targetKey: string, targetRunId: string) => {
    cancelTimer();
    if (
      settings?.mode !== 'auto' ||
      !currentForDraft(targetKey, '', true) ||
      pending.current ||
      hasStoredEmpty()
    )
      return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (
        pendingAuto.current?.runId === targetRunId &&
        pendingAuto.current.epoch === s.viewEpoch &&
        currentForDraft(targetKey, '', true) &&
        !hasStoredEmpty()
      ) {
        pendingAuto.current = null;
        void request('auto');
      }
    }, DELAY_MS);
  });

  // Reset pending auto run only when the active head runId or view epoch changes (not incidental frame/key ticks).
  useLayoutEffect(() => {
    if (
      pendingAuto.current &&
      (pendingAuto.current.runId !== runId || pendingAuto.current.epoch !== s.viewEpoch)
    ) {
      pendingAuto.current = null;
    }
  }, [runId, s.viewEpoch]);

  // Abort in-flight requests when the draft diverges, while preserving already-stored suggestions
  // across typing mistakes, tab switches, chat navigation, and reloads.
  useLayoutEffect(() => {
    if (!key && !waitingHead) return;
    const onDraftChange = () => {
      const currentDraft = s.composerDraft.read();
      if (currentDraft) {
        cancelAuto();
      }
      if (pending.current && pending.current.expectedDraft !== currentDraft) {
        abortPending(true);
      }
      setNoteState((prev) => (prev && prev.expectedDraft !== currentDraft ? null : prev));
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        // Pause the delayed timer while hidden so we never fire a paid call in a background tab,
        // while preserving eligibility and any saved proposals for when the user returns.
        cancelTimer();
      } else if (
        runId &&
        pendingAuto.current?.runId === runId &&
        pendingAuto.current.epoch === s.viewEpoch &&
        key
      ) {
        scheduleAuto(key, runId);
      }
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      const withinComposer =
        target === document.body ||
        (target instanceof Element &&
          Boolean(target.closest('.composer')) &&
          !target.closest('details[open]'));
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !isImeCompositionEvent(event) &&
        withinComposer &&
        !document.querySelector('dialog[open]') &&
        canDismissOnEscape()
      ) {
        cancelAuto();
        dismiss();
      }
    };
    const unsubscribe = s.composerDraft.subscribe(onDraftChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('keydown', dismissOnEscape);
    if (
      runId &&
      pendingAuto.current?.runId === runId &&
      pendingAuto.current.epoch === s.viewEpoch &&
      key &&
      !document.hidden
    ) {
      scheduleAuto(key, runId);
    }
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('keydown', dismissOnEscape);
      cancelTimer();
      if (pending.current) abortPending(false);
    };
  }, [
    key,
    runId,
    s.viewEpoch,
    waitingHead,
    s.composerDraft,
    canDismissOnEscape,
    dismiss,
    abortPending,
    cancelAuto,
    cancelTimer,
    scheduleAuto,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: composition belongs to one mounted editor.
  useLayoutEffect(() => {
    composing.current = false;
    setIsComposing(false);
  }, [s.viewKey]);

  const storedEmptyPresent = Boolean(storedData?.empty);
  useLayoutEffect(() => {
    if (
      !runId ||
      submitting ||
      waitingForFrame ||
      !key ||
      !takeTarget(runId, settings?.revision ?? -1)
    )
      return;
    if (settings?.mode !== 'auto' || pending.current || storedEmptyPresent) return;
    if (!currentForDraft(key, '', false)) return;
    pendingAuto.current = { runId, epoch: s.viewEpoch };
    if (!document.hidden) {
      scheduleAuto(key, runId);
    }
  }, [
    key,
    runId,
    s.viewEpoch,
    submitting,
    waitingForFrame,
    settings?.mode,
    settings?.revision,
    storedEmptyPresent,
    takeTarget,
    currentForDraft,
    scheduleAuto,
  ]);

  function stepCandidate(delta: number) {
    if (!visibleSlot || visibleSlot.items.length < 2 || !uiStorageKey) return false;
    const nextIndex = (activeIndex + delta + visibleSlot.items.length) % visibleSlot.items.length;
    setSlotUi(uiStorageKey, {
      updatedAt: visibleSlot.updatedAt,
      draftPrefix: visibleSlot.draftPrefix,
      collapsed: false,
      index: nextIndex,
      dismissedStatSent: matchingUi?.dismissedStatSent ?? false,
    });
    return true;
  }

  function accept() {
    if (!visibleSlot || !uiStorageKey) return false;
    if (!currentForDraft(key, visibleSlot.draftPrefix, false)) return false;
    const chosen = visibleSlot.items[activeIndex];
    if (!chosen) return false;
    // Mark collapsed before writing into the composer draft so accepting is never
    // treated as typing over the proposal and clearing the draft later keeps it tucked away.
    setSlotUi(uiStorageKey, {
      updatedAt: visibleSlot.updatedAt,
      draftPrefix: visibleSlot.draftPrefix,
      collapsed: true,
      index: activeIndex,
      dismissedStatSent: true,
    });
    if (!s.acceptInputSuggestion(chosen, visibleSlot.draftPrefix)) {
      recordSuggestionEvent('dismissed');
      return false;
    }
    return true;
  }

  const reroll = useStableHandler(() => {
    if (!visibleSlot) return;
    const avoid = visibleSlot.items.slice(-INPUT_SUGGESTION_MAX_AVOID);
    const expectedDraft = visibleSlot.draftPrefix;
    recordSuggestionEvent('dismissed');
    s.input.current?.focus({ preventScroll: true });
    void request('manual', { avoid, draftPrefix: expectedDraft, isReroll: true });
  });

  const displayedItems = visibleSlot ? visibleSlot.items : [];
  const displayedIndex = visibleSlot ? activeIndex : 0;
  const displayedText = visibleSlot ? displayedItems[displayedIndex] : undefined;
  const isDraftMode = Boolean(visibleSlot && visibleSlot.draftPrefix.length > 0);

  return {
    available: ready,
    draftContinuation: ready && !empty && draftPrefixCandidate,
    text: displayedText,
    items: displayedItems,
    index: displayedIndex,
    savedCount,
    isDraftMode,
    busy,
    note,
    request: () => {
      const currentDraft = s.composerDraft.read();
      s.input.current?.focus({ preventScroll: true });
      if (validSlot && isCollapsed) {
        reopen();
        return;
      }
      void request('manual', { draftPrefix: currentDraft });
    },
    reopen,
    reroll,
    next: () => stepCandidate(1),
    prev: () => stepCandidate(-1),
    dismiss: () => {
      cancelAuto();
      dismiss();
    },
    accept,
    inputHandlers: {
      onCompositionStart() {
        composing.current = true;
        setIsComposing(true);
        cancelAuto();
        if (pending.current) abortPending(true);
        setNoteState(null);
      },
      onCompositionEnd() {
        composing.current = false;
        setIsComposing(false);
      },
      onBlur() {
        composing.current = false;
        setIsComposing(false);
      },
      onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
        if (event.defaultPrevented || isImeCompositionEvent(event, composing.current)) return;
        const emptyComposer = !s.composerDraft.read();
        const isNextBracket = event.key === ']' || event.code === 'BracketRight';
        const isPrevBracket = event.key === '[' || event.code === 'BracketLeft';
        if (
          event.key === 'Escape' &&
          (visibleSlot ||
            pending.current ||
            timer.current !== null ||
            pendingAuto.current ||
            waitingForFrame ||
            note)
        ) {
          event.preventDefault();
          event.stopPropagation();
          cancelAuto();
          dismiss();
        } else if (
          event.key === 'Tab' &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.repeat &&
          accept()
        ) {
          event.preventDefault();
        } else if (
          event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          (isNextBracket || (emptyComposer && event.key === 'ArrowRight')) &&
          stepCandidate(1)
        ) {
          event.preventDefault();
        } else if (
          event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          (isPrevBracket || (emptyComposer && event.key === 'ArrowLeft')) &&
          stepCandidate(-1)
        ) {
          event.preventDefault();
        }
      },
    },
  };
}
