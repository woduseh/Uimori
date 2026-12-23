import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NativeVisualAtmosphere } from '../core/native-work.js';
import { storageKeys } from '../web/lib/storage-keys.js';
import {
  isAnimatedAtmosphere,
  readVisualAtmospherePaused,
  resetVisualAtmospherePausedFallback,
  setVisualAtmospherePaused,
  subscribeVisualAtmospherePaused,
  toggleVisualAtmospherePaused,
} from '../web/lib/visual-atmosphere-motion.js';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('visual-atmosphere-motion', () => {
  const originalLocalStorage = globalThis.localStorage;
  const originalWindow = globalThis.window;
  let storageListeners: Array<(event: StorageEvent) => void>;
  let mockStorage: Storage;

  beforeEach(() => {
    storageListeners = [];
    mockStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener(type: string, listener: (event: StorageEvent) => void) {
          if (type === 'storage') storageListeners.push(listener);
        },
        removeEventListener(type: string, listener: (event: StorageEvent) => void) {
          if (type === 'storage') {
            storageListeners = storageListeners.filter((item) => item !== listener);
          }
        },
      },
    });
    resetVisualAtmospherePausedFallback();
  });

  afterEach(() => {
    resetVisualAtmospherePausedFallback();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalLocalStorage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: originalWindow,
    });
  });

  test('isAnimatedAtmosphere returns true only for rain', () => {
    const staticPresets: NativeVisualAtmosphere[] = [
      'clear',
      'day',
      'dusk',
      'night',
      'blackout',
      'festival',
      'comic',
    ];
    expect(isAnimatedAtmosphere('rain')).toBe(true);
    for (const preset of staticPresets) {
      expect(isAnimatedAtmosphere(preset)).toBe(false);
    }
    expect(isAnimatedAtmosphere(undefined)).toBe(false);
    expect(isAnimatedAtmosphere(null)).toBe(false);
  });

  test('persists paused state to localStorage and notifies same-tab subscribers', () => {
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = subscribeVisualAtmospherePaused(listenerA);
    const unsubB = subscribeVisualAtmospherePaused(listenerB);

    expect(readVisualAtmospherePaused()).toBe(false);

    expect(toggleVisualAtmospherePaused()).toBe(true);
    expect(readVisualAtmospherePaused()).toBe(true);
    expect(mockStorage.getItem(storageKeys.visualAtmospherePaused)).toBe('true');
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);

    // Setting the same value should not redundantly notify
    expect(setVisualAtmospherePaused(true)).toBe(true);
    expect(listenerA).toHaveBeenCalledTimes(1);

    expect(toggleVisualAtmospherePaused()).toBe(false);
    expect(readVisualAtmospherePaused()).toBe(false);
    expect(mockStorage.getItem(storageKeys.visualAtmospherePaused)).toBe('false');
    expect(listenerA).toHaveBeenCalledTimes(2);
    expect(listenerB).toHaveBeenCalledTimes(2);

    unsubA();
    unsubB();
    expect(storageListeners).toHaveLength(0);
  });

  test('syncs updates across browser tabs via storage events', () => {
    const listener = vi.fn();
    const unsub = subscribeVisualAtmospherePaused(listener);
    expect(storageListeners).toHaveLength(1);

    mockStorage.setItem(storageKeys.visualAtmospherePaused, 'true');
    storageListeners[0]?.({
      key: storageKeys.visualAtmospherePaused,
      storageArea: mockStorage,
    } as StorageEvent);

    expect(readVisualAtmospherePaused()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // Unrelated key events should be ignored
    storageListeners[0]?.({
      key: storageKeys.theme,
      storageArea: mockStorage,
    } as StorageEvent);
    expect(listener).toHaveBeenCalledTimes(1);

    // storage.clear() emits key === null
    mockStorage.clear();
    storageListeners[0]?.({
      key: null,
      storageArea: mockStorage,
    } as StorageEvent);
    expect(readVisualAtmospherePaused()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
  });

  test('falls back cleanly to in-memory state when localStorage throws', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem() {
          throw new Error('SecurityError');
        },
        setItem() {
          throw new Error('QuotaExceededError');
        },
      },
    });

    const listener = vi.fn();
    const unsub = subscribeVisualAtmospherePaused(listener);

    expect(readVisualAtmospherePaused()).toBe(false);
    expect(toggleVisualAtmospherePaused()).toBe(true);
    expect(readVisualAtmospherePaused()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(setVisualAtmospherePaused(false)).toBe(false);
    expect(readVisualAtmospherePaused()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
  });
});
