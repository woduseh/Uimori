import { useCallback, useState } from 'react';
import { chatEndpoints } from '#contracts';
import type { ReaderDetail } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { requestChatFork } from './fork-request.js';
import { evictChatReaderCache } from './useReaderLoader.js';
import { usePendingActions } from './usePendingActions.js';
import type { StorySession } from './useStory.js';

export function useStoryBranches(session: StorySession) {
  const {
    view,
    navigation,
    loader,
    queries,
    setError,
    setCaughtError,
    setNotice,
    select,
    chooseSource,
  } = session;
  const { chat: selected, source: readSource } = view;
  const { chats } = queries;
  const { detail } = loader;
  const forks = usePendingActions();
  const [forkOrigin, setForkOrigin] = useState<{
    id: string;
    title: string | null;
    forkId: string;
  } | null>(null);
  async function fork(sourceId: string, openFork = select) {
    if (!detail || detail.chat.id !== selected || !sourceId) return;
    const title = chats.find((chat) => chat.id === selected)?.title ?? null;
    return createFork(selected, sourceId, title, 'branch', openFork);
  }

  async function copyChat(chatId: string, openCopy: (id: string) => void) {
    const original = chats.find((chat) => chat.id === chatId);
    if (!original || [...forks.locks.current].some((key) => key.startsWith(`${chatId}:`))) return;
    return createFork(chatId, original.headRevision, original.title, 'copy', openCopy);
  }

  async function createFork(
    chatId: string,
    sourceId: string | null,
    title: string | null,
    kind: 'branch' | 'copy',
    open: (id: string) => void
  ) {
    const lock = `${chatId}:${sourceId ?? 'empty'}`;
    if (!forks.acquire(lock)) return;
    const epoch = navigation.current.epoch;
    const current = () =>
      navigation.current.epoch === epoch && (kind === 'copy' || navigation.current.chat === chatId);
    setError(null);
    try {
      const next = await requestChatFork(chatId, sourceId);
      queries.setChats((current) => [next, ...current.filter((chat) => chat.id !== next.id)]);
      if (current()) {
        setForkOrigin({ id: chatId, title, forkId: next.id });
        open(next.id);
      }
    } catch (error) {
      if (current())
        setCaughtError(
          error,
          kind === 'copy'
            ? '채팅을 복사하지 못했어요. 다시 시도해 주세요.'
            : '갈림길 생성 응답이 끊겼어요. 다시 시도해 주세요.'
        );
    } finally {
      forks.release(lock);
    }
  }

  async function changeBranch(
    target: { targetHeadRevision: string; focusSourceId?: string } | { toSourceId: string | null }
  ) {
    const chatId = selected;
    const epoch = navigation.current.epoch;
    const rewind = 'toSourceId' in target;
    if (!detail || detail.chat.id !== chatId || (!rewind && !target.targetHeadRevision)) return;
    const current = (expectedEpoch = epoch) =>
      navigation.current.chat === chatId && navigation.current.epoch === expectedEpoch;
    const expected = { chatId, expectedHeadRevision: detail.chat.headRevision };
    setError(null);
    try {
      const updated = (
        rewind
          ? await callEndpoint(chatEndpoints.rewindBranch, {
              ...expected,
              toSourceId: target.toSourceId,
            })
          : await callEndpoint(chatEndpoints.selectBranch, {
              ...expected,
              targetHeadRevision: target.targetHeadRevision,
            })
      ) as ReaderDetail['chat'];
      if (!current()) return;
      evictChatReaderCache(chatId);
      queries.setChats((chats) =>
        chats.map((chat) => (chat.id === updated.id ? { ...chat, ...updated } : chat))
      );
      const focusId = rewind
        ? target.toSourceId
        : target.focusSourceId || target.targetHeadRevision;
      if (focusId) chooseSource(focusId, rewind || !target.focusSourceId);
      else select(chatId);
      const branchEpoch = navigation.current.epoch;
      if (!focusId || focusId === readSource) await loader.refresh(chatId);
      if (rewind && current(branchEpoch)) {
        setNotice('여기서 새 갈림길을 이어 쓸 수 있어요. 기존 전개도 그대로 남아 있어요.');
        requestAnimationFrame(() => {
          if (!current(branchEpoch)) return;
          document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus();
        });
      }
    } catch (error) {
      if (current())
        setCaughtError(
          error,
          rewind ? '갈림길 지점으로 되돌리지 못했어요.' : '갈림길을 전환하지 못했어요.'
        );
    }
  }

  const dismissForkOrigin = useCallback(() => setForkOrigin(null), []);
  return {
    forking: forks.pending,
    forkOrigin,
    dismissForkOrigin,
    fork: useStableHandler(fork),
    selectBranch: useStableHandler((targetHeadRevision: string, focusSourceId?: string) =>
      changeBranch({ targetHeadRevision, focusSourceId })
    ),
    rewindBranch: useStableHandler((toSourceId: string | null) => changeBranch({ toSourceId })),
    copyChat: useStableHandler(copyChat),
  };
}
