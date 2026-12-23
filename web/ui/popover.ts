export const supportsPopover =
  typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

export function showManualPopover(element: HTMLElement | null) {
  if (!element || !supportsPopover || !element.isConnected || !element.hasAttribute('popover'))
    return;
  if (element.matches(':popover-open')) return;
  try {
    element.showPopover();
  } catch {
    return;
  }
}

export function hideManualPopover(element: HTMLElement | null) {
  if (!element || !supportsPopover || !element.hasAttribute('popover')) return;
  if (!element.matches(':popover-open')) return;
  try {
    element.hidePopover();
  } catch {
    return;
  }
}

export function isPopoverBackdropClick(
  event: PointerEvent | MouseEvent,
  element: HTMLElement | null
): boolean {
  if (!element || event.target !== element || !element.matches(':popover-open')) return false;
  const rect = element.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export type OutsideDismissOptions = {
  isOpen: () => boolean;
  isOutside: (event: PointerEvent | MouseEvent) => boolean;
  onDismiss: () => void;
  onAbort?: () => void;
  shouldSwallowClick?: (event: PointerEvent) => boolean;
  getGuardedDialog?: (event: PointerEvent) => HTMLDialogElement | null;
};

export type OutsideDismissController = {
  isPointerActive: () => boolean;
  dispose: () => void;
};

export function observeOutsideDismiss(options: OutsideDismissOptions): OutsideDismissController {
  let pendingPointerId: number | null = null;
  let startedOutside = false;
  let pointerActive = false;
  let pointerActiveTimer: ReturnType<typeof setTimeout> | null = null;
  let disarmTrailing: (() => void) | null = null;

  const clearPointerActiveTimer = () => {
    if (pointerActiveTimer !== null) {
      clearTimeout(pointerActiveTimer);
      pointerActiveTimer = null;
    }
  };

  const resetPointer = () => {
    pendingPointerId = null;
    startedOutside = false;
  };

  const schedulePointerIdle = () => {
    clearPointerActiveTimer();
    pointerActiveTimer = setTimeout(() => {
      pointerActiveTimer = null;
      if (pendingPointerId === null) pointerActive = false;
    }, 0);
  };

  const armTrailingSwallow = (guardedDialog: HTMLDialogElement | null) => {
    disarmTrailing?.();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('click', swallowClick, true);
      if (guardedDialog) window.removeEventListener('cancel', swallowCancel, true);
      if (disarmTrailing === cleanup) disarmTrailing = null;
    };
    const swallowClick = (clickEvent: MouseEvent) => {
      clickEvent.preventDefault();
      clickEvent.stopPropagation();
      if (!guardedDialog) cleanup();
    };
    const swallowCancel = (cancelEvent: Event) => {
      if (cancelEvent.target !== guardedDialog) return;
      cancelEvent.preventDefault();
      cancelEvent.stopPropagation();
    };
    window.addEventListener('click', swallowClick, true);
    if (guardedDialog) window.addEventListener('cancel', swallowCancel, true);
    timer = setTimeout(cleanup, 0);
    disarmTrailing = cleanup;
  };

  const onPointerDown = (event: PointerEvent) => {
    disarmTrailing?.();
    if (!options.isOpen()) {
      resetPointer();
      clearPointerActiveTimer();
      pointerActive = false;
      return;
    }
    if (pendingPointerId !== null && event.pointerId !== pendingPointerId) return;
    clearPointerActiveTimer();
    pendingPointerId = event.pointerId;
    pointerActive = true;
    startedOutside = options.isOutside(event);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (pendingPointerId === null || event.pointerId !== pendingPointerId) return;
    const wasOutside = startedOutside;
    resetPointer();
    schedulePointerIdle();
    if (!wasOutside || !options.isOpen()) return;
    if (!options.isOutside(event)) {
      options.onAbort?.();
      return;
    }
    const guardedDialog = options.getGuardedDialog?.(event) ?? null;
    const swallow = Boolean(guardedDialog) || Boolean(options.shouldSwallowClick?.(event));
    options.onDismiss();
    if (swallow) {
      event.preventDefault();
      event.stopPropagation();
      armTrailingSwallow(guardedDialog);
    }
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (pendingPointerId === null || event.pointerId !== pendingPointerId) return;
    resetPointer();
    clearPointerActiveTimer();
    pointerActive = false;
  };

  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);

  return {
    isPointerActive: () => pointerActive,
    dispose() {
      disarmTrailing?.();
      clearPointerActiveTimer();
      resetPointer();
      pointerActive = false;
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
    },
  };
}
