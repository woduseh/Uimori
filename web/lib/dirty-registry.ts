import { useEffect, useSyncExternalStore } from 'react';

const dirtyIds = new Set<string>();
const listeners = new Set<() => void>();
let beforeUnloadAttached = false;

const onBeforeUnload = (event: BeforeUnloadEvent) => {
  if (dirtyIds.size === 0) return;
  event.preventDefault();
};

function syncBeforeUnload() {
  if (typeof window === 'undefined') return;
  if (dirtyIds.size > 0 && !beforeUnloadAttached) {
    window.addEventListener('beforeunload', onBeforeUnload);
    beforeUnloadAttached = true;
  } else if (dirtyIds.size === 0 && beforeUnloadAttached) {
    window.removeEventListener('beforeunload', onBeforeUnload);
    beforeUnloadAttached = false;
  }
}

function notify() {
  syncBeforeUnload();
  for (const listener of [...listeners]) listener();
}

export function setDirtyState(id: string, dirty: boolean): void {
  const present = dirtyIds.has(id);
  if (dirty === present) return;
  if (dirty) dirtyIds.add(id);
  else dirtyIds.delete(id);
  notify();
}

export function hasAnyDirtyWork(): boolean {
  return dirtyIds.size > 0;
}

export function hasDirtyWork(id: string): boolean {
  return dirtyIds.has(id);
}

export function subscribeDirtyWork(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHasAnyDirtyWork(): boolean {
  return useSyncExternalStore(subscribeDirtyWork, hasAnyDirtyWork, () => false);
}

export function useDirtyGuard(id: string, dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    setDirtyState(id, true);
    return () => {
      setDirtyState(id, false);
    };
  }, [id, dirty]);
}

export function resetDirtyRegistryForTests(): void {
  dirtyIds.clear();
  notify();
}
