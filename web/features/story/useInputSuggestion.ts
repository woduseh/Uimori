import { INPUT_SUGGESTION_MAX_TURNS, readerEndpoints, type SuggestInput } from '#contracts';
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
type Pending = { key: string; controller: AbortController };
type Candidate = { key: string; text: string };
type State = { key: string; busy?: boolean; text?: string; note?: string };

export function useInputSuggestion(
  s: StoryState,
  {
    data: frame,
    refetch: refetchFrame,
    isError: frameError,
  }: Pick<UseQueryResult<ChatTurnFrameState>, 'data' | 'refetch' | 'isError'>,
  blocked: boolean
) {
  const { data: settings } = useInputSuggestionSettings();
  const model = s.library?.models.find((item) => item.id === settings?.model?.id);
  const chat = s.detail?.chat;
  const source = s.detail?.sources.find((entry) => entry.id === chat?.headRevision);
  const empty = useSyncExternalStore(s.composerDraft.subscribe, () => !s.composerDraft.read());
  const eligible =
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
    empty &&
    !s.reuseBlocked &&
    !s.queuedRequest &&
    !s.imagesDecoding &&
    !s.draftImages.length &&
    !s.inputTranslation.busy &&
    !s.loreContextReset;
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
        model?.revision,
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
  const pending = useRef<Pending | null>(null);
  const candidate = useRef<Candidate | null>(null);
  const composing = useRef(false);
  const runId = source?.runId;
  const submitting = s.submitting.includes(s.viewKey);
  const takeTarget = s.takeSuggestionTarget;
  const cancelWaiting = useStableHandler(
    () => waitingForFrame && !!runId && takeTarget(runId, settings.revision)
  );
  const current = useStableHandler((expected: string) => {
    const field = s.input.current;
    return (
      !!expected &&
      expected === key &&
      !document.hidden &&
      !composing.current &&
      !!field &&
      !field.value &&
      !s.composerDraft.read() &&
      !field.closest('form[hidden]')
    );
  });

  const cancelTimer = useStableHandler(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  });
  const dismiss = useStableHandler(() => {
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
    setState(null);
  });

  const request = useStableHandler(async (trigger: SuggestInput['trigger']) => {
    cancelTimer();
    if (
      !scope ||
      pending.current ||
      candidate.current ||
      !current(key) ||
      document.querySelector('dialog[open]')
    )
      return;
    const call = { key, controller: new AbortController() };
    pending.current = call;
    setState({ key, busy: true });
    let text: string | null = null;
    let message = '이번에는 떠오르는 제안이 없어요.';
    try {
      const result = await callEndpoint(
        readerEndpoints.suggestInput,
        { ...scope, trigger },
        call.controller.signal
      );
      text = result.suggestion;
    } catch (error) {
      message = toUiMessage(error, '다음 입력을 제안하지 못했어요.');
    }
    if (pending.current !== call) return;
    pending.current = null;
    if (!text || !current(call.key) || document.querySelector('dialog[open]')) {
      recordSuggestionEvent('discarded');
      setState(trigger === 'manual' && current(call.key) ? { key, note: message } : null);
      return;
    }
    candidate.current = { key, text };
    setState({ key, text });
    recordSuggestionEvent('shown');
  });

  // Invalidate immediately, even if the user types and erases a character in one render.
  useLayoutEffect(() => {
    if (!key && !waitingHead) return;
    const changed = () => {
      if (document.hidden || s.composerDraft.read()) dismiss();
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !isImeCompositionEvent(event) &&
        event.target === document.body &&
        !document.querySelector('dialog[open]') &&
        (candidate.current || pending.current || timer.current !== null || cancelWaiting())
      )
        dismiss();
    };
    const unsubscribe = s.composerDraft.subscribe(changed);
    document.addEventListener('visibilitychange', changed);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', changed);
      document.removeEventListener('keydown', dismissOnEscape);
      dismiss();
    };
  }, [key, waitingHead, s.composerDraft, dismiss, cancelWaiting]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: composition belongs to one mounted editor.
  useLayoutEffect(() => {
    composing.current = false;
  }, [s.viewKey]);

  useLayoutEffect(() => {
    if (!runId || submitting || waitingForFrame || !takeTarget(runId, settings?.revision ?? -1))
      return;
    if (settings?.mode !== 'auto' || !current(key) || pending.current || candidate.current) return;
    timer.current = window.setTimeout(() => {
      if (current(key)) void request('auto');
    }, DELAY_MS);
  }, [
    key,
    runId,
    submitting,
    waitingForFrame,
    settings?.mode,
    settings?.revision,
    takeTarget,
    request,
    current,
  ]);

  function accept() {
    const item = candidate.current;
    if (!item || !current(item.key)) return false;
    // editDraft synchronously notifies its subscribers. Clear ownership before the write
    // so accepting cannot be counted as typing over the proposal.
    candidate.current = null;
    if (!s.acceptInputSuggestion(item.text)) {
      dismiss();
      recordSuggestionEvent('dismissed');
      return false;
    }
    setState(null);
    return true;
  }
  const displayed = state?.key === key ? state : null;
  return {
    available: ready,
    text: displayed?.text,
    busy: displayed?.busy === true,
    note: displayed?.note,
    request: () => {
      s.input.current?.focus({ preventScroll: true });
      void request('manual');
    },
    dismiss,
    accept,
    inputHandlers: {
      onCompositionStart() {
        composing.current = true;
        cancelWaiting();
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
        if (event.key === 'Escape' && (displayed || timer.current !== null || cancelWaiting())) {
          event.preventDefault();
          event.stopPropagation();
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
        }
      },
    },
  };
}
