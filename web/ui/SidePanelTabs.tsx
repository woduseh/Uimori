import { IconButton } from './IconButton.js';
import { PageTabs } from './PageTabs.js';
import { CloseIcon } from './ui-icons.js';
import type { SidePanelTab } from './side-panel.js';

export const sidePanelSurfaceIds: Record<SidePanelTab, string> = {
  helper: 'helper-panel',
  directing: 'directing-panel',
  options: 'chat-prompt-options',
};

export function sidePanelTabId(host: SidePanelTab, tab: SidePanelTab): string {
  return `${sidePanelSurfaceIds[host]}-tab-${tab}`;
}

export function focusSidePanelTab(tab: SidePanelTab) {
  const target = [...document.querySelectorAll<HTMLElement>(`[data-side-panel-tab="${tab}"]`)].find(
    (node) => node.checkVisibility()
  );
  target?.focus({ preventScroll: true });
}

export function SidePanelTabs({
  host,
  tabs,
  active,
  closeLabel,
  onSelect,
  onClose,
}: {
  host: SidePanelTab;
  tabs: SidePanelTab[];
  active: SidePanelTab;
  closeLabel: string;
  onSelect: (tab: SidePanelTab) => void;
  onClose: () => void;
}) {
  const labels: Record<SidePanelTab, string> = {
    helper: '도우미',
    directing: '디렉팅',
    options: '창작 옵션',
  };
  return (
    <div className="side-panel-tabs">
      <PageTabs
        label={'우측 패널'}
        value={active}
        valueAttr="data-side-panel-tab"
        tabs={tabs.map((tab) => ({
          value: tab,
          label: labels[tab],
          id: sidePanelTabId(host, tab),
          controls: tab === active && host === active ? sidePanelSurfaceIds[tab] : undefined,
        }))}
        onChange={onSelect}
      />
      <IconButton label={closeLabel} icon={CloseIcon} onClick={onClose} />
    </div>
  );
}
