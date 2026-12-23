import { Switch } from '../../ui/BooleanControls.js';
import { SHEET_MEDIA } from '../../ui/ActionMenu.js';
import {
  hideManualPopover,
  isPopoverBackdropClick,
  observeOutsideDismiss,
  showManualPopover,
  supportsPopover,
  type OutsideDismissController,
} from '../../ui/popover.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Ellipsis, X } from 'lucide-react';
import './composer-more.css';

type Props = { selected: boolean; disabled: boolean; onChange: (value: boolean) => void };

export function LoreResetChip({ selected, disabled, onChange }: Props) {
  return selected ? (
    <div className="composer-request-chips">
      <button
        type="button"
        className="lore-reset-chip"
        disabled={disabled}
        aria-label={'조회 로어 다시 포함'}
        onClick={() => onChange(false)}
      >
        {'조회 로어 제외'}
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  ) : null;
}

export function ComposerMore({
  selected,
  disabled,
  onChange,
  children,
}: Props & { children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null),
    choice = useRef<HTMLInputElement>(null);
  const outsideDismissRef = useRef<OutsideDismissController | null>(null);
  const id = useId();
  useEffect(() => {
    const controller = observeOutsideDismiss({
      isOpen: () =>
        openRef.current && Boolean(root.current && !root.current.querySelector('dialog[open]')),
      isOutside: (event) => {
        const node = root.current;
        if (!node) return false;
        return (
          isPopoverBackdropClick(event, panel.current) ||
          event.target === node ||
          !(event.target instanceof Node && node.contains(event.target))
        );
      },
      onDismiss: () => setOpen(false),
      onAbort: () => {
        const node = root.current;
        if (node && !node.contains(document.activeElement)) {
          trigger.current?.focus({ preventScroll: true });
        }
      },
      shouldSwallowClick: (event) =>
        isPopoverBackdropClick(event, panel.current) ||
        (typeof matchMedia === 'function' && matchMedia(SHEET_MEDIA).matches),
      getGuardedDialog: (event) => {
        const enclosingDialog = root.current?.closest<HTMLDialogElement>('dialog:modal') ?? null;
        return enclosingDialog && event.target === enclosingDialog ? enclosingDialog : null;
      },
    });
    outsideDismissRef.current = controller;
    return () => {
      controller.dispose();
      if (outsideDismissRef.current === controller) outsideDismissRef.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const panelEl = panel.current;
    if (!open || !panelEl) return;
    showManualPopover(panelEl);
    return () => hideManualPopover(panelEl);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const first = [
      ...(root.current?.querySelectorAll<HTMLElement>(
        '.composer-extra-settings button, .composer-extra-settings select'
      ) ?? []),
    ].find((node) => !node.matches(':disabled') && node.checkVisibility());
    (first ?? choice.current)?.focus();
  }, [open]);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  return (
    <div
      className="composer-more"
      ref={root}
      onBlur={(event) => {
        if (outsideDismissRef.current?.isPointerActive()) return;
        if (
          !event.currentTarget.contains(event.relatedTarget) &&
          !event.currentTarget.querySelector('dialog[open]')
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest('dialog[open]')) return;
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
      onClick={(event) => {
        if (!open || !(event.target as Element).closest('[data-closes-composer-menu]')) return;
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <button
        ref={trigger}
        data-composer-more
        type="button"
        className="icon-button"
        aria-label={'입력창 더보기'}
        title={'대화 설정과 이번 요청 옵션'}
        aria-expanded={open}
        aria-controls={id}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <Ellipsis size={18} />
      </button>
      {open && (
        <div
          ref={panel}
          id={id}
          popover={supportsPopover ? 'manual' : undefined}
          className="composer-more-panel"
          role="group"
          aria-label={'이번 요청 옵션'}
        >
          {children && (
            <div className="composer-extra-settings" aria-label={'입력 도구와 설정'}>
              {children}
            </div>
          )}
          <label className="composer-lore-toggle">
            <span className="composer-lore-copy">{'다음 생성에서 조회 로어 제외'}</span>
            <Switch
              ref={choice}
              checked={selected}
              onChange={(event) => {
                onChange(event.target.checked);
                setOpen(false);
                trigger.current?.focus();
              }}
            />
          </label>
        </div>
      )}
    </div>
  );
}
