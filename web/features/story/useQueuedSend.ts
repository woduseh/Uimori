import { chatSettingsEndpoints, readerEndpoints } from '#contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueuedRevisions } from '../../../core/story-submission-machine.js';
import type { ReaderDetail } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { draftValue, subscribeDraftStorage } from '../../lib/draft-recovery.js';
import type { ComposerDraft } from './composer-draft.js';
import type { InputTranslationState } from './useInputTranslation.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { recordSuggestionEvent } from './input-suggestion-settings.js';
import { tryParseJson } from '../../lib/json.js';
import type { ReaderNavigation } from '../reader/reader-navigation.js';
import { flushPendingRequestTextWrites, type RequestDraft } from './request-image-draft.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { readPersistentDraft, removeRecentStorage, storageKeys } from '../../lib/storage-keys.js';

type ParkedQueue = {
  text: string;
  loreContextReset: boolean;
  translationOriginal?: string;
};

type QueuedRequest = ParkedQueue & {
  id: string;
  chatId: string;
  runId: string;
  revisions: QueuedRevisions;
  // This comparison stays in this tab. parkQueue only persists the editable request.
  originalSuggestion?: string;
};

export type QueuedHandoff = QueuedRequest & {
  left: boolean;
  predecessorSource: string | null;
  state:
    | 'waiting'
    | 'confirmation'
    | 'committed'
    | 'rejected'
    | 'settings-changed'
    | 'head-changed';
};

type RestoringQueue = { session: string | null; legacy: string | null };

function mergeReturnedText(current: string, queuedText: string): string {
  return current.trim() ? `${queuedText}\n\n${current}` : queuedText;
}

const queuedRequestKey = storageKeys.queuedRequest;
const RETURNED_NOTICE = '예약했던 요청을 입력창으로 돌려놓았어요.';
const CHANGED_NOTICE = '설정이 바뀌어 예약한 요청을 보내지 않고 입력창으로 돌려놓았어요.';
const HEAD_NOTICE = '이어서 쓸 장면이 바뀌어 예약한 요청을 입력창으로 돌려놓았어요.';

function readParkedQueue(raw: string | null): ParkedQueue | null {
  if (!raw) return null;
  const value = tryParseJson(raw, null) as ParkedQueue | null;
  return value &&
    typeof value.text === 'string' &&
    value.text.trim() &&
    (value.translationOriginal === undefined || typeof value.translationOriginal === 'string') &&
    typeof value.loreContextReset === 'boolean'
    ? value
    : null;
}

function parkQueue(
  chatId: string,
  { text, loreContextReset, translationOriginal }: ParkedQueue
): boolean {
  return writeOptionalStorage(
    'session',
    queuedRequestKey(chatId),
    JSON.stringify({ text, loreContextReset, translationOriginal })
  );
}

export function clearParkedQueue(chatId: string) {
  removeOptionalStorage('session', queuedRequestKey(chatId));
}

