import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type PointerEvent,
} from 'react';
import { hideManualPopover, showManualPopover, supportsPopover } from './popover.js';

const CLOSE_DELAY_MS = 120;
const POPUP_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;

const supportsAnchorPositioning =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('position-area', 'block-end');

let closeActiveHoverPopup: (() => void) | null = null;

function isImeEscape(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function distinctTooltipText(
  tooltip: string | undefined,
  label: string
): string | undefined {
  const normalizedTooltip = tooltip?.trim() ?? '';
  if (!normalizedTooltip) return undefined;
  return normalizedTooltip === label.trim() ? undefined : normalizedTooltip;
}

export type HoverPopupMode = 'popover' | 'inline';

export type UseHoverPopupOptions = {
  id?: string;
  mode?: HoverPopupMode;
  enabled?: boolean;
  onOpenChange?: (open: boolean) => void;
};

export function useHoverPopup({
  id: providedId,
  mode = 'popover',
  enabled = true,
  onOpenChange,
}: UseHoverPopupOptions = {}) {
  const generatedId = useId();
  const popupId = providedId ?? generatedId;
  const anchorName = `--ui-anchor-${popupId.replace(/[^a-zA-Z0-9_-]/gu, '')}`;

  const [open, setOpen] = useState(false);
  const [fallbackPosition, setFallbackPosition] = useState<{ left: number; top: number } | null>(
    null
  );

  const triggerElRef = useRef<HTMLElement | null>(null);
  const popupElRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissedByRef = useRef<'hover' | 'focus' | null>(null);
  const sourceRef = useRef<'hover' | 'focus' | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const updateFallbackPosition = useCallback(() => {
    if (mode !== 'popover' || supportsAnchorPositioning) return;
    const trigger = triggerElRef.current;
    const popup = popupElRef.current;
    if (!trigger || !popup) return;
    const triggerRect = trigger.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const width = popupRect.width || 160;
    const height = popupRect.height || 32;
    const centeredLeft = triggerRect.left + triggerRect.width / 2 - width / 2;
    const left = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(window.innerWidth - width - VIEWPORT_MARGIN_PX, centeredLeft)
    );
    const belowTop = triggerRect.bottom + POPUP_GAP_PX;
    const aboveTop = triggerRect.top - height - POPUP_GAP_PX;
    const top =
      belowTop + height + VIEWPORT_MARGIN_PX <= window.innerHeight || aboveTop < VIEWPORT_MARGIN_PX
        ? Math.min(window.innerHeight - height - VIEWPORT_MARGIN_PX, belowTop)
        : aboveTop;
    setFallbackPosition({ left: Math.round(left), top: Math.round(top) });
  }, [mode]);

  const forceClose = useCallback(() => {
    clearCloseTimer();
    if (mode === 'popover') hideManualPopover(popupElRef.current);
    if (openRef.current) {
      openRef.current = false;
      setOpen(false);
      onOpenChangeRef.current?.(false);
    }
  }, [clearCloseTimer, mode]);

  const setPopupOpen = useCallback(
    (next: boolean, source: 'hover' | 'focus' | null = null) => {
      clearCloseTimer();
      if (next) {
        if (!enabled) return;
        sourceRef.current = source;
        if (closeActiveHoverPopup && closeActiveHoverPopup !== forceClose) {
          closeActiveHoverPopup();
        }
        closeActiveHoverPopup = forceClose;
        if (mode === 'popover') showManualPopover(popupElRef.current);
        if (!openRef.current) {
          openRef.current = true;
          setOpen(true);
          onOpenChangeRef.current?.(true);
        }
        if (mode === 'popover' && !supportsAnchorPositioning) {
          requestAnimationFrame(updateFallbackPosition);
        }
      } else {
        if (closeActiveHoverPopup === forceClose) {
          closeActiveHoverPopup = null;
        }
        if (mode === 'popover') hideManualPopover(popupElRef.current);
        if (openRef.current) {
          openRef.current = false;
          setOpen(false);
          onOpenChangeRef.current?.(false);
        }
      }
    },
    [clearCloseTimer, enabled, forceClose, mode, updateFallbackPosition]
  );

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      dismissedByRef.current = null;
      setPopupOpen(false);
    }, CLOSE_DELAY_MS);
  }, [clearCloseTimer, setPopupOpen]);

  useEffect(() => {
    if (!enabled && openRef.current) {
      dismissedByRef.current = null;
      forceClose();
    }
  }, [enabled, forceClose]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
      if (closeActiveHoverPopup === forceClose) {
        closeActiveHoverPopup = null;
      }
    };
  }, [clearCloseTimer, forceClose]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeEscape(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dismissedByRef.current = sourceRef.current ?? 'hover';
      forceClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, forceClose]);

  const onTriggerPointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!enabled || event.pointerType === 'touch') return;
      clearCloseTimer();
      if (dismissedByRef.current === 'hover') return;
      dismissedByRef.current = null;
      setPopupOpen(true, 'hover');
    },
    [clearCloseTimer, enabled, setPopupOpen]
  );

  const onTriggerPointerLeave = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch') return;
      if (dismissedByRef.current === 'hover') {
        dismissedByRef.current = null;
        return;
      }
      if (openRef.current) scheduleClose();
    },
    [scheduleClose]
  );

  const onTriggerFocus = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      if (!enabled) return;
      if (typeof event.currentTarget.matches === 'function') {
        try {
          if (!event.currentTarget.matches(':focus-visible')) return;
        } catch {
          // Ignore unsupported selector errors in older engines.
        }
      }
      if (dismissedByRef.current === 'focus') return;
      dismissedByRef.current = null;
      setPopupOpen(true, 'focus');
    },
    [enabled, setPopupOpen]
  );

  const onTriggerBlur = useCallback(() => {
    if (dismissedByRef.current === 'focus') dismissedByRef.current = null;
    if (openRef.current) setPopupOpen(false);
  }, [setPopupOpen]);

  const onTriggerPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (mode !== 'popover' || event.pointerType === 'touch') return;
      if (event.target instanceof Element && event.target.closest('.ui-tooltip')) return;
      dismissedByRef.current = 'hover';
      if (openRef.current) forceClose();
    },
    [forceClose, mode]
  );

  const onPopupPointerEnter = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch') return;
      clearCloseTimer();
    },
    [clearCloseTimer]
  );

  const onPopupPointerLeave = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch') return;
      if (openRef.current) scheduleClose();
    },
    [scheduleClose]
  );

  const setTriggerNode = useCallback((node: HTMLElement | null) => {
    triggerElRef.current = node;
  }, []);

  const setPopupNode = useCallback((node: HTMLElement | null) => {
    popupElRef.current = node;
  }, []);

  const triggerStyle: CSSProperties | undefined =
    mode === 'popover' && enabled && supportsAnchorPositioning
      ? ({ anchorName } as CSSProperties)
      : undefined;

  const popupStyle: CSSProperties | undefined =
    mode === 'popover'
      ? supportsAnchorPositioning
        ? ({ positionAnchor: anchorName } as CSSProperties)
        : fallbackPosition
          ? { left: `${fallbackPosition.left}px`, top: `${fallbackPosition.top}px` }
          : undefined
      : undefined;

  return {
    popupId,
    open,
    close: forceClose,
    openNow: (source: 'hover' | 'focus' = 'hover') => {
      dismissedByRef.current = null;
      setPopupOpen(true, source);
    },
    setTriggerNode,
    setPopupNode,
    triggerStyle,
    popupStyle,
    popoverAttr: mode === 'popover' && supportsPopover ? ('manual' as const) : undefined,
    triggerHandlers: {
      onPointerEnter: onTriggerPointerEnter,
      onPointerLeave: onTriggerPointerLeave,
      onPointerDown: onTriggerPointerDown,
      onFocus: onTriggerFocus,
      onBlur: onTriggerBlur,
    },
    popupHandlers: {
      onPointerEnter: onPopupPointerEnter,
      onPointerLeave: onPopupPointerLeave,
    },
  };
}
