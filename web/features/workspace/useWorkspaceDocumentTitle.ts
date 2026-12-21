import { useEffect } from 'react';
import { getSettingsCategories } from '../settings/settings-categories.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceNavState } from './WorkspaceNavContext.js';
import type { LibraryTab, WorkspaceModal } from './workspace-nav-reducer.js';

export const DEFAULT_DOCUMENT_TITLE = 'Uimori';

const SETTINGS_CATEGORY_LABELS: ReadonlyMap<string, string> = new Map(
  getSettingsCategories(false).map((category) => [category.key, category.label])
);

export type WorkspaceDocumentTitleInput = {
  modal: Pick<WorkspaceModal, 'kind'> & { tab?: string };
  searchOpen: boolean;
  helperWorkspaceOpen: boolean;
  destination: 'story' | 'library';
  libraryTab: LibraryTab;
  selectedChatId: string;
  detailChat?: { id: string; title?: string | null } | null;
  chats?: readonly { id: string; title?: string | null }[];
};

function formatTitle(viewLabel: string): string {
  return `${viewLabel} - ${DEFAULT_DOCUMENT_TITLE}`;
}

function resolveActiveChatTitle(
  selectedChatId: string,
  detailChat?: { id: string; title?: string | null } | null,
  chats?: readonly { id: string; title?: string | null }[]
): string | null {
  if (!selectedChatId) return null;
  const detailTitle = detailChat?.id === selectedChatId ? detailChat.title?.trim() : undefined;
  if (detailTitle) return detailTitle;
  const listTitle = chats?.find((chat) => chat.id === selectedChatId)?.title?.trim();
  return listTitle || null;
}

export function resolveWorkspaceDocumentTitle(input: WorkspaceDocumentTitleInput): string {
  if (input.modal.kind === 'settings') {
    const categoryLabel = input.modal.tab
      ? SETTINGS_CATEGORY_LABELS.get(input.modal.tab)
      : undefined;
    return categoryLabel ? formatTitle(`${categoryLabel} - 설정`) : formatTitle('설정');
  }
  if (input.modal.kind === 'tasks') return formatTitle('작업 현황');
  if (input.searchOpen) return formatTitle('전체 채팅 검색');
  if (input.modal.kind === 'new') return formatTitle('새 채팅');
  if (input.modal.kind === 'story') return formatTitle('채팅 설정');
  if (input.helperWorkspaceOpen) return formatTitle('도우미');

  if (input.destination === 'library') {
    if (input.libraryTab === 'illustrations') return formatTitle('삽화 갤러리');
    if (input.libraryTab === 'prompts') return formatTitle('프롬프트');
    return formatTitle('서재');
  }

  const activeChatTitle = resolveActiveChatTitle(
    input.selectedChatId,
    input.detailChat,
    input.chats
  );
  return formatTitle(activeChatTitle ?? '이야기');
}

export function useWorkspaceDocumentTitle() {
  const { s } = useStoryContext();
  const { state, helperWorkspaceOpen } = useWorkspaceNavState();

  const title = resolveWorkspaceDocumentTitle({
    modal: state.modal,
    searchOpen: state.search.open,
    helperWorkspaceOpen,
    destination: s.destination,
    libraryTab: state.library.tab,
    selectedChatId: s.selected,
    detailChat: s.detail?.chat,
    chats: s.chats,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  useEffect(
    () => () => {
      document.title = DEFAULT_DOCUMENT_TITLE;
    },
    []
  );
}
