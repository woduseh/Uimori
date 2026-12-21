import type { HTMLAttributes, ReactNode } from 'react';
import { createTabLinkage, SegmentedTabs } from '../../ui/SegmentedControl.js';

export type NavigationModeTab<T extends string> = {
  value: T;
  label: string;
  content?: ReactNode;
};

export function NavigationModeTabs<T extends string>({
  label,
  tabs,
  active,
  panelId,
  onSelect,
  headerProps,
}: {
  label: string;
  tabs: NavigationModeTab<T>[];
  active: T;
  panelId: string;
  onSelect: (value: T) => void;
  headerProps?: HTMLAttributes<HTMLDivElement>;
}) {
  const linkage = createTabLinkage<T>({
    prefix: panelId,
    active,
    mode: 'single',
    panelId,
    tabId: (value) => `${panelId}-${value}`,
  });

  return (
    <div
      {...headerProps}
      className={`bot-navigation-header bot-tree-section-heading ${headerProps?.className ?? ''}`}
    >
      <SegmentedTabs
        label={label}
        value={active}
        fullWidth
        valueAttr="data-navigation-mode"
        tabs={tabs.map((tab) => ({
          ...tab,
          ...linkage.tabProps(tab.value),
        }))}
        onChange={onSelect}
      />
    </div>
  );
}
