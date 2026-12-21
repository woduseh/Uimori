import { useEffect, useRef } from 'react';
import { IconButton } from './IconButton.js';
import { SIDE_PANEL_KEY_STEP } from './side-panel.js';
import { ExpandIcon, PreviousIcon } from './ui-icons.js';

export const SIDE_PANEL_BUTTON_STEP = SIDE_PANEL_KEY_STEP * 3;

export function stepSidePanelWidth(
  width: number,
  delta: number,
  minimum: number,
  maximum: number
): number {
  return Math.round(Math.min(maximum, Math.max(minimum, width + delta)));
}

type Drag = {
  pointerId: number;
  startX: number;
  startWidth: number;
  width: number;
  shell: HTMLElement | null;
};

export function SidePanelResizer({
  side = 'right',
  width,
  minimum,
  maximum,
  controls,
  onResize,
}: {
  side?: 'left' | 'right';
  width: number;
  minimum: number;
  maximum: number;
  controls: string;
  onResize: (width: number) => void;
}) {
  const drag = useRef<Drag | null>(null);
  const resizerRef = useRef<HTMLDivElement>(null);
  const widenRef = useRef<HTMLButtonElement>(null);
  const narrowRef = useRef<HTMLButtonElement>(null);
  const left = side === 'left';
  const direction = left ? 1 : -1;
  const property = left ? '--sidebar-w' : '--panel-w';
  const clamp = (value: number) => Math.round(Math.min(maximum, Math.max(minimum, value)));
  const canWiden = width < maximum;
  const canNarrow = width > minimum;
  const stepWidth = (delta: number) => {
    const next = stepSidePanelWidth(width, delta, minimum, maximum);
    if (next === width) return;
    onResize(next);
    if (delta > 0 && next >= maximum) {
      requestAnimationFrame(() => {
        if (narrowRef.current && !narrowRef.current.disabled) narrowRef.current.focus();
        else resizerRef.current?.focus();
      });
    } else if (delta < 0 && next <= minimum) {
      requestAnimationFrame(() => {
        if (widenRef.current && !widenRef.current.disabled) widenRef.current.focus();
        else resizerRef.current?.focus();
      });
    }
  };
  const show = (active: Drag, value: number) =>
    active.shell?.style.setProperty(property, `${value}px`);
  const finish = (commit: boolean) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    delete document.documentElement.dataset.panelResizing;
    if (commit && active.width !== active.startWidth) onResize(active.width);
    else show(active, active.startWidth);
  };
  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      active.shell?.style.setProperty(property, `${active.startWidth}px`);
      delete document.documentElement.dataset.panelResizing;
      drag.current = null;
    },
    [property]
  );
  const widenButton = (
    <IconButton
      ref={widenRef}
      label={left ? '사이드바 넓히기' : '패널 넓히기'}
      icon={left ? ExpandIcon : PreviousIcon}
      size={16}
      className="side-panel-resizer-step"
      disabled={!canWiden}
      onClick={() => stepWidth(SIDE_PANEL_BUTTON_STEP)}
    />
  );
  const narrowButton = (
    <IconButton
      ref={narrowRef}
      label={left ? '사이드바 좁히기' : '패널 좁히기'}
      icon={left ? PreviousIcon : ExpandIcon}
      size={16}
      className="side-panel-resizer-step"
      disabled={!canNarrow}
      onClick={() => stepWidth(-SIDE_PANEL_BUTTON_STEP)}
    />
  );
  return (
    <div
      ref={resizerRef}
      className="side-panel-resizer"
      data-side={side}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-controls={controls}
      aria-label={left ? '사이드바 폭' : '우측 패널 폭'}
      aria-valuenow={width}
      aria-valuemin={minimum}
      aria-valuemax={maximum}
      onPointerDown={(event) => {
        if (event.target instanceof Element && event.target.closest('.side-panel-resizer-steps'))
          return;
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: width,
          width,
          shell: event.currentTarget.closest('.app-shell'),
        };
        document.documentElement.dataset.panelResizing = side;
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (!active || active.pointerId !== event.pointerId) return;
        active.width = clamp(active.startWidth + direction * (event.clientX - active.startX));
        show(active, active.width);
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId === event.pointerId) finish(true);
      }}
      onPointerCancel={() => finish(false)}
      onLostPointerCapture={() => finish(true)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const next =
          event.key === 'ArrowLeft'
            ? width - direction * SIDE_PANEL_KEY_STEP
            : event.key === 'ArrowRight'
              ? width + direction * SIDE_PANEL_KEY_STEP
              : event.key === 'Home'
                ? minimum
                : event.key === 'End'
                  ? maximum
                  : null;
        if (next === null) return;
        event.preventDefault();
        const value = clamp(next);
        if (value !== width) onResize(value);
      }}
    >
      <div
        className="side-panel-resizer-steps"
        role="group"
        aria-label={left ? '사이드바 너비 조절' : '패널 너비 조절'}
      >
        {left ? (
          <>
            {narrowButton}
            {widenButton}
          </>
        ) : (
          <>
            {widenButton}
            {narrowButton}
          </>
        )}
      </div>
    </div>
  );
}
