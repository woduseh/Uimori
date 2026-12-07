import {
  WORKSPACE_CHROME_INSETS_EVENT,
  readWorkspaceChromeInsets,
  type WorkspaceChromeInsets,
} from '../workspace/chrome-insets.js';

export type RectBox = {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
};

export type FixedChromeShift = {
  dx: number;
  dy: number;
};

export const FIXED_CHROME_GAP_PX = 8;
const MAX_FLOATING_WIDTH_RATIO = 0.55;
const MAX_FLOATING_HEIGHT_RATIO = 0.45;
const FIXED_CSS_HINT = /\bfixed\b/iu;

export function computeFixedChromeShift({
  rect,
  applied,
  viewport,
  chrome,
  gap = FIXED_CHROME_GAP_PX,
}: {
  rect: RectBox;
  applied: FixedChromeShift;
  viewport: { width: number; height: number };
  chrome: WorkspaceChromeInsets;
  gap?: number;
}): FixedChromeShift {
  if (rect.width <= 0 || rect.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { dx: 0, dy: 0 };
  }
  if (
    rect.width >= viewport.width * MAX_FLOATING_WIDTH_RATIO ||
    rect.height >= viewport.height * MAX_FLOATING_HEIGHT_RATIO
  ) {
    return { dx: 0, dy: 0 };
  }

  const naturalTop = rect.top - applied.dy;
  const naturalBottom = rect.bottom - applied.dy;
  const naturalLeft = rect.left - applied.dx;
  const naturalRight = rect.right - applied.dx;

  const safeTop = chrome.top > 0 ? chrome.top + gap : 0;
  const safeBottom = chrome.bottom > 0 ? viewport.height - chrome.bottom - gap : viewport.height;
  const safeLeft = chrome.left > 0 ? chrome.left + gap : 0;
  const safeRight = chrome.right > 0 ? viewport.width - chrome.right - gap : viewport.width;

  let dy = 0;
  const overlapsTop = chrome.top > 0 && naturalTop < safeTop;
  const overlapsBottom = chrome.bottom > 0 && naturalBottom > safeBottom;
  if (overlapsTop && !overlapsBottom) {
    const needed = Math.ceil(safeTop - naturalTop);
    const maxDown = Math.max(0, Math.floor(safeBottom - naturalBottom));
    dy = Math.min(needed, maxDown);
  } else if (overlapsBottom && !overlapsTop) {
    const needed = Math.ceil(naturalBottom - safeBottom);
    const maxUp = Math.max(0, Math.floor(naturalTop - safeTop));
    dy = -Math.min(needed, maxUp);
  }

  let dx = 0;
  const overlapsLeft = chrome.left > 0 && naturalLeft < safeLeft;
  const overlapsRight = chrome.right > 0 && naturalRight > safeRight;
  if (overlapsRight && !overlapsLeft) {
    const needed = Math.ceil(naturalRight - safeRight);
    const maxLeft = Math.max(0, Math.floor(naturalLeft - safeLeft));
    dx = -Math.min(needed, maxLeft);
  } else if (overlapsLeft && !overlapsRight) {
    const needed = Math.ceil(safeLeft - naturalLeft);
    const maxRight = Math.max(0, Math.floor(safeRight - naturalRight));
    dx = Math.min(needed, maxRight);
  }

  return { dx, dy };
}

type SavedProp = { value: string; priority: string };
type MarginState = {
  dx: number;
  dy: number;
  base: { top: number; right: number; bottom: number; left: number };
  original: { top: SavedProp; right: SavedProp; bottom: SavedProp; left: SavedProp };
};

function readInlineProp(style: CSSStyleDeclaration, prop: string): SavedProp {
  return { value: style.getPropertyValue(prop), priority: style.getPropertyPriority(prop) };
}

function restoreInlineProp(style: CSSStyleDeclaration, prop: string, saved: SavedProp) {
  if (saved.value) style.setProperty(prop, saved.value, saved.priority);
  else style.removeProperty(prop);
}

function mayContainFixedStyles(authorStyle: HTMLStyleElement, content: HTMLElement): boolean {
  if (FIXED_CSS_HINT.test(authorStyle.textContent ?? '')) return true;
  for (const style of content.querySelectorAll('style')) {
    if (FIXED_CSS_HINT.test(style.textContent ?? '')) return true;
  }
  for (const node of content.querySelectorAll('[style]')) {
    if (FIXED_CSS_HINT.test(node.getAttribute('style') ?? '')) return true;
  }
  return false;
}

function hasInteractiveSurface(element: HTMLElement, style: CSSStyleDeclaration): boolean {
  if (style.pointerEvents !== 'none') return true;
  for (const child of element.querySelectorAll<HTMLElement>(
    'button,a,label,input,select,textarea,summary,[role="button"],[risu-trigger],[risu-btn]'
  )) {
    const childStyle = getComputedStyle(child);
    if (
      childStyle.display !== 'none' &&
      childStyle.visibility !== 'hidden' &&
      childStyle.pointerEvents !== 'none'
    ) {
      return true;
    }
  }
  return false;
}

