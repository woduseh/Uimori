import type { ComponentPropsWithRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import { distinctTooltipText, useHoverPopup } from './useHoverPopup.js';
import './ui-controls.css';
import './tooltip.css';

type Props = Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label'> & {
  label: string;
  icon: LucideIcon;
  size?: number;
  text?: string;
};

export function IconButton({
  ref,
  label,
  icon: Icon,
  size = 20,
  className = '',
  title = label,
  type = 'button',
  text,
  style,
  disabled,
  'aria-describedby': ariaDescribedBy,
  onClick,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onFocus,
  onBlur,
  ...props
}: Props) {
  const tooltip = title ?? '';
  const popup = useHoverPopup({
    mode: 'popover',
    enabled: Boolean(tooltip) && !disabled,
  });
  const describedBy =
    [ariaDescribedBy, distinctTooltipText(tooltip, label) ? popup.popupId : undefined]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <button
      {...props}
      ref={(node) => {
        popup.setTriggerNode(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      }}
      type={type}
      disabled={disabled}
      style={popup.triggerStyle ? { ...popup.triggerStyle, ...style } : style}
      className={`icon-button ui-icon-button${text ? ' ui-icon-text-button' : ''} ${className}`}
      aria-label={label}
      aria-describedby={describedBy}
      onPointerEnter={(event) => {
        popup.triggerHandlers.onPointerEnter(event);
        onPointerEnter?.(event);
      }}
      onPointerLeave={(event) => {
        popup.triggerHandlers.onPointerLeave(event);
        onPointerLeave?.(event);
      }}
      onPointerDown={(event) => {
        popup.triggerHandlers.onPointerDown(event);
        onPointerDown?.(event);
      }}
      onFocus={(event) => {
        popup.triggerHandlers.onFocus(event);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        popup.triggerHandlers.onBlur();
        onBlur?.(event);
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
        <span
          ref={popup.setPopupNode}
          id={popup.popupId}
          className="ui-tooltip"
          popover={popup.popoverAttr}
          data-open={popup.open ? 'true' : undefined}
          style={popup.popupStyle}
          role="tooltip"
          {...popup.popupHandlers}
        >
          {tooltip}
        </span>
      )}
    </button>
  );
}
