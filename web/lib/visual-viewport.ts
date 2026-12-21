export const MOBILE_KEYBOARD_THRESHOLD_PX = 120;

export type VisualViewportBounds = {
  top: number;
  left: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
};

export type VisualViewportLike = {
  offsetTop: number;
  offsetLeft: number;
  width: number;
  height: number;
  scale?: number;
  addEventListener?: (type: 'resize' | 'scroll', listener: () => void) => void;
  removeEventListener?: (type: 'resize' | 'scroll', listener: () => void) => void;
};

export type ViewportWindowLike = {
  innerWidth?: number;
  innerHeight?: number;
  visualViewport?: VisualViewportLike | null;
  addEventListener?: (type: 'resize', listener: () => void) => void;
  removeEventListener?: (type: 'resize', listener: () => void) => void;
};

function defaultViewportWindow(): ViewportWindowLike | undefined {
  if (typeof window !== 'undefined') return window;
  return globalThis as unknown as ViewportWindowLike;
}

export function getVisualViewportBounds(
  win: ViewportWindowLike | null | undefined = defaultViewportWindow()
): VisualViewportBounds {
  const viewport = win?.visualViewport;
  const top = viewport ? viewport.offsetTop : 0;
  const left = viewport ? viewport.offsetLeft : 0;
  const width = viewport ? viewport.width : (win?.innerWidth ?? 0);
  const height = viewport ? viewport.height : (win?.innerHeight ?? 0);
  return {
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

export function isSoftwareKeyboardOpen(
  win: ViewportWindowLike | null | undefined = defaultViewportWindow(),
  threshold = MOBILE_KEYBOARD_THRESHOLD_PX
): boolean {
  const viewport = win?.visualViewport;
  const layoutHeight = win?.innerHeight ?? 0;
  if (!viewport || layoutHeight <= 0) return false;
  const scale = viewport.scale && viewport.scale > 0 ? viewport.scale : 1;
  const unscaledVisualHeight = viewport.height * scale;
  return layoutHeight - unscaledVisualHeight >= threshold;
}

export function subscribeVisualViewport(
  listener: () => void,
  win: ViewportWindowLike | null | undefined = defaultViewportWindow()
): () => void {
  if (!win) return () => {};
  const viewport = win.visualViewport;
  viewport?.addEventListener?.('resize', listener);
  viewport?.addEventListener?.('scroll', listener);
  win.addEventListener?.('resize', listener);
  return () => {
    viewport?.removeEventListener?.('resize', listener);
    viewport?.removeEventListener?.('scroll', listener);
    win.removeEventListener?.('resize', listener);
  };
}

export function clampToVisualViewport(
  position: { top: number; left: number },
  size: { width: number; height: number },
  bounds: VisualViewportBounds,
  margin = 8
): { top: number; left: number } {
  const minTop = bounds.top + margin;
  const maxTop = Math.max(minTop, bounds.bottom - size.height - margin);
  const minLeft = bounds.left + margin;
  const maxLeft = Math.max(minLeft, bounds.right - size.width - margin);
  return {
    top: Math.round(Math.min(Math.max(position.top, minTop), maxTop)),
    left: Math.round(Math.min(Math.max(position.left, minLeft), maxLeft)),
  };
}

export function syncRootViewportMetrics(
  root: HTMLElement,
  win: ViewportWindowLike | null | undefined = root.ownerDocument?.defaultView ??
    defaultViewportWindow()
): VisualViewportBounds {
  const bounds = getVisualViewportBounds(win);
  root.style.setProperty('--app-height', `${bounds.height}px`);
  if (isSoftwareKeyboardOpen(win)) {
    root.dataset.keyboardOpen = 'true';
  } else {
    delete root.dataset.keyboardOpen;
  }
  return bounds;
}
