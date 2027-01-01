import { useContext, useState } from 'react';
import { chatEndpoints } from '#contracts';
import { libraryCategory } from '../../../core/library-organization.js';
import type { WorkspaceResourceRef } from './workspace-nav-reducer.js';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { useAction } from '../../lib/useAction.js';
import { ChatTitleDialog } from '../story/ChatActionMenu.js';
import {
  discardActiveEditor,
  ResourceEditorLeaveWarning,
  saveActiveEditor,
} from '../library/active-editor-bridge.js';
import { NavigationQuickActions } from './BotTreeNavigation.js';
import type { PaletteEntry } from './CommandPalette.js';
import { refValue } from '../library/content-ref.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import { Dialog } from '../../ui/Dialog.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { DraftDiscardActions } from '../../ui/DraftDiscardActions.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SessionRequiredContext } from './SessionGate.js';
import {
  chatSettingsEntries,
  getSettingsCategories,
  settingsEntries,
  type SettingTarget,
} from '../settings/settings-categories.js';
import {
  ActivityIcon,
  BotIcon,
  DirectingIcon,
  EditIcon,
  ExportBookIcon,
  FocusEnterIcon,
  FocusExitIcon,
  HelperIcon,
  IllustrationIcon,
  ImagesIcon,
  InfoIcon,
  LibraryIcon,
  ListIcon,
  ModelIcon,
  ModuleIcon,
  NewChatIcon,
  OptionsIcon,
  PersonaIcon,
  PinIcon,
  PromptIcon,
  ReadingFontIcon,
  SettingsIcon,
} from '../../ui/ui-icons.js';
import type { StoryState } from '../story/useStory.js';
import {
  AppSettingsPanel,
  ChatModelPicker,
  ChatModulePicker,
  ChatSettingsPanel,
  CommandPalette,
  IllustrationPresetPicker,
  ManuscriptSearchPanel,
  NewStory,
  ReadingSettingsContent,
  TasksPanel,
} from './deferred-panels.js';
import { usePresentation, useShellLayout } from './PresentationContext.js';
import { PreferenceSyncNotice } from './PreferenceSyncNotice.js';
import { useFocusReading } from './FocusReadingContext.js';
import { useScenePosition } from './ScenePositionContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';
import { WorkspaceNavigation } from './WorkspaceNavigation.js';

