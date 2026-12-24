import {
  clampDockCoords,
  computeDockSafeBounds,
  DOCK_DRAG_THRESHOLD_PX,
  type DockSafeBounds,
  type DockViewportMode,
  nudgeStageDragAnchor,
  readStageDragAnchor,
  resolveStageDragCoords,
  type StageDragAnchor,
  type StageDragMode,
  snapStageDragAnchor,
  writeStageDragAnchor,
} from './work-dock-layout.js';

const COMPACT_MQ = '(max-width: 760px)';

type ActiveDrag = {
  el: HTMLElement;
  key: string;
  mode: StageDragMode;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLeft: number;
  startTop: number;
  bounds: DockSafeBounds;
  moved: boolean;
  lastLeft: number;
  lastTop: number;
};

function currentViewportMode(): { isCompact: boolean; mode: DockViewportMode } {
  const isCompact =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(COMPACT_MQ).matches
      : false;
  return { isCompact, mode: isCompact ? 'mobile' : 'desktop' };
}

function dragKeyForElement(viewTag: string, el: Element): string {
  const raw = el.getAttribute('data-ui-draggable')?.trim();
  return raw ? `${viewTag}:${raw}` : viewTag;
}

function dragModeForElement(el: Element): StageDragMode {
  return el.getAttribute('data-ui-drag-mode')?.trim().toLowerCase() === 'free' ? 'free' : 'edge';
}

function measureElementBounds(
  stage: HTMLElement,
  el: HTMLElement,
  isCompact: boolean
): DockSafeBounds {
  const flush = el.hasAttribute('data-ui-drag-flush');
  const insetX = flush ? 0 : isCompact ? 12 : 16;
  const insetY = isCompact ? 12 : 14;
  const stageRect = stage.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  const fabWidth = Math.max(24, Math.round(rect.width || el.offsetWidth || 44));
  const fabHeight = Math.max(24, Math.round(rect.height || el.offsetHeight || 44));
  let leftAvoidance: DockSafeBounds['leftAvoidance'];
  if (!isCompact && stage.classList.contains('has-scenes')) {
    const nav = stage.querySelector<HTMLElement>('.scene-navigator');
    if (nav) {
      const navRect = nav.getBoundingClientRect();
      const navLeft = navRect.left - stageRect.left;
      const navRight = navRect.right - stageRect.left;
      const navTop = navRect.top - stageRect.top;
      const navBottom = navRect.bottom - stageRect.top;
      if (navRect.width > 0 && navRect.height > 0 && navLeft < fabWidth + insetX * 2) {
        leftAvoidance = {
          minLeft: Math.ceil(navRight) + Math.max(8, insetX),
          top: Math.floor(navTop),
          bottom: Math.ceil(navBottom),
        };
      }
    }
  }
  let topClearance = 0;
  const audioDock = stage.querySelector<HTMLElement>('.work-audio-dock');
  if (audioDock && audioDock.offsetHeight > 0) {
    topClearance = audioDock.offsetTop + audioDock.offsetHeight;
  }
  return computeDockSafeBounds({
    stageWidth: stage.clientWidth,
    stageHeight: stage.clientHeight,
    fabWidth,
    fabHeight,
    insetX,
    insetY,
    leftClearance: 0,
    leftAvoidance,
    topClearance,
  });
}

function applyCoords(el: HTMLElement, left: number, top: number, edge: 'left' | 'right'): void {
  el.style.setProperty('position', 'absolute', 'important');
  el.style.setProperty('left', `${left}px`, 'important');
  el.style.setProperty('top', `${top}px`, 'important');
  el.style.setProperty('right', 'auto', 'important');
  el.style.setProperty('bottom', 'auto', 'important');
  el.style.setProperty('margin', '0', 'important');
  el.style.setProperty('transform', 'none', 'important');
  el.setAttribute('data-edge', edge);
  el.setAttribute('data-dragged', 'true');
}

function clearCoords(el: HTMLElement): void {
  el.style.removeProperty('position');
  el.style.removeProperty('left');
  el.style.removeProperty('top');
  el.style.removeProperty('right');
  el.style.removeProperty('bottom');
  el.style.removeProperty('margin');
  el.style.removeProperty('transform');
  el.style.removeProperty('transition');
  el.removeAttribute('data-dragged');
  el.removeAttribute('data-dragging');
}

export type StageDraggableController = {
  refresh(): void;
  resetAll(): void;
  destroy(): void;
};

