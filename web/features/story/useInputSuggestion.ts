import {
  INPUT_SUGGESTION_DRAFT_PREFIX_MAX_CHARS,
  INPUT_SUGGESTION_MAX_AVOID,
  INPUT_SUGGESTION_MAX_TURNS,
  readerEndpoints,
  type SuggestInput,
} from '#contracts';
import type { UseQueryResult } from '@tanstack/react-query';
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
import { useStableHandler } from '../../ui/useStableHandler.js';
import { isModelSelectable } from '../providers/model-selection.js';
import { recordSuggestionEvent, useInputSuggestionSettings } from './input-suggestion-settings.js';
import type { StoryState } from './useStory.js';

const DELAY_MS = 2_500;
type Pending = { key: string; expectedDraft: string; controller: AbortController };
type Candidate = { key: string; expectedDraft: string; items: string[]; index: number };
type State = {
  key: string;
  expectedDraft: string;
  busy?: boolean;
  items?: string[];
  index?: number;
  note?: string;
};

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
  const [state, setState] = useState<State | null>(null);
  const timer = useRef<number | null>(null);
  const pendingAuto = useRef<{ runId: string; epoch: number } | null>(null);
  const pending = useRef<Pending | null>(null);
  const candidate = useRef<Candidate | null>(null);
  const rejected = useRef<{ key: string; expectedDraft: string; items: string[] } | null>(null);
  const composing = useRef(false);
  const runId = source?.runId;
  const submitting = s.submitting.includes(s.viewKey);
  const takeTarget = s.takeSuggestionTarget;

  const cancelTimer = useStableHandler(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  });
  const cancelAuto = useStableHandler(() => {
    cancelTimer();
    pendingAuto.current = null;
    if (waitingForFrame && !!runId) takeTarget(runId, settings.revision);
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

  const dismiss = useStableHandler((clearRejected = false) => {
    cancelTimer();
    if (pending.current) {
      pending.current.controller.abort();
      pending.current = null;
      recordSuggestionEvent('discarded');
    }
    if (candidate.current) {
      candidate.current = null;
      recordSuggestionEvent('dismissed');
    }
    if (clearRejected) rejected.current = null;
    setState(null);
  });

  const request = useStableHandler(
    async (
      trigger: SuggestInput['trigger'],
      options?: { avoid?: string[]; draftPrefix?: string }
    ) => {
      cancelTimer();
      pendingAuto.current = null;
      const expectedDraft = trigger === 'manual' ? (options?.draftPrefix ?? '') : '';
      if (
        !scope ||
        pending.current ||
        candidate.current ||
        !currentForDraft(key, expectedDraft, true) ||
        document.querySelector('dialog[open]')
      )
        return;
      const call: Pending = { key, expectedDraft, controller: new AbortController() };
      pending.current = call;
      setState({ key, expectedDraft, busy: true });
      let items: string[] = [];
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
      } catch (error) {
        message = toUiMessage(error, '다음 입력을 제안하지 못했어요.');
      }
      if (pending.current !== call) return;
      pending.current = null;
      if (
        !items.length ||
        !currentForDraft(call.key, call.expectedDraft, false) ||
        document.querySelector('dialog[open]')
      ) {
        recordSuggestionEvent('discarded');
        setState(
          trigger === 'manual' && currentForDraft(call.key, call.expectedDraft, false)
            ? { key, expectedDraft, note: message }
            : null
        );
        return;
      }
      candidate.current = { key, expectedDraft, items, index: 0 };
      setState({ key, expectedDraft, items, index: 0 });
      recordSuggestionEvent('shown');
    }
  );

  const scheduleAuto = useStableHandler((targetKey: string, targetRunId: string) => {
    cancelTimer();
    if (
      settings?.mode !== 'auto' ||
      !currentForDraft(targetKey, '', true) ||
      pending.current ||
      candidate.current
    )
      return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (
        pendingAuto.current?.runId === targetRunId &&
        pendingAuto.current.epoch === s.viewEpoch &&
        currentForDraft(targetKey, '', true)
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

  // Invalidate immediately when the draft diverges from what the pending/candidate targets.
  // Keep an already received candidate or pending automatic eligibility across brief tab switches.
  useLayoutEffect(() => {
    if (!key && !waitingHead) return;
    const onDraftChange = () => {
      const currentDraft = s.composerDraft.read();
      if (currentDraft) {
        cancelAuto();
      }
      if (pending.current && pending.current.expectedDraft !== currentDraft) {
        dismiss();
      }
      if (candidate.current && candidate.current.expectedDraft !== currentDraft) {
        dismiss();
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        // Pause the delayed timer while hidden so we never fire a paid call in a background tab,
        // but preserve eligibility and any already-fetched proposal for when the user returns.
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
        (candidate.current ||
          pending.current ||
          timer.current !== null ||
          pendingAuto.current ||
          waitingForFrame)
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
      dismiss(true);
    };
  }, [
    key,
    runId,
    s.viewEpoch,
    waitingHead,
    waitingForFrame,
    s.composerDraft,
    dismiss,
    cancelAuto,
    cancelTimer,
    scheduleAuto,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: composition belongs to one mounted editor.
  useLayoutEffect(() => {
    composing.current = false;
  }, [s.viewKey]);

  useLayoutEffect(() => {
    if (
      !runId ||
      submitting ||
      waitingForFrame ||
      !key ||
      !takeTarget(runId, settings?.revision ?? -1)
    )
      return;
    if (settings?.mode !== 'auto' || pending.current || candidate.current) return;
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
    takeTarget,
    currentForDraft,
    scheduleAuto,
  ]);

  function stepCandidate(delta: number) {
    const item = candidate.current;
    if (!item || item.items.length < 2 || item.key !== key) return false;
    const nextIndex = (item.index + delta + item.items.length) % item.items.length;
    candidate.current = { ...item, index: nextIndex };
    setState({
      key: item.key,
      expectedDraft: item.expectedDraft,
      items: item.items,
      index: nextIndex,
    });
    return true;
  }

  function accept() {
    const item = candidate.current;
    if (!item || !currentForDraft(item.key, item.expectedDraft, false)) return false;
    const chosen = item.items[item.index];
    if (!chosen) return false;
    // editDraft synchronously notifies its subscribers. Clear ownership before the write
    // so accepting cannot be counted as typing over the proposal.
    candidate.current = null;
    rejected.current = null;
    if (!s.acceptInputSuggestion(chosen, item.expectedDraft)) {
      dismiss();
      recordSuggestionEvent('dismissed');
      return false;
    }
    setState(null);
    return true;
  }

  const reroll = useStableHandler(() => {
    const item = candidate.current;
    if (!item || item.key !== key) return;
    const prev =
      rejected.current &&
      rejected.current.key === item.key &&
      rejected.current.expectedDraft === item.expectedDraft
        ? rejected.current.items
        : [];
    const merged = [...new Set([...prev, ...item.items])].slice(-INPUT_SUGGESTION_MAX_AVOID);
    rejected.current = { key: item.key, expectedDraft: item.expectedDraft, items: merged };
    const expectedDraft = item.expectedDraft;
    candidate.current = null;
    recordSuggestionEvent('dismissed');
    setState(null);
    s.input.current?.focus({ preventScroll: true });
    void request('manual', { avoid: merged, draftPrefix: expectedDraft });
  });

  const displayed = state?.key === key && state.expectedDraft === draftText ? state : null;
  const displayedItems = displayed?.items ?? [];
  const displayedIndex = displayed?.index ?? 0;
  const displayedText = displayedItems[displayedIndex];
  const isDraftMode = Boolean(displayed && displayed.expectedDraft.length > 0);

  return {
    available: ready,
    draftContinuation: ready && !empty && draftPrefixCandidate,
    text: displayedText,
    items: displayedItems,
    index: displayedIndex,
    isDraftMode,
    busy: displayed?.busy === true,
    note: displayed?.note,
    request: () => {
      const currentDraft = s.composerDraft.read();
      s.input.current?.focus({ preventScroll: true });
      const avoid =
        rejected.current &&
        rejected.current.key === key &&
        rejected.current.expectedDraft === currentDraft
          ? rejected.current.items
          : undefined;
      void request('manual', { avoid, draftPrefix: currentDraft });
    },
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
        cancelAuto();
        dismiss();
      },
      onCompositionEnd() {
        composing.current = false;
      },
      onBlur() {
        composing.current = false;
      },
      onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
        if (event.defaultPrevented || isImeCompositionEvent(event, composing.current)) return;
        const emptyComposer = !s.composerDraft.read();
        const isNextBracket = event.key === ']' || event.code === 'BracketRight';
        const isPrevBracket = event.key === '[' || event.code === 'BracketLeft';
        if (
          event.key === 'Escape' &&
          (displayed || timer.current !== null || pendingAuto.current || waitingForFrame)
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
