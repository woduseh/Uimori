import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { chatSettingsEndpoints } from '#contracts';
import type { ChatOptionState } from '../../../core/chat-options.js';
import { callEndpoint } from '../../lib/api.js';
import { liveStream } from '../../lib/live-stream.js';
import { queryKeys, refetchInvalidatedOnFocus } from '../../lib/query-client.js';

export function useChatOptions(
  chatId: string,
  enabled: boolean,
  refreshKey: string | null = null,
  turnKey: string | null = null
) {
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
    refetchOnWindowFocus: refetchInvalidatedOnFocus,
  });

  // Options and the reader load in parallel. The first detail establishes a baseline,
  // even if the options response happened to arrive before it.
  const last = useRef<{ chatId: string; key: string; turn: string | null } | null>(null);
  const needsTurnRefresh = options.isError || !options.data || options.data.pending.length > 0;
  useEffect(() => {
    if (!refreshKey) {
      if (last.current?.chatId !== chatId) last.current = null;
      return;
    }
    const previous = last.current;
    last.current = { chatId, key: refreshKey, turn: turnKey };
    if (previous?.chatId !== chatId) return;
    // options.updated covers edits and one-off consumption. Keep turn-boundary
    // recovery for pending values, a failed read or a disconnected stream.
    if (
      previous.key !== refreshKey ||
      (previous.turn !== turnKey && (needsTurnRefresh || liveStream().state() !== 'open'))
    )
      void client.invalidateQueries(
        { queryKey: queryKeys.chatOptions(chatId) },
        { cancelRefetch: false }
      );
  }, [chatId, refreshKey, turnKey, needsTurnRefresh, client]);
  return options;
}
