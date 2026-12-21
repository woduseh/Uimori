import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

function isFocusVisible(node: HTMLElement | null): boolean {
  if (!node) return false;
  try {
    return node.matches(':focus-visible');
  } catch {
    return document.activeElement === node;
  }
}

function isTooltipPopoverOpen(node: HTMLElement | null): boolean {
  if (!node) return false;
  try {
    return node.matches(':popover-open');
  } catch {
    return false;
  }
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
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [enabled, hovered, dismissed, dismiss]);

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
    const tipVisible =
      hovered || isFocusVisible(event.currentTarget) || isTooltipPopoverOpen(tooltipRef.current);
    if (!tipVisible) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };

  return {
    tooltipRef,
    dismissed: enabled && dismissed,
    handlers: {
      onPointerEnter,
      onPointerLeave,
      onBlur,
      onKeyDown,
    },
  };
}
