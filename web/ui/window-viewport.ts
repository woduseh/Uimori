import { useSyncExternalStore } from 'react';

export type WindowViewport = { width: number; height: number };
export type WindowViewportMode = 'none' | 'mobile' | 'exact';
export const MOBILE_VIEWPORT_MAX_WIDTH = 760;

let exactViewport: WindowViewport | null = null;
let mobileViewport: WindowViewport | null = null;
const exactListeners = new Set<() => void>();
const mobileListeners = new Set<() => void>();
let resizeTimer: ReturnType<typeof setTimeout> | undefined;

function readViewport(): WindowViewport {
  return { width: window.innerWidth, height: window.innerHeight };
}

function isMobileWidth(width: number): boolean {
  return width <= MOBILE_VIEWPORT_MAX_WIDTH;
}

function syncViewports(notify: boolean) {
  const next = readViewport();
  const widthChanged = next.width !== exactViewport?.width;
  // Ignore mobile height-only resizes caused by browser URL-bar show/hide during scrolling.
  const heightChanged = !isMobileWidth(next.width) && next.height !== exactViewport?.height;
  const exactChanged = exactViewport === null || widthChanged || heightChanged;
  const mobileChanged =
    mobileViewport === null || isMobileWidth(next.width) !== isMobileWidth(mobileViewport.width);
  if (exactChanged) exactViewport = next;
  if (mobileChanged) mobileViewport = next;
  if (!notify) return;
  if (exactChanged) {
    for (const listener of exactListeners) listener();
  }
  if (mobileChanged) {
    for (const listener of mobileListeners) listener();
  }
}

function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const widthChanged = window.innerWidth !== exactViewport?.width;
    const heightChanged =
      !isMobileWidth(window.innerWidth) && window.innerHeight !== exactViewport?.height;
    if (widthChanged || heightChanged) {
      syncViewports(true);
    }
  }, 150);
}

function totalListeners() {
  return exactListeners.size + mobileListeners.size;
}

function subscribeTo(set: Set<() => void>, listener: () => void) {
  if (totalListeners() === 0) {
    syncViewports(false);
    window.addEventListener('resize', onResize);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (totalListeners() === 0) {
      window.removeEventListener('resize', onResize);
      clearTimeout(resizeTimer);
    }
  };
}

const subscribeExact = (listener: () => void) => subscribeTo(exactListeners, listener);
const subscribeMobile = (listener: () => void) => subscribeTo(mobileListeners, listener);
const inactiveSubscribe = () => () => {};
const serverSnapshot = () => null;

function exactSnapshot(): WindowViewport | null {
  if (typeof window !== 'undefined' && totalListeners() === 0) syncViewports(false);
  return exactViewport;
}

function mobileSnapshot(): WindowViewport | null {
  if (typeof window !== 'undefined' && totalListeners() === 0) syncViewports(false);
  return mobileViewport;
}

export function getWindowViewportSnapshot(): WindowViewport | null {
  if (typeof window === 'undefined') return null;
  if (totalListeners() === 0) syncViewports(false);
  return exactViewport;
}

export function useWindowViewport(
  modeOrEnabled: boolean | WindowViewportMode = true
): WindowViewport | null {
  const mode: WindowViewportMode =
    typeof modeOrEnabled === 'boolean' ? (modeOrEnabled ? 'exact' : 'none') : modeOrEnabled;
  return useSyncExternalStore(
    mode === 'exact' ? subscribeExact : mode === 'mobile' ? subscribeMobile : inactiveSubscribe,
    mode === 'exact' ? exactSnapshot : mode === 'mobile' ? mobileSnapshot : serverSnapshot,
    serverSnapshot
  );
}
