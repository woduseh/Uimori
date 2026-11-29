import { useCallback, useEffect, useRef, useState } from 'react';
import { chatEndpoints, chatSettingsEndpoints, promptEndpoints } from '#contracts';
import type { Chat, ReaderDetail } from '../../../core/types.js';
import { api, callEndpoint } from '../../api.js';
import type { ComposerDraft } from '../../composer-draft.js';
import {
  readOptionalJson,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../optional-storage.js';
import {
  dispatchQueuedRequest,
  mergeReturnedText,
  type QueuedHandoff,
  type QueuedRequest,
  type QueuedReturnReason,
  type QueuedRevisions,
} from '../../queued-send.js';
import type { ReaderNavigation } from '../../reader-navigation.js';
import type { RequestDraft } from '../../request-image-draft.js';
import { storageKeys } from '../../storage-keys.js';

type ParkedQueue = { text: string; loreContextReset: boolean; reason?: QueuedReturnReason };

export function queuedReturnMessage(reason: QueuedReturnReason): string {
  switch (reason) {
    case 'reload':
      return '화면을 다시 불러와 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'left':
      return '다른 화면으로 이동해 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'incomplete':
      return '이전 생성이 완료되지 않아 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'unknown':
      return '이전 생성 상태를 확인하지 못해 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'settings':
      return '채팅 설정이 바뀌어 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'options':
      return '창작 옵션이 바뀌어 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'workspace':
      return '모델·프롬프트 설정이 바뀌어 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'blocked':
      return '지금 바로 보낼 수 없어 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'confirmation':
      return '전송 전 확인이 필요해 예약했던 요청을 입력창으로 돌려놓았어요.';
    case 'rejected':
      return '요청이 거절되어 예약했던 요청을 입력창으로 돌려놓았어요.';
  }
}

async function readQueuedRevisions(chatId: string): Promise<QueuedRevisions> {
  const [profile, options, workspace] = await Promise.all([
    callEndpoint(chatEndpoints.readProfile, { chatId }),
    callEndpoint(chatSettingsEndpoints.readOptions, { chatId }),
    callEndpoint(promptEndpoints.readModelWorkspace),
  ]);
  return {
    profileRevision: profile.revision,
    optionsRevision: options.revision,
    workspaceRevision: workspace.revision,
  };
}

const queuedRequestKey = storageKeys.queuedRequest;

function readParkedQueue(chatId: string): ParkedQueue | null {
  const value = readOptionalJson('session', queuedRequestKey(chatId), null) as ParkedQueue | null;
  return value && typeof value.text === 'string' && typeof value.loreContextReset === 'boolean'
    ? value
    : null;
}

function parkQueue(chatId: string, value: ParkedQueue): boolean {
  return writeOptionalStorage('session', queuedRequestKey(chatId), JSON.stringify(value));
}

export function clearParkedQueue(chatId: string) {
  removeOptionalStorage('session', queuedRequestKey(chatId));
}

export function useQueuedSend({
  selected,
  destination,
  viewKey,
  detail,
  navigation,
  currentDraftKey,
  composerDraft,
  draftIdentity,
  requestDraft,
  draftKey,
  decoding,
  loreResetDraft,
  loreResetDraftRef,
  submitLocks,
  hasPendingCommand,
  activeRun,
  currentChat,
  editDraft,
  editLoreContextReset,
  acceptInputTranslation,
  setNotice,
}: {
  selected: string;
  destination: ReaderNavigation['destination'];
  viewKey: string;
  detail: ReaderDetail | null;
  navigation: { current: ReaderNavigation };
  currentDraftKey: { current: string };
  composerDraft: ComposerDraft;
  draftIdentity: { current: { text: string; revision: number } };
  requestDraft: { current: RequestDraft };
  draftKey: string;
  decoding: { current: symbol | null };
  loreResetDraft: boolean;
  loreResetDraftRef: { current: boolean };
  submitLocks: { current: Set<string> };
  hasPendingCommand: (chatId: string) => boolean;
  activeRun: () => { id: string } | undefined;
  currentChat: () => Chat | undefined;
  editDraft: (value: string) => void;
  editLoreContextReset: (value: boolean) => void;
  acceptInputTranslation: (key: string) => void;
  setNotice: (value: string | null) => void;
}) {
  const [queuedRequest, setQueuedRequest] = useState<QueuedRequest | null>(null);
  const queuedRef = useRef<QueuedRequest | null>(null);
  const [queueNotice, setQueueNotice] = useState<{ chatId: string; text: string } | null>(null);
  const queueing = useRef(false);
  const sendingQueue = useRef<QueuedHandoff | null>(null);

  const returnQueueToDraft = useCallback(
    (
      chatId: string,
      queue: Pick<ParkedQueue, 'text' | 'loreContextReset'>,
      reason: QueuedReturnReason | null
    ) => {
      if (currentDraftKey.current !== storageKeys.draft(chatId)) {
        const parked = parkQueue(chatId, {
          text: queue.text,
          loreContextReset: queue.loreContextReset,
          ...(reason ? { reason } : {}),
        });
        if (!parked)
          setQueueNotice({
            chatId,
            text: '입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.',
          });
        return;
      }
      const current = composerDraft.read();
      editDraft(mergeReturnedText(current, queue.text));
      if (queue.loreContextReset) editLoreContextReset(true);
      removeOptionalStorage('session', queuedRequestKey(chatId));
      setQueueNotice(reason ? { chatId, text: queuedReturnMessage(reason) } : null);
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
      if (parked) returnQueueToDraft(chatId, parked, parked.reason ?? 'reload');
    },
    [returnQueueToDraft]
  );

  useEffect(() => {
    const sending = sendingQueue.current;
    if (sending && (sending.chatId !== selected || destination !== 'story')) sending.left = true;
    const queue = queuedRef.current;
    if (!queue || (queue.chatId === selected && destination === 'story')) return;
    takeQueue();
    returnQueueToDraft(queue.chatId, queue, 'left');
  }, [selected, destination, takeQueue, returnQueueToDraft]);

  async function queueRequest() {
    const run = activeRun();
    if (
      !detail ||
      detail.chat.id !== selected ||
      !run ||
      decoding.current ||
      queueing.current ||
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
    const revision = draftIdentity.current.revision;
    const loreContextReset = loreResetDraft;
    queueing.current = true;
    let revisions: QueuedRevisions;
    try {
      revisions = await readQueuedRevisions(chatId);
    } catch {
      setQueueNotice({
        chatId,
        text: '다음 요청에 쓸 설정을 확인하지 못해 예약하지 않았어요. 다시 시도해 주세요.',
      });
      return false;
    } finally {
      queueing.current = false;
    }
    if (
      navigation.current.chat !== chatId ||
      draftIdentity.current.revision !== revision ||
      loreResetDraftRef.current !== loreContextReset ||
      queuedRef.current
    )
      return false;
    const queue: QueuedRequest = {
      id: crypto.randomUUID(),
      chatId,
      text,
      loreContextReset,
      runId: run.id,
      settingsRevision: detail.chat.settingsRevision,
      ...revisions,
    };
    acceptInputTranslation(draftKey);
    const parked = parkQueue(chatId, { text, loreContextReset });
    editDraft('');
    if (loreContextReset) editLoreContextReset(false);
    queuedRef.current = queue;
    setQueuedRequest(queue);
    setQueueNotice(
      parked
        ? null
        : {
            chatId,
            text: '입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.',
          }
    );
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
        chatId: queue.chatId,
        text: queue.text,
        loreContextReset: queue.loreContextReset,
        left: false,
        state: 'waiting',
      };
      sendingQueue.current = handoff;
      try {
        await dispatchQueuedRequest(queue, handoff, blocked, {
          here: () =>
            !handoff.left &&
            navigation.current.chat === queue.chatId &&
            navigation.current.destination === 'story',
          readRunStatus: async () =>
            (await api<{ status: string }>(`/runs/${encodeURIComponent(queue.runId)}`)).status,
          currentChat,
          readRevisions: () => readQueuedRevisions(queue.chatId),
          send,
          giveBack: (reason: QueuedReturnReason) => returnQueueToDraft(queue.chatId, queue, reason),
          committed: (accepted) => {
            if (accepted && navigation.current.chat === queue.chatId)
              setNotice('예약한 요청을 보냈어요.');
          },
        });
      } finally {
        if (sendingQueue.current === handoff) sendingQueue.current = null;
      }
    },
    [currentChat, navigation, returnQueueToDraft, setNotice, takeQueue]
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
