import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { personalWorkspaceEndpoints } from '#contracts';
import type { ActivityFeed, ActivityFeedItem } from '../../../core/activity-feed.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys, useLiveStreamDown } from '../../lib/query-client.js';
import { activityPollDelay } from '../../lib/poll-delays.js';

const EMPTY_FEED: ActivityFeed = { items: [], running: [], helpers: [] };

function groupByChat(items: ActivityFeedItem[]) {
  const result = new Map<string, ActivityFeedItem[]>();
  for (const item of items) result.set(item.chatId, [...(result.get(item.chatId) ?? []), item]);
  return result;
}

export const activityViewedEvent = 'uimori-activity-result-visible';

type Viewed = { chatId: string; sourceId: string; representation: 'original' | 'translation' };

async function fetchVisibleActivityFeed(signal?: AbortSignal): Promise<ActivityFeed> {
  return (await callEndpoint(
    personalWorkspaceEndpoints.readActivityFeed,
    undefined,
    signal
  )) as ActivityFeed;
}

export function useActivityFeed() {
  const queryClient = useQueryClient();
  const streamDown = useLiveStreamDown();
  const [ackError, setAckError] = useState<string | null>(null);
  const pendingViews = useRef(new Set<string>());
  const inFlight = useRef(new Set<string>());

  const query = useQuery({
    queryKey: queryKeys.activityFeed,
    queryFn: ({ signal }) => fetchVisibleActivityFeed(signal),
    refetchInterval: (current) => {
      if (!streamDown) return false;
      const data = current.state.data;
      return data?.running.length ||
        data?.helpers?.some((task) => ['queued', 'running'].includes(task.status))
        ? activityPollDelay.active
        : activityPollDelay.idle;
    },
  });

  const feed = query.data ?? EMPTY_FEED;
  const error =
    ackError ?? (query.error ? toUiMessage(query.error, '활동을 불러오지 못했어요.') : null);

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.activityFeed });
  }, [queryClient]);

  const acknowledge = useCallback(
    async (items: ActivityFeedItem[]) => {
      const eligible = items.filter(
        (item) => item.canAcknowledge && !inFlight.current.has(item.acknowledgementKey)
      );
      if (!eligible.length) return;
      for (const item of eligible) inFlight.current.add(item.acknowledgementKey);
      const grouped = groupByChat(eligible);
      try {
        for (const [chatId, entries] of grouped) {
          const allKeys = entries.map((item) => item.acknowledgementKey);
          for (let i = 0; i < allKeys.length; i += 100) {
            await callEndpoint(personalWorkspaceEndpoints.acknowledgeChatActivity, {
              chatId,
              keys: allKeys.slice(i, i + 100),
            });
          }
          queryClient.setQueryData<{ keys: string[] }>(
            queryKeys.activityAcknowledgements(chatId),
            (current) => ({
              keys: [...new Set([...(current?.keys ?? []), ...allKeys])],
            })
          );
        }
        queryClient.setQueryData<ActivityFeed>(queryKeys.activityFeed, (current) =>
          current
            ? {
                ...current,
                items: current.items.filter(
                  (item) =>
                    !eligible.some(
                      (seen) =>
                        seen.chatId === item.chatId &&
                        seen.acknowledgementKey === item.acknowledgementKey
                    )
                ),
              }
            : current
        );
        setAckError(null);
      } catch (reason) {
        setAckError(toUiMessage(reason, '확인 상태를 저장하지 못했어요.'));
      } finally {
        for (const item of eligible) inFlight.current.delete(item.acknowledgementKey);
      }
    },
    [queryClient]
  );

  const handleViewed = useEffectEvent((target: Viewed) => {
    const matches = feed.items.filter(
      (item) =>
        pendingViews.current.has(item.acknowledgementKey) &&
        item.chatId === target.chatId &&
        item.sourceId === target.sourceId &&
        item.representation === target.representation &&
        item.status === 'completed'
    );
    if (matches.length) void acknowledge(matches);
  });

  useEffect(() => {
    const visible = (event: Event) => {
      const target = (event as CustomEvent<Viewed>).detail;
      if (target) handleViewed(target);
    };
    window.addEventListener(activityViewedEvent, visible);
    return () => {
      window.removeEventListener(activityViewedEvent, visible);
    };
  }, []);

  const inspect = (item: ActivityFeedItem) => {
    if (item.status !== 'completed' || !item.sourceId) return;
    pendingViews.current.add(item.acknowledgementKey);
  };

  return { feed, error, acknowledge, refresh, inspect };
}
