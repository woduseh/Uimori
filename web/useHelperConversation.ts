import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HelperContextCompactionSummary,
  HelperConversation,
  HelperEvent,
  HelperMessage,
  HelperTask,
} from '../core/helper.js';
import { api } from './api.js';
import { evictHelperViews } from './helper-conversation-cache.js';
import { diagnosticHelperEvent } from './live-frames.js';
import { watchLive } from './live-stream.js';
import { helperPollDelay } from './poll-delays.js';
import { toUiMessage } from './api-errors.js';

export type HelperTaskView = Omit<HelperTask, 'snapshot'> & { modelTitle: string };
type View = {
  conversation: HelperConversation;
  messages: HelperMessage[];
  tasks: HelperTaskView[];
  context?: HelperContextCompactionSummary;
  hasOlderMessages: boolean;
  hasOlderTasks: boolean;
};
const id = encodeURIComponent;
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
  const scopeKey = conversationId ?? '';
  const selectedScope = useRef(scopeKey);
  selectedScope.current = scopeKey;
  const cache = useRef(new Map<string, View>());
  const cursors = useRef(new Map<string, number>());
  const versions = useRef(new Map<string, number>());
  const requestVersion = useRef(0);
  const [views, setViews] = useState<Record<string, View>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const alive = useRef(true);
  const earlierLock = useRef(false);
  const current = views[scopeKey];
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const write = useCallback((key: string, value: View) => {
    cache.current.delete(key);
    cache.current.set(key, value);
    for (const removed of evictHelperViews(cache.current, selectedScope.current)) {
      cursors.current.delete(removed);
      versions.current.delete(removed);
    }
    if (alive.current) setViews(Object.fromEntries(cache.current));
  }, []);
  const refresh = useCallback(
    async (conversation: Pick<HelperConversation, 'id'>) => {
      const key = conversation.id;
      const version = ++requestVersion.current;
      versions.current.set(key, version);
      try {
        const page = await api<ViewPage & { eventCursor: number }>(
          `/helper/conversations/${id(key)}/view`
        );
        if (!alive.current || versions.current.get(key) !== version) return;
        if (!cursors.current.has(key)) cursors.current.set(key, page.eventCursor);
        const previous = cache.current.get(key);
        write(key, mergeHelperView(previous, page));
      } finally {
        if (versions.current.get(key) === version) versions.current.delete(key);
      }
    },
    [write]
  );
  useEffect(() => {
    if (!open || !conversationId) return;
    let disposed = false,
      initialized = false,
      needsRefresh = false;
    const report = (cause: unknown) => {
      if (!disposed && selectedScope.current === scopeKey)
        setError(toUiMessage(cause, '도우미 대화를 불러오지 못했어요.'));
    };
    const queuedTask = (taskId: string | null) =>
      taskId !== null &&
      Boolean(
        cache.current
          .get(conversationId)
          ?.tasks.some((task) => task.id === taskId && task.status === 'queued')
      );
    const changesView = (event: Pick<HelperEvent, 'kind' | 'taskId'>) =>
      !diagnosticHelperEvent(event) || queuedTask(event.taskId);
    const events = async () => {
      let cursor = cursors.current.get(conversationId) ?? 0;
      let changed = false;
      for (;;) {
        const page = await api<HelperEvent[]>(
          `/helper/conversations/${id(conversationId)}/events?after=${cursor}`
        );
        if (disposed) return false;
        for (const event of page) {
          if (event.seq <= cursor) continue;
          cursor = event.seq;
          if (changesView(event)) changed = true;
        }
        cursors.current.set(
          conversationId,
          Math.max(cursors.current.get(conversationId) ?? 0, cursor)
        );
        if (page.length < 500 || document.hidden) break;
      }
      return changed;
    };
    const sync = async () => {
      try {
        if (!initialized) {
          if (cursors.current.has(conversationId)) await events();
          if (disposed || document.hidden) return;
          await refresh({ id: conversationId });
          initialized = true;
          needsRefresh = false;
        } else {
          needsRefresh = (await events()) || needsRefresh;
          if (needsRefresh && !disposed && !document.hidden) {
            await refresh({ id: conversationId });
            needsRefresh = false;
          }
        }
        if (!disposed && selectedScope.current === scopeKey) setError(null);
      } catch (cause) {
        report(cause);
        throw cause;
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    const live = watchLive({
      match: (frame) =>
        frame.event === 'helper' && frame.conversationId === conversationId && changesView(frame),
      refresh: sync,
      fallbackMs: () =>
        viewActive(cache.current.get(scopeKey))
          ? helperPollDelay.conversation.active
          : helperPollDelay.conversation.idle,
    });
    const cached = cache.current.get(scopeKey);
    if (cached) {
      cache.current.delete(scopeKey);
      cache.current.set(scopeKey, cached);
    }
    setLoading(!cached);
    setError(null);
    live.request();
    return () => {
      disposed = true;
      live.dispose();
    };
  }, [open, scopeKey, conversationId, refresh]);
  const earlier = async (kind: 'messages' | 'tasks') => {
    const view = cache.current.get(scopeKey);
    if (!view || earlierLock.current) return;
    const before = kind === 'messages' ? view.messages[0]?.id : view.tasks.at(-1)?.id;
    if (!before) return;
    earlierLock.current = true;
    setLoadingEarlier(true);
    try {
      const base = `/helper/conversations/${id(view.conversation.id)}`;
      if (kind === 'messages') {
        const page = await api<HelperMessage[]>(`${base}/messages?before=${id(before)}`);
        if (!alive.current || (!cache.current.has(scopeKey) && selectedScope.current !== scopeKey))
          return;
        const latest = cache.current.get(scopeKey) ?? view;
        const existing = new Set(latest.messages.map((item) => item.id));
        write(scopeKey, {
          ...latest,
          messages: [...page.filter((item) => !existing.has(item.id)), ...latest.messages],
          hasOlderMessages: page.length === 100,
        });
      } else {
        const page = await api<HelperTaskView[]>(`${base}/tasks?before=${id(before)}`);
        if (!alive.current || (!cache.current.has(scopeKey) && selectedScope.current !== scopeKey))
          return;
        const latest = cache.current.get(scopeKey) ?? view;
        const existing = new Set(latest.tasks.map((item) => item.id));
        write(scopeKey, {
          ...latest,
          tasks: [...latest.tasks, ...page.filter((item) => !existing.has(item.id))],
          hasOlderTasks: page.length === 50,
        });
      }
    } catch (cause) {
      if (selectedScope.current === scopeKey)
        setError(toUiMessage(cause, '이전 기록을 불러오지 못했어요.'));
    } finally {
      earlierLock.current = false;
      if (alive.current) setLoadingEarlier(false);
    }
  };
  return {
    current,
    loading,
    error,
    setError,
    loadingEarlier,
    refresh,
    readCurrent: (conversationId: string) => cache.current.get(conversationId),
    earlier,
    updateConversation: (conversation: HelperConversation) => {
      const previous = cache.current.get(conversation.id);
      if (previous && conversation.revision >= previous.conversation.revision)
        write(conversation.id, {
          ...previous,
          conversation: {
            ...conversation,
            historyRevision: previous.conversation.historyRevision,
          },
        });
    },
    updateTask: (task: HelperTaskView) => {
      const view = cache.current.get(task.conversationId);
      if (!view) return;
      const existing = view.tasks.some((item) => item.id === task.id);
      write(task.conversationId, {
        ...view,
        tasks: existing
          ? view.tasks.map((item) => (item.id === task.id ? task : item))
          : [task, ...view.tasks],
      });
    },
  };
}
