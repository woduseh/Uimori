import { afterEach, describe, expect, test } from 'vitest';
import { visibleArea } from '../web/features/reader/reader-selection.js';
import { computeComposerMaxHeight } from '../web/features/story/ChatComposer.js';
import {
  clampToVisualViewport,
  getVisualViewportBounds,
  isSoftwareKeyboardOpen,
  MOBILE_KEYBOARD_THRESHOLD_PX,
  subscribeVisualViewport,
  syncRootViewportMetrics,
  type ViewportWindowLike,
  type VisualViewportLike,
} from '../web/lib/visual-viewport.js';

function createEventTargetViewport(initial: {
  offsetTop: number;
  offsetLeft: number;
  width: number;
  height: number;
  scale?: number;
}) {
  const listeners = new Map<'resize' | 'scroll', Set<() => void>>([
    ['resize', new Set()],
    ['scroll', new Set()],
  ]);
  const viewport: VisualViewportLike & {
    dispatch: (type: 'resize' | 'scroll') => void;
    listenerCount: (type: 'resize' | 'scroll') => number;
  } = {
    ...initial,
    addEventListener(type, listener) {
      listeners.get(type)?.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return viewport;
}

function createMockWindow(options: {
  innerWidth: number;
  innerHeight: number;
  visualViewport?: ReturnType<typeof createEventTargetViewport> | null;
}) {
  const resizeListeners = new Set<() => void>();
  const win: ViewportWindowLike & {
    dispatchResize: () => void;
    resizeListenerCount: () => number;
  } = {
    innerWidth: options.innerWidth,
    innerHeight: options.innerHeight,
    visualViewport: options.visualViewport ?? null,
    addEventListener(_type, listener) {
      resizeListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      resizeListeners.delete(listener);
    },
    dispatchResize() {
      for (const listener of resizeListeners) listener();
    },
    resizeListenerCount() {
      return resizeListeners.size;
    },
  };
  return win;
}

const originalDomRect = globalThis.DOMRect;

class MockDOMRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;

  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.left = x;
    this.top = y;
    this.right = x + width;
    this.bottom = y + height;
  }
}

afterEach(() => {
  if (originalDomRect) {
    globalThis.DOMRect = originalDomRect;
  } else {
    Reflect.deleteProperty(globalThis, 'DOMRect');
  }
});

describe('visual-viewport helper', () => {
  test('returns live visualViewport bounds and falls back to innerWidth/innerHeight', () => {
    const viewport = createEventTargetViewport({
      offsetTop: 44,
      offsetLeft: 8,
      width: 390,
      height: 460,
    });
    const win = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: viewport,
    });

    expect(getVisualViewportBounds(win)).toEqual({
      top: 44,
      left: 8,
      width: 390,
      height: 460,
      right: 398,
      bottom: 504,
    });

    const fallbackWin = createMockWindow({
      innerWidth: 1280,
      innerHeight: 900,
      visualViewport: null,
    });
    expect(getVisualViewportBounds(fallbackWin)).toEqual({
      top: 0,
      left: 0,
      width: 1280,
      height: 900,
      right: 1280,
      bottom: 900,
    });
  });

  test('detects mobile software keyboard open state without false positives on chrome or pinch-zoom', () => {
    const viewport = createEventTargetViewport({
      offsetTop: 0,
      offsetLeft: 0,
      width: 390,
      height: 844,
      scale: 1,
    });
    const win = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: viewport,
    });

    expect(isSoftwareKeyboardOpen(win)).toBe(false);

    // Small browser URL bar shrink below threshold should not count as keyboard open.
    viewport.height = 844 - (MOBILE_KEYBOARD_THRESHOLD_PX - 20);
    expect(isSoftwareKeyboardOpen(win)).toBe(false);

    // Software keyboard shrinks visual viewport by more than threshold.
    viewport.height = 480;
    expect(isSoftwareKeyboardOpen(win)).toBe(true);

    // Pinch-zoom (2x) shrinks visualViewport.height to half without opening keyboard.
    viewport.height = 422;
    viewport.scale = 2;
    expect(isSoftwareKeyboardOpen(win)).toBe(false);

    // Pinch-zoom (2x) while keyboard is open (300px keyboard => 544px unscaled => 272px scaled).
    viewport.height = 272;
    viewport.scale = 2;
    expect(isSoftwareKeyboardOpen(win)).toBe(true);
  });

  test('subscribes to visualViewport resize and scroll plus window resize and cleans up', () => {
    const viewport = createEventTargetViewport({
      offsetTop: 0,
      offsetLeft: 0,
      width: 390,
      height: 844,
    });
    const win = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: viewport,
    });

    let calls = 0;
    const unsubscribe = subscribeVisualViewport(() => {
      calls++;
    }, win);

    viewport.dispatch('resize');
    viewport.dispatch('scroll');
    win.dispatchResize();
    expect(calls).toBe(3);

    unsubscribe();
    viewport.dispatch('resize');
    viewport.dispatch('scroll');
    win.dispatchResize();
    expect(calls).toBe(3);
    expect(viewport.listenerCount('resize')).toBe(0);
    expect(viewport.listenerCount('scroll')).toBe(0);
    expect(win.resizeListenerCount()).toBe(0);

    let resizeOnlyCalls = 0;
    const unsubscribeResizeOnly = subscribeVisualViewport(
      () => {
        resizeOnlyCalls++;
      },
      win,
      { scroll: false }
    );
    expect(viewport.listenerCount('resize')).toBe(1);
    expect(viewport.listenerCount('scroll')).toBe(0);
    viewport.dispatch('scroll');
    expect(resizeOnlyCalls).toBe(0);
    viewport.dispatch('resize');
    expect(resizeOnlyCalls).toBe(1);
    unsubscribeResizeOnly();
    expect(viewport.listenerCount('resize')).toBe(0);
    expect(win.resizeListenerCount()).toBe(0);
  });

  test('syncRootViewportMetrics updates --app-height and data-keyboard-open on :root', () => {
    const viewport = createEventTargetViewport({
      offsetTop: 0,
      offsetLeft: 0,
      width: 390,
      height: 844,
    });
    const win = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: viewport,
    });
    const properties = new Map<string, string>();
    let setPropertyCalls = 0;
    const dataset: Record<string, string | undefined> = {};
    const root = {
      style: {
        getPropertyValue(name: string) {
          return properties.get(name) ?? '';
        },
        setProperty(name: string, value: string) {
          setPropertyCalls++;
          properties.set(name, value);
        },
      },
      dataset,
    } as unknown as HTMLElement;

    syncRootViewportMetrics(root, win);
    expect(properties.get('--app-height')).toBe('844px');
    expect(dataset.keyboardOpen).toBeUndefined();
    expect(setPropertyCalls).toBe(1);

    // Identical metrics skip redundant DOM style writes.
    syncRootViewportMetrics(root, win);
    expect(setPropertyCalls).toBe(1);

    viewport.height = 460;
    syncRootViewportMetrics(root, win);
    expect(properties.get('--app-height')).toBe('460px');
    expect(dataset.keyboardOpen).toBe('true');
    expect(setPropertyCalls).toBe(2);

    viewport.height = 844;
    syncRootViewportMetrics(root, win);
    expect(properties.get('--app-height')).toBe('844px');
    expect(dataset.keyboardOpen).toBeUndefined();
    expect(setPropertyCalls).toBe(3);

    // Zero height does not overwrite --app-height with 0px.
    viewport.height = 0;
    syncRootViewportMetrics(root, win);
    expect(properties.get('--app-height')).toBe('844px');
    expect(setPropertyCalls).toBe(3);
  });

  test('clampToVisualViewport keeps popovers inside shifted and keyboard-shrunk bounds', () => {
    const bounds = {
      top: 56,
      left: 12,
      width: 390,
      height: 400,
      right: 402,
      bottom: 456,
    };

    // Popover placed below the keyboard is pulled up inside bounds.
    expect(
      clampToVisualViewport({ top: 520, left: 260 }, { width: 320, height: 220 }, bounds, 8)
    ).toEqual({
      top: 228,
      left: 74,
    });

    // Popover placed above shifted visual viewport top is pushed down to top + margin.
    expect(
      clampToVisualViewport({ top: 10, left: -20 }, { width: 320, height: 220 }, bounds, 8)
    ).toEqual({
      top: 64,
      left: 20,
    });

    // Oversized popover pins to top + margin instead of going off-screen.
    expect(
      clampToVisualViewport({ top: 300, left: 100 }, { width: 320, height: 480 }, bounds, 8)
    ).toEqual({
      top: 64,
      left: 74,
    });
  });
});

