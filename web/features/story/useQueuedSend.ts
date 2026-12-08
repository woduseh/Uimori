import { readerEndpoints } from '#contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Chat, ReaderDetail } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import type { ComposerDraft } from './composer-draft.js';
import { tryParseJson } from '../../lib/json.js';
import type { ReaderNavigation } from '../reader/reader-navigation.js';
import type { RequestDraft } from './request-image-draft.js';
import {
  readPersistentDraft,
  removePersistentDraft,
  storageKeys,
  writePersistentDraft,
} from '../../lib/storage-keys.js';

export type QueuedRequest = {
  id: string;
  chatId: string;
  text: string;
  loreContextReset: boolean;
  runId: string;
};

export type QueuedHandoff = {
  chatId: string;
  text: string;
  loreContextReset: boolean;
  left: boolean;
  state: 'waiting' | 'confirmation' | 'committed' | 'rejected';
};

type ParkedQueue = { text: string; loreContextReset: boolean };

function mergeReturnedText(current: string, queuedText: string): string {
  return current.trim() ? `${queuedText}\n\n${current}` : queuedText;
}

const queuedRequestKey = storageKeys.queuedRequest;
const RETURNED_NOTICE = '예약했던 요청을 입력창으로 돌려놓았어요.';

function readParkedQueue(chatId: string): ParkedQueue | null {
  const raw = readPersistentDraft(queuedRequestKey(chatId));
  if (!raw) return null;
  const value = tryParseJson(raw, null) as ParkedQueue | null;
  return value && typeof value.text === 'string' && typeof value.loreContextReset === 'boolean'
    ? value
    : null;
}

function parkQueue(chatId: string, value: ParkedQueue): boolean {
  const key = queuedRequestKey(chatId);
  const serialized = JSON.stringify(value);
  if (writePersistentDraft(key, serialized)) return true;
  return readPersistentDraft(key) === serialized;
}

export function clearParkedQueue(chatId: string) {
  removePersistentDraft(queuedRequestKey(chatId));
}

export function useQueuedSend({
  selected,
  viewKey,
  detail,
  navigation,
  currentDraftKey,
  composerDraft,
  requestDraft,
  draftKey,
  decoding,
  loreResetDraft,
  submitLocks,
  hasPendingCommand,
  activeRun,
  editDraft,
  editLoreContextReset,
  acceptInputTranslation,
  setNotice,
}: {
  selected: string;
  viewKey: string;
  detail: ReaderDetail | null;
  navigation: { current: ReaderNavigation };
  currentDraftKey: { current: string };
  composerDraft: ComposerDraft;
  draftIdentity?: { current: { text: string; revision: number } };
  requestDraft: { current: RequestDraft };
  draftKey: string;
  decoding: { current: symbol | null };
  loreResetDraft: boolean;
  loreResetDraftRef?: { current: boolean };
  submitLocks: { current: Set<string> };
  hasPendingCommand: (chatId: string) => boolean;
  activeRun: () => { id: string } | undefined;
  currentChat?: () => Chat | undefined;
  editDraft: (value: string) => void;
  editLoreContextReset: (value: boolean) => void;
  acceptInputTranslation: (key: string) => void;
  setNotice: (value: string | null) => void;
}) {
  const [queuedRequest, setQueuedRequest] = useState<QueuedRequest | null>(null);
  const queuedRef = useRef<QueuedRequest | null>(null);
  const [queueNotice, setQueueNotice] = useState<{ chatId: string; text: string } | null>(null);
  const sendingQueue = useRef<QueuedHandoff | null>(null);

  const returnQueueToDraft = useCallback(
    (chatId: string, queue: ParkedQueue, showNotice: boolean) => {
      if (currentDraftKey.current !== storageKeys.draft(chatId)) {
        parkQueue(chatId, queue);
        return;
      }
      const current = composerDraft.read();
      editDraft(mergeReturnedText(current, queue.text));
      if (queue.loreContextReset) editLoreContextReset(true);
      removePersistentDraft(queuedRequestKey(chatId));
      setQueueNotice(showNotice ? { chatId, text: RETURNED_NOTICE } : null);
    },
    [composerDraft, currentDraftKey, editDraft, editLoreContextReset]
  );

  const takeQueue = useCallback(() => {
    const queue = queuedRef.current;
    queuedRef.current = null;
    setQueuedRequest(null);
    return queue;
  }, []);

  const restoreParked = useCallback(
    (chatId: string) => {
      if (queuedRef.current?.chatId === chatId || sendingQueue.current?.chatId === chatId) return;
      const parked = readParkedQueue(chatId);
      if (parked) returnQueueToDraft(chatId, parked, true);
    },
    [returnQueueToDraft]
  );

  useEffect(() => {
    const sending = sendingQueue.current;
    if (sending && sending.chatId !== selected) sending.left = true;
    const queue = queuedRef.current;
    if (!queue || queue.chatId === selected) return;
    takeQueue();
    returnQueueToDraft(queue.chatId, queue, true);
  }, [selected, takeQueue, returnQueueToDraft]);

  function queueRequest(): boolean {
    const run = activeRun();
    if (
      !detail ||
      detail.chat.id !== selected ||
      !run ||
      decoding.current ||
      submitLocks.current.has(viewKey) ||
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
    const queue: QueuedRequest = {
      id: crypto.randomUUID(),
      chatId,
      text,
      loreContextReset,
      runId: run.id,
    };
    acceptInputTranslation(draftKey);
    const persisted = parkQueue(chatId, { text, loreContextReset });
    if (!persisted) {
      setQueueNotice({
        chatId,
        text: '브라우저 저장 공간이 부족해 요청을 예약하지 못했어요. 입력창 내용은 그대로 유지돼요.',
      });
      return false;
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
    if (queue) returnQueueToDraft(queue.chatId, queue, false);
  }

  const sendQueuedRequest = useCallback(
    async (blocked: boolean, send: (queued: QueuedHandoff) => Promise<boolean>) => {
      const queue = takeQueue();
      if (!queue) return;
      const handoff: QueuedHandoff = {
        chatId: queue.chatId,
        text: queue.text,
        loreContextReset: queue.loreContextReset,
        left: false,
        state: 'waiting',
      };
      sendingQueue.current = handoff;
      const here = () =>
        !handoff.left &&
        navigation.current.chat === queue.chatId &&
        navigation.current.destination === 'story';
      try {
        if (!here() || blocked) {
          returnQueueToDraft(queue.chatId, queue, true);
          return;
        }
        let completed = false;
        try {
          const runState = await callEndpoint(readerEndpoints.readRun, { runId: queue.runId });
          completed = runState.status === 'completed';
        } catch {
          completed = false;
        }
        if (!completed || !here()) {
          returnQueueToDraft(queue.chatId, queue, true);
          return;
        }
        const accepted = await send(handoff);
        if (handoff.state === 'committed') {
          if (accepted && navigation.current.chat === queue.chatId)
            setNotice('예약한 요청을 보냈어요.');
          return;
        }
        returnQueueToDraft(queue.chatId, queue, true);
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
