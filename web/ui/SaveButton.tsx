import type { ComponentPropsWithRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import { RunningIcon, SaveIcon } from './ui-icons.js';
import './settings-actions.css';
import './activity-status.css';

type Props = Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label'> & {
  label: string;
  text?: string;
  icon?: LucideIcon;
};

export function SaveButton({
  label,
  text,
  icon: Icon = SaveIcon,
  className = '',
  type = 'submit',
  disabled,
  'aria-busy': ariaBusy,
  ...props
}: Props) {
  const busy = ariaBusy === true || ariaBusy === 'true';
  const shown = text ?? '저장';
  const pendingText = shown
    ? text === undefined || text === '저장'
      ? '저장 중…'
      : '처리 중…'
    : '';
  const visibleText = busy ? pendingText : shown;
  const trimmedLabel = label.trim();
  const labelPrefix =
    shown && trimmedLabel.endsWith(` ${shown}`) ? trimmedLabel.slice(0, -shown.length) : '';
  const labelSuffix =
    shown && trimmedLabel && trimmedLabel !== shown && !labelPrefix ? `, ${trimmedLabel}` : '';
  return (
    <button
      {...props}
      type={type}
      className={`settings-save-button ${className}`}
      aria-label={shown ? undefined : label}
      title={label}
      disabled={disabled || busy}
      aria-busy={ariaBusy}
    >
      {shown ? (
        <span className="settings-save-label" data-pending-label={pendingText}>
          <span className="settings-save-content">
            {busy ? (
              <RunningIcon size={18} className="activity-spinner" aria-hidden="true" />
            ) : (
              <Icon size={18} aria-hidden="true" />
            )}
            {labelPrefix && <span className="sr-only">{labelPrefix}</span>}
            <span>{visibleText}</span>
            {labelSuffix && <span className="sr-only">{labelSuffix}</span>}
          </span>
        </span>
      ) : busy ? (
        <RunningIcon size={18} className="activity-spinner" aria-hidden="true" />
      ) : (
        <Icon size={18} aria-hidden="true" />
      )}
    </button>
  );
}