describe('reader visibleArea and composer sizing', () => {
  test('visibleArea intersects shrunk and shifted visualViewport with scroll containers', () => {
    globalThis.DOMRect = MockDOMRect as unknown as typeof DOMRect;
    const viewport = createEventTargetViewport({
      offsetTop: 64,
      offsetLeft: 10,
      width: 390,
      height: 410,
    });
    const win = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: viewport,
    });

    const scrollport = {
      getBoundingClientRect: () => ({
        top: 52,
        left: 0,
        right: 380,
        bottom: 760,
      }),
    } as unknown as HTMLElement;

    const themeScroll = {
      getBoundingClientRect: () => ({
        top: 72,
        left: 16,
        right: 374,
        bottom: 680,
      }),
    } as unknown as HTMLElement;

    const element = {
      ownerDocument: { defaultView: win },
      closest(selector: string) {
        if (selector.includes('reader-scrollport')) return scrollport;
        return themeScroll;
      },
    } as unknown as HTMLElement;

    const area = visibleArea(element);
    expect(area.top).toBe(72);
    expect(area.left).toBe(16);
    expect(area.right).toBe(374);
    expect(area.bottom).toBe(474);
    expect(area.width).toBe(358);
    expect(area.height).toBe(402);
  });

  test('computeComposerMaxHeight preserves desktop proportions and scales with mobile visualViewport', () => {
    const desktopWin = createMockWindow({
      innerWidth: 1280,
      innerHeight: 900,
      visualViewport: createEventTargetViewport({
        offsetTop: 0,
        offsetLeft: 0,
        width: 1280,
        height: 900,
      }),
    });
    expect(computeComposerMaxHeight(desktopWin)).toBe(405);

    const tallDesktopWin = createMockWindow({
      innerWidth: 1440,
      innerHeight: 1100,
      visualViewport: createEventTargetViewport({
        offsetTop: 0,
        offsetLeft: 0,
        width: 1440,
        height: 1100,
      }),
    });
    expect(computeComposerMaxHeight(tallDesktopWin)).toBe(440);

    const mobileViewport = createEventTargetViewport({
      offsetTop: 0,
      offsetLeft: 0,
      width: 390,
      height: 844,
    });
    const mobileWin = createMockWindow({
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: mobileViewport,
    });
    expect(computeComposerMaxHeight(mobileWin)).toBe(240);

    // Keyboard opens, shrinking visualViewport to 420px.
    mobileViewport.height = 420;
    expect(computeComposerMaxHeight(mobileWin)).toBe(160);
  });
});
