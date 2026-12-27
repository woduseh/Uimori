import { useEffect, useEffectEvent, useState, type Dispatch, type SetStateAction } from 'react';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

export function readPresentationSetting(key: string): string | null {
  return readOptionalStorage('local', key);
}

export function readReadingLanguage() {
  return readPresentationChoice(
    storageKeys.readingLanguage,
    ['translation', 'original'] as const,
    'translation'
  );
}

export const PRESENTATION_SYNC_EVENT = 'uimori:presentation-sync';

let reportWriteFailure: (() => void) | undefined;
const writeObservers = new Set<(key: string, value: string) => void>();

export function watchPresentationWriteFailure(listener: () => void) {
  reportWriteFailure = listener;
  return () => {
    if (reportWriteFailure === listener) reportWriteFailure = undefined;
  };
}

export function registerPresentationWriteObserver(observer: (key: string, value: string) => void) {
  writeObservers.add(observer);
  return () => {
    writeObservers.delete(observer);
  };
}

export function emitPresentationSync(keys: readonly string[]) {
  if (!keys.length || typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<readonly string[]>(PRESENTATION_SYNC_EVENT, { detail: keys })
  );
}

export function writePresentationSetting(key: string, value: string) {
  if (!writeOptionalStorage('local', key, value)) {
    reportWriteFailure?.();
    return;
  }
  for (const observer of writeObservers) observer(key, value);
}

export function usePresentationSetting<T>(
  key: string,
  read: () => T,
  {
    serialize = String,
    follow = true,
    receive = (apply) => apply(),
  }: {
    serialize?: (value: T) => string;
    follow?: boolean;
    receive?: (apply: () => void) => void;
  } = {}
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState(read);
  const syncStored = useEffectEvent((targetKey: string, current: T) => {
    const next = serialize(current);
    if (next !== serialize(read())) writePresentationSetting(targetKey, next);
  });
  const accept = useEffectEvent(() => receive(() => setValue(read())));
  useEffect(() => {
    syncStored(key, value);
  }, [key, value]);
  useEffect(() => {
    if (!follow) return;
    const changed = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return;
      try {
        if (event.storageArea === localStorage) accept();
      } catch {}
    };
    const synced = (event: Event) => {
      const keys = (event as CustomEvent<readonly string[]>).detail;
      if (Array.isArray(keys) && keys.includes(key)) accept();
    };
    window.addEventListener('storage', changed);
    window.addEventListener(PRESENTATION_SYNC_EVENT, synced);
    return () => {
      window.removeEventListener('storage', changed);
      window.removeEventListener(PRESENTATION_SYNC_EVENT, synced);
    };
  }, [key, follow]);
  return [value, setValue];
}

export function removePresentationSetting(key: string) {
  removeOptionalStorage('local', key);
}

export function readPresentationChoice<T extends string | number>(
  key: string,
  choices: readonly T[],
  fallback: T
): T {
  const stored = readPresentationSetting(key);
  if (!stored?.trim()) return fallback;
  const value = typeof fallback === 'number' ? Number(stored) : stored;
  return choices.includes(value as T) ? (value as T) : fallback;
}

export function readFontSize() {
  const stored = readPresentationSetting(storageKeys.fontSize);
  const value = stored?.trim() ? Number(stored) : 18;
  return Number.isFinite(value) ? Math.max(9, Math.min(28, value)) : 18;
}

export type ResponseDisplayMode = 'stream' | 'complete';
