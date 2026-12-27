import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { chatEndpoints, libraryEndpoints, promptEndpoints } from '#contracts';
import type { Content, Library, PromptPreset } from '../../../core/product.js';
import type { Chat, ReaderDetail } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { refValue } from '../library/content-ref.js';
import { queryKeys } from '../../lib/query-client.js';
import type { ReaderNavigation, ReaderNavigationAction } from '../reader/reader-navigation.js';
import { forgetMissingChats } from '../../lib/storage-keys.js';
import { evictMissingChatReaderCaches } from './useReaderLoader.js';

const EMPTY_CHATS: Chat[] = [];
const EMPTY_CONTENTS: Content[] = [];

const readLibrarySummary = (signal?: AbortSignal) =>
  callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>;

const readPromptPreset = (id: string, signal?: AbortSignal) =>
  callEndpoint(promptEndpoints.readPreset, { id }, signal) as Promise<PromptPreset>;

const readContentItem = (id: string, signal?: AbortSignal) =>
  callEndpoint(libraryEndpoints.readContent, { id }, signal) as Promise<Content>;

export function useStoryQueries({
  navigation,
  detail,
  navigate,
  onChatDeleted,
  onLibraryFailure,
  onClearLibraryError,
  onError,
}: {
  navigation: { current: ReaderNavigation };
  detail: ReaderDetail | null;
  navigate: (action: ReaderNavigationAction) => void;
  onChatDeleted: (deletedChatId?: string) => void;
  onLibraryFailure: (cause: unknown) => void;
  onClearLibraryError: () => void;
  onError: (cause: Error) => void;
}) {
  const queryClient = useQueryClient();
  const chatListEpoch = useRef(0);

  const fetchChats = useCallback(
    async (signal?: AbortSignal): Promise<Chat[]> => {
      const requestListEpoch = chatListEpoch.current;
      const selectedAtRequest = navigation.current.chat;
      const epoch = navigation.current.epoch;
      const list = (await callEndpoint(chatEndpoints.listChats, undefined, signal)) as Chat[];
      const validIds = new Set(list.map((chat) => chat.id));
      // Do not wipe drafts/caches for a newly created or forked chat if local chat state advanced while this fetch was in flight.
      if (chatListEpoch.current === requestListEpoch) {
        if (navigation.current.chat && navigation.current.chat !== selectedAtRequest) {
          validIds.add(navigation.current.chat);
        }
        forgetMissingChats(validIds);
        evictMissingChatReaderCaches(validIds);
      }
      if (
        selectedAtRequest &&
        navigation.current.chat === selectedAtRequest &&
        navigation.current.epoch === epoch &&
        !validIds.has(selectedAtRequest)
      ) {
        navigate({ kind: 'chat-deleted' });
        onChatDeleted(selectedAtRequest);
        const url = new URL(location.href);
        for (const key of ['chat', 'source']) url.searchParams.delete(key);
        history.replaceState(null, '', url);
      }
      return list;
    },
    [navigation, navigate, onChatDeleted]
  );

  const chatsQuery = useQuery({
    queryKey: queryKeys.chats,
    queryFn: ({ signal }) => fetchChats(signal),
  });
  const chats = chatsQuery.data ?? EMPTY_CHATS;

  const setChats = useCallback(
    (updater: (previous: Chat[]) => Chat[]) => {
      chatListEpoch.current += 1;
      queryClient.setQueryData<Chat[]>(queryKeys.chats, (old) => (old ? updater(old) : undefined));
    },
    [queryClient]
  );

  const loadChats = useCallback(async () => {
    await queryClient.fetchQuery({
      queryKey: queryKeys.chats,
      queryFn: ({ signal }) => fetchChats(signal),
      staleTime: 0,
    });
  }, [queryClient, fetchChats]);

  const libraryQuery = useQuery({
    queryKey: queryKeys.library,
    queryFn: ({ signal }) => readLibrarySummary(signal),
  });
  const library = libraryQuery.data ?? null;
  const libraryError = libraryQuery.error ? toUiMessage(libraryQuery.error) : null;

  useEffect(() => {
    if (libraryQuery.error) onLibraryFailure(libraryQuery.error);
  }, [libraryQuery.error, onLibraryFailure]);

  const loadLibrary = useCallback(async () => {
    await queryClient.fetchQuery({
      queryKey: queryKeys.library,
      queryFn: ({ signal }) => readLibrarySummary(signal),
      staleTime: 0,
    });
  }, [queryClient]);

  const retryLibrary = useCallback(() => {
    onClearLibraryError();
    return loadLibrary();
  }, [onClearLibraryError, loadLibrary]);

  const pinnedPromptId = detail?.profile?.pinned?.mainPromptPresetId;
  const pinnedMetadata = library?.promptPresets?.find(
    (item) => item.id === pinnedPromptId && item.role === 'main'
  );
  const pinId = pinnedMetadata?.id;
  const pinRevision = pinnedMetadata?.revision;

  const pinnedPromptQuery = useQuery({
    queryKey: queryKeys.promptPreset(pinId ?? '', pinRevision ?? 0),
    queryFn: ({ signal }) => readPromptPreset(pinId!, signal),
    enabled: !!pinId && pinRevision !== undefined,
  });

  const pinnedPrompt =
    pinnedPromptQuery.data?.id === pinnedPromptId &&
    pinnedPromptQuery.data?.revision === pinnedMetadata?.revision
      ? pinnedPromptQuery.data
      : null;

  // The library changes much less often than the reader. Reuse one exact revision
  // lookup across missing-content queries, attachment readiness and quick picks.
  const libraryByRef = useMemo(
    () => library?.contents && new Map(library.contents.map((item) => [refValue(item), item])),
    [library?.contents]
  );
  const missingIds = useMemo(() => {
    if (!detail?.profile || !libraryByRef) return [];
    return (detail.profile.packageAttachments ?? [])
      .filter((ref) => !libraryByRef.has(refValue(ref)))
      .map((ref) => ref.id)
      .sort();
  }, [detail?.profile, libraryByRef]);

  const archivedContentsQuery = useQuery({
    queryKey: queryKeys.archivedContents(missingIds),
    queryFn: ({ signal }) => Promise.all(missingIds.map((id) => readContentItem(id, signal))),
    enabled: missingIds.length > 0,
  });

  const queryError =
    chatsQuery.error ?? pinnedPromptQuery.error ?? archivedContentsQuery.error ?? null;
  useEffect(() => {
    if (queryError) onError(queryError);
  }, [queryError, onError]);

  const archivedContents = missingIds.length
    ? (archivedContentsQuery.data ?? EMPTY_CONTENTS)
    : EMPTY_CONTENTS;
  function contentByRef(value: string) {
    return libraryByRef?.get(value) ?? archivedContents.find((item) => refValue(item) === value);
  }

  return {
    chats,
    chatsLoaded: chatsQuery.data !== undefined,
    setChats,
    loadChats,
    library,
    libraryError,
    loadLibrary,
    retryLibrary,
    pinnedPrompt,
    pinnedPromptId,
    libraryByRef,
    contentByRef,
  };
}
