import { useEffect, useRef, type CSSProperties } from 'react';
import { SIDE_PANEL_KEY_STEP } from './side-panel.js';

const PANEL_WIDTH_TARGETS =
  '.reader-scrollport, .composer-dock, .scene-stage-dock, .pinned-board-dock, .side-panel-resizer[data-side="right"], .panel-overlay > :is(.helper-panel, .chat-prompt-options, .directing-panel)';
const SIDEBAR_WIDTH_TARGETS = '.side-panel-resizer[data-side="left"]';

export function syncShellPanelWidth(shell: HTMLElement | null, width: number) {
  if (!shell) return;
  const value = `${width}px`;
  shell.style.setProperty('--panel-w', value);
  for (const target of shell.querySelectorAll<HTMLElement>(PANEL_WIDTH_TARGETS)) {
    target.style.setProperty('--panel-w', value);
  }
}

export function syncShellSidebarWidth(shell: HTMLElement | null, width: number) {
  if (!shell) return;
  const value = `${width}px`;
  shell.style.setProperty('--sidebar-w', value);
  for (const target of shell.querySelectorAll<HTMLElement>(SIDEBAR_WIDTH_TARGETS)) {
    target.style.setProperty('--nav-w', value);
  }
}

type Drag = {
  pointerId: number;
  startX: number;
  startWidth: number;
  width: number;
  shell: HTMLElement | null;
  frame: number;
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
  const clamp = (value: number) => Math.round(Math.min(maximum, Math.max(minimum, value)));
  const show = (active: Drag, value: number) => {
    if (left) syncShellSidebarWidth(active.shell, value);
    else syncShellPanelWidth(active.shell, value);
  };
  const finish = (commit: boolean) => {
    const active = drag.current;
    if (!active) return;
    if (active.frame) {
      cancelAnimationFrame(active.frame);
      active.frame = 0;
    }
    drag.current = null;
    delete document.documentElement.dataset.panelResizing;
    if (commit && active.width !== active.startWidth) {
      show(active, active.width);
      onResize(active.width);
    } else show(active, active.startWidth);
  };
  useEffect(
    () => () => {
      const active = drag.current;
      if (!active) return;
      if (active.frame) cancelAnimationFrame(active.frame);
      if (left) syncShellSidebarWidth(active.shell, active.startWidth);
      else syncShellPanelWidth(active.shell, active.startWidth);
      delete document.documentElement.dataset.panelResizing;
      drag.current = null;
    },
    [left]
  );
  return (
    <div
      className="side-panel-resizer"
      data-side={side}
      style={
        left
          ? ({ '--nav-w': `${width}px` } as CSSProperties)
          : ({ '--panel-w': `${width}px` } as CSSProperties)
      }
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
          frame: 0,
        };
        document.documentElement.dataset.panelResizing = side;
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (!active || active.pointerId !== event.pointerId) return;
        active.width = clamp(active.startWidth + direction * (event.clientX - active.startX));
        if (!active.frame) {
          active.frame = requestAnimationFrame(() => {
            active.frame = 0;
            if (drag.current === active) show(active, active.width);
          });
        }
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