export function attachStageDraggables(
  root: HTMLElement,
  host: HTMLElement,
  viewTag: string
): StageDraggableController {
  let activeDrag: ActiveDrag | null = null;
  let suppressClickUntil = 0;
  let resizeFrame = 0;
  let resizeObserver: ResizeObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  let observedStage: HTMLElement | null = null;
  let liveRegion: HTMLDivElement | null = null;
  let announceTimer: number | null = null;
  const snapTimers = new WeakMap<HTMLElement, number>();

  const shadow = host.shadowRoot;
  if (shadow) {
    liveRegion = shadow.querySelector<HTMLDivElement>('[data-stage-drag-live]');
    if (!liveRegion) {
      liveRegion = document.createElement('div');
      liveRegion.setAttribute('data-stage-drag-live', '');
      liveRegion.setAttribute('role', 'status');
      liveRegion.setAttribute('aria-live', 'polite');
      liveRegion.style.cssText =
        'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0;';
      shadow.appendChild(liveRegion);
    }
  }

  const announce = (message: string) => {
    if (!liveRegion) return;
    liveRegion.textContent = message;
    if (announceTimer !== null) window.clearTimeout(announceTimer);
    announceTimer = window.setTimeout(() => {
      if (liveRegion) liveRegion.textContent = '';
      announceTimer = null;
    }, 1500);
  };

  const getStage = () => host.closest<HTMLElement>('.reader-stage');

  const syncEdgeAttribute = (el: HTMLElement, stage: HTMLElement) => {
    const sRect = stage.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (sRect.width <= 0 || eRect.width <= 0) return;
    const center = eRect.left - sRect.left + eRect.width / 2;
    el.setAttribute('data-edge', center < sRect.width / 2 ? 'left' : 'right');
  };

  const applyAllStored = () => {
    const stage = getStage();
    if (!stage || stage.clientWidth <= 0 || stage.clientHeight <= 0) return;
    const { isCompact, mode } = currentViewportMode();
    for (const el of root.querySelectorAll<HTMLElement>('[data-ui-draggable]')) {
      if (activeDrag && activeDrag.el === el) continue;
      const key = dragKeyForElement(viewTag, el);
      const stored = readStageDragAnchor(mode, key);
      if (stored) {
        const bounds = measureElementBounds(stage, el, isCompact);
        const coords = resolveStageDragCoords(stored, bounds);
        applyCoords(el, coords.left, coords.top, stored.edge);
      } else {
        if (el.hasAttribute('data-dragged')) clearCoords(el);
        syncEdgeAttribute(el, stage);
      }
    }
  };

  const scheduleSync = () => {
    if (resizeFrame) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      applyAllStored();
    });
  };

  const bindResizeTargets = (stage: HTMLElement) => {
    if (typeof ResizeObserver !== 'function') return;
    resizeObserver?.disconnect();
    resizeObserver = new ResizeObserver(scheduleSync);
    resizeObserver.observe(stage);
    const audioDock = stage.querySelector<HTMLElement>('.work-audio-dock');
    if (audioDock) resizeObserver.observe(audioDock);
    const nav = stage.querySelector<HTMLElement>('.scene-navigator');
    if (nav) resizeObserver.observe(nav);
  };

  const bindObserver = () => {
    const stage = getStage();
    if (!stage) {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      observedStage = null;
      return;
    }
    bindResizeTargets(stage);
    if (typeof MutationObserver === 'function' && observedStage !== stage) {
      mutationObserver?.disconnect();
      observedStage = stage;
      mutationObserver = new MutationObserver(() => {
        bindResizeTargets(stage);
        scheduleSync();
      });
      mutationObserver.observe(stage, {
        childList: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    }
  };

  const animateSnapTo = (el: HTMLElement, anchor: StageDragAnchor, bounds: DockSafeBounds) => {
    const coords = resolveStageDragCoords(anchor, bounds);
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const prevTimer = snapTimers.get(el);
    if (prevTimer !== undefined) window.clearTimeout(prevTimer);
    if (!reduced) {
      el.style.setProperty('transition', 'left 0.2s ease, top 0.2s ease', 'important');
      const timer = window.setTimeout(() => {
        el.style.removeProperty('transition');
        snapTimers.delete(el);
      }, 220);
      snapTimers.set(el, timer);
    }
    applyCoords(el, coords.left, coords.top, anchor.edge);
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-ui-draggable]')
        : null;
    if (!target || !root.contains(target)) return;
    const stage = getStage();
    if (!stage) return;

    const { isCompact } = currentViewportMode();
    const sRect = stage.getBoundingClientRect();
    const eRect = target.getBoundingClientRect();
    const startLeft = Math.round(eRect.left - sRect.left);
    const startTop = Math.round(eRect.top - sRect.top);
    const bounds = measureElementBounds(stage, target, isCompact);

    activeDrag = {
      el: target,
      key: dragKeyForElement(viewTag, target),
      mode: dragModeForElement(target),
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startLeft,
      startTop,
      bounds,
      moved: false,
      lastLeft: startLeft,
      lastTop: startTop,
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
  };

  const handlePointerMove = (event: PointerEvent) => {
    const session = activeDrag;
    if (!session || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startClientX;
    const dy = event.clientY - session.startClientY;
    if (!session.moved) {
      if (Math.hypot(dx, dy) < DOCK_DRAG_THRESHOLD_PX) return;
      session.moved = true;
      session.el.style.removeProperty('transition');
      session.el.setAttribute('data-dragging', 'true');
      try {
        session.el.setPointerCapture(event.pointerId);
      } catch {}
    }
    const clamped = clampDockCoords(session.startLeft + dx, session.startTop + dy, session.bounds);
    session.lastLeft = clamped.left;
    session.lastTop = clamped.top;
    const liveEdge =
      clamped.left - session.bounds.minLeft < session.bounds.maxLeft - clamped.left
        ? 'left'
        : 'right';
    applyCoords(session.el, clamped.left, clamped.top, liveEdge);
  };

  const detachWindowPointerListeners = () => {
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointercancel', handlePointerCancel);
  };

  const finishPointer = (event: PointerEvent, cancelled: boolean) => {
    const session = activeDrag;
    if (!session || session.pointerId !== event.pointerId) return;
    activeDrag = null;
    detachWindowPointerListeners();
    try {
      if (session.el.hasPointerCapture(event.pointerId)) {
        session.el.releasePointerCapture(event.pointerId);
      }
    } catch {}
    session.el.removeAttribute('data-dragging');

    if (session.moved) {
      suppressClickUntil = performance.now() + 260;
      if (!cancelled) {
        const { mode: viewportMode } = currentViewportMode();
        const snapped = snapStageDragAnchor(
          session.lastLeft,
          session.lastTop,
          session.bounds,
          session.mode
        );
        writeStageDragAnchor(viewportMode, session.key, snapped);
        animateSnapTo(session.el, snapped, session.bounds);
        const label = session.el.getAttribute('aria-label') || '플로팅 버튼';
        announce(
          `${label} 위치를 ${snapped.edge === 'left' ? '왼쪽' : '오른쪽'} 가장자리로 옮겼어요.`
        );
      } else {
        applyAllStored();
      }
    }
  };

  const handlePointerUp = (event: PointerEvent) => finishPointer(event, false);
  const handlePointerCancel = (event: PointerEvent) => finishPointer(event, true);

  const handleClickCapture = (event: MouseEvent) => {
    if (performance.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-ui-draggable]')
        : null;
    if (!target || !root.contains(target)) return;
    const stage = getStage();
    if (!stage) return;

    const { isCompact, mode: viewportMode } = currentViewportMode();
    const key = dragKeyForElement(viewTag, target);
    const dragMode = dragModeForElement(target);

    if (event.key === 'Home') {
      if (!readStageDragAnchor(viewportMode, key)) return;
      event.preventDefault();
      writeStageDragAnchor(viewportMode, key, null);
      clearCoords(target);
      syncEdgeAttribute(target, stage);
      announce('플로팅 버튼 위치를 기본값으로 되돌렸어요.');
      return;
    }

    const dirMap: Record<string, 'up' | 'down' | 'left' | 'right'> = {
      ArrowUp: 'up',
      ArrowDown: 'down',
      ArrowLeft: 'left',
      ArrowRight: 'right',
    };
    const dir = dirMap[event.key];
    if (!dir) return;
    event.preventDefault();

    const bounds = measureElementBounds(stage, target, isCompact);
    const existing = readStageDragAnchor(viewportMode, key);
    let base: StageDragAnchor;
    if (existing) {
      base = existing;
    } else {
      const sRect = stage.getBoundingClientRect();
      const eRect = target.getBoundingClientRect();
      base = snapStageDragAnchor(
        Math.round(eRect.left - sRect.left),
        Math.round(eRect.top - sRect.top),
        bounds,
        dragMode
      );
    }
    const next = nudgeStageDragAnchor(base, dir);
    writeStageDragAnchor(viewportMode, key, next);
    animateSnapTo(target, next, bounds);
    const label = target.getAttribute('aria-label') || '플로팅 버튼';
    announce(`${label} 위치를 조정했어요.`);
  };

  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(COMPACT_MQ)
      : null;
  const onViewportChange = () => scheduleSync();
  mq?.addEventListener('change', onViewportChange);

  root.addEventListener('pointerdown', handlePointerDown);
  root.addEventListener('lostpointercapture', handlePointerCancel);
  root.addEventListener('click', handleClickCapture, true);
  root.addEventListener('keydown', handleKeyDown);

  bindObserver();

  return {
    refresh() {
      bindObserver();
      applyAllStored();
    },
    resetAll() {
      const { mode: viewportMode } = currentViewportMode();
      const stage = getStage();
      for (const el of root.querySelectorAll<HTMLElement>('[data-ui-draggable]')) {
        const key = dragKeyForElement(viewTag, el);
        writeStageDragAnchor(viewportMode, key, null);
        clearCoords(el);
        if (stage) syncEdgeAttribute(el, stage);
      }
      announce('플로팅 버튼 위치를 기본값으로 되돌렸어요.');
    },
    destroy() {
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      if (announceTimer !== null) window.clearTimeout(announceTimer);
      detachWindowPointerListeners();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      observedStage = null;
      mq?.removeEventListener('change', onViewportChange);
      root.removeEventListener('pointerdown', handlePointerDown);
      root.removeEventListener('lostpointercapture', handlePointerCancel);
      root.removeEventListener('click', handleClickCapture, true);
      root.removeEventListener('keydown', handleKeyDown);
      liveRegion?.remove();
    },
  };
}
