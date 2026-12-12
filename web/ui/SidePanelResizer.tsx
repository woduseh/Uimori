import { useEffect, useRef } from 'react';
import { SIDE_PANEL_KEY_STEP } from './side-panel.js';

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
  const left = side === 'left';
  const direction = left ? 1 : -1;
  const property = left ? '--sidebar-w' : '--panel-w';
  const clamp = (value: number) => Math.round(Math.min(maximum, Math.max(minimum, value)));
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
  return (
    <div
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
    />
  );
}
