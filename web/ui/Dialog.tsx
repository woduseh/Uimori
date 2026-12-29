import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from 'react';
import { isSoftwareKeyboardOpen, subscribeVisualViewport } from '../lib/visual-viewport.js';
import { IconButton } from './IconButton.js';
import { CloseIcon } from './ui-icons.js';

export function Dialog({
  open,
  title,
  onClose,
  onAfterClose,
  children,
  wide = false,
  page = false,
  sheet = false,
  variant = 'default',
  className = '',
  scopeKey = '',
  role = 'dialog',
  headerTitle,
  headerLeading,
  headerActions,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onAfterClose?: () => void;
  children: ReactNode;
  wide?: boolean;
  page?: boolean;
  sheet?: boolean;
  variant?: 'default' | 'confirmation';
  className?: string;
  scopeKey?: string;
  role?: 'dialog' | 'alertdialog';
  headerTitle?: string;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
}) {
  const [visited, setVisited] = useState<string | null>(null);
  useEffect(() => {
    if (open) setVisited(scopeKey);
  }, [open, scopeKey]);
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const isOpen = useRef(open);
  isOpen.current = open;
  useLayoutEffect(() => {
    const node = ref.current!;
    return () => {
      isOpen.current = false;
      if (node.open) node.close();
    };
  }, []);
  useEffect(() => {
    const node = ref.current!;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!open || !sheet || !viewport) return;
    const node = ref.current!;
    const sync = () => {
      // Some keyboards only shrink the visual viewport. Discount any distance
      // the browser already panned to expose the focused field.
      const gap =
        viewport.scale === 1 && viewport.height > 0 && isSoftwareKeyboardOpen()
          ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
          : 0;
      node.style.setProperty('--sheet-keyboard-gap', gap ? `${gap}px` : '');
    };
    sync();
    const unsubscribe = subscribeVisualViewport(sync);
    return () => {
      unsubscribe();
      node.style.removeProperty('--sheet-keyboard-gap');
    };
  }, [open, sheet]);
  return (
    <dialog
      ref={ref}
      {...{ closedby: 'any' }}
      role={role}
      className={`app-dialog ${wide ? 'wide' : ''} ${page ? 'is-page' : ''} ${sheet ? 'is-sheet' : ''} ${variant === 'confirmation' ? 'confirmation-dialog' : ''} ${className}`}
      aria-labelledby={headerTitle ? undefined : id}
      aria-label={headerTitle ? title : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        event.stopPropagation();
        const candidates = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button, input, select, textarea, a[href], summary, [tabindex]'
          ),
        ].filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.matches(':disabled') &&
            element.checkVisibility({ checkVisibilityCSS: true })
        );
        const first = candidates[0];
        const last = candidates.at(-1);
        if (!first || !last) {
          event.preventDefault();
          event.currentTarget.focus();
          return;
        }
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !event.currentTarget.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !event.currentTarget.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }}
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (isOpen.current) onClose();
        else onAfterClose?.();
      }}
    >
      <header className="dialog-header">
        {headerLeading}
        <h2 id={id}>{headerTitle ?? title}</h2>
        {headerActions}
        <IconButton
          className="secondary"
          label={`${title} 닫기`}
          icon={CloseIcon}
          onClick={onClose}
        />
      </header>
      <div className="dialog-body">{(open || visited === scopeKey) && children}</div>
    </dialog>
  );
}
