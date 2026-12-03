import { IconButton } from './IconButton.js';
import { SegmentedTabs } from './SegmentedControl.js';
import { CloseIcon } from './ui-icons.js';
import type { SidePanelTab } from './side-panel.js';

export const sidePanelSurfaceIds: Record<SidePanelTab, string> = {
  helper: 'helper-panel',
  directing: 'directing-panel',
  outline: 'outline-panel',
  options: 'chat-prompt-options',
};

export function focusSidePanelTab(tab: SidePanelTab) {
  const target = [...document.querySelectorAll<HTMLElement>(`[data-side-panel-tab="${tab}"]`)].find(
    (node) => node.checkVisibility()
  );
  target?.focus({ preventScroll: true });
}

export function sidePanelTabsShown() {
  return [...document.querySelectorAll<HTMLElement>('[data-side-panel-tab]')].some((node) =>
    node.checkVisibility()
  );
}

export function SidePanelTabs({
  tabs,
  active,
  closeLabel,
  onSelect,
  onClose,
}: {
  tabs: SidePanelTab[];
  active: SidePanelTab;
  closeLabel: string;
  onSelect: (tab: SidePanelTab) => void;
  onClose: () => void;
}) {
  const labels: Record<SidePanelTab, string> = {
    helper: '도우미',
    directing: '디렉팅',
    outline: '플롯',
    options: '창작 옵션',
  };
  return (
    <div className="side-panel-tabs">
      <SegmentedTabs
        label={'우측 패널'}
        value={active}
        scroll
        valueAttr="data-side-panel-tab"
        tabs={tabs.map((tab) => ({
          value: tab,
          label: labels[tab],
          controls: sidePanelSurfaceIds[tab],
        }))}
        onChange={onSelect}
      />
      <IconButton label={closeLabel} icon={CloseIcon} onClick={onClose} />
    </div>
  );
}
