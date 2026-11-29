import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { libraryChangedKey } from '../api.js';
import {
  activityFrame,
  chatListFrame,
  presentationFrame,
  promptWorkspaceFrame,
  resourceFrame,
} from '../live-frames.js';
import { liveStream } from '../live-stream.js';

export const queryKeys = {
  chats: ['chats'] as const,
  library: ['library'] as const,
  promptWorkspace: ['prompt-workspace'] as const,
  promptPreset: (id: string, revision: number) => ['prompt-preset', id, revision] as const,
  archivedContents: (ids: readonly string[]) => ['archived-contents', ...ids] as const,
  themes: ['themes'] as const,
  fonts: ['fonts'] as const,
  activityFeed: ['activity-feed'] as const,
  worldState: (chatId: string) => ['world-state', chatId] as const,
} as const;

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

export function useSseInvalidationBridge(queryClient: QueryClient) {
  useEffect(() => {
    const unsubscribe = liveStream().subscribe(
      () => true,
      (signal) => {
        if (signal === 'resync' || signal === 'visible') {
          void queryClient.invalidateQueries();
          return;
        }
        if (
          chatListFrame(signal) ||
          (signal.event === 'chats' &&
            (/^chat\./u.test(signal.kind) || signal.kind === 'organization.updated'))
        )
          void queryClient.invalidateQueries({ queryKey: queryKeys.chats });
        if (resourceFrame(signal)) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.library });
          void queryClient.invalidateQueries({ queryKey: ['prompt-preset'] });
          void queryClient.invalidateQueries({ queryKey: ['archived-contents'] });
        }
        if (promptWorkspaceFrame(signal)) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.promptWorkspace });
          void queryClient.invalidateQueries({ queryKey: queryKeys.library });
        }
        if (presentationFrame('themes')(signal))
          void queryClient.invalidateQueries({ queryKey: queryKeys.themes });
        if (presentationFrame('fonts')(signal))
          void queryClient.invalidateQueries({ queryKey: queryKeys.fonts });
        if (activityFrame(signal))
          void queryClient.invalidateQueries({ queryKey: queryKeys.activityFeed });
        if (signal.event === 'chats' && signal.chatId)
          void queryClient.invalidateQueries({ queryKey: queryKeys.worldState(signal.chatId) });
      }
    );
    const onStorage = (event: StorageEvent) => {
      if (event.key !== libraryChangedKey) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.library });
      void queryClient.invalidateQueries({ queryKey: queryKeys.promptWorkspace });
    };
    const onFocus = () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.library });
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocus);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocus);
    };
  }, [queryClient]);
}

export function SseQueryBridge() {
  useSseInvalidationBridge(useQueryClient());
  return null;
}
