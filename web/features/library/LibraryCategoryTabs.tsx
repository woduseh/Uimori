import { useEffect } from 'react';
import { PageTabs } from '../../ui/PageTabs.js';
import {
  BotIcon,
  IllustrationIcon,
  ModuleIcon,
  PersonaIcon,
  PromptIcon,
} from '../../ui/ui-icons.js';
import type { LibraryTab } from '../workspace/workspace-nav-reducer.js';

const categories = [
  { value: 'bot', label: '봇', icon: BotIcon },
  { value: 'persona', label: '페르소나', icon: PersonaIcon },
  { value: 'module', label: '모듈', icon: ModuleIcon },
  { value: 'prompts', label: '프롬프트', icon: PromptIcon },
  { value: 'illustrations', label: '삽화', icon: IllustrationIcon },
] as const satisfies readonly { value: LibraryTab; label: string; icon: typeof BotIcon }[];

const pageOf = (tab: LibraryTab) =>
  tab === 'prompts' || tab === 'illustrations' ? tab : 'catalog';
const tabId = (tab: LibraryTab) => `library-tab-${tab}`;

let tabToFocusOnArrival: LibraryTab | null = null;

export function LibraryCategoryTabs({
  active,
  panelId,
  onNavigate,
  unavailable = [],
}: {
  active: LibraryTab;
  panelId: string;
  onNavigate: (tab: LibraryTab) => void;
  unavailable?: readonly LibraryTab[];
}) {
  useEffect(() => {
    const arrived = tabToFocusOnArrival === active;
    tabToFocusOnArrival = null;
    if (arrived) document.getElementById(tabId(active))?.focus();
  }, [active]);

  return (
    <PageTabs
      label={'서재 분류'}
      value={active}
      tabs={categories
        .filter((item) => !unavailable.includes(item.value))
        .map((item) => {
          const samePage = pageOf(item.value) === pageOf(active);
          return {
            ...item,
            id: tabId(item.value),
            controls: samePage ? panelId : undefined,
            leavesPage: !samePage,
          };
        })}
      onChange={(tab) => {
        if (pageOf(tab) !== pageOf(active)) tabToFocusOnArrival = tab;
        onNavigate(tab);
      }}
    />
  );
}
