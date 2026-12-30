import {
  WORKSPACE_CHROME_INSETS_EVENT,
  readWorkspaceChromeInsets,
  writeChromeInsetsToElement,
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
const FIXED_CSS_HINT = /position\s*:\s*fixed\b/iu;

function hasFixedPositionHint(css: string): boolean {
  return FIXED_CSS_HINT.test(css.replace(/\/\*[\s\S]*?\*\//gu, ''));
}

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function computeFixedChromeShift({
  rect,
  viewport,
  chrome,
  gap = FIXED_CHROME_GAP_PX,
  avoidRects,
}: {
  rect: RectBox;
  viewport: { width: number; height: number };
  chrome: WorkspaceChromeInsets;
  gap?: number;
  avoidRects?: readonly (RectBox & { freeLeft?: number })[];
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

  const safeTop = chrome.top > 0 ? chrome.top + gap : 0;
  const safeBottom = chrome.bottom > 0 ? viewport.height - chrome.bottom - gap : viewport.height;
  const safeLeft = chrome.left > 0 ? chrome.left + gap : 0;
  const safeRight = chrome.right > 0 ? viewport.width - chrome.right - gap : viewport.width;

  let dy = 0;
  const overlapsTop = chrome.top > 0 && rect.top < safeTop;
  const overlapsBottom = chrome.bottom > 0 && rect.bottom > safeBottom;
  if (overlapsTop && !overlapsBottom) {
    const needed = Math.ceil(safeTop - rect.top);
    const maxDown = Math.max(0, Math.floor(safeBottom - rect.bottom));
    dy = Math.min(needed, maxDown);
  } else if (overlapsBottom && !overlapsTop) {
    const needed = Math.ceil(rect.bottom - safeBottom);
    const maxUp = Math.max(0, Math.floor(rect.top - safeTop));
    dy = -Math.min(needed, maxUp);
  }

  let dx = 0;
  const overlapsLeft = chrome.left > 0 && rect.left < safeLeft;
  const overlapsRight = chrome.right > 0 && rect.right > safeRight;
  if (overlapsRight && !overlapsLeft) {
    const needed = Math.ceil(rect.right - safeRight);
    const maxLeft = Math.max(0, Math.floor(rect.left - safeLeft));
    dx = -Math.min(needed, maxLeft);
  } else if (overlapsLeft && !overlapsRight) {
    const needed = Math.ceil(safeLeft - rect.left);
    const maxRight = Math.max(0, Math.floor(safeRight - rect.right));
    dx = Math.min(needed, maxRight);
  }

  if (overlapsTop && !overlapsBottom && avoidRects?.length) {
    const maxDown = Math.max(0, Math.floor(safeBottom - rect.bottom));
    for (let pass = 0; pass < avoidRects.length; pass++) {
      const moved: RectBox = {
        top: rect.top + dy,
        bottom: rect.bottom + dy,
        left: rect.left + dx,
        right: rect.right + dx,
        width: rect.width,
        height: rect.height,
      };
      let nextDy = dy;
      for (const avoid of avoidRects) {
        if (avoid.width <= 0 || avoid.height <= 0) continue;
        if (!boxesOverlap(moved, avoid)) continue;
        // On a phone, moving a small HUD below the tools can cover the first
        // line of prose. Only use the measured gap in a single header row.
        if (
          avoid.freeLeft !== undefined &&
          avoid.top >= safeTop &&
          avoid.bottom <= safeBottom &&
          rect.height <= avoid.height &&
          avoid.left - avoid.freeLeft >= rect.width + 2 * gap
        ) {
          return {
            dx: Math.floor(avoid.left - gap - rect.right),
            dy: Math.round(avoid.top + (avoid.height - rect.height) / 2 - rect.top),
          };
        }
        const needed = Math.ceil(avoid.bottom + gap - rect.top);
        const clamped = Math.min(needed, maxDown);
        if (clamped > nextDy) nextDy = clamped;
      }
      if (nextDy === dy) break;
      dy = nextDy;
    }
  }

  return { dx: dx || 0, dy: dy || 0 };
}

type SavedProp = { value: string; priority: string };
type AppliedOverrides = {
  top?: SavedProp;
  right?: SavedProp;
  bottom?: SavedProp;
  left?: SavedProp;
  zIndex?: SavedProp;
};

function readInlineProp(style: CSSStyleDeclaration, prop: string): SavedProp {
  return { value: style.getPropertyValue(prop), priority: style.getPropertyPriority(prop) };
}

function restoreInlineProp(style: CSSStyleDeclaration, prop: string, saved: SavedProp | undefined) {
  if (!saved) return;
  if (saved.value) style.setProperty(prop, saved.value, saved.priority);
  else style.removeProperty(prop);
}

function mayContainFixedStyles(
  authorStyle: HTMLStyleElement,
  content: HTMLElement,
  themeCss?: string
): boolean {
  if (themeCss && hasFixedPositionHint(themeCss)) return true;
  if (hasFixedPositionHint(authorStyle.textContent ?? '')) return true;
  for (const style of content.querySelectorAll('style')) {
    if (hasFixedPositionHint(style.textContent ?? '')) return true;
  }
  for (const node of content.querySelectorAll('[style]')) {
    if (hasFixedPositionHint(node.getAttribute('style') ?? '')) return true;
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
  const tracked = new Map<HTMLElement, AppliedOverrides>();
  let workspace: HTMLElement | null = null;
  let scrollport: HTMLElement | null = null;
  let hasTopOverlap = false;
  let frame = 0;
  let activeThemeCss: string | undefined;
  let hasFixedHint = mayContainFixedStyles(authorStyle, content, activeThemeCss);
  // Cache elements with `position: fixed` so scroll and resize frames do not call
  // getComputedStyle() across every node in heavy Risu Shadow DOM trees.
  let knownFixed: HTMLElement[] | null = null;

  const onScroll = () => {
    if (hasTopOverlap) schedule(false);
  };
  const onChromeInsets = () => {
    schedule(false);
  };

  const restoreAll = () => {
    for (const [el, saved] of tracked) {
      if (!el.isConnected) continue;
      restoreInlineProp(el.style, 'margin-top', saved.top);
      restoreInlineProp(el.style, 'margin-right', saved.right);
      restoreInlineProp(el.style, 'margin-bottom', saved.bottom);
      restoreInlineProp(el.style, 'margin-left', saved.left);
      restoreInlineProp(el.style, 'z-index', saved.zIndex);
    }
    tracked.clear();
  };

  const bindWorkspace = () => {
    const next = host.closest<HTMLElement>('.story-workspace');
    const nextScroll = next?.querySelector<HTMLElement>('.reader-scrollport') ?? null;
    if (next !== workspace) {
      workspace?.removeEventListener(WORKSPACE_CHROME_INSETS_EVENT, onChromeInsets);
      workspace = next;
      workspace?.addEventListener(WORKSPACE_CHROME_INSETS_EVENT, onChromeInsets);
    }
    if (workspace) writeChromeInsetsToElement(host, readWorkspaceChromeInsets(workspace));
    if (nextScroll !== scrollport) {
      scrollport?.removeEventListener('scroll', onScroll);
      scrollport = nextScroll;
      scrollport?.addEventListener('scroll', onScroll, { passive: true });
    }
  };

  const discoverFixedElements = () => {
    const fixedElements: { el: HTMLElement; style: CSSStyleDeclaration }[] = [];
    const fixedSet = new Set<HTMLElement>();
    if (knownFixed !== null) {
      let stale = false;
      for (const el of knownFixed) {
        if (!el.isConnected) {
          stale = true;
          break;
        }
        const style = getComputedStyle(el);
        if (style.position !== 'fixed') continue;
        fixedSet.add(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        if (!hasInteractiveSurface(el, style)) continue;
        fixedElements.push({ el, style });
      }
      if (!stale) return { fixedElements, fixedSet };
    }
    const discovered: HTMLElement[] = [];
    for (const el of content.querySelectorAll<HTMLElement>('*')) {
      const style = getComputedStyle(el);
      if (style.position !== 'fixed') continue;
      discovered.push(el);
      fixedSet.add(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (!hasInteractiveSurface(el, style)) continue;
      fixedElements.push({ el, style });
    }
    knownFixed = discovered;
    return { fixedElements, fixedSet };
  };

  const sync = () => {
    frame = 0;
    hasTopOverlap = false;
    bindWorkspace();
    if (!workspace || !hasFixedHint) {
      restoreAll();
      return;
    }
    if (knownFixed !== null && knownFixed.length === 0) {
      if (tracked.size) restoreAll();
      return;
    }
    restoreAll();

    const chrome = readWorkspaceChromeInsets(workspace);
    const win = host.ownerDocument.defaultView;
    const docEl = host.ownerDocument.documentElement;
    const viewport = {
      width: docEl.clientWidth || win?.innerWidth || 0,
      height: docEl.clientHeight || win?.innerHeight || 0,
    };

    const { fixedElements, fixedSet } = discoverFixedElements();
    if (!fixedElements.length) return;

    const avoidRects: (RectBox & { freeLeft?: number })[] = [];
    if (chrome.top > 0) {
      for (const tool of workspace.querySelectorAll<HTMLElement>('.scene-header-tools')) {
        const b = tool.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) continue;
        if (b.bottom <= chrome.top || b.top >= viewport.height - chrome.bottom) continue;
        const lead = tool.previousElementSibling;
        let freeLeft: number | undefined;
        if (
          viewport.width <= 760 &&
          fixedElements.length === 1 &&
          lead?.matches('.scene-header-lead')
        ) {
          const bounds = lead.getBoundingClientRect();
          if (bounds.right <= b.left && bounds.top < b.bottom && bounds.bottom > b.top) {
            freeLeft = Math.max(
              bounds.left,
              ...Array.from(lead.children, (el) => el.getBoundingClientRect().right)
            );
          }
        }
        avoidRects.push({
          freeLeft,
          top: b.top,
          right: b.right,
          bottom: b.bottom,
          left: b.left,
          width: b.width,
          height: b.height,
        });
      }
    }

    const planned: {
      el: HTMLElement;
      shift: FixedChromeShift;
      base: { top: number; right: number; bottom: number; left: number };
      liftZIndex: boolean;
    }[] = [];

    const safeTop = chrome.top > 0 ? chrome.top + FIXED_CHROME_GAP_PX : 0;
    for (const { el, style } of fixedElements) {
      let hasFixedAncestor = false;
      for (
        let parent = el.parentElement;
        parent && parent !== content;
        parent = parent.parentElement
      ) {
        if (fixedSet.has(parent)) {
          hasFixedAncestor = true;
          break;
        }
      }
      const liftZIndex = !hasFixedAncestor && style.zIndex === 'auto';
      const box = el.getBoundingClientRect();
      if (chrome.top > 0 && box.top < safeTop) hasTopOverlap = true;
      const shift = computeFixedChromeShift({
        rect: {
          top: box.top,
          right: box.right,
          bottom: box.bottom,
          left: box.left,
          width: box.width,
          height: box.height,
        },
        viewport,
        chrome,
        avoidRects,
      });
      if (!liftZIndex && shift.dx === 0 && shift.dy === 0) continue;
      planned.push({
        el,
        shift,
        base: {
          top: Number.parseFloat(style.marginTop) || 0,
          right: Number.parseFloat(style.marginRight) || 0,
          bottom: Number.parseFloat(style.marginBottom) || 0,
          left: Number.parseFloat(style.marginLeft) || 0,
        },
        liftZIndex,
      });
    }

    for (const { el, shift, base, liftZIndex } of planned) {
      const saved: AppliedOverrides = {};
      if (shift.dy !== 0) {
        saved.top = readInlineProp(el.style, 'margin-top');
        saved.bottom = readInlineProp(el.style, 'margin-bottom');
        el.style.setProperty('margin-top', `${base.top + shift.dy}px`, 'important');
        el.style.setProperty('margin-bottom', `${base.bottom - shift.dy}px`, 'important');
      }
      if (shift.dx !== 0) {
        saved.left = readInlineProp(el.style, 'margin-left');
        saved.right = readInlineProp(el.style, 'margin-right');
        el.style.setProperty('margin-left', `${base.left + shift.dx}px`, 'important');
        el.style.setProperty('margin-right', `${base.right - shift.dx}px`, 'important');
      }
      if (liftZIndex) {
        saved.zIndex = readInlineProp(el.style, 'z-index');
        el.style.setProperty('z-index', '1', 'important');
      }
      tracked.set(el, saved);
    }
  };

  function schedule(invalidate = true) {
    if (invalidate) knownFixed = null;
    if (!hasFixedHint && !tracked.size) return;
    if (!invalidate && knownFixed !== null && knownFixed.length === 0 && !tracked.size) return;
    if (!frame) frame = requestAnimationFrame(sync);
  }

  const onInteractiveChange = () => schedule(true);
  root.addEventListener('change', onInteractiveChange, true);
  root.addEventListener('click', onInteractiveChange, true);
  root.addEventListener('toggle', onInteractiveChange, true);

  bindWorkspace();
  if (hasFixedHint) sync();

  return {
    prepareForUpdate() {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      knownFixed = null;
      restoreAll();
    },
    refreshAfterUpdate(themeCss?: string) {
      if (themeCss !== undefined) activeThemeCss = themeCss;
      hasFixedHint = mayContainFixedStyles(authorStyle, content, activeThemeCss);
      knownFixed = null;
      bindWorkspace();
      if (hasFixedHint) sync();
    },
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      workspace?.removeEventListener(WORKSPACE_CHROME_INSETS_EVENT, onChromeInsets);
      scrollport?.removeEventListener('scroll', onScroll);
      root.removeEventListener('change', onInteractiveChange, true);
      root.removeEventListener('click', onInteractiveChange, true);
      root.removeEventListener('toggle', onInteractiveChange, true);
      knownFixed = null;
      restoreAll();
    },
  };
}
