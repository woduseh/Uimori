import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { chatSettingsEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';

export function useChatOptions(chatId: string, enabled: boolean, refreshKey: string | null = null) {
  const client = useQueryClient();
  const options = useQuery<ChatOptionState>({
    queryKey: queryKeys.chatOptions(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        chatSettingsEndpoints.readOptions,
        { chatId },
        signal
      ) as Promise<ChatOptionState>,
    enabled: Boolean(chatId) && enabled,
  });

  // Options and the reader load in parallel. The first detail establishes a baseline,
  // even if the options response happened to arrive before it.
  const last = useRef<{ chatId: string; key: string } | null>(null);
  useEffect(() => {
    if (!refreshKey) {
      if (last.current?.chatId !== chatId) last.current = null;
      return;
    }
    const previous = last.current;
    last.current = { chatId, key: refreshKey };
    if (previous?.chatId === chatId && previous.key !== refreshKey)
      void client.invalidateQueries(
        { queryKey: queryKeys.chatOptions(chatId) },
        { cancelRefetch: false }
      );
  }, [chatId, refreshKey, client]);
  return options;
}