export function useQueuedSend({
  selected,
  destination,
  detail,
  navigation,
  currentDraftKey,
  composerDraft,
  requestDraft,
  draftKey,
  decoding,
  loreResetDraft,
  loreResetDraftRef,
  submitLocks,
  hasPendingCommand,
  activeRun,
  acceptedSuggestion,
  editDraft,
  editLoreContextReset,
  inputTranslation,
  setNotice,
}: {
  selected: string;
  destination: ReaderNavigation['destination'];
  detail: ReaderDetail | null;
  navigation: { current: ReaderNavigation };
  currentDraftKey: { current: string };
  composerDraft: ComposerDraft;
  requestDraft: { current: RequestDraft };
  draftKey: string;
  decoding: { current: symbol | null };
  loreResetDraft: boolean;
  loreResetDraftRef: { current: boolean };
  submitLocks: { current: Set<string> };
  hasPendingCommand: (chatId: string) => boolean;
  activeRun: { id: string } | undefined;
  acceptedSuggestion: { current: { key: string; text: string } | null };
  editDraft: (value: string) => void;
  editLoreContextReset: (value: boolean) => void;
  inputTranslation: Pick<
    InputTranslationState,
    'originalText' | 'restoreQueuedOriginal' | 'beginSend' | 'accepted'
  >;
  setNotice: (value: string | null) => void;
}) {
  const [queuedRequest, setQueuedRequest] = useState<QueuedRequest | null>(null);
  const queuedRef = useRef<QueuedRequest | null>(null);
  const [queueNotice, setQueueNotice] = useState<{ chatId: string; text: string } | null>(null);
  const sendingQueue = useRef<QueuedHandoff | null>(null);
  const queueing = useRef(false);
  const restoring = useRef(new Map<string, RestoringQueue>());

  const settleRestored = useCallback(() => {
    for (const [chatId, { session, legacy }] of restoring.current) {
      const key = storageKeys.draft(chatId);
      if (readPersistentDraft(key) !== draftValue(key)) continue;
      restoring.current.delete(chatId);
      const parked = queuedRequestKey(chatId);
      if (session && readOptionalStorage('session', parked) === session) clearParkedQueue(chatId);
      if (legacy && readOptionalStorage('local', parked) === legacy) removeRecentStorage(parked);
    }
  }, []);

  const returnQueueToDraft = useStableHandler(
    (
      chatId: string,
      queue: ParkedQueue & Pick<QueuedRequest, 'originalSuggestion'>,
      notice: string | null,
      legacy: string | null = null
    ) => {
      if (currentDraftKey.current !== storageKeys.draft(chatId)) {
        if (!readOptionalStorage('session', queuedRequestKey(chatId))) parkQueue(chatId, queue);
        return;
      }
      const current = composerDraft.read();
      const currentOriginal = inputTranslation.originalText();
      const merged = mergeReturnedText(current, queue.text);
      if (queue.originalSuggestion)
        acceptedSuggestion.current = {
          key: currentDraftKey.current,
          text: queue.originalSuggestion,
        };
      editDraft(merged);
      if (queue.loreContextReset) editLoreContextReset(true);
      flushPendingRequestTextWrites(currentDraftKey.current);
      setQueueNotice(notice ? { chatId, text: notice } : null);
      const session = readOptionalStorage('session', queuedRequestKey(chatId));
      if (session || legacy) {
        restoring.current.set(chatId, { session, legacy });
        settleRestored();
      }
      if (queue.translationOriginal !== undefined || currentOriginal !== undefined) {
        // Undo must keep both the returned request and anything typed after reserving it.
        inputTranslation.restoreQueuedOriginal(
          mergeReturnedText(currentOriginal ?? current, queue.translationOriginal ?? queue.text)
        );
      }
    }
  );

  const takeQueue = useCallback(() => {
    const queue = queuedRef.current;
    queuedRef.current = null;
    setQueuedRequest(null);
    return queue;
  }, []);

  const restoreParked = useCallback(
    (chatId: string) => {
      if (
        hasPendingCommand(chatId) ||
        queuedRef.current?.chatId === chatId ||
        sendingQueue.current?.chatId === chatId ||
        restoring.current.has(chatId)
      )
        return;
      const key = queuedRequestKey(chatId);
      const session = readParkedQueue(readOptionalStorage('session', key));
      const raw = readOptionalStorage('local', key);
      const legacy = readParkedQueue(raw);
      const parked = session ?? legacy;
      if (!parked) return;
      const extra = session && legacy && session.text !== legacy.text ? legacy.text : null;
      const withLegacy = (text: string) => (extra ? mergeReturnedText(text, extra) : text);
      returnQueueToDraft(
        chatId,
        {
          text: withLegacy(parked.text),
          loreContextReset: session?.loreContextReset ?? false,
          ...(session?.translationOriginal !== undefined
            ? { translationOriginal: withLegacy(session.translationOriginal) }
            : {}),
        },
        RETURNED_NOTICE,
        legacy ? raw : null
      );
    },
    [hasPendingCommand, returnQueueToDraft]
  );

  useEffect(() => {
    restoreParked(selected);
  }, [selected, restoreParked]);
  useEffect(() => subscribeDraftStorage(settleRestored), [settleRestored]);

  useEffect(() => {
    const sending = sendingQueue.current;
    if (sending && (sending.chatId !== selected || destination !== 'story')) sending.left = true;
    const queue = queuedRef.current;
    if (!queue || (queue.chatId === selected && destination === 'story')) return;
    takeQueue();
    returnQueueToDraft(queue.chatId, queue, RETURNED_NOTICE);
  }, [selected, destination, takeQueue, returnQueueToDraft]);

  async function queueRequest(): Promise<boolean> {
    if (
      !detail?.profile ||
      detail.chat.id !== selected ||
      !activeRun ||
      queueing.current ||
      sendingQueue.current ||
      decoding.current ||
      submitLocks.current.has(selected) ||
      hasPendingCommand(selected)
    )
      return false;
    if (queuedRef.current) {
      setQueueNotice({
        chatId: selected,
        text: '이미 예약한 요청이 있어요. 예약을 취소하면 입력창으로 돌아와요.',
      });
      return false;
    }
    if (requestDraft.current.images.length) {
      setQueueNotice({
        chatId: selected,
        text: '참고 이미지가 있는 요청은 예약할 수 없어요. 생성이 끝난 뒤 보내 주세요.',
      });
      return false;
    }
    const text = composerDraft.read();
    if (!text.trim()) return false;
    const chatId = selected;
    const loreContextReset = loreResetDraft;
    const revision = requestDraft.current.revision;
    const epoch = navigation.current.epoch;
    queueing.current = true;
    let revisions: QueuedRevisions;
    try {
      const options = await callEndpoint(chatSettingsEndpoints.readOptions, { chatId });
      revisions = {
        settingsRevision: detail.chat.settingsRevision,
        profileRevision: detail.profile.revision,
        optionsRevision: options.revision,
        workspaceRevision: options.workspaceRevision,
      };
    } catch {
      setQueueNotice({
        chatId,
        text: '설정을 확인하지 못해 예약하지 않았어요. 입력한 내용은 그대로예요.',
      });
      return false;
    } finally {
      queueing.current = false;
    }
    if (
      navigation.current.epoch !== epoch ||
      navigation.current.destination !== 'story' ||
      requestDraft.current.revision !== revision ||
      loreResetDraftRef.current !== loreContextReset ||
      decoding.current ||
      submitLocks.current.has(selected) ||
      hasPendingCommand(chatId)
    )
      return false;
    const queue: QueuedRequest = {
      id: crypto.randomUUID(),
      chatId,
      text,
      translationOriginal: inputTranslation.originalText(),
      loreContextReset,
      runId: activeRun.id,
      revisions,
    };
    const persisted = parkQueue(chatId, queue);
    if (!persisted) {
      setQueueNotice({
        chatId,
        text: '브라우저 저장 공간이 부족해 요청을 예약하지 못했어요. 입력창 내용은 그대로 유지돼요.',
      });
      return false;
    }
    restoring.current.delete(chatId);
    // The session queue now owns the original. The next draft gets a separate undo slot.
    inputTranslation.accepted(draftKey, inputTranslation.beginSend());
    if (acceptedSuggestion.current?.key === draftKey) {
      queue.originalSuggestion = acceptedSuggestion.current.text;
      acceptedSuggestion.current = null;
    }
    editDraft('');
    if (loreContextReset) editLoreContextReset(false);
    queuedRef.current = queue;
    setQueuedRequest(queue);
    setQueueNotice(null);
    return true;
  }

  function cancelQueuedRequest() {
    const queue = takeQueue();
    if (queue) returnQueueToDraft(queue.chatId, queue, null);
  }

  const sendQueuedRequest = useCallback(
    async (blocked: boolean, send: (queued: QueuedHandoff) => Promise<boolean>) => {
      const queue = takeQueue();
      if (!queue) return;
      const handoff: QueuedHandoff = {
        ...queue,
        predecessorSource: null,
        left: false,
        state: 'waiting',
      };
      sendingQueue.current = handoff;
      const here = () =>
        !handoff.left &&
        !globalThis.document?.hidden &&
        navigation.current.chat === queue.chatId &&
        navigation.current.destination === 'story';
      try {
        if (!here() || blocked) {
          returnQueueToDraft(queue.chatId, queue, RETURNED_NOTICE);
          return;
        }
        let ready = false;
        let changed = false;
        try {
          const [runState, options] = await Promise.all([
            callEndpoint(readerEndpoints.readRun, { runId: queue.runId }),
            callEndpoint(chatSettingsEndpoints.readOptions, { chatId: queue.chatId }),
          ]);
          changed =
            options.revision !== queue.revisions.optionsRevision ||
            options.workspaceRevision !== queue.revisions.workspaceRevision;
          handoff.predecessorSource = runState.sourceRevision;
          ready =
            runState.status === 'completed' &&
            runState.chatId === queue.chatId &&
            !!handoff.predecessorSource &&
            !changed;
        } catch {
          ready = false;
        }
        if (!ready || !here()) {
          returnQueueToDraft(queue.chatId, queue, changed ? CHANGED_NOTICE : RETURNED_NOTICE);
          return;
        }
        const accepted = await send(handoff);
        if (handoff.state === 'committed') {
          if (accepted && queue.originalSuggestion)
            recordSuggestionEvent(queue.originalSuggestion === queue.text ? 'sent' : 'edited');
          if (accepted && navigation.current.chat === queue.chatId)
            setNotice('예약한 요청을 보냈어요.');
          return;
        }
        returnQueueToDraft(
          queue.chatId,
          queue,
          handoff.state === 'settings-changed'
            ? CHANGED_NOTICE
            : handoff.state === 'head-changed'
              ? HEAD_NOTICE
              : RETURNED_NOTICE
        );
      } finally {
        if (sendingQueue.current === handoff) sendingQueue.current = null;
      }
    },
    [navigation, returnQueueToDraft, setNotice, takeQueue]
  );

  return {
    queuedRequest: queuedRequest?.chatId === selected ? queuedRequest : null,
    queueNotice: queueNotice?.chatId === selected ? queueNotice.text : null,
    dismissQueueNotice: () => setQueueNotice(null),
    restoreParked,
    queueRequest,
    cancelQueuedRequest,
    sendQueuedRequest,
  };
}
