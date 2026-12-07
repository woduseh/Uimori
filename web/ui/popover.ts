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

export function isPopoverBackdropClick(event: PointerEvent, element: HTMLElement | null): boolean {
  if (!element || event.target !== element || !element.matches(':popover-open')) return false;
  const rect = element.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export function createClickSwallower() {
  let disarmCurrent: (() => void) | null = null;
  return {
    arm(guardedDialog: HTMLDialogElement | null = null) {
      disarmCurrent?.();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        window.removeEventListener('click', swallowClick, true);
        if (guardedDialog) window.removeEventListener('cancel', swallowCancel, true);
        window.removeEventListener('pointerup', scheduleDisarm, true);
        window.removeEventListener('pointercancel', scheduleDisarm, true);
        if (disarmCurrent === cleanup) disarmCurrent = null;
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
      const scheduleDisarm = () => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(cleanup, 0);
      };
      window.addEventListener('click', swallowClick, true);
      if (guardedDialog) window.addEventListener('cancel', swallowCancel, true);
      window.addEventListener('pointerup', scheduleDisarm, true);
      window.addEventListener('pointercancel', scheduleDisarm, true);
      disarmCurrent = cleanup;
    },
    disarm() {
      disarmCurrent?.();
    },
  };
}
