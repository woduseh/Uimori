import type { LucideIcon } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { ScrollStrip } from './ScrollStrip.js';
import './page-tabs.css';

export {
  createTabLinkage,
  useTabLinkage,
  type LinkedTabPanelProps,
  type LinkedTabProps,
  type TabLinkage,
  type TabLinkageMode,
  type TabLinkageOptions,
} from './tab-linkage.js';

export type PageTab<T extends string> = {
  value: T;
  label: string;
  icon?: LucideIcon;
  id?: string;
  controls?: string;
  leavesPage?: boolean;
};

export function PageTabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  valueAttr,
}: {
  label: string;
  tabs: readonly PageTab<T>[];
  value: T | string;
  onChange: (value: T) => void;
  valueAttr?: `data-${string}`;
}) {
  const selectedIndex = tabs.findIndex((tab) => tab.value === value);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const from = focused >= 0 ? focused : Math.max(selectedIndex, 0);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (from + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    buttons[next]?.focus();
    const target = tabs[next]!;
    if (!target.leavesPage && target.value !== value) onChange(target.value);
  }

  return (
    <ScrollStrip className="ui-page-tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((tab, index) => {
        const selected = tab.value === value;
        const Icon = tab.icon;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            id={tab.id}
            aria-controls={tab.controls}
            aria-selected={selected}
            {...(valueAttr ? { [valueAttr]: tab.value } : undefined)}
            tabIndex={selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
            onClick={() => {
              if (!selected) onChange(tab.value);
            }}
          >
            {Icon && <Icon size={18} aria-hidden="true" />}
            {tab.label}
          </button>
        );
      })}
    </ScrollStrip>
  );
}
