import { useSyncExternalStore } from 'react';
import type { NativeVisualAtmosphere } from '../../core/native-work.js';
import { readOptionalStorage, writeOptionalStorage } from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

const listeners = new Set<() => void>();
let inMemoryPaused: boolean | null = null;
let storageListenerAttached = false;

export function isAnimatedAtmosphere(atmosphere?: NativeVisualAtmosphere | null): boolean {
  return atmosphere === 'rain';
}

export function readVisualAtmospherePaused(): boolean {
  if (inMemoryPaused !== null) return inMemoryPaused;
  return readOptionalStorage('local', storageKeys.visualAtmospherePaused) === 'true';
}

function notifyListeners() {
  for (const listener of listeners) listener();
}

function handleStorageEvent(event: StorageEvent) {
  if (event.key !== storageKeys.visualAtmospherePaused && event.key !== null) return;
  try {
    if (event.storageArea && event.storageArea !== localStorage) return;
  } catch {
    return;
  }
  inMemoryPaused = null;
  notifyListeners();
}

function attachStorageListener() {
  if (storageListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('storage', handleStorageEvent);
  storageListenerAttached = true;
}

function detachStorageListener() {
  if (!storageListenerAttached || listeners.size > 0 || typeof window === 'undefined') return;
  window.removeEventListener('storage', handleStorageEvent);
  storageListenerAttached = false;
}

export function subscribeVisualAtmospherePaused(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageListener();
  return () => {
    listeners.delete(listener);
    detachStorageListener();
  };
}

export function setVisualAtmospherePaused(next: boolean | ((prev: boolean) => boolean)): boolean {
  const prev = readVisualAtmospherePaused();
  const resolved = typeof next === 'function' ? next(prev) : next;
  const written = writeOptionalStorage(
    'local',
    storageKeys.visualAtmospherePaused,
    resolved ? 'true' : 'false'
  );
  inMemoryPaused = written ? null : resolved;
  if (resolved !== prev) notifyListeners();
  return resolved;
}

export function toggleVisualAtmospherePaused(): boolean {
  return setVisualAtmospherePaused((prev) => !prev);
}

export function resetVisualAtmospherePausedFallback() {
  inMemoryPaused = null;
}

export function useVisualAtmospherePaused(): readonly [
  boolean,
  (next: boolean | ((prev: boolean) => boolean)) => void,
  () => void,
] {
  const paused = useSyncExternalStore(
    subscribeVisualAtmospherePaused,
    readVisualAtmospherePaused,
    () => false
  );
  return [paused, setVisualAtmospherePaused, toggleVisualAtmospherePaused] as const;
}
