import type { HTMLAttributes, ReactNode } from 'react';
import { SegmentedTabs } from '../../ui/SegmentedControl.js';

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
          id: `${panelId}-${tab.value}`,
          controls: active === tab.value ? panelId : undefined,
        }))}
        onChange={onSelect}
      />
    </div>
  );
}