export function buildPaletteEntries({
  story,
  helperWorkspaceOpen,
  helperOpen,
  workspacePanelOpen = false,
  sidebarHidden = false,
  compact = false,
  focus,
  sessionRequired,
  hasCreativeOptions = false,
  onNewStory,
  onShowLibrary,
  onShowGallery,
  onOpenHelper,
  onOpenDirecting,
  onOpenOptions,
  onOpenChatSettings,
  onOpenReadingSettings,
  onOpenSceneList,
  onOpenTasks,
  onOpenModelPicker,
  onOpenModulePicker,
  onOpenIllustrationPresetPicker,
  onOpenChatGallery,
  onOpenExport,
  onRenameChat,
  onTogglePinChat,
  onToggleFocus,
  onToggleSidebar,
  onToggleRightPanel,
  onOpenAppSettings,
  onFocusComposerChat,
  onSelectChat,
  onOpenResource,
  onOpenSettingsTab,
  onOpenGuide,
}: {
  story: StoryState;
  helperWorkspaceOpen: boolean;
  helperOpen: boolean;
  workspacePanelOpen?: boolean;
  sidebarHidden?: boolean;
  compact?: boolean;
  focus: boolean;
  sessionRequired: boolean;
  hasCreativeOptions?: boolean;
  onNewStory: () => void;
  onShowLibrary: () => void;
  onShowGallery: () => void;
  onOpenHelper: () => void;
  onOpenDirecting: () => void;
  onOpenOptions?: () => void;
  onOpenChatSettings: (
    section?: (typeof chatSettingsEntries)[number]['key'],
    target?: SettingTarget
  ) => void;
  onOpenReadingSettings: () => void;
  onOpenSceneList?: () => void;
  onOpenTasks: () => void;
  onOpenModelPicker?: () => void;
  onOpenModulePicker: () => void;
  onOpenIllustrationPresetPicker: () => void;
  onOpenChatGallery?: () => void;
  onOpenExport?: () => void;
  onRenameChat?: () => void;
  onTogglePinChat?: () => void;
  onToggleFocus: () => void;
  onToggleSidebar?: () => void;
  onToggleRightPanel?: () => void;
  onOpenAppSettings?: () => void;
  onFocusComposerChat: (chatId: string) => void;
  onSelectChat: (chatId: string) => void;
  onOpenResource: (target: WorkspaceResourceRef) => Promise<void>;
  onOpenSettingsTab: (tab: string, target?: SettingTarget) => void;
  onOpenGuide: () => void;
}): PaletteEntry[] {
  const library = story.library;
  const storyOpen = story.destination === 'story' && !!story.selected && !helperWorkspaceOpen;
  const commands: PaletteEntry[] = [
    {
      id: 'new-chat',
      group: 'commands',
      label: '새 채팅',
      icon: NewChatIcon,
      run: onNewStory,
    },
    {
      id: 'library',
      group: 'commands',
      label: '서재',
      icon: LibraryIcon,
      run: onShowLibrary,
    },
    {
      id: 'illustration-gallery',
      group: 'commands',
      label: '삽화 갤러리',
      icon: ImagesIcon,
      run: onShowGallery,
    },
    {
      id: 'onboarding-guide',
      group: 'commands',
      label: '우이모리 시작 안내',
      icon: InfoIcon,
      run: onOpenGuide,
    },
    ...(helperOpen
      ? []
      : [
          {
            id: 'helper',
            group: 'commands' as const,
            label: '도우미 열기',
            icon: HelperIcon,
            run: onOpenHelper,
          },
        ]),
    ...(storyOpen && story.detail
      ? [
          {
            id: 'directing',
            group: 'commands' as const,
            label: '디렉팅 보드',
            icon: DirectingIcon,
            run: onOpenDirecting,
          },
        ]
      : []),
    ...(storyOpen
      ? [
          {
            id: 'chat-settings',
            group: 'commands' as const,
            label: '채팅 설정',
            icon: OptionsIcon,
            run: onOpenChatSettings,
          },
          {
            id: 'reading-settings',
            group: 'commands' as const,
            label: '빠른 읽기 설정',
            aliases: ['읽기 설정', '글꼴', '팔레트'],
            icon: ReadingFontIcon,
            run: onOpenReadingSettings,
          },
          ...(story.detail && story.sources.length > 0 && onOpenSceneList
            ? [
                {
                  id: 'scene-list',
                  group: 'commands' as const,
                  label: '장면 목록 및 책갈피',
                  aliases: ['책갈피', '장면 목록', '북마크'],
                  icon: ListIcon,
                  run: onOpenSceneList,
                },
              ]
            : []),
          ...(story.detail?.profile && story.library && onOpenModelPicker
            ? [
                {
                  id: 'chat-model',
                  group: 'commands' as const,
                  label: '이 채팅의 본문 모델',
                  aliases: ['본문 모델', '모델 변경', '모델 선택'],
                  icon: ModelIcon,
                  run: onOpenModelPicker,
                },
              ]
            : []),
          ...(hasCreativeOptions && onOpenOptions
            ? [
                {
                  id: 'chat-options',
                  group: 'commands' as const,
                  label: '창작 옵션',
                  aliases: ['프롬프트 옵션', '옵션 프리셋'],
                  icon: OptionsIcon,
                  run: onOpenOptions,
                },
              ]
            : []),
          {
            id: 'chat-modules',
            group: 'commands' as const,
            label: '이 채팅의 모듈',
            icon: ModuleIcon,
            run: onOpenModulePicker,
          },
          {
            id: 'illustration-preset',
            group: 'commands' as const,
            label: '삽화 프리셋 선택',
            icon: IllustrationIcon,
            run: onOpenIllustrationPresetPicker,
          },
          {
            id: 'tasks',
            group: 'commands' as const,
            label: '작업 현황',
            aliases: ['알림', '작업 알림', '작업 상태'],
            icon: ActivityIcon,
            run: onOpenTasks,
          },
          ...(story.detail && onOpenChatGallery
            ? [
                {
                  id: 'chat-illustration-gallery',
                  group: 'commands' as const,
                  label: '이 채팅 삽화 갤러리',
                  aliases: ['삽화 갤러리', '채팅 삽화'],
                  icon: ImagesIcon,
                  run: onOpenChatGallery,
                },
              ]
            : []),
          ...(story.detail && story.sources.length > 0 && onOpenExport
            ? [
                {
                  id: 'chat-export',
                  group: 'commands' as const,
                  label: '원고 내보내기',
                  aliases: ['내보내기', '텍스트 저장'],
                  icon: ExportBookIcon,
                  run: onOpenExport,
                },
              ]
            : []),
          ...(story.detail && onRenameChat
            ? [
                {
                  id: 'chat-rename',
                  group: 'commands' as const,
                  label: '채팅 제목 변경',
                  aliases: ['제목 변경', '이름 바꾸기'],
                  icon: EditIcon,
                  run: onRenameChat,
                },
              ]
            : []),
          ...(story.detail && onTogglePinChat
            ? [
                {
                  id: 'chat-pin',
                  group: 'commands' as const,
                  label: story.detail.chat.pinnedAt ? '이 채팅 고정 해제' : '이 채팅 상단 고정',
                  aliases: ['핀'],
                  icon: PinIcon,
                  run: onTogglePinChat,
                },
              ]
            : []),
          {
            id: 'focus',
            group: 'commands' as const,
            label: focus ? '집중 읽기 종료' : '집중 읽기',
            icon: focus ? FocusExitIcon : FocusEnterIcon,
            run: onToggleFocus,
          },
        ]
      : []),
    ...(onOpenAppSettings
      ? [
          {
            id: 'app-settings',
            group: 'commands' as const,
            label: '설정 열기',
            icon: SettingsIcon,
            shortcut: 'settings.open' as const,
            run: onOpenAppSettings,
          },
        ]
      : []),
    ...(!compact && onToggleSidebar
      ? [
          {
            id: 'toggle-sidebar',
            group: 'commands' as const,
            label: sidebarHidden ? '사이드바 펼치기' : '사이드바 접기',
            shortcut: 'navigation.toggle' as const,
            run: onToggleSidebar,
          },
        ]
      : []),
    ...(onToggleRightPanel
      ? [
          {
            id: 'toggle-right-panel',
            group: 'commands' as const,
            label: workspacePanelOpen ? '우측 패널 닫기' : '우측 패널 열기',
            shortcut: 'rightPanel.toggle' as const,
            run: onToggleRightPanel,
          },
        ]
      : []),
  ];
  const chats = story.chats
    .toSorted((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    .map<PaletteEntry>((chat) => ({
      id: `chat:${chat.id}`,
      group: 'chats',
      label: chat.title,
      detail: library?.contents.find((item) => item.id === chat.botId)?.title,
      run: () => {
        onFocusComposerChat(chat.id);
        onSelectChat(chat.id);
      },
    }));
  const openResource = (target: WorkspaceResourceRef) => () =>
    void onOpenResource(target).catch((error) => story.setError(error));
  const resourceKinds = {
    bot: { label: '봇', icon: BotIcon },
    persona: { label: '페르소나', icon: PersonaIcon },
    module: { label: '모듈', icon: ModuleIcon },
  };
  const resources: PaletteEntry[] = [
    ...(library?.contents ?? []).map<PaletteEntry>((content) => {
      const kind = resourceKinds[libraryCategory(library!, content)];
      return {
        id: `content:${content.id}`,
        group: 'resources',
        label: content.title,
        detail: kind.label,
        icon: kind.icon,
        run: openResource({
          kind: 'content',
          id: content.id,
          title: content.title,
          revision: content.revision,
        }),
      };
    }),
    ...(library?.promptPresets ?? []).map<PaletteEntry>((preset) => ({
      id: `prompt:${preset.id}`,
      group: 'resources',
      label: preset.title,
      detail: preset.role === 'main' ? '창작 프롬프트' : '번역 프롬프트',
      icon: PromptIcon,
      run: openResource({
        kind: 'prompt-preset',
        id: preset.id,
        title: preset.title,
        revision: preset.revision,
      }),
    })),
  ];
  const settings: PaletteEntry[] = settingsEntries(getSettingsCategories(sessionRequired)).map(
    (item) => ({
      id: 'settings:' + item.key + ':' + item.label,
      group: 'settings',
      label: item.label,
      icon: item.icon,
      aliases: item.aliases,
      path: item.path,
      detail: item.path ? '앱 설정 › ' + item.path : undefined,
      run: () => onOpenSettingsTab(item.key, item.target),
    })
  );
  if (storyOpen)
    for (const item of chatSettingsEntries) {
      if (item.target === 'userNotes') continue;
      settings.push({
        id: 'chat-settings:' + item.key + ':' + item.label,
        group: 'settings',
        label: item.label,
        icon: item.icon,
        aliases: item.aliases,
        path: item.path,
        detail: item.path ? '현재 채팅 › ' + item.path : '현재 채팅',
        run: () => onOpenChatSettings(item.key, item.target),
      });
    }
  return [...commands, ...chats, ...resources, ...settings];
}

export function WorkspaceDialogs() {
  const { story, optionsDirty, optionsBusy, promptAvailable, hasCreativeOptions, generate } =
    useStoryContext();
  const { compact, theme, setTheme, enterSend, setEnterSend } = usePresentation();
  const { sidebarWidth, setSidebarWidth } = useShellLayout();
  const { focus, setFocus } = useFocusReading();
  const { setSceneList } = useScenePosition();
  const {
    state,
    helperOpen,
    helperWorkspaceOpen,
    workspacePanelOpen,
    sidePanelTabs,
    sidebarHidden,
    currentRequestDecision,
  } = useWorkspaceNavState();
  const actions = useWorkspaceActions();
  const sessionRequired = useContext(SessionRequiredContext);
  const [renamingChat, setRenamingChat] = useState(false);
  const pinAction = useAction({
    fallbackError: '채팅 고정을 바꾸지 못했어요.',
    onError: story.setError,
  });

  const { modal, pendingNavigation, search, paletteOpen, moduleToUse } = state;
  // Keep the same form mounted through model settings and their guide.
  const newStory =
    modal.kind === 'new' ? modal : modal.kind === 'settings' ? modal.returnToNew : null;
  const pendingOpen = pendingNavigation.status !== 'idle';
  const discardingNavigation = pendingNavigation.status === 'working';
  const navigationDiscardError =
    pendingNavigation.status === 'confirming' ? pendingNavigation.error : null;
  function cancelNavigation() {
    if (pendingNavigation.status !== 'confirming') return;
    pendingNavigation.cancel?.();
    actions.dispatch({ type: 'CANCEL_PENDING_NAVIGATION' });
  }
  const pinned = story.detail?.profile?.pinned;

  const paletteEntries = () =>
    buildPaletteEntries({
      story,
      helperWorkspaceOpen,
      helperOpen,
      workspacePanelOpen,
      sidebarHidden,
      compact,
      focus,
      sessionRequired,
      hasCreativeOptions,
      onNewStory: () => actions.newStory(),
      onShowLibrary: () => actions.showLibrary(),
      onShowGallery: () => actions.showLibrary('illustrations'),
      onOpenHelper: () => actions.showSidePanel('helper'),
      onOpenDirecting: () => actions.showSidePanel('directing'),
      onOpenOptions: () => actions.showSidePanel('options'),
      onOpenChatSettings: actions.openChatSettings,
      onOpenReadingSettings: actions.openReadingSettings,
      onOpenSceneList: () => setSceneList(true),
      onOpenTasks: () => actions.openTasks(),
      onOpenModelPicker: actions.openModelPicker,
      onOpenModulePicker: actions.openModulePicker,
      onOpenIllustrationPresetPicker: actions.openIllustrationPresetPicker,
      onOpenChatGallery: () => {
        if (story.detail) actions.showLibrary('illustrations', story.detail.chat.id);
      },
      onOpenExport: () => actions.openChatTool('export'),
      onRenameChat: () => setRenamingChat(true),
      onTogglePinChat: () => {
        const targetChat = story.detail?.chat;
        if (!targetChat || pinAction.busy) return;
        void pinAction.run(async () => {
          await callEndpoint(chatEndpoints.pinChat, {
            chatId: targetChat.id,
            pinned: !targetChat.pinnedAt,
          });
          await story.loadChats();
          await story.refresh(targetChat.id);
        });
      },
      onToggleFocus: focus ? () => setFocus(false) : actions.startFocusReading,
      onToggleSidebar: actions.toggleSidebar,
      onToggleRightPanel: () => {
        if (helperOpen) actions.closeHelper();
        else if (workspacePanelOpen) actions.closeSidePanel();
        else
          actions.showSidePanel(
            sidePanelTabs?.includes(state.lastSidePanelTab) ? state.lastSidePanelTab : 'helper'
          );
      },
      onOpenAppSettings: actions.openAppSettings,
      onFocusComposerChat: (chatId) => {
        actions.composerFocusChat.current = chatId;
      },
      onSelectChat: actions.selectChat,
      onOpenResource: actions.openWorkspaceResource,
      onOpenSettingsTab: actions.openSettingsTab,
      onOpenGuide: actions.openOnboardingGuide,
    });

  return (
    <>
      <Dialog
        open={!!currentRequestDecision}
        title={'이전 요청 접수 확인'}
        variant="confirmation"
        onClose={() => actions.dispatch({ type: 'CLEAR_REQUEST_DECISION' })}
      >
        <p>
          {
            '이전 요청이 서버에 접수됐는지 확인이 끝나지 않았어요. 같은 요청 키로 다시 확인하면 이미 접수된 실행은 중복 없이 이어받고, 접수되지 않았으면 새로 진행해요.'
          }
        </p>
        {story.requestActivity?.confirmationBlocked && (
          <p>
            {
              '지금은 이전 요청의 접수 여부를 자동으로 확인할 수 없어요. 기록을 지우고 새로 쓰면 이미 서버에 접수된 작업과 비용이 중복될 수 있어요.'
            }
          </p>
        )}
        {story.error && <NoticeBanner tone="error">{story.error}</NoticeBanner>}
        <div className="form-actions">
          <button
            type="button"
            className="secondary"
            onClick={() => actions.dispatch({ type: 'CLEAR_REQUEST_DECISION' })}
          >
            {'나중에 확인'}
          </button>
          {story.requestActivity?.confirmationBlocked && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                if (story.forgetPendingRequest(story.requestActivity!.id))
                  actions.dispatch({ type: 'CLEAR_REQUEST_DECISION' });
              }}
            >
              {'기록 지우고 새로 쓰기'}
            </button>
          )}
          <button
            type="button"
            className="primary"
            onClick={() => {
              actions.dispatch({ type: 'CLEAR_REQUEST_DECISION' });
              void generate();
            }}
          >
            {'접수 확인 후 이어 보내기'}
          </button>
        </div>
      </Dialog>
      <ConfirmDialog
        open={!!story.pendingDirectingLeave}
        title="디렉팅 보드 초안을 버리고 이동할까요?"
        body="다른 채팅으로 이동하면 디렉팅 보드에서 저장하지 않은 내용이 사라져요."
        action="초안 버리고 이동"
        onCancel={story.cancelDirectingLeave}
        onConfirm={() => story.pendingDirectingLeave?.proceed()}
      />
      <Dialog
        open={pendingOpen}
        title={'편집 중인 자료'}
        variant="confirmation"
        onClose={cancelNavigation}
      >
        <p>{'이동하면 저장하지 않은 편집 내용이 사라져요.'}</p>
        <ResourceEditorLeaveWarning />
        {navigationDiscardError && (
          <p role="alert" className="error">
            {navigationDiscardError}
          </p>
        )}
        <DraftDiscardActions
          open={pendingOpen}
          disabled={discardingNavigation}
          onContinue={cancelNavigation}
          onSave={async () => {
            if (pendingNavigation.status === 'idle') return false;
            const go = pendingNavigation.proceed;
            actions.dispatch({ type: 'START_PENDING_NAVIGATION_WORK' });
            try {
              if (!(await saveActiveEditor())) {
                actions.dispatch({ type: 'FAIL_PENDING_NAVIGATION', error: null });
                return false;
              }
              actions.dispatch({ type: 'RESOLVE_PENDING_NAVIGATION' });
              go();
              return true;
            } catch (error) {
              actions.dispatch({ type: 'FAIL_PENDING_NAVIGATION', error: null });
              throw error;
            }
          }}
          onDiscard={async () => {
            if (pendingNavigation.status === 'idle') return;
            const go = pendingNavigation.proceed;
            actions.dispatch({ type: 'START_PENDING_NAVIGATION_WORK' });
            try {
              await discardActiveEditor();
              actions.dispatch({ type: 'RESOLVE_PENDING_NAVIGATION' });
              go();
            } catch (error) {
              actions.dispatch({ type: 'FAIL_PENDING_NAVIGATION', error: toUiMessage(error) });
            }
          }}
          discardLabel={'초안 버리고 이동'}
        />
      </Dialog>
      {paletteOpen && (
        <CommandPalette
          open={paletteOpen}
          entries={paletteEntries()}
          onClose={() => actions.dispatch({ type: 'SET_PALETTE_OPEN', open: false })}
          onSearch={actions.searchFromKeyboard}
        />
      )}
      <Dialog
        open={search.open}
        title={'전체 채팅 검색'}
        page
        onClose={() => actions.dispatch({ type: 'CLOSE_SEARCH' })}
        onAfterClose={() => {
          const opener = actions.searchOpener.current;
          actions.searchOpener.current = null;
          if (opener?.isConnected && opener.checkVisibility()) {
            opener.focus();
            return;
          }
          const target = [
            ...document.querySelectorAll<HTMLButtonElement>(
              'button[data-global-search], button[data-navigation-menu]'
            ),
          ].find((button) => button.checkVisibility());
          target?.focus();
        }}
        className="manuscript-search-dialog"
      >
        {search.open && (
          <ManuscriptSearchPanel
            data-global-search
            label={'전체 채팅 검색'}
            chatId={story.selected || undefined}
            initialScope={story.selected && search.keyboardQuery !== null ? 'chat' : 'workspace'}
            initialQuery={search.keyboardQuery ?? undefined}
            initialBulkReplace={search.bulkReplace}
            autoFocus={search.keyboardQuery !== null && !search.bulkReplace}
            chats={story.chats}
            library={story.library}
            onChat={(id) => actions.selectChat(id)}
            onNavigate={(target) => actions.openSceneTarget(target)}
            onReplaced={() => {
              if (story.selected) void story.refresh(story.selected);
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={modal.kind === 'navigation'}
        title={'탐색'}
        onClose={() => {
          actions.navigationReturnFocus.current = actions.navigationOpener.current;
          actions.closeModal();
        }}
        onAfterClose={() => {
          const target = actions.navigationReturnFocus.current;
          actions.navigationReturnFocus.current = null;
          if (
            modal.kind === 'none' &&
            target === actions.navigationOpener.current &&
            target?.isConnected
          )
            target.focus();
        }}
        className="navigation-dialog"
        headerLeading={
          modal.kind === 'navigation' ? (
            <NavigationQuickActions
              onSearch={actions.openWorkspaceSearch}
              onNewChat={actions.newStory}
              helperWorkspace={helperWorkspaceOpen}
              onNewHelper={actions.createHelperSession}
            />
          ) : undefined
        }
      >
        {modal.kind === 'navigation' && <WorkspaceNavigation quickActions={false} />}
      </Dialog>
      <Dialog
        open={modal.kind === 'new' && !state.guide.open}
        title={'새 채팅'}
        sheet
        onClose={actions.closeModal}
        className="new-story-dialog"
      >
        {story.library && newStory && (
          <NewStory
            key={newStory.key}
            library={story.library}
            initialBot={newStory.initialBot}
            initialPersona={newStory.initialPersona}
            initialModules={newStory.initialModules}
            quickStart={newStory.quickStart}
            onModelSettings={actions.openNewStoryModelSettings}
            onCreated={async (chat) => {
              const createdKey = newStory.key;
              await story.loadChats();
              if (
                actions.newStoryView.current.key === createdKey &&
                actions.newStoryView.current.active
              )
                actions.selectChat(chat.id);
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={!!moduleToUse}
        title={'모듈 사용'}
        onClose={() =>
          !story.quickBusy && actions.dispatch({ type: 'SET_MODULE_TO_USE', module: null })
        }
      >
        {moduleToUse && (
          <>
            <ContentAvatar content={moduleToUse} />
            <p>{`${moduleToUse.title}: 사용할 채팅을 선택해요.`}</p>
            {story.detail && (
              <button
                type="button"
                disabled={story.quickBusy || story.profileDirty || optionsDirty || optionsBusy}
                onClick={() => {
                  const chatId = story.detail!.chat.id;
                  void story.quickChange('module', refValue(moduleToUse)).then((saved) => {
                    if (saved) {
                      actions.dispatch({ type: 'SET_MODULE_TO_USE', module: null });
                      actions.selectChat(chatId);
                    }
                  });
                }}
              >
                {`현재 채팅에 추가: ${story.detail.chat.title}`}
              </button>
            )}
            <button
              type="button"
              className="secondary"
              disabled={story.quickBusy}
              onClick={() => {
                const module = moduleToUse;
                actions.dispatch({ type: 'SET_MODULE_TO_USE', module: null });
                actions.newStory(undefined, undefined, [module]);
              }}
            >
              {'이 모듈로 새 채팅'}
            </button>
            <DismissibleError error={story.error} onDismiss={() => story.setError(null)} />
          </>
        )}
      </Dialog>
      {modal.kind === 'story' && (
        <ChatSettingsPanel
          key={story.selected}
          state={story}
          onClose={actions.closeModal}
          initialSection={modal.section}
          onOpenUserNotes={() =>
            actions.dispatch({
              type: 'SHOW_SIDE_PANEL',
              tab: 'directing',
              directingSection: 'notes',
              notesFromSettings: story.selected,
              notesReturnTarget: 'userNotes',
            })
          }
          onOpenAuthorNote={() =>
            actions.dispatch({
              type: 'SHOW_SIDE_PANEL',
              tab: 'directing',
              directingSection: 'notes',
              notesFromSettings: story.selected,
              notesReturnTarget: 'authorNote',
            })
          }
          initialTarget={modal.target}
          onEditContent={actions.editLibraryContent}
          onGlobalSettings={(section, scope) => actions.openSettingsTab(section, undefined, scope)}
        />
      )}
      {modal.kind === 'model' && story.library && story.detail?.profile && (
        <ChatModelPicker
          key={story.viewKey}
          open
          scopeKey={story.viewKey}
          library={story.library}
          selectedModelId={pinned?.mainModel?.id}
          defaultModelId={story.promptWorkspace?.modelRoutes.main?.id}
          disabled={story.profileDirty || optionsDirty || optionsBusy || story.hasPendingRequest}
          pending={story.quickBusy}
          error={story.error}
          onSelect={(modelId) => {
            const scope = story.viewKey;
            void story.quickChange('model', modelId ?? '').then((saved) => {
              if (saved && actions.modelPickerScope.current === scope) actions.closeModal();
            });
          }}
          onClose={actions.closeModal}
          onManage={actions.openConnectionsSettings}
          promptUnavailable={!promptAvailable}
          onOpenPromptSettings={() => actions.openChatSettings('prompts', 'prompt')}
        />
      )}
      {modal.kind === 'modules' && story.library && story.detail?.profile && (
        <ChatModulePicker
          key={story.viewKey}
          open
          scopeKey={story.viewKey}
          profile={story.detail.profile}
          library={story.library}
          disabled={story.profileDirty || optionsDirty || optionsBusy || story.hasPendingRequest}
          pending={story.quickBusy}
          error={story.error}
          onToggle={(module, nextActive) => {
            void story.quickChange(
              nextActive ? 'module' : 'module-remove',
              nextActive ? refValue(module) : module.id
            );
          }}
          onClose={actions.closeModal}
          onOpenSettings={() => actions.openChatSettings('characters')}
        />
      )}
      {modal.kind === 'illustration-preset' && (
        <IllustrationPresetPicker
          key={story.viewKey}
          open
          mode="scope"
          scopeKey={story.viewKey}
          scope={{
            chatId: story.destination === 'story' ? story.selected || undefined : undefined,
            botId:
              story.destination === 'story'
                ? ((story.detail?.chat.id === story.selected
                    ? story.detail.chat.botId
                    : undefined) ?? story.chats.find((chat) => chat.id === story.selected)?.botId)
                : undefined,
          }}
          onClose={actions.closeModal}
          onManage={(scope) => actions.openSettingsTab('illustrations', undefined, scope)}
        />
      )}
      <Dialog
        scopeKey={story.selected}
        open={modal.kind === 'tasks'}
        title={'작업 현황'}
        onClose={actions.closeModal}
        wide
        page
      >
        {modal.kind === 'tasks' && (
          <TasksPanel
            state={story}
            onOpenFork={actions.selectChat}
            inspectedRun={modal.inspectedRun}
            initialFilter={modal.initialFilter}
            focusTask={modal.focusTask}
            openSeq={modal.openSeq}
            onInspect={(inspectedRun) =>
              actions.dispatch({ type: 'SET_INSPECTED_RUN', inspectedRun })
            }
            onClose={actions.closeModal}
            onJumpToScene={(sourceId, representation) => {
              actions.closeModal();
              if (representation) {
                actions.openSceneTarget({ chatId: story.selected, sourceId, representation });
              } else {
                story.chooseSource(sourceId);
              }
            }}
            onOpenSettings={(target) => {
              if (target.scope === 'app') actions.openSettingsTab(target.tab);
              else actions.openChatSettings(target.section);
            }}
            onRecoverRequest={(requestId) => {
              if (
                story.hasPendingRequest &&
                story.requestActivity?.status === 'uncertain' &&
                story.requestActivity.id === requestId &&
                !story.submitting.includes(story.viewKey)
              )
                void generate();
            }}
            onAskHelper={(kind, id) =>
              actions.askTaskHelper({ kind: 'chat', chatId: story.selected }, kind, id)
            }
          />
        )}
      </Dialog>
      <Dialog
        open={modal.kind === 'reading'}
        title={'읽기 설정'}
        onClose={actions.closeModal}
        sheet
        className="reading-settings-dialog"
      >
        {modal.kind === 'reading' && <PreferenceSyncNotice />}
        {modal.kind === 'reading' && (
          <ReadingSettingsContent
            onOpenThemes={(target, scope) => {
              actions.closeModal();
              actions.openSettingsTab('themes', target, scope);
            }}
            onStartFocus={() => {
              actions.startFocusReading();
              actions.closeModal();
            }}
          />
        )}
      </Dialog>
      {modal.kind === 'settings' && (
        <AppSettingsPanel
          onEditPrompt={actions.editPromptFromSettings}
          onOpenGuide={actions.openOnboardingGuide}
          onClose={actions.closeSettings}
          initialTab={modal.tab}
          initialTarget={modal.target}
          initialScope={modal.selectionScope}
          themeTarget={modal.themeTarget}
          state={story}
          theme={theme}
          setTheme={setTheme}
          enterSend={enterSend}
          setEnterSend={setEnterSend}
          sidebarWidth={sidebarWidth}
          setSidebarWidth={setSidebarWidth}
        />
      )}
      <ChatTitleDialog
        chat={renamingChat ? story.detail?.chat : undefined}
        onChatsChanged={async () => {
          await story.loadChats();
          if (story.selected) await story.refresh(story.selected);
        }}
        onClose={() => setRenamingChat(false)}
      />
    </>
  );
}
