import {
  personalWorkspaceEndpoints as endpoints,
  type UserPreferences,
  type UpdateUserPreferences,
} from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useEffect, useMemo, useState } from 'react';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { registerPresentationWriteObserver } from '../../lib/presentation-settings.js';
import { queryKeys } from '../../lib/query-client.js';
import { storageKeys } from '../../lib/storage-keys.js';
import {
  applyRemoteUserPreferences,
  initialPreferences,
  pendingPreferences,
  preferenceForKey,
  type PreferenceName,
  readLocalPreferences,
  rememberPending,
} from './user-preference-storage.js';

type Issue = 'read' | 'save' | PreferenceName[] | null;
type Pending = ReturnType<typeof pendingPreferences>;

export function createPreferenceSync({
  save,
  refresh,
  cache,
  report,
}: {
  save: (patch: UpdateUserPreferences) => Promise<UserPreferences>;
  refresh: () => Promise<UserPreferences>;
  cache: (saved: UserPreferences) => void;
  report: (issue: Issue) => void;
}) {
  let server: UserPreferences | undefined;
  const initialSnapshot = initialPreferences();
  let failed: 'read' | 'save' | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving = false;
  let stopped = false;
  let fallback: Pending | undefined;
  const editedHere = new Set<PreferenceName>();

  function pending() {
    return fallback ?? pendingPreferences();
  }

  function remember(state: Pending) {
    fallback = rememberPending(state) ? undefined : state;
    report(failed ?? (state.review.size ? [...state.review] : null));
  }

  function schedule() {
    if (!server || saving || failed || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), 250);
  }

  function changed(...names: PreferenceName[]) {
    const state = pending();
    if (!state.fields.size) state.revision = server?.revision ?? null;
    for (const name of names) {
      state.review.delete(name);
      state.fields.add(name);
      editedHere.add(name);
    }
    remember(state);
    schedule();
  }

  function receive(next: UserPreferences) {
    if (stopped || (server && next.revision < server.revision)) return;
    const first = !server;
    const recovering = failed !== null;
    const wasEmpty = !server?.revision;
    server = next;
    const state = pending();
    const { fields, revision, review } = state;
    if (failed === 'read') failed = null;
    if (next.revision > 0) {
      const local = readLocalPreferences();
      // Never silently erase hand-curated lists that predate workspace sync.
      if (wasEmpty) {
        for (const name of ['favoriteThemes', 'botTreeOrder'] as const) {
          if (next[name] === undefined && local[name]?.length && !fields.has(name))
            review.add(name);
        }
      }
      if (!saving) {
        for (const name of [...fields, ...review]) {
          if (
            local[name] === undefined ||
            JSON.stringify(local[name]) === JSON.stringify(next[name])
          ) {
            fields.delete(name);
            review.delete(name);
            editedHere.delete(name);
          } else if ((first || recovering) && !editedHere.has(name) && revision !== next.revision) {
            fields.delete(name);
            review.add(name);
          }
        }
      }
      if (!fields.size) failed = null;
      applyRemoteUserPreferences(next, new Set([...fields, ...review]));
    }
    remember(state);
    if (
      (first || recovering) &&
      (fields.size || (!next.revision && Object.keys(initialSnapshot).length))
    )
      schedule();
  }

  async function flush() {
    if (stopped || saving || failed || !server) return;
    const initial = server.revision === 0;
    const local = readLocalPreferences();
    const fields = [...pending().fields].filter((name) => local[name] !== undefined);
    const edits = Object.fromEntries(fields.map((name) => [name, local[name]]));
    const patch = initial ? { ...initialSnapshot, ...edits } : edits;
    if (!Object.keys(patch).length) return;
    saving = true;
    try {
      // Only the one-time migration needs a revision guard. A losing client
      // must retry its actual edits, never its old snapshot.
      const saved = await save(initial ? { ...patch, expectedRevision: 0 } : patch);
      if (stopped) return;
      const current = readLocalPreferences();
      const state = pending();
      for (const name of fields) {
        if (JSON.stringify(current[name]) === JSON.stringify(local[name])) {
          state.fields.delete(name);
          editedHere.delete(name);
        }
      }
      state.revision = saved.revision;
      remember(state);
      if (saved.revision >= server.revision) cache(saved);
      receive(saved.revision >= server.revision ? saved : server);
    } catch (error) {
      if (stopped) return;
      if (initial && error instanceof ApiError && error.status === 409) {
        await reload();
        if (!stopped && !server.revision) readFailed();
      } else {
        editedHere.clear();
        failed = 'save';
        report(failed);
      }
    } finally {
      saving = false;
      if (pending().fields.size) schedule();
    }
  }

  async function reload() {
    try {
      receive(await refresh());
    } catch {
      if (!stopped) readFailed();
    }
  }

  async function retry() {
    if (saving) return;
    await reload();
    if (!stopped && failed !== 'read') {
      clearTimeout(timer);
      failed = null;
      await flush();
    }
  }

  function resolveReview(keepLocal: boolean) {
    if (!server) return;
    const state = pending();
    if (keepLocal) changed(...state.review);
    else {
      state.review.clear();
      remember(state);
      applyRemoteUserPreferences(server, state.fields);
    }
  }

  function readFailed() {
    failed = 'read';
    report(failed);
  }

  function connect() {
    stopped = false;
    const unsubscribe = registerPresentationWriteObserver((key) => {
      const name = preferenceForKey(key);
      if (name) changed(name);
    });
    const online = () => {
      if (failed) void retry();
    };
    const stored = (event: StorageEvent) => {
      if (event.key !== storageKeys.pendingPreferences) return;
      const state = pending();
      if (!state.fields.size && failed === 'save') failed = null;
      report(failed ?? (state.review.size ? [...state.review] : null));
    };
    window.addEventListener('online', online);
    window.addEventListener('storage', stored);
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
      window.removeEventListener('online', online);
      window.removeEventListener('storage', stored);
    };
  }

  return { receive, changed, retry, resolveReview, connect, readFailed };
}

const queryKey = queryKeys.userPreferences;
const read = (signal: AbortSignal) =>
  callEndpoint(
    endpoints.readUserPreferences,
    {},
    AbortSignal.any([signal, AbortSignal.timeout(10000)])
  );

export function useUserPreferencesSync() {
  const client = useQueryClient();
  const [issue, setIssue] = useState<Issue>(null);
  const [sync] = useState(() =>
    createPreferenceSync({
      save: (input) =>
        callEndpoint(endpoints.updateUserPreferences, input, AbortSignal.timeout(10000)),
      refresh: () =>
        client.fetchQuery({
          queryKey,
          queryFn: ({ signal }) => read(signal),
          staleTime: 0,
          retry: false,
        }),
      cache: (saved) => client.setQueryData(queryKey, saved),
      report: setIssue,
    })
  );
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => read(signal),
    retry: false,
    staleTime: 60_000,
  });
  useEffect(() => sync.connect(), [sync]);
  useEffect(() => {
    if (query.data) sync.receive(query.data);
    else if (query.isError) sync.readFailed();
  }, [query.data, query.isError, sync]);
  return useMemo(
    () => ({ issue, changed: sync.changed, retry: sync.retry, resolveReview: sync.resolveReview }),
    [issue, sync]
  );
}

export const PreferenceSyncContext = createContext<ReturnType<
  typeof useUserPreferencesSync
> | null>(null);
