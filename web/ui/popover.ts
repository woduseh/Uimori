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
