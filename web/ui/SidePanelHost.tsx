import { useEffect, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { type FocusTarget, useFocusReturn } from './useFocusReturn.js';

const FOCUSABLE_SELECTOR =
  'button,a[href],input,textarea,select,summary,[tabindex]:not([tabindex="-1"])';
const BACKGROUND_SELECTOR = '.app-shell > :is(.sidebar, .story-workspace, .side-panel-resizer)';

const inertLocks = new WeakMap<HTMLElement, number>();

function acquireBackgroundInert(nodes: HTMLElement[]) {
  for (const node of nodes) {
    const next = (inertLocks.get(node) ?? 0) + 1;
    inertLocks.set(node, next);
    node.inert = true;
  }
}

function releaseBackgroundInert(nodes: HTMLElement[]) {
  for (const node of nodes) {
    const count = (inertLocks.get(node) ?? 1) - 1;
    if (count <= 0) {
      inertLocks.delete(node);
      node.inert = false;
    } else {
      inertLocks.set(node, count);
    }
  }
}

function isImeKeyEvent(event: KeyboardEvent | globalThis.KeyboardEvent): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return native.isComposing || event.keyCode === 229;
}

function panelControls(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (node) =>
      !node.matches(':disabled,select > button') &&
      node.tabIndex >= 0 &&
      (typeof node.checkVisibility === 'function' ? node.checkVisibility() : true)
  );
}

function trapTabFocus(container: HTMLElement, event: KeyboardEvent) {
  const nodes = panelControls(container);
  if (!nodes.length) return;
  const first = nodes[0]!;
  const last = nodes.at(-1)!;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export type SidePanelHostProps = {
  ref?: Ref<HTMLElement>;
  as?: 'aside' | 'div';
  id: string;
  className?: string;
  'data-testid'?: string;
  open: boolean;
  modal?: boolean;
  role?: string;
  label?: string;
  escapeCloses?: boolean;
  globalEscape?: boolean;
  ignoreEscapeInDetails?: boolean;
  returnFocusTo?: FocusTarget;
  onClose: () => void;
  children: ReactNode;
};

export function SidePanelHost({
  ref,
  as = 'aside',
  id,
  className,
  'data-testid': testId,
  open,
  modal = false,
  role,
  label,
  escapeCloses = true,
  globalEscape = false,
  ignoreEscapeInDetails = false,
  returnFocusTo,
  onClose,
  children,
}: SidePanelHostProps) {
  const focusReturn = useFocusReturn(returnFocusTo);

  useEffect(() => {
    if (!open) return;
    const panel = document.getElementById(id);
    if (!panel) return;
    focusReturn.capture({ container: panel, preserve: true });
    if (!panel.contains(document.activeElement)) {
      panelControls(panel)[0]?.focus({ preventScroll: true });
    }
    const background = modal
      ? [...document.querySelectorAll<HTMLElement>(BACKGROUND_SELECTOR)]
      : [];
    if (background.length) acquireBackgroundInert(background);
    return () => {
      if (background.length) releaseBackgroundInert(background);
      if (panel.hidden || !panel.isConnected) {
        focusReturn.restore({ container: panel });
      }
    };
  }, [open, modal, id, focusReturn]);

  useEffect(() => {
    if (!open || !escapeCloses || !globalEscape) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeKeyEvent(event)) return;
      if (document.querySelector('dialog[open]')) return;
      if (
        ignoreEscapeInDetails &&
        event.target instanceof Element &&
        event.target.closest('details[open]')
      )
        return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, escapeCloses, globalEscape, ignoreEscapeInDetails, onClose]);

  const resolvedRole = role !== undefined ? role : modal ? 'dialog' : 'region';
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    if (event.key === 'Escape' && escapeCloses && !isImeKeyEvent(event)) {
      if (
        ignoreEscapeInDetails &&
        event.target instanceof Element &&
        event.target.closest('details[open]')
      )
        return;
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Tab' && modal && open) {
      trapTabFocus(event.currentTarget, event);
    }
  };

  if (as === 'div') {
    return (
      <div
        ref={ref as Ref<HTMLDivElement>}
        id={id}
        className={className}
        data-testid={testId}
        hidden={!open}
        role={resolvedRole || undefined}
        aria-modal={modal && open ? true : undefined}
        aria-label={label}
        onKeyDown={handleKeyDown}
      >
        {children}
      </div>
    );
  }

  return (
    <aside
      ref={ref as Ref<HTMLElement>}
      id={id}
      className={className}
      data-testid={testId}
      hidden={!open}
      role={resolvedRole || undefined}
      aria-modal={modal && open ? true : undefined}
      aria-label={label}
      onKeyDown={handleKeyDown}
    >
      {children}
    </aside>
  );
}
