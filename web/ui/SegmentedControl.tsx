import type { LucideIcon } from 'lucide-react';
import type { CSSProperties, KeyboardEvent } from 'react';
import '../features/settings/settings-layout.css';

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  icon?: LucideIcon;
  disabled?: boolean;
  style?: CSSProperties;
};

export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  className = '',
  focusTargetAttr,
}: {
  label: string;
  value: T | string;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  className?: string;
  focusTargetAttr?: string;
}) {
  const selectedIndex = options.findIndex((option) => option.value === value);
  const firstEnabledIndex = options.findIndex((option) => !option.disabled);
  const fallbackIndex = firstEnabledIndex >= 0 ? firstEnabledIndex : 0;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))
      return;
    const enabled = options
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => !disabled && !option.disabled);
    if (!enabled.length) return;
    event.preventDefault();
    const currentPos = enabled.findIndex(({ index }) => index === selectedIndex);
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    const nextEntry =
      event.key === 'Home'
        ? enabled[0]!
        : event.key === 'End'
          ? enabled[enabled.length - 1]!
          : enabled[((currentPos < 0 ? 0 : currentPos) + step + enabled.length) % enabled.length]!;
    if (nextEntry.option.value !== value) onChange(nextEntry.option.value);
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons[nextEntry.index]?.focus();
  }

  return (
    <div
      className={`ui-segmented${fullWidth ? ' is-full' : ''}${className ? ` ${className}` : ''}`}
      role="radiogroup"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const Icon = option.icon;
        const tabStop = selected || (selectedIndex < 0 && index === fallbackIndex);
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={tabStop ? 0 : -1}
            disabled={disabled || option.disabled}
            style={option.style}
            data-reading-setting={tabStop && focusTargetAttr ? focusTargetAttr : undefined}
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
          >
            {Icon && <Icon size={15} aria-hidden="true" />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
