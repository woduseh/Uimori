import { useId, type ComponentPropsWithRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useTooltipDismissal } from './useTooltipDismissal.js';
import './ui-controls.css';
import './tooltip.css';

type Props = Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label'> & {
  label: string;
  icon: LucideIcon;
  size?: number;
  text?: string;
};

export function IconButton({
  label,
  icon: Icon,
  size = 20,
  className = '',
  title = label,
  type = 'button',
  text,
  onClick,
  onPointerDown,
  onPointerEnter,
  onPointerLeave,
  onBlur,
  onKeyDown,
  'aria-describedby': ariaDescribedBy,
  ...props
}: Props) {
  const tooltipId = useId();
  const tooltip = title ?? '';
  const supplementaryTooltip = Boolean(tooltip && tooltip.trim() !== label.trim());
  const describedBy = supplementaryTooltip
    ? [ariaDescribedBy, tooltipId].filter(Boolean).join(' ')
    : ariaDescribedBy;
  const { tooltipRef, dismissed, handlers } = useTooltipDismissal(Boolean(tooltip));

  return (
    <button
      {...props}
      {...(tooltip ? { interestfor: tooltipId } : {})}
      type={type}
      className={`icon-button ui-icon-button${text ? ' ui-icon-text-button' : ''} ${className}`}
      aria-label={label}
      aria-describedby={describedBy}
      data-tooltip-dismissed={dismissed ? '' : undefined}
      onPointerDown={(event) => {
        handlers.onPointerDown(event);
        onPointerDown?.(event);
      }}
      onPointerEnter={(event) => {
        handlers.onPointerEnter();
        onPointerEnter?.(event);
      }}
      onPointerLeave={(event) => {
        handlers.onPointerLeave();
        onPointerLeave?.(event);
      }}
      onBlur={(event) => {
        handlers.onBlur();
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        handlers.onKeyDown(event);
        if (!event.defaultPrevented) onKeyDown?.(event);
      }}
      onClick={(event) => {
        if (tooltip && event.target instanceof Element && event.target.closest('.ui-tooltip')) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        onClick?.(event);
      }}
    >
      <Icon size={size} aria-hidden="true" />
      {text && <span className="ui-icon-button-text">{text}</span>}
      {tooltip && (
        <span ref={tooltipRef} id={tooltipId} className="ui-tooltip" popover="hint" role="tooltip">
          {tooltip}
        </span>
      )}
    </button>
  );
}
