import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';

function isBehindModalDialog(node: HTMLElement): boolean {
  const modal = document.querySelector('dialog:modal');
  return Boolean(modal && !modal.contains(node));
}

function isTooltipVisible(tip: HTMLElement | null): boolean {
  if (!tip || !tip.isConnected || isBehindModalDialog(tip)) return false;
  if (typeof tip.showPopover === 'function') {
    try {
      if (!tip.matches(':popover-open')) return false;
    } catch {
      return false;
    }
  }
  const style = window.getComputedStyle(tip);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

export function useTooltipDismissal(enabled: boolean) {
  const [dismissed, setDismissed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const tooltipRef = useRef<HTMLSpanElement>(null);

  const dismiss = useCallback(() => {
    setDismissed(true);
    const tip = tooltipRef.current;
    if (tip && typeof tip.hidePopover === 'function') {
      try {
        tip.hidePopover();
      } catch {
        // Ignore if popover is already closed or unsupported.
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled || !hovered || dismissed) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isTooltipVisible(tooltipRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [enabled, hovered, dismissed, dismiss]);

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!enabled) return;
    if (event.target instanceof Element && event.target.closest('.ui-tooltip')) return;
    dismiss();
  };

  const onPointerEnter = () => {
    if (!enabled) return;
    setHovered(true);
  };

  const onPointerLeave = () => {
    setHovered(false);
    setDismissed(false);
  };

  const onBlur = () => {
    setDismissed(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!enabled || event.key !== 'Escape' || dismissed) return;
    if (!isTooltipVisible(tooltipRef.current)) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };

  return {
    tooltipRef,
    dismissed: enabled && dismissed,
    handlers: {
      onPointerDown,
      onPointerEnter,
      onPointerLeave,
      onBlur,
      onKeyDown,
    },
  };
}
