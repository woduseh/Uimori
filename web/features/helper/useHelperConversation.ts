import { helperEndpoints } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HelperContextCompactionSummary,
  HelperConversation,
  HelperMessage,
  HelperTask,
} from '../../../core/helper.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys, useLiveStreamDown } from '../../lib/query-client.js';
import { helperPollDelay } from '../../lib/poll-delays.js';

export type HelperTaskView = Omit<HelperTask, 'snapshot'> & { modelTitle: string };
type View = {
  conversation: HelperConversation;
  messages: HelperMessage[];
  tasks: HelperTaskView[];
  context?: HelperContextCompactionSummary;
  hasOlderMessages: boolean;
  hasOlderTasks: boolean;
};
const viewActive = (view: View | undefined) =>
  Boolean(view?.tasks.some((task) => ['queued', 'running'].includes(task.status)));

type ViewPage = {
  messages: HelperMessage[];
  tasks: HelperTaskView[];
  conversation: HelperConversation;
  context?: HelperContextCompactionSummary;
};

export function mergeHelperView(previous: View | undefined, page: ViewPage): View {
  const { messages, tasks, conversation: latestConversation, context } = page;
  const messageIds = new Set(messages.map((message) => message.id));
  const latestGroups = new Map(
    messages.map((message) => [message.requestGroupId, message.latestTaskId])
  );
  const taskIds = new Set(tasks.map((task) => task.id));
  return {
    conversation:
      previous?.conversation.revision &&
      previous.conversation.revision > latestConversation.revision
        ? previous.conversation
        : latestConversation,
    messages: [
      ...(previous?.messages ?? []).filter(
        (message) =>
          !messageIds.has(message.id) &&
          (!message.requestGroupId ||
            !latestGroups.has(message.requestGroupId) ||
            latestGroups.get(message.requestGroupId) === message.taskId)
      ),
      ...messages,
    ],
    tasks: [...tasks, ...(previous?.tasks ?? []).filter((task) => !taskIds.has(task.id))],
    context: context ?? previous?.context,
    hasOlderMessages: messages.length === 100 && (previous?.hasOlderMessages ?? true),
    hasOlderTasks: tasks.length === 50 && (previous?.hasOlderTasks ?? true),
  };
}

export function useHelperConversation(open: boolean, conversationId: string | null) {
  const queryClient = useQueryClient();
  const streamDown = useLiveStreamDown();
  const scopeKey = conversationId ?? '';
  const selectedScope = useRef(scopeKey);
  selectedScope.current = scopeKey;
  const [localError, setLocalErrorState] = useState<{ scope: string; message: string } | null>(
    null
  );
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const alive = useRef(true);
  const earlierLock = useRef(false);

  const setLocalError = useCallback((message: string | null) => {
    setLocalErrorState(message ? { scope: selectedScope.current, message } : null);
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fetchView = useCallback(
    async (key: string, signal?: AbortSignal): Promise<View> => {
      const page = (await callEndpoint(
        helperEndpoints.readConversationView,
        { id: key },
        signal
      )) as ViewPage & { eventCursor: number };
      const previous = queryClient.getQueryData<View>(queryKeys.helperConversation(key));
      return mergeHelperView(previous, page);
    },
    [queryClient]
  );

  const query = useQuery<View>({
    queryKey: queryKeys.helperConversation(scopeKey),
    queryFn: ({ signal }) => fetchView(scopeKey, signal),
    enabled: Boolean(open && conversationId),
    refetchInterval: (state) =>
      streamDown
        ? viewActive(state.state.data)
          ? helperPollDelay.conversation.active
          : helperPollDelay.conversation.idle
        : false,
  });

  const current = conversationId ? query.data : undefined;
  const loading = Boolean(open && conversationId) && query.isPending;
  const scopedError = localError?.scope === scopeKey ? localError.message : null;
  const error =
    scopedError ??
    (conversationId && query.error
      ? toUiMessage(query.error, '도우미 대화를 불러오지 못했어요.')
      : null);

  const refresh = useCallback(
    async (conversation: Pick<HelperConversation, 'id'>) => {
      const key = conversation.id;
      await queryClient.fetchQuery({
        queryKey: queryKeys.helperConversation(key),
        queryFn: ({ signal }) => fetchView(key, signal),
        staleTime: 0,
      });
    },
    [queryClient, fetchView]
  );

  const earlier = async (kind: 'messages' | 'tasks') => {
    if (!scopeKey) return;
    const key = queryKeys.helperConversation(scopeKey);
    const view = queryClient.getQueryData<View>(key);
    if (!view || earlierLock.current) return;
    const before = kind === 'messages' ? view.messages[0]?.id : view.tasks.at(-1)?.id;
    if (!before) return;
    earlierLock.current = true;
    setLoadingEarlier(true);
    try {
      if (kind === 'messages') {
        const page = (await callEndpoint(helperEndpoints.listMessages, {
          id: view.conversation.id,
          before,
        })) as HelperMessage[];
        if (!alive.current) return;
        queryClient.setQueryData<View>(key, (latest) => {
          const baseView = latest ?? view;
          const existing = new Set(baseView.messages.map((item) => item.id));
          return {
            ...baseView,
            messages: [...page.filter((item) => !existing.has(item.id)), ...baseView.messages],
            hasOlderMessages: page.length === 100,
          };
        });
      } else {
        const page = (await callEndpoint(helperEndpoints.listTasks, {
          id: view.conversation.id,
          before,
        })) as HelperTaskView[];
        if (!alive.current) return;
        queryClient.setQueryData<View>(key, (latest) => {
          const baseView = latest ?? view;
          const existing = new Set(baseView.tasks.map((item) => item.id));
          return {
            ...baseView,
            tasks: [...baseView.tasks, ...page.filter((item) => !existing.has(item.id))],
            hasOlderTasks: page.length === 50,
          };
        });
      }
    } catch (cause) {
      if (selectedScope.current === scopeKey)
        setLocalError(toUiMessage(cause, '이전 기록을 불러오지 못했어요.'));
    } finally {
      earlierLock.current = false;
      if (alive.current) setLoadingEarlier(false);
    }
  };

  return {
    current,
    loading,
    error,
    setError: setLocalError,
    loadingEarlier,
    refresh,
    readCurrent: (targetId: string) =>
      queryClient.getQueryData<View>(queryKeys.helperConversation(targetId)),
    earlier,
    updateConversation: (conversation: HelperConversation) => {
      queryClient.setQueryData<View>(queryKeys.helperConversation(conversation.id), (previous) =>
        previous && conversation.revision >= previous.conversation.revision
          ? {
              ...previous,
              conversation: {
                ...conversation,
                historyRevision: previous.conversation.historyRevision,
              },
            }
          : previous
      );
    },
    updateTask: (task: HelperTaskView) => {
      queryClient.setQueryData<View>(queryKeys.helperConversation(task.conversationId), (view) => {
        if (!view) return view;
        const existing = view.tasks.some((item) => item.id === task.id);
        return {
          ...view,
          tasks: existing
            ? view.tasks.map((item) => (item.id === task.id ? task : item))
            : [task, ...view.tasks],
        };
      });
    },
  };
}
