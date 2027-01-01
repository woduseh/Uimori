import { personalWorkspaceEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import {
  normalizeActivityAcknowledgementKey,
  type ActivityFeed,
} from '../../../core/activity-feed.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';

export function useChatAcknowledgements(chatId: string) {
  const queryClient = useQueryClient();
  const [persistenceErrorChatId, setPersistenceErrorChatId] = useState<string | null>(null);
  const ackQuery = useQuery<{ keys: string[] }>({
    queryKey: queryKeys.activityAcknowledgements(chatId),
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.readChatActivityAcknowledgements, { chatId }, signal),
    enabled: Boolean(chatId),
  });
  const acknowledged = ackQuery.data?.keys ?? [];
  const persistenceError = persistenceErrorChatId === chatId;

  const acknowledge = useCallback(
    (rawKeys: readonly string[]) => {
      if (!chatId) return;
      const normalized = [...new Set(rawKeys.map(normalizeActivityAcknowledgementKey))].filter(
        Boolean
      );
      if (!normalized.length) return;
      const keySet = new Set(normalized);
      setPersistenceErrorChatId(null);
      queryClient.setQueryData<{ keys: string[] }>(
        queryKeys.activityAcknowledgements(chatId),
        (current) => ({
          keys: [...new Set([...(current?.keys ?? []), ...normalized])],
        })
      );
      queryClient.setQueryData<ActivityFeed>(queryKeys.activityFeed, (current) =>
        current
          ? {
              ...current,
              items: current.items.filter(
                (item) => !(item.chatId === chatId && keySet.has(item.acknowledgementKey))
              ),
            }
          : current
      );
      void (async () => {
        for (let index = 0; index < normalized.length; index += 100) {
          await callEndpoint(personalWorkspaceEndpoints.acknowledgeChatActivity, {
            chatId,
            keys: normalized.slice(index, index + 100),
          });
        }
        await queryClient.invalidateQueries({ queryKey: queryKeys.activityFeed });
      })().catch(() => {
        setPersistenceErrorChatId(chatId);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.activityAcknowledgements(chatId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.activityFeed });
      });
    },
    [chatId, queryClient]
  );

  return { acknowledged, persistenceError, acknowledge, isPending: ackQuery.isPending };
}
