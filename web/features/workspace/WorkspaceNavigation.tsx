import { Menu } from 'lucide-react';
import { useReleaseUpdateStatus } from '../../lib/useUpdateStatus.js';
import { BotNavigation } from './BotTreeNavigation.js';
import { IconButton } from '../../ui/IconButton.js';
import { usePresentation } from './PresentationContext.js';
import { useStoryActions, useStoryLibrary } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';

export function MobileNavigationButton() {
  const { dispatch, navigationOpener } = useWorkspaceActions();
  const { hasUnseenUpdate } = useReleaseUpdateStatus();
  return (
    <IconButton
      ref={navigationOpener}
      className={`mobile-menu${hasUnseenUpdate ? ' has-update-dot' : ''}`}
      data-navigation-menu
      label={hasUnseenUpdate ? '탐색 메뉴 (새 릴리스 있음)' : '탐색 메뉴'}
      icon={Menu}
      onClick={() => dispatch({ type: 'OPEN_NAVIGATION' })}
    />
  );
}

export function WorkspaceNavigation({
  quickActions,
  collapsed = false,
}: {
  quickActions: boolean;
  collapsed?: boolean;
}) {
  const { compact } = usePresentation();
  const { chats, library, libraryError, selected, destination, copyingChats, tasks } =
    useStoryLibrary();
  const { copyChat, loadChats, retryLibrary, setError } = useStoryActions();
  const { state, helperOpen, helperWorkspaceOpen, setHelperNavigationHost } =
    useWorkspaceNavState();
  const actions = useWorkspaceActions();
  const { hasUnseenUpdate } = useReleaseUpdateStatus();
  const navModalOpen = state.modal.kind === 'navigation';

  return (
    <BotNavigation
      hasUpdateBadge={hasUnseenUpdate}
      libraryError={libraryError}
      quickActions={quickActions}
      onSearch={actions.openWorkspaceSearch}
      onNewChat={actions.newStory}
      onNewHelper={actions.createHelperSession}
      collapsed={collapsed}
      onToggleCollapse={actions.toggleSidebar}
      library={library}
      chats={chats}
      selected={selected}
      destination={destination}
      libraryTab={state.library.tab}
      onSelect={actions.selectChat}
      onNew={actions.newStory}
      onConfigureNew={actions.configureNewStory}
      onImportChat={actions.importChat}
      onLibrary={actions.showLibrary}
      onChatsChanged={loadChats}
      onCopyChat={copyChat}
      copyingChats={copyingChats}
      onLibraryChanged={retryLibrary}
      onError={setError}
      onSettings={actions.openAppSettings}
      onBotTheme={actions.openBotThemeSettings}
      onTasks={actions.openTasks}
      onOpenHelperTask={actions.openRecentHelper}
      helperOpen={helperOpen}
      helperExpanded={helperWorkspaceOpen}
      onHelperActivity={actions.showHelperActivity}
      helperNavigationRef={
        (quickActions ? !compact && !navModalOpen : navModalOpen)
          ? setHelperNavigationHost
          : undefined
      }
      onChatWorkspace={actions.openChatWorkspace}
      onToggleHelper={actions.openHelperWorkspace}
      tasks={tasks}
    />
  );
}
