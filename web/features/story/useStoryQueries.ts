import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { chatEndpoints, libraryEndpoints, promptEndpoints } from '#contracts';
import type { Content, Library, PromptPreset } from '../../../core/product.js';
import type { Chat, ReaderDetail } from '../../../core/types.js';
import { callEndpoint } from '../../api.js';
import { toUiMessage } from '../../api-errors.js';
import { refValue } from '../../content-ref.js';
import { queryKeys } from '../../lib/query-client.js';
import type { ReaderNavigation, ReaderNavigationAction } from '../../reader-navigation.js';
import { forgetMissingBots, forgetMissingChats } from '../../storage-keys.js';

const EMPTY_CHATS: Chat[] = [];
const EMPTY_CONTENTS: Content[] = [];

export function useStoryQueries({
  navigation,
  detail,
  navigate,
  onChatDeleted,
  onChatsError,
  onLibraryFailure,
  onClearLibraryError,
  onError,
}: {
  navigation: { current: ReaderNavigation };
  detail: ReaderDetail | null;
  navigate: (action: ReaderNavigationAction) => void;
  onChatDeleted: () => void;
  onChatsError: (error: Error) => void;
  onLibraryFailure: (cause: unknown) => void;
  onClearLibraryError: () => void;
  onError: (cause: Error) => void;
}) {
  const queryClient = useQueryClient();

  const fetchChats = useCallback(
    async (signal?: AbortSignal) => {
      const selectedAtRequest = navigation.current.chat;
      const epoch = navigation.current.epoch;
      const list = (await callEndpoint(chatEndpoints.listChats, undefined, signal)) as Chat[];
      forgetMissingChats(new Set(list.map((chat) => chat.id)));
      if (
        selectedAtRequest &&
        navigation.current.chat === selectedAtRequest &&
        navigation.current.epoch === epoch &&
        !list.some((chat) => chat.id === selectedAtRequest)
      ) {
        navigate({ kind: 'chat-deleted' });
        onChatDeleted();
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

  useEffect(() => {
    if (chatsQuery.error) onChatsError(chatsQuery.error as Error);
  }, [chatsQuery.error, onChatsError]);

  const setChats = useCallback(
    (updater: (previous: Chat[]) => Chat[]) => {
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
    queryFn: ({ signal }) =>
      callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
  });
  const library = libraryQuery.data ?? null;
  const libraryError = libraryQuery.error ? toUiMessage(libraryQuery.error) : null;

  useEffect(() => {
    if (libraryQuery.data) {
      forgetMissingBots(new Set(libraryQuery.data.contents.map((item) => item.id)));
    }
  }, [libraryQuery.data]);

  useEffect(() => {
    if (libraryQuery.error) onLibraryFailure(libraryQuery.error);
  }, [libraryQuery.error, onLibraryFailure]);

  const loadLibrary = useCallback(async () => {
    await queryClient.fetchQuery({
      queryKey: queryKeys.library,
      queryFn: ({ signal }) =>
        callEndpoint(libraryEndpoints.readLibrary, { view: 'summary' }, signal) as Promise<Library>,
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
    queryFn: ({ signal }) =>
      callEndpoint(promptEndpoints.readPreset, { id: pinId! }, signal) as Promise<PromptPreset>,
    enabled: !!pinId && pinRevision !== undefined,
  });

  useEffect(() => {
    if (pinnedPromptQuery.error) onError(pinnedPromptQuery.error as Error);
  }, [pinnedPromptQuery.error, onError]);

  const pinnedPrompt =
    pinnedPromptQuery.data?.id === pinnedPromptId &&
    pinnedPromptQuery.data?.revision === pinnedMetadata?.revision
      ? pinnedPromptQuery.data
      : null;

  const missingAttachmentRefs = useMemo(() => {
    if (!detail?.profile || !library) return [];
    return [...(detail.profile.packageAttachments ?? [])].filter(
      (ref) => !library.contents.some((item) => refValue(item) === refValue(ref))
    );
  }, [detail?.profile, library]);
  const missingIds = useMemo(
    () => missingAttachmentRefs.map((ref) => ref.id).sort(),
    [missingAttachmentRefs]
  );

  const archivedContentsQuery = useQuery({
    queryKey: queryKeys.archivedContents(missingIds),
    queryFn: ({ signal }) =>
      Promise.all(
        missingIds.map(
          (id) => callEndpoint(libraryEndpoints.readContent, { id }, signal) as Promise<Content>
        )
      ),
    enabled: missingIds.length > 0,
  });

  useEffect(() => {
    if (archivedContentsQuery.error) onError(archivedContentsQuery.error as Error);
  }, [archivedContentsQuery.error, onError]);

  const archivedContents = missingIds.length
    ? (archivedContentsQuery.data ?? EMPTY_CONTENTS)
    : EMPTY_CONTENTS;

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
    archivedContents,
  };
}