export function attachRisuFixedChromeAvoidance(
  host: HTMLElement,
  root: ShadowRoot,
  authorStyle: HTMLStyleElement,
  content: HTMLElement
) {
  const tracked = new Map<HTMLElement, MarginState>();
  let workspace: HTMLElement | null = null;
  let frame = 0;
  let hasFixedHint = mayContainFixedStyles(authorStyle, content);

  const restoreVertical = (el: HTMLElement, state: MarginState) => {
    restoreInlineProp(el.style, 'margin-top', state.original.top);
    restoreInlineProp(el.style, 'margin-bottom', state.original.bottom);
    state.dy = 0;
  };

  const restoreHorizontal = (el: HTMLElement, state: MarginState) => {
    restoreInlineProp(el.style, 'margin-left', state.original.left);
    restoreInlineProp(el.style, 'margin-right', state.original.right);
    state.dx = 0;
  };

  const restoreAll = () => {
    for (const [el, state] of tracked) {
      if (el.isConnected) {
        if (state.dy !== 0) restoreVertical(el, state);
        if (state.dx !== 0) restoreHorizontal(el, state);
      }
    }
    tracked.clear();
  };

  const bindWorkspace = () => {
    const next = host.closest<HTMLElement>('.story-workspace');
    if (next === workspace) return;
    workspace?.removeEventListener(WORKSPACE_CHROME_INSETS_EVENT, schedule);
    workspace = next;
    workspace?.addEventListener(WORKSPACE_CHROME_INSETS_EVENT, schedule);
  };

  const sync = () => {
    frame = 0;
    bindWorkspace();
    if (!workspace || !hasFixedHint) {
      if (tracked.size) restoreAll();
      return;
    }
    const win = host.ownerDocument.defaultView;
    const docEl = host.ownerDocument.documentElement;
    const viewport = {
      width: docEl.clientWidth || win?.innerWidth || 0,
      height: docEl.clientHeight || win?.innerHeight || 0,
    };
    const chrome = readWorkspaceChromeInsets(workspace);
    const seen = new Set<HTMLElement>();

    for (const el of content.querySelectorAll<HTMLElement>('*')) {
      const style = getComputedStyle(el);
      if (style.position !== 'fixed') continue;
      seen.add(el);

      const existing = tracked.get(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        !hasInteractiveSurface(el, style)
      ) {
        if (existing) {
          if (existing.dy !== 0) restoreVertical(el, existing);
          if (existing.dx !== 0) restoreHorizontal(el, existing);
          tracked.delete(el);
        }
        continue;
      }

      const applied: FixedChromeShift = existing
        ? { dx: existing.dx, dy: existing.dy }
        : { dx: 0, dy: 0 };
      const box = el.getBoundingClientRect();
      const next = computeFixedChromeShift({
        rect: {
          top: box.top,
          right: box.right,
          bottom: box.bottom,
          left: box.left,
          width: box.width,
          height: box.height,
        },
        applied,
        viewport,
        chrome,
      });

      if (next.dx === applied.dx && next.dy === applied.dy) continue;

      if (next.dx === 0 && next.dy === 0) {
        if (existing) {
          if (existing.dy !== 0) restoreVertical(el, existing);
          if (existing.dx !== 0) restoreHorizontal(el, existing);
          tracked.delete(el);
        }
        continue;
      }

      let state = existing;
      if (!state) {
        state = {
          dx: 0,
          dy: 0,
          base: {
            top: Number.parseFloat(style.marginTop) || 0,
            right: Number.parseFloat(style.marginRight) || 0,
            bottom: Number.parseFloat(style.marginBottom) || 0,
            left: Number.parseFloat(style.marginLeft) || 0,
          },
          original: {
            top: readInlineProp(el.style, 'margin-top'),
            right: readInlineProp(el.style, 'margin-right'),
            bottom: readInlineProp(el.style, 'margin-bottom'),
            left: readInlineProp(el.style, 'margin-left'),
          },
        };
        tracked.set(el, state);
      }

      if (next.dy !== state.dy) {
        if (next.dy === 0) {
          restoreVertical(el, state);
        } else {
          if (state.dy === 0) {
            state.base.top = Number.parseFloat(style.marginTop) || 0;
            state.base.bottom = Number.parseFloat(style.marginBottom) || 0;
          }
          el.style.setProperty('margin-top', `${state.base.top + next.dy}px`, 'important');
          el.style.setProperty('margin-bottom', `${state.base.bottom - next.dy}px`, 'important');
          state.dy = next.dy;
        }
      }

      if (next.dx !== state.dx) {
        if (next.dx === 0) {
          restoreHorizontal(el, state);
        } else {
          if (state.dx === 0) {
            state.base.left = Number.parseFloat(style.marginLeft) || 0;
            state.base.right = Number.parseFloat(style.marginRight) || 0;
          }
          el.style.setProperty('margin-left', `${state.base.left + next.dx}px`, 'important');
          el.style.setProperty('margin-right', `${state.base.right - next.dx}px`, 'important');
          state.dx = next.dx;
        }
      }
    }

    for (const [el, state] of [...tracked]) {
      if (!seen.has(el) || !el.isConnected) {
        if (el.isConnected) {
          if (state.dy !== 0) restoreVertical(el, state);
          if (state.dx !== 0) restoreHorizontal(el, state);
        }
        tracked.delete(el);
      }
    }
  };

  function schedule() {
    if (!hasFixedHint && !tracked.size) return;
    if (!frame) frame = requestAnimationFrame(sync);
  }

  const onInteractiveChange = () => schedule();
  root.addEventListener('change', onInteractiveChange, true);
  root.addEventListener('click', onInteractiveChange, true);
  root.addEventListener('toggle', onInteractiveChange, true);

  bindWorkspace();
  if (hasFixedHint) schedule();

  return {
    prepareForUpdate() {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      restoreAll();
    },
    refreshAfterUpdate() {
      hasFixedHint = mayContainFixedStyles(authorStyle, content);
      bindWorkspace();
      if (hasFixedHint) schedule();
    },
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      workspace?.removeEventListener(WORKSPACE_CHROME_INSETS_EVENT, schedule);
      root.removeEventListener('change', onInteractiveChange, true);
      root.removeEventListener('click', onInteractiveChange, true);
      root.removeEventListener('toggle', onInteractiveChange, true);
      restoreAll();
    },
  };
}
