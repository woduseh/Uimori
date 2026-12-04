import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { LucideIcon } from 'lucide-react';
import { MoreIcon } from './ui-icons.js';
import './ui-controls.css';

export const SHEET_MEDIA = '(max-width: 600px)';

const SUPPORTS_POPOVER =
  typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

function showBodyPopover(bodyEl: HTMLElement | null) {
  if (!bodyEl || !SUPPORTS_POPOVER || !bodyEl.isConnected || !bodyEl.hasAttribute('popover'))
    return;
  if (bodyEl.matches(':popover-open')) return;
  try {
    bodyEl.showPopover();
  } catch {
    return;
  }
}

function hideBodyPopover(bodyEl: HTMLElement | null) {
  if (!bodyEl || !SUPPORTS_POPOVER || !bodyEl.hasAttribute('popover')) return;
  if (!bodyEl.matches(':popover-open')) return;
  try {
    bodyEl.hidePopover();
  } catch {
    return;
  }
}

function closeActionMenu(node: HTMLDetailsElement, bodyEl: HTMLElement | null) {
  node.open = false;
  hideBodyPopover(bodyEl);
}

function isOutsideMenu(
  event: PointerEvent,
  node: HTMLDetailsElement,
  bodyEl: HTMLElement | null
): boolean {
  if (!(event.target instanceof Node)) return false;
  if (event.target === node) return true;
  if (bodyEl && event.target === bodyEl && bodyEl.matches(':popover-open')) {
    const rect = bodyEl.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  }
  return !node.contains(event.target);
}

