import { useEffect, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { useHistoryLayer } from './useHistoryLayer.js';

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
  onClose: () => void;
  children: ReactNode | ((close: () => void) => ReactNode);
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
  onClose,
  children,
}: SidePanelHostProps) {
  const requestClose = useHistoryLayer({
    active: open && modal,
    stateKey: 'uimoriSidePanel',
    reuse: true,
    onClose,
  });

  useEffect(() => {
    if (!open || !modal) return;
    const panel = document.getElementById(id);
    if (!panel) return;
    const active = document.activeElement;
    const opener =
      active instanceof HTMLElement && !panel.contains(active)
        ? (active.closest('.action-menu')?.querySelector('summary') ?? active)
        : null;
    if (!panel.contains(active)) panelControls(panel)[0]?.focus({ preventScroll: true });
    const background = [...document.querySelectorAll<HTMLElement>(BACKGROUND_SELECTOR)];
    acquireBackgroundInert(background);
    return () => {
      releaseBackgroundInert(background);
      if (
        (panel.hidden || !panel.isConnected) &&
        (document.activeElement === document.body || panel.contains(document.activeElement))
      )
        opener?.focus({ preventScroll: true });
    };
  }, [open, modal, id]);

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
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, escapeCloses, globalEscape, ignoreEscapeInDetails, requestClose]);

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
      requestClose();
      return;
    }
    if (event.key === 'Tab' && modal && open) {
      trapTabFocus(event.currentTarget, event);
    }
  };

  const content = typeof children === 'function' ? children(() => requestClose()) : children;
  const scrim =
    open && modal ? (
      <div className="side-panel-scrim" aria-hidden="true" onClick={() => requestClose()} />
    ) : null;

  if (as === 'div') {
    return (
      <>
        {scrim}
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
          {content}
        </div>
      </>
    );
  }

  return (
    <>
      {scrim}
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
        {content}
      </aside>
    </>
  );
}
