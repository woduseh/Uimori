import { useId, type ComponentPropsWithRef } from 'react';
import type { LucideIcon } from 'lucide-react';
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
  ...props
}: Props) {
  const tooltipId = useId();
  const tooltip = title ?? '';
  return (
    <button
      {...props}
      {...(tooltip ? { interestfor: tooltipId } : {})}
      type={type}
      className={`icon-button ui-icon-button${text ? ' ui-icon-text-button' : ''} ${className}`}
      aria-label={label}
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
        <span id={tooltipId} className="ui-tooltip" popover="hint" role="tooltip">
          {tooltip}
        </span>
      )}
    </button>
  );
}