export function ActionMenu({
  label,
  children,
  className = '',
  icon: Icon = MoreIcon,
  placement = 'bottom',
  align = 'end',
  summary,
}: {
  summary?: ReactNode;
  label: string;
  children: ReactNode;
  className?: string;
  icon?: LucideIcon;
  placement?: 'top' | 'bottom';
  align?: 'end' | 'start';
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof matchMedia === 'function' &&
      matchMedia(SHEET_MEDIA).matches
  );
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const [resolvedPlacement, setResolvedPlacement] = useState<'top' | 'bottom'>(placement);

  useEffect(() => {
    setResolvedPlacement(placement);
  }, [placement]);
  useLayoutEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia(SHEET_MEDIA);
    const update = () => setSheet(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useLayoutEffect(() => {
    const node = ref.current;
    const bodyEl = bodyRef.current;
    if (!node || !bodyEl) return;
    if (open && SUPPORTS_POPOVER && node.open) {
      showBodyPopover(bodyEl);
    } else {
      hideBodyPopover(bodyEl);
    }
    return () => {
      hideBodyPopover(bodyEl);
    };
  }, [open]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!open || sheet || !node) {
      setResolvedPlacement(placement);
      return;
    }
    const summaryEl = node.querySelector<HTMLElement>(':scope > summary');
    const bodyEl = bodyRef.current;
    if (!summaryEl || !bodyEl) return;
    const summaryRect = summaryEl.getBoundingClientRect();
    const bodyHeight = bodyEl.getBoundingClientRect().height;
    const roomAbove = summaryRect.top - 64;
    const roomBelow = window.innerHeight - summaryRect.bottom - 16;
    if (placement === 'top' && roomAbove < bodyHeight && roomBelow > roomAbove) {
      setResolvedPlacement('bottom');
    } else if (placement === 'bottom' && roomBelow < bodyHeight && roomAbove > roomBelow) {
      setResolvedPlacement('top');
    } else {
      setResolvedPlacement(placement);
    }
  }, [open, sheet, placement]);
  useLayoutEffect(() => {
    const node = ref.current;
    const summary = node?.querySelector<HTMLElement>(':scope > summary');
    if (!open || !SUPPORTS_POPOVER || sheet || !node || !summary) return;
    const dismiss = () => {
      if (!node.open || node.querySelector('dialog[open]')) return;
      const focused = node.contains(document.activeElement);
      closeActionMenu(node, bodyRef.current);
      if (focused) summary.focus({ preventScroll: true });
    };
    const position = () => {
      const rect = summary.getBoundingClientRect();
      let scrollTop = 0;
      let scrollLeft = 0;
      for (let element = summary.parentElement; element; element = element.parentElement) {
        scrollTop += element.scrollTop;
        scrollLeft += element.scrollLeft;
      }
      return {
        top: rect.top,
        left: rect.left,
        contentTop: rect.top + scrollTop,
        contentLeft: rect.left + scrollLeft,
      };
    };
    let baseline = position();
    const moved = (from: number, to: number) => Math.abs(to - from) >= 1;
    const scroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || !target.contains(node)) return;
      if (
        target instanceof Element &&
        target !== document.documentElement &&
        target !== document.body &&
        !/auto|scroll|overlay/u.test(
          `${getComputedStyle(target).overflowX} ${getComputedStyle(target).overflowY}`
        )
      )
        return;
      const current = position();
      if (
        moved(baseline.contentTop, current.contentTop) ||
        moved(baseline.contentLeft, current.contentLeft)
      ) {
        baseline = current;
        return;
      }
      if (moved(baseline.top, current.top) || moved(baseline.left, current.left)) dismiss();
    };
    const hidden = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) dismiss();
    });
    hidden.observe(summary);
    document.addEventListener('scroll', scroll, true);
    return () => {
      hidden.disconnect();
      document.removeEventListener('scroll', scroll, true);
    };
  }, [open, sheet]);
  useEffect(() => {
    // https://html.spec.whatwg.org/multipage/interactive-elements.html#queue-a-details-toggle-event-task (2026-11-20):
    // a change to the details open attribute fires toggle later, from a queued element task.
    let disarmClickSwallow: (() => void) | null = null;
    const armClickSwallow = (guardedDialog: HTMLDialogElement | null = null) => {
      disarmClickSwallow?.();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        window.removeEventListener('click', swallowClick, true);
        if (guardedDialog) window.removeEventListener('cancel', swallowCancel, true);
        window.removeEventListener('pointerup', scheduleDisarm, true);
        window.removeEventListener('pointercancel', scheduleDisarm, true);
        if (disarmClickSwallow === cleanup) disarmClickSwallow = null;
      };
      const swallowClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        if (!guardedDialog) cleanup();
      };
      const swallowCancel = (cancelEvent: Event) => {
        if (cancelEvent.target !== guardedDialog) return;
        cancelEvent.preventDefault();
        cancelEvent.stopPropagation();
      };
      const scheduleDisarm = () => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(cleanup, 0);
      };
      window.addEventListener('click', swallowClick, true);
      if (guardedDialog) window.addEventListener('cancel', swallowCancel, true);
      window.addEventListener('pointerup', scheduleDisarm, true);
      window.addEventListener('pointercancel', scheduleDisarm, true);
      disarmClickSwallow = cleanup;
    };
    const dismiss = (event: PointerEvent) => {
      disarmClickSwallow?.();
      const node = ref.current;
      if (
        !node?.open ||
        node.querySelector('dialog[open]') ||
        !isOutsideMenu(event, node, bodyRef.current)
      )
        return;
      const enclosingDialog = node.closest<HTMLDialogElement>('dialog:modal');
      const hitDialogBackdrop = !!enclosingDialog && event.target === enclosingDialog;
      closeActionMenu(node, bodyRef.current);
      if (sheetRef.current || hitDialogBackdrop) {
        event.preventDefault();
        event.stopPropagation();
        armClickSwallow(hitDialogBackdrop ? enclosingDialog : null);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => {
      disarmClickSwallow?.();
      document.removeEventListener('pointerdown', dismiss, true);
    };
  }, []);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const finish = () => {
      if (!node.open || !node.isConnected) return;
      closeActionMenu(node, bodyRef.current);
      node.querySelector<HTMLElement>(':scope > summary')?.focus();
    };
    const ownedDialogs = () =>
      new Set(
        [...node.querySelectorAll<HTMLDialogElement>('dialog[open]')].filter(
          (dialog) => dialog.closest('details.action-menu') === node
        )
      );
    const activeDialogs = ownedDialogs();
    const closed = (event: Event) => {
      if (!(event.target instanceof HTMLDialogElement)) return;
      if (event.target.closest('details.action-menu') !== node) return;
      activeDialogs.delete(event.target);
      finish();
    };
    // https://html.spec.whatwg.org/multipage/interactive-elements.html#close-the-dialog (2026-11-20):
    // closing a dialog fires its close event from a queued element task.
    const observer = new MutationObserver(() => {
      const removed = [...activeDialogs].some((dialog) => !node.contains(dialog));
      const currentDialogs = ownedDialogs();
      for (const dialog of currentDialogs) activeDialogs.add(dialog);
      for (const dialog of activeDialogs) if (!node.contains(dialog)) activeDialogs.delete(dialog);
      if (removed && currentDialogs.size === 0) finish();
    });
    observer.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    node.addEventListener('close', closed, true);
    return () => {
      observer.disconnect();
      node.removeEventListener('close', closed, true);
    };
  }, []);
  const insideNestedDialog = (element: Element) => {
    const dialog = element.closest('dialog');
    return !!dialog && !!ref.current?.contains(dialog);
  };
  const menuItems = (node: HTMLDetailsElement) =>
    [
      ...node.querySelectorAll<HTMLElement>(':scope > .action-menu-body :is(button, a[href])'),
    ].filter(
      (item) =>
        item.closest('details.action-menu') === node &&
        !insideNestedDialog(item) &&
        item.tabIndex >= 0 &&
        !item.matches(':disabled') &&
        item.checkVisibility({ checkVisibilityCSS: true })
    );
  const moveBetweenItems = (event: KeyboardEvent<HTMLDetailsElement>) => {
    const node = event.currentTarget;
    const target = event.target as HTMLElement;
    if (
      event.nativeEvent.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !node.open
    )
      return;
    if (target.closest('details.action-menu') !== node || insideNestedDialog(target)) return;
    const items = menuItems(node);
    if (!items.length) return;
    const onSummary = target.parentElement === node && target.matches('summary');
    const index = items.indexOf(target);
    if (!onSummary && index < 0) return;
    const last = items.length - 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : event.key === 'ArrowDown'
            ? onSummary || index === last
              ? 0
              : index + 1
            : event.key === 'ArrowUp'
              ? onSummary || index === 0
                ? last
                : index - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    items[next].focus();
  };
  const closeAfterChoice = () => {
    const node = ref.current;
    if (!node) return;
    setTimeout(() => {
      if (!node.isConnected || !node.open || node.querySelector('dialog[open]')) return;
      const restoreFocus = node.contains(document.activeElement);
      closeActionMenu(node, bodyRef.current);
      if (restoreFocus) {
        node.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true });
      }
    }, 0);
  };
  return (
    <details
      ref={ref}
      className={`action-menu${resolvedPlacement === 'top' ? ' action-menu-up' : ''}${align === 'start' ? ' action-menu-start' : ''} ${className}`}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') {
          moveBetweenItems(event);
          return;
        }
        if (!event.currentTarget.open) return;
        const targetDialog = (event.target as Element).closest('dialog[open]');
        if (targetDialog && targetDialog !== event.currentTarget.closest('dialog[open]')) return;
        event.stopPropagation();
        event.preventDefault();
        closeActionMenu(event.currentTarget, bodyRef.current);
        event.currentTarget.querySelector('summary')?.focus();
      }}
      onBlur={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !event.currentTarget.querySelector('dialog[open]')
        )
          closeActionMenu(event.currentTarget, bodyRef.current);
      }}
      onClick={(event) => {
        if (!(event.target instanceof Node) || !bodyRef.current?.contains(event.target)) return;
        const item = (event.target as Element).closest('button');
        if (
          !item ||
          item.disabled ||
          insideNestedDialog(item) ||
          item.hasAttribute('aria-haspopup') ||
          item.hasAttribute('aria-pressed') ||
          item.hasAttribute('data-keep-open')
        )
          return;
        closeAfterChoice();
      }}
    >
      <summary aria-label={label} title={label}>
        {summary ?? <Icon size={20} aria-hidden="true" />}
        <span className="sr-only">{label}</span>
      </summary>
      <div
        ref={bodyRef}
        className="action-menu-body"
        popover={SUPPORTS_POPOVER ? 'manual' : undefined}
      >
        {children}
      </div>
    </details>
  );
}
