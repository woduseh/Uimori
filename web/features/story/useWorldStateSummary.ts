import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { chatEndpoints } from '#contracts';
import type { ChatWorldState } from '../../../core/world-state.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';

export function useWorldStateSummary(chatId: string, refreshKey: string | number) {
  const query = useQuery({
    queryKey: queryKeys.worldState(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(chatEndpoints.readWorldState, { chatId }, signal) as Promise<ChatWorldState>,
    enabled: Boolean(chatId),
  });
  useEffect(() => {
    if (chatId && refreshKey) void query.refetch();
  }, [chatId, refreshKey, query.refetch]);
  return chatId ? (query.data ?? null) : null;
}
