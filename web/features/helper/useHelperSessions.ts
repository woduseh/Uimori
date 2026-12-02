import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { helperEndpoints } from '#contracts';
import type { HelperConversation, HelperScope, HelperStatus } from '../../../core/helper.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { listedHelperSessions } from './helper-navigation-model.js';
import { parseOwnJson } from '../../lib/json.js';
import { queryKeys, useLiveStreamDown } from '../../lib/query-client.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { helperPollDelay } from '../../lib/poll-delays.js';
import { storageKeys } from '../../lib/storage-keys.js';

export type HelperSession = HelperConversation & {
  title?: string;
  updatedAt?: string;
  activity?: { running: number; queued: number };
  latestEventSeq?: number;
  latestActivityEventSeq?: number;
  readActivityEventSeq?: number;
  lastTaskStatus?: HelperStatus;
  lastActivityAt?: string;
  chatTitle?: string;
  projectId?: string | null;
  unused?: true;
};

const helperGroupKey = (scope: HelperScope) =>
  scope.kind === 'chat' ? `chat:${scope.chatId}` : 'library';
function read(key: string) {
  return readOptionalStorage('local', key);
}
function remember(key: string, value: string | null) {
  if (value === null) removeOptionalStorage('local', key);
  else writeOptionalStorage('local', key, value);
}
const openedSessions = new Set<string>();
const localReadKey = storageKeys.helperSeen;
const localRead = (id: string) => Number(read(localReadKey(id)) ?? 0);

export function forgetHelperSession(conversation: HelperConversation) {
  for (const key of [
    storageKeys.helperSession('all'),
    storageKeys.helperSession(helperGroupKey(conversation.scope)),
    storageKeys.helperSessionScope(JSON.stringify(conversation.scope)),
  ])
    if (read(key) === conversation.id) remember(key, null);
  remember(localReadKey(conversation.id), null);
  openedSessions.delete(conversation.id);
}
export function selectedHelperSession(scope: HelperScope) {
  return read(storageKeys.helperSessionScope(JSON.stringify(scope)));
}

