import { IconButton } from './IconButton.js';
import { createTabLinkage, PageTabs } from './PageTabs.js';
import { CloseIcon } from './ui-icons.js';
import type { SidePanelTab } from './side-panel.js';

export const sidePanelSurfaceIds: Record<SidePanelTab, string> = {
  helper: 'helper-panel',
  directing: 'directing-panel',
  options: 'chat-prompt-options',
};

export function sidePanelTabId(owner: SidePanelTab, tab: SidePanelTab): string {
  return `${sidePanelSurfaceIds[owner]}-tab-${tab}`;
}

export function focusSidePanelTab(tab: SidePanelTab) {
  const target = [...document.querySelectorAll<HTMLElement>(`[data-side-panel-tab="${tab}"]`)].find(
    (node) => node.checkVisibility()
  );
  target?.focus({ preventScroll: true });
}

export function SidePanelTabs({
  owner,
  tabs,
  active,
  closeLabel,
  onSelect,
  onClose,
}: {
  owner?: SidePanelTab;
  tabs: SidePanelTab[];
  active: SidePanelTab;
  closeLabel: string;
  onSelect: (tab: SidePanelTab) => void;
  onClose: () => void;
}) {
  const surfaceOwner = owner ?? active;
  const linkage = createTabLinkage<SidePanelTab>({
    prefix: sidePanelSurfaceIds[surfaceOwner],
    active,
    mode: 'per-tab',
    panelIds: sidePanelSurfaceIds,
    tabId: (tab) => sidePanelTabId(surfaceOwner, tab),
    isMounted: (tab) => tab === surfaceOwner,
  });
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
          ...linkage.tabProps(tab),
        }))}
        onChange={onSelect}
      />
      <IconButton label={closeLabel} icon={CloseIcon} onClick={onClose} />
    </div>
  );
}
