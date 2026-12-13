import { setDirtyState } from './dirty-registry.js';
import { openRecoveryDatabase } from './recovery-database.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';

export type DraftLocation = 'local' | 'session' | 'memory';

type Snapshot = { owner: string; key: string; token: string; value: string; savedAt: number };
type DraftState = {
  value: string;
  location: DraftLocation;
  pending?: boolean;
  token?: string;
  owned?: boolean;
  retiredTokens?: string[];
};
let pageLock: string | undefined;
let db: IDBDatabase | undefined;
const drafts = new Map<string, DraftState>();
const observers = new Set<() => void>();
const storeKey = (key: string, token: string) => ['draft', key, token];

export function subscribeDraftStorage(listener: () => void) {
  observers.add(listener);
  return () => {
    observers.delete(listener);
  };
}

function publish(key: string, state?: DraftState) {
  if (state) drafts.set(key, state);
  else drafts.delete(key);
  setDirtyState('unpersisted:' + key, state?.location === 'memory');
  for (const listener of observers) listener();
}

export function draftLocation(key: string): DraftLocation | 'pending' {
  const state = drafts.get(key);
  if (state?.pending) return 'pending';
  return state?.location ?? (readOptionalStorage('session', key) !== null ? 'session' : 'local');
}

export function draftValue(key: string) {
  return (
    drafts.get(key)?.value ??
    readOptionalStorage('session', key) ??
    readOptionalStorage('local', key)
  );
}

export function storedDraft(key: string) {
  const current = drafts.get(key);
  if (current?.location === 'local') return current.value;
  return readOptionalStorage('session', key) ?? readOptionalStorage('local', key);
}

export function draftEntries() {
  return drafts.entries();
}

async function activeDraftOwners() {
  if (!navigator.locks) return new Set<string>();
  pageLock = 'uimori-draft-' + crypto.randomUUID();
  const hold = () =>
    navigator.locks.request(
      pageLock!,
      () =>
        new Promise<void>((release) => {
          window.addEventListener('pagehide', () => release(), { once: true });
        })
    );
  void hold().catch(() => {
    pageLock = undefined;
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && pageLock)
      void hold().catch(() => {
        pageLock = undefined;
      });
  });
  const locks = await navigator.locks.query();
  return new Set(locks.held?.map((lock) => lock.name));
}

export async function loadDrafts(pointer: (key: string) => string) {
  try {
    const database = await openRecoveryDatabase();
    const rows = await new Promise<Snapshot[]>((resolve, reject) => {
      const request = database
        .transaction('buffers')
        .objectStore('buffers')
        .getAll(IDBKeyRange.bound(['draft'], ['draft', []]));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const active = await activeDraftOwners().catch(() => new Set<string>());
    db = database;
    for (const row of rows.sort((a, b) => a.savedAt - b.savedAt)) {
      if (row.owner && active.has(row.owner)) continue;
      const selected = readOptionalStorage('session', pointer(row.key));
      const existing = drafts.get(row.key);
      if (selected && existing?.token === selected) {
        if (row.token !== selected) {
          existing.retiredTokens = [...new Set([...(existing.retiredTokens ?? []), row.token])];
        }
        continue;
      }
      const journal = readOptionalStorage('session', row.key);
      const retiredTokens = [
        ...(existing?.retiredTokens ?? []),
        ...(existing?.token && existing.token !== row.token ? [existing.token] : []),
      ];
      drafts.set(row.key, {
        token: row.token,
        value: journal ?? row.value,
        location: journal !== null && journal !== row.value ? 'session' : 'local',
        ...(retiredTokens.length ? { retiredTokens: [...new Set(retiredTokens)] } : {}),
      });
    }
  } catch {
    db = undefined;
  }
}

export function saveDraft(key: string, value: string, pointer: string): DraftLocation {
  const previous = drafts.get(key);
  const journaled = writeOptionalStorage('session', key, value);
  const location = journaled ? 'session' : 'memory';
  if (!db) {
    publish(key, { value, location });
    return location;
  }
  const token = (previous?.owned && previous.token) || crypto.randomUUID();
  const tokensToDelete = [
    ...new Set([
      ...(previous?.retiredTokens ?? []),
      ...(previous?.token && previous.token !== token ? [previous.token] : []),
    ]),
  ];
  const state: DraftState = {
    value,
    pending: true,
    location,
    owned: true,
    token,
    ...(tokensToDelete.length ? { retiredTokens: tokensToDelete } : {}),
  };
  publish(key, state);
  const fallback = () => {
    if (drafts.get(key) === state)
      publish(key, {
        value,
        location,
        token: previous?.token,
        owned: previous?.owned,
        ...(tokensToDelete.length ? { retiredTokens: tokensToDelete } : {}),
      });
  };
  try {
    const tx = db.transaction('buffers', 'readwrite');
    const store = tx.objectStore('buffers');
    // Only this page may replace its own slot. Recovered and stale slots are retired on commit.
    store.put(
      { key, value, token, owner: pageLock ?? '', savedAt: Date.now() } satisfies Snapshot,
      storeKey(key, token)
    );
    for (const staleToken of tokensToDelete) store.delete(storeKey(key, staleToken));
    tx.onabort = fallback;
    tx.oncomplete = () => {
      if (drafts.get(key) !== state) return;
      removeOptionalStorage('session', key);
      writeOptionalStorage('session', pointer, token);
      removeOptionalStorage('local', key);
      publish(key, { value, location: 'local', token, owned: true });
    };
  } catch {
    fallback();
  }
  return state.location;
}

export function discardDraft(key: string, pointer: string, all = false) {
  const state = drafts.get(key);
  removeOptionalStorage('session', key);
  removeOptionalStorage('session', pointer);
  removeOptionalStorage('local', key);
  publish(key);
  const tokensToDelete = [
    ...new Set([...(state?.token ? [state.token] : []), ...(state?.retiredTokens ?? [])]),
  ];
  if (db && (all || tokensToDelete.length > 0)) {
    try {
      const tx = db.transaction('buffers', 'readwrite');
      const store = tx.objectStore('buffers');
      if (all) {
        store.delete(IDBKeyRange.bound(['draft', key], ['draft', key, []]));
      } else {
        for (const staleToken of tokensToDelete) store.delete(storeKey(key, staleToken));
      }
    } catch {}
  }
}
