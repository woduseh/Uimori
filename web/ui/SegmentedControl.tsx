import type { LucideIcon } from 'lucide-react';
import { useId, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ScrollStrip } from './ScrollStrip.js';
import './segmented.css';
import './tooltip.css';

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  content?: ReactNode;
  icon?: LucideIcon;
  count?: ReactNode;
  tooltip?: string;
  disabled?: boolean;
  style?: CSSProperties;
  onIntent?: () => void;
};

export type SegmentedTab<T extends string> = SegmentedOption<T> & {
  id?: string;
  controls?: string;
};

type SharedProps<T extends string> = {
  label: string;
  value: T | string;
  onChange: (value: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  size?: 'default' | 'compact';
  scroll?: boolean;
  className?: string;
  valueAttr?: `data-${string}`;
  testId?: string;
};

export function SegmentedControl<T extends string>({
  options,
  focusTargetAttr,
  ...shared
}: SharedProps<T> & {
  options: readonly SegmentedOption<T>[];
  focusTargetAttr?: string;
}) {
  return <Segments {...shared} kind="radio" items={options} focusTargetAttr={focusTargetAttr} />;
}

export function SegmentedTabs<T extends string>({
  tabs,
  ...shared
}: SharedProps<T> & { tabs: readonly SegmentedTab<T>[] }) {
  return <Segments {...shared} kind="tab" items={tabs} />;
}

export function SegmentedButtons<T extends string>({
  options,
  ...shared
}: SharedProps<T> & { options: readonly SegmentedOption<T>[] }) {
  return <Segments {...shared} kind="toggle" items={options} />;
}

type Kind = 'radio' | 'tab' | 'toggle';
const groupRoles = { radio: 'radiogroup', tab: 'tablist', toggle: 'group' } as const;
const arrowKeys = {
  radio: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'],
  tab: ['ArrowLeft', 'ArrowRight', 'Home', 'End'],
  toggle: [],
} as const satisfies Record<Kind, readonly string[]>;

function Segments<T extends string>({
  kind,
  label,
  value,
  items,
  onChange,
  disabled = false,
  fullWidth = false,
  size = 'default',
  scroll = false,
  className = '',
  valueAttr,
  testId,
  focusTargetAttr,
}: SharedProps<T> & {
  kind: Kind;
  items: readonly SegmentedTab<T>[];
  focusTargetAttr?: string;
}) {
  const selectedIndex = items.findIndex((item) => item.value === value);
  const firstEnabledIndex = items.findIndex((item) => !item.disabled);
  const fallbackIndex = firstEnabledIndex >= 0 ? firstEnabledIndex : 0;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(arrowKeys[kind] as readonly string[]).includes(event.key)) return;
    const enabled = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !disabled && !item.disabled);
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
    if (nextEntry.item.value !== value) onChange(nextEntry.item.value);
    event.currentTarget
      .querySelectorAll<HTMLButtonElement>(`:scope > [role="${kind}"]`)
      [nextEntry.index]?.focus();
  }

  const classes = [
    'ui-segmented',
    fullWidth && 'is-full',
    size === 'compact' && 'is-compact',
    scroll && 'is-scroll',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  const group = {
    className: classes,
    role: groupRoles[kind],
    'aria-label': label,
    'data-testid': testId,
    onKeyDown,
  };
  const segments = items.map((item, index) => {
    const selected = item.value === value;
    const tabStop = kind === 'toggle' || selected || (selectedIndex < 0 && index === fallbackIndex);
    return (
      <Segment
        key={item.value}
        kind={kind}
        item={item}
        selected={selected}
        tabStop={tabStop}
        disabled={disabled || !!item.disabled}
        iconSize={size === 'compact' ? 14 : 16}
        attributes={{
          ...(valueAttr ? { [valueAttr]: item.value } : {}),
          ...(tabStop && focusTargetAttr ? { 'data-reading-setting': focusTargetAttr } : {}),
        }}
        onSelect={() => {
          if (kind === 'toggle' || !selected) onChange(item.value);
        }}
      />
    );
  });
  return scroll ? (
    <ScrollStrip {...group}>{segments}</ScrollStrip>
  ) : (
    <div {...group}>{segments}</div>
  );
}

function Segment<T extends string>({
  kind,
  item,
  selected,
  tabStop,
  disabled,
  iconSize,
  attributes,
  onSelect,
}: {
  kind: Kind;
  item: SegmentedTab<T>;
  selected: boolean;
  tabStop: boolean;
  disabled: boolean;
  iconSize: number;
  attributes: Record<string, string>;
  onSelect: () => void;
}) {
  const tooltipId = useId();
  const Icon = item.icon;
  return (
    <button
      {...attributes}
      {...(item.tooltip ? { interestfor: tooltipId } : {})}
      type="button"
      role={kind === 'toggle' ? undefined : kind}
      id={item.id}
      aria-checked={kind === 'radio' ? selected : undefined}
      aria-selected={kind === 'tab' ? selected : undefined}
      aria-pressed={kind === 'toggle' ? selected : undefined}
      aria-controls={item.controls}
      aria-label={item.content === undefined ? undefined : item.label}
      tabIndex={tabStop ? 0 : -1}
      disabled={disabled}
      style={item.style}
      onPointerEnter={item.onIntent}
      onFocus={item.onIntent}
      onClick={onSelect}
    >
      {Icon && <Icon size={iconSize} aria-hidden="true" />}
      {item.content === undefined ? <span>{item.label}</span> : item.content}
      {item.count !== undefined && <small>{item.count}</small>}
      {item.tooltip && (
        <span id={tooltipId} className="ui-tooltip" popover="hint" role="tooltip">
          {item.tooltip}
        </span>
      )}
    </button>
  );
}