export function useHelperSessions(
  open: boolean,
  scope: HelperScope,
  expanded = false,
  selectionEpoch?: { current: number }
) {
  const queryClient = useQueryClient();
  const streamDown = useLiveStreamDown();
  const group = expanded ? 'all' : helperGroupKey(scope);
  const scopeKey = JSON.stringify(scope);
  const [carried, setCarried] = useState<HelperSession | null>(null);
  const lastScope = useRef(JSON.stringify(scope));
  const [selected, setSelected] = useState<Record<string, string | null>>({});
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [creating, setCreating] = useState(false);
  const [seen, setSeen] = useState<Record<string, number>>({});
  const selectionVersions = useRef(new Map<string, number>());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const selectionScopes = useRef(new Map<string, string>());
  const viewedScope = useRef(scopeKey);
  viewedScope.current = scopeKey;
  const alive = useRef(true);
  const createLock = useRef(false);
  const openingScope = useRef<string | null>(null);
  const scopeChanged = lastScope.current !== scopeKey;
  if (scopeChanged) {
    lastScope.current = scopeKey;
    if (carried && JSON.stringify(carried.scope) !== scopeKey) setCarried(null);
  }
  const carriedSession =
    scopeChanged && carried && JSON.stringify(carried.scope) !== scopeKey ? null : carried;
  const currentId = carriedSession?.id ?? selected[group] ?? null;

  const fetchSessions = useCallback(
    async (signal?: AbortSignal): Promise<HelperSession[]> => {
      const target = parseOwnJson(scopeKey) as HelperScope;
      return (await callEndpoint(
        helperEndpoints.listConversations,
        expanded
          ? { kind: 'all' }
          : target.kind === 'chat'
            ? { kind: 'chat', chatId: target.chatId }
            : { kind: 'library' },
        signal
      )) as HelperSession[];
    },
    [expanded, scopeKey]
  );

  const query = useQuery<HelperSession[]>({
    queryKey: queryKeys.helperSessions(group),
    queryFn: ({ signal }) => fetchSessions(signal),
    enabled: open,
    refetchInterval: (state) => {
      if (!streamDown) return false;
      const active = state.state.data?.some(
        (session) => session.activity?.running || session.activity?.queued
      );
      return active ? helperPollDelay.sessions.active : helperPollDelay.sessions.idle;
    },
  });

  const groupList = query.data ?? [];
  const sessions = listedHelperSessions(
    carriedSession && !groupList.some((item) => item.id === carriedSession.id)
      ? [carriedSession, ...groupList]
      : groupList,
    scope,
    openedSessions
  );
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const confirmedReads = useRef(new Map<string, number>());
  const readWrites = useRef(new Map<string, number>());
  const mergedLocalReads = useRef(new Set<string>());

  const raiseSeen = useCallback((id: string, sequence: number) => {
    setSeen((old) => ((old[id] ?? 0) >= sequence ? old : { ...old, [id]: sequence }));
  }, []);
  const saveRead = useCallback(
    (id: string, sequence: number) => {
      if ((readWrites.current.get(id) ?? 0) >= sequence) return;
      readWrites.current.set(id, sequence);
      callEndpoint(helperEndpoints.markConversationRead, { id, activityEventSeq: sequence })
        .then((result) => {
          confirmedReads.current.set(
            id,
            Math.max(confirmedReads.current.get(id) ?? 0, result.readActivityEventSeq)
          );
          if (localRead(id) <= result.readActivityEventSeq) remember(localReadKey(id), null);
          if (alive.current) raiseSeen(id, result.readActivityEventSeq);
        })
        .catch(() => {})
        .finally(() => {
          if (readWrites.current.get(id) === sequence) readWrites.current.delete(id);
        });
    },
    [raiseSeen]
  );
  const acknowledge = useCallback(
    (ids?: string[]) => {
      for (const item of sessionsRef.current.filter((item) => !ids || ids.includes(item.id))) {
        const known = Math.max(
          item.readActivityEventSeq ?? 0,
          confirmedReads.current.get(item.id) ?? 0
        );
        const sequence = Math.max(item.latestActivityEventSeq ?? 0, localRead(item.id), known);
        raiseSeen(item.id, sequence);
        if (sequence <= known) continue;
        remember(localReadKey(item.id), String(sequence));
        saveRead(item.id, sequence);
      }
    },
    [raiseSeen, saveRead]
  );
  const mergeLocalReads = useCallback(
    (values: HelperSession[]) => {
      for (const item of values) {
        if (mergedLocalReads.current.has(item.id)) continue;
        mergedLocalReads.current.add(item.id);
        const local = localRead(item.id);
        if (!local) continue;
        if (local > (item.readActivityEventSeq ?? 0)) saveRead(item.id, local);
        else remember(localReadKey(item.id), null);
      }
    },
    [saveRead]
  );
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const select = useCallback(
    (conversation: HelperConversation, markRead = true) => {
      if (markRead) acknowledge([conversation.id]);
      openedSessions.add(conversation.id);
      const key = helperGroupKey(conversation.scope);
      setCarried(conversation);
      selectionVersions.current.set(key, (selectionVersions.current.get(key) ?? 0) + 1);
      selectionVersions.current.set('all', (selectionVersions.current.get('all') ?? 0) + 1);
      selectionScopes.current.set(key, viewedScope.current);
      remember(storageKeys.helperSession(key), conversation.id);
      remember(storageKeys.helperSession('all'), conversation.id);
      remember(storageKeys.helperSessionScope(JSON.stringify(conversation.scope)), conversation.id);
      selectedRef.current = {
        ...selectedRef.current,
        [key]: conversation.id,
        all: conversation.id,
      };
      setSelected(selectedRef.current);
      queryClient.setQueryData<HelperSession[]>(queryKeys.helperSessions(key), (old) => [
        conversation,
        ...(old ?? []).filter((item) => item.id !== conversation.id),
      ]);
    },
    [acknowledge, queryClient]
  );

  useEffect(() => {
    if (!open || !query.data) return;
    const values = query.data;
    mergeLocalReads(values);
    if (carriedSession) return;
    const moved =
      selectionScopes.current.has(group) && selectionScopes.current.get(group) !== scopeKey;
    const saved = moved
      ? read(storageKeys.helperSessionScope(scopeKey))
      : (selectedRef.current[group] ?? read(storageKeys.helperSession(group)));
    const chosen =
      values.find((item) => item.id === saved) ??
      values.find((item) => JSON.stringify(item.scope) === scopeKey);
    if (chosen) {
      if (selectedRef.current[group] !== chosen.id) select(chosen, false);
      return;
    }
    const openKey = `${group}:${scopeKey}:${expanded}`;
    if (openingScope.current === openKey) return;
    openingScope.current = openKey;
    const selectionVersion = selectionVersions.current.get(group) ?? 0;
    const target = parseOwnJson(scopeKey) as HelperScope;
    let cancelled = false;
    void callEndpoint(helperEndpoints.openConversation, {
      scope: expanded ? { kind: 'library', workId: 'workspace' } : target,
    })
      .then((created) => {
        if (!alive.current || cancelled) return;
        if ((selectionVersions.current.get(group) ?? 0) === selectionVersion) select(created);
        else
          queryClient.setQueryData<HelperSession[]>(queryKeys.helperSessions(group), (old) => [
            ...(old ?? []).filter((item) => item.id !== created.id),
            created,
          ]);
      })
      .catch((cause) => {
        if (alive.current && !cancelled)
          setErrors((old) => ({
            ...old,
            [group]: toUiMessage(cause, '대화를 불러오지 못했어요.'),
          }));
      })
      .finally(() => {
        if (openingScope.current === openKey) openingScope.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    query.data,
    carriedSession,
    group,
    scopeKey,
    expanded,
    mergeLocalReads,
    select,
    queryClient,
  ]);

  const reload = useCallback(async () => {
    const values = await queryClient.fetchQuery({
      queryKey: queryKeys.helperSessions(group),
      queryFn: ({ signal }) => fetchSessions(signal),
      staleTime: 0,
    });
    return values.some((session) => session.activity?.running || session.activity?.queued);
  }, [queryClient, group, fetchSessions]);

  const unread = sessions
    .filter(
      (item) =>
        (item.latestActivityEventSeq ?? 0) >
        Math.max(item.readActivityEventSeq ?? 0, seen[item.id] ?? 0, localRead(item.id))
    )
    .map((item) => item.id);

  const create = async () => {
    if (createLock.current) return;
    createLock.current = true;
    setCreating(true);
    setErrors((old) => ({ ...old, [group]: null }));
    const creationScope: HelperScope = expanded ? { kind: 'library', workId: 'workspace' } : scope;
    const selectionVersion = selectionVersions.current.get(group) ?? 0;
    const epoch = selectionEpoch?.current;
    try {
      const value = await callEndpoint(helperEndpoints.createConversation, {
        scope: creationScope,
        requestKey: crypto.randomUUID(),
      });
      if (alive.current) {
        if (
          (selectionVersions.current.get(group) ?? 0) === selectionVersion &&
          selectionEpoch?.current === epoch
        )
          select(value);
        else
          queryClient.setQueryData<HelperSession[]>(queryKeys.helperSessions(group), (old) => [
            ...(old ?? []).filter((item) => item.id !== value.id),
            value,
          ]);
      }
      return value;
    } catch (cause) {
      if (alive.current)
        setErrors((old) => ({
          ...old,
          [group]: toUiMessage(cause, '대화를 만들지 못했어요.'),
        }));
    } finally {
      createLock.current = false;
      if (alive.current) setCreating(false);
    }
  };

  const queryError = query.error ? toUiMessage(query.error, '대화를 불러오지 못했어요.') : null;

  return {
    sessions,
    unread,
    currentId,
    select,
    acknowledge,
    create,
    creating,
    reload,
    update: (conversation: HelperConversation) => {
      queryClient.setQueriesData<HelperSession[]>(
        { queryKey: queryKeys.helperSessionsPrefix },
        (list) =>
          list?.map((item) => (item.id === conversation.id ? { ...item, ...conversation } : item))
      );
      setCarried((old) => (old?.id === conversation.id ? { ...old, ...conversation } : old));
    },
    remove: (id: string) => {
      queryClient.setQueriesData<HelperSession[]>(
        { queryKey: queryKeys.helperSessionsPrefix },
        (list) => list?.filter((item) => item.id !== id)
      );
      setCarried((old) => (old?.id === id ? null : old));
      selectedRef.current = Object.fromEntries(
        Object.entries(selectedRef.current).map(([key, value]) => [
          key,
          value === id ? null : value,
        ])
      );
      setSelected(selectedRef.current);
    },
    error: errors[group] ?? queryError,
    clearSelection: () => {
      setCarried(null);
      selectedRef.current = { ...selectedRef.current, [group]: null };
      setSelected(selectedRef.current);
    },
    clearError: () => setErrors((old) => ({ ...old, [group]: null })),
  };
}
