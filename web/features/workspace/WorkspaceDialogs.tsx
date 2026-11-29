import { BookOpen, ListTree, Maximize, Minimize } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import type { HelperScope, HelperTaskResultTarget } from '../../../core/helper.js';
import { libraryCategory } from '../../../core/library-organization.js';
import type { Content } from '../../../core/product.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import { toUiMessage } from '../../api-errors.js';
import { type ChatFolder, NavigationQuickActions } from '../../BotTreeNavigation.js';
import { ChatModelPicker } from '../../ChatModelPicker.js';
import type { Section as ChatSettingsSection } from '../../ChatSettingsPanel.js';
import { CommandPalette, type PaletteEntry } from '../../CommandPalette.js';
import { refValue } from '../../content-ref.js';
import { ContentAvatar } from '../../ContentAvatar.js';
import { Dialog } from '../../Dialog.js';
import { DismissibleError } from '../../DismissibleError.js';
import { DraftDiscardActions } from '../../DraftDiscardActions.js';
import { ManuscriptSearchPanel } from '../../ManuscriptSearch.js';
import { NoticeBanner } from '../../NoticeBanner.js';
import {
  discardActiveEditor,
  ResourceEditorLeaveWarning,
  saveActiveEditor,
} from '../../resource-editor.js';
import { getSettingsCategories } from '../../settings-categories.js';
import {
  BotIcon,
  HelperIcon,
  LibraryIcon,
  ModuleIcon,
  NewChatIcon,
  PersonaIcon,
  PromptIcon,
} from '../../ui-icons.js';
import type { StoryState } from '../../useStory.js';
import { AppSettingsPanel, ChatSettingsPanel, NewStory, TasksPanel } from './deferred-panels.js';

export function buildPaletteEntries({
  s,
  helperWorkspaceOpen,
  helperOpen,
  focus,
  sessionRequired,
  onNewStory,
  onShowLibrary,
  onOpenHelper,
  onOpenOutline,
  onToggleFocus,
  onFocusComposerChat,
  onSelectChat,
  onOpenHelperResult,
  onOpenSettingsTab,
  onOpenGuide,
}: {
  s: StoryState;
  helperWorkspaceOpen: boolean;
  helperOpen: boolean;
  focus: boolean;
  sessionRequired: boolean;
  onNewStory: () => void;
  onShowLibrary: () => void;
  onOpenHelper: () => void;
  onOpenOutline: () => void;
  onToggleFocus: () => void;
  onFocusComposerChat: (chatId: string) => void;
  onSelectChat: (chatId: string) => void;
  onOpenHelperResult: (target: HelperTaskResultTarget) => Promise<void>;
  onOpenSettingsTab: (tab: string) => void;
  onOpenGuide: () => void;
}): PaletteEntry[] {
  const library = s.library;
  const story = s.destination === 'story' && !!s.selected && !helperWorkspaceOpen;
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
      id: 'onboarding-guide',
      group: 'commands',
      label: '사용 안내 · RisuAI 빠른 시작',
      icon: BookOpen,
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
    ...(story && s.detail
      ? [
          {
            id: 'outline',
            group: 'commands' as const,
            label: '플롯 열기',
            icon: ListTree,
            run: onOpenOutline,
          },
        ]
      : []),
    ...(story
      ? [
          {
            id: 'focus',
            group: 'commands' as const,
            label: focus ? '집중 읽기 종료' : '집중 읽기',
            icon: focus ? Minimize : Maximize,
            run: onToggleFocus,
          },
        ]
      : []),
  ];
  const chats = s.chats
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
  const openResource = (target: HelperTaskResultTarget) => () =>
    void onOpenHelperResult(target).catch((error) => s.setError(error));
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
      detail: '프롬프트',
      icon: PromptIcon,
      run: openResource({
        kind: 'prompt-preset',
        id: preset.id,
        title: preset.title,
        revision: preset.revision,
      }),
    })),
  ];
  const settings = getSettingsCategories(sessionRequired).map<PaletteEntry>((category) => ({
    id: `settings:${category.key}`,
    group: 'settings',
    label: category.label,
    icon: category.icon,
    terms: [category.terms, ...(category.destinations ?? []).map((item) => item.label)].join(' '),
    run: () => onOpenSettingsTab(category.key),
  }));
  return [...commands, ...chats, ...resources, ...settings];
}

export function WorkspaceDialogs({
  s,
  panel,
  currentRequestDecision,
  onClearRequestDecision,
  onConfirmRequest,
  pendingNavigation,
  discardingNavigation,
  navigationDiscardError,
  onCancelPendingNavigation,
  onSetDiscardingNavigation,
  onSetNavigationDiscardError,
  onClearLibraryDirty,
  paletteOpen,
  paletteEntries,
  onClosePalette,
  onSearchFromKeyboard,
  searchingChats,
  keyboardSearch,
  searchOpener,
  onCloseSearch,
  onSelectChat,
  onSelectTarget,
  navigationOpener,
  navigationReturnFocus,
  helperWorkspaceOpen,
  onOpenWorkspaceSearch,
  onStartNewStory,
  onCreateHelperSession,
  navigationContent,
  onClosePanel,
  newKey,
  initialBot,
  initialFolder,
  initialPersona,
  initialModules,
  quickStartNew,
  newStoryView,
  onNewStoryModelSettings,
  moduleToUse,
  optionsDirty,
  optionsBusy,
  onCloseModuleToUse,
  onNewStoryWithModule,
  settingsSection,
  onOpenHelper,
  onAskChatSettingsHelper,
  onOpenGlobalSettings,
  modelPickerScope,
  onOpenConnectionsSettings,
  inspectedRun,
  onInspectRun,
  onAskTaskHelper,
  readingSettingsDialogContent,
  appSettingsReadingContent,
  settingsTab,
  storyUiThemeTarget,
  theme,
  setTheme,
  enterSend,
  setEnterSend,
  sidebarWidth,
  setSidebarWidth,
  onEditPromptFromSettings,
  onCloseSettings,
  onOpenGuide,
}: {
  s: StoryState;
  panel: string;
  currentRequestDecision: 'admission' | null;
  onClearRequestDecision: () => void;
  onConfirmRequest: () => void;
  pendingNavigation: null | (() => void);
  discardingNavigation: boolean;
  navigationDiscardError: string | null;
  onCancelPendingNavigation: () => void;
  onSetDiscardingNavigation: (value: boolean) => void;
  onSetNavigationDiscardError: (value: string | null) => void;
  onClearLibraryDirty: () => void;
  paletteOpen: boolean;
  paletteEntries: () => PaletteEntry[];
  onClosePalette: () => void;
  onSearchFromKeyboard: (query?: string) => void;
  searchingChats: boolean;
  keyboardSearch: { query: string } | null;
  searchOpener: RefObject<HTMLElement | null>;
  onCloseSearch: () => void;
  onSelectChat: (id: string) => void;
  onSelectTarget: (target: ReaderTarget) => void;
  navigationOpener: RefObject<HTMLButtonElement | null>;
  navigationReturnFocus: RefObject<HTMLButtonElement | null>;
  helperWorkspaceOpen: boolean;
  onOpenWorkspaceSearch: () => void;
  onStartNewStory: () => void;
  onCreateHelperSession: () => void;
  navigationContent: ReactNode;
  onClosePanel: () => void;
  newKey: number;
  initialBot?: Content;
  initialFolder?: ChatFolder;
  initialPersona?: Content;
  initialModules?: Content[];
  quickStartNew: boolean;
  newStoryView: RefObject<{ key: number; active: boolean }>;
  onNewStoryModelSettings: () => void;
  moduleToUse: Content | null;
  optionsDirty: boolean;
  optionsBusy: boolean;
  onCloseModuleToUse: () => void;
  onNewStoryWithModule: (module: Content) => void;
  settingsSection?: ChatSettingsSection;
  onOpenHelper: () => void;
  onAskChatSettingsHelper: (text: string) => void;
  onOpenGlobalSettings: (section?: string) => void;
  modelPickerScope: RefObject<string | null>;
  onOpenConnectionsSettings: () => void;
  inspectedRun: string;
  onInspectRun: (id: string) => void;
  onAskTaskHelper: (scope: HelperScope, kind: string, id: string) => void;
  readingSettingsDialogContent: ReactNode;
  appSettingsReadingContent: ReactNode;
  settingsTab?: string;
  storyUiThemeTarget?: { botId: string; title: string };
  theme: 'system' | 'dark' | 'light';
  setTheme: (value: 'system' | 'dark' | 'light') => void;
  enterSend: boolean;
  setEnterSend: (value: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (value: number) => void;
  onEditPromptFromSettings: (presetId?: string) => void;
  onCloseSettings: () => void;
  onOpenGuide: () => void;
}) {
  const pinned = s.detail?.profile?.pinned;
  return (
    <>
      <Dialog
        open={!!currentRequestDecision}
        title={'이전 요청 접수 확인'}
        variant="confirmation"
        onClose={onClearRequestDecision}
      >
        <p>{'이전 요청의 접수 여부를 확인하지 못했어요. 같은 요청으로 다시 확인해 주세요.'}</p>
        {s.requestActivity?.confirmationBlocked && (
          <p>
            {
              '이전 요청의 접수 여부를 확인할 수 없어요. 기록을 지우고 다시 보내면 작업과 비용이 중복될 수 있어요.'
            }
          </p>
        )}
        {s.error && <NoticeBanner tone="error">{s.error}</NoticeBanner>}
        <div className="form-actions">
          <button className="secondary" onClick={onClearRequestDecision}>
            {'닫기'}
          </button>
          {s.requestActivity?.confirmationBlocked && (
            <button
              className="secondary"
              onClick={() => {
                if (s.forgetPendingRequest(s.requestActivity!.id)) onClearRequestDecision();
              }}
            >
              {'이전 요청 기록 지우기'}
            </button>
          )}
          <button onClick={onConfirmRequest}>{'접수 확인'}</button>
        </div>
      </Dialog>
      <Dialog
        open={!!pendingNavigation}
        title={'편집 중인 자료'}
        variant="confirmation"
        onClose={() => {
          if (!discardingNavigation) onCancelPendingNavigation();
        }}
      >
        <p>{'이동하면 저장하지 않은 편집 내용이 사라져요.'}</p>
        <ResourceEditorLeaveWarning />
        {navigationDiscardError && (
          <p role="alert" className="error">
            {navigationDiscardError}
          </p>
        )}
        <DraftDiscardActions
          open={!!pendingNavigation}
          disabled={discardingNavigation}
          onContinue={onCancelPendingNavigation}
          onSave={async () => {
            const go = pendingNavigation;
            if (!go) return false;
            onSetDiscardingNavigation(true);
            try {
              if (!(await saveActiveEditor())) return false;
              onCancelPendingNavigation();
              onClearLibraryDirty();
              go();
              return true;
            } finally {
              onSetDiscardingNavigation(false);
            }
          }}
          onDiscard={async () => {
            onSetDiscardingNavigation(true);
            onSetNavigationDiscardError(null);
            try {
              await discardActiveEditor();
              const go = pendingNavigation;
              onCancelPendingNavigation();
              onClearLibraryDirty();
              go?.();
            } catch (error) {
              onSetNavigationDiscardError(toUiMessage(error));
            } finally {
              onSetDiscardingNavigation(false);
            }
          }}
          discardLabel={'초안 버리고 이동'}
        />
      </Dialog>
      <CommandPalette
        open={paletteOpen}
        entries={paletteOpen ? paletteEntries() : []}
        onClose={onClosePalette}
        onSearch={onSearchFromKeyboard}
      />
      <Dialog
        open={searchingChats}
        title={'전체 채팅 검색'}
        onClose={onCloseSearch}
        onAfterClose={() => {
          const opener = searchOpener.current;
          searchOpener.current = null;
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
        {searchingChats && (
          <ManuscriptSearchPanel
            data-global-search
            label={'전체 채팅 검색'}
            chatId={s.selected || undefined}
            initialScope={s.selected ? 'chat' : 'workspace'}
            initialQuery={keyboardSearch?.query}
            autoFocus={!!keyboardSearch}
            chats={s.chats}
            library={s.library}
            onChat={(id) => {
              onCloseSearch();
              onSelectChat(id);
            }}
            onNavigate={(target) => {
              onCloseSearch();
              onSelectTarget(target);
            }}
            onReplaced={() => {
              if (s.selected) void s.refresh(s.selected);
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={panel === 'navigation'}
        title={'탐색'}
        onClose={() => {
          navigationReturnFocus.current = navigationOpener.current;
          onClosePanel();
        }}
        onAfterClose={() => {
          const target = navigationReturnFocus.current;
          navigationReturnFocus.current = null;
          if (panel === '' && target === navigationOpener.current && target?.isConnected)
            target.focus();
        }}
        className="navigation-dialog"
        headerLeading={
          panel === 'navigation' ? (
            <NavigationQuickActions
              onSearch={onOpenWorkspaceSearch}
              onNewChat={onStartNewStory}
              helperWorkspace={helperWorkspaceOpen}
              onNewHelper={onCreateHelperSession}
            />
          ) : undefined
        }
      >
        {panel === 'navigation' && navigationContent}
      </Dialog>
      <Dialog
        open={panel === 'new'}
        title={'새 채팅'}
        onClose={onClosePanel}
        className="new-story-dialog"
      >
        {s.library && (
          <NewStory
            key={newKey}
            library={s.library}
            initialBot={initialBot}
            initialFolder={initialFolder}
            initialPersona={initialPersona}
            initialModules={initialModules}
            quickStart={quickStartNew && panel === 'new'}
            onModelSettings={onNewStoryModelSettings}
            onCreated={async (chat) => {
              await s.loadChats();
              if (newStoryView.current.key === newKey && newStoryView.current.active)
                onSelectChat(chat.id);
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={!!moduleToUse}
        title={'모듈 사용'}
        onClose={() => !s.quickBusy && onCloseModuleToUse()}
      >
        {moduleToUse && (
          <>
            <ContentAvatar content={moduleToUse} />
            <p>{`${moduleToUse.title}: 사용할 채팅을 선택해요.`}</p>
            {s.detail && (
              <button
                type="button"
                disabled={s.quickBusy || s.profileDirty || optionsDirty || optionsBusy}
                onClick={() => {
                  const chatId = s.detail!.chat.id;
                  void s.quickChange('module', refValue(moduleToUse)).then((saved) => {
                    if (saved) {
                      onCloseModuleToUse();
                      onSelectChat(chatId);
                    }
                  });
                }}
              >
                {`현재 채팅에 추가: ${s.detail.chat.title}`}
              </button>
            )}
            <button
              type="button"
              className="secondary"
              disabled={s.quickBusy}
              onClick={() => {
                const module = moduleToUse;
                onCloseModuleToUse();
                onNewStoryWithModule(module);
              }}
            >
              {'이 모듈로 새 채팅'}
            </button>
            <DismissibleError error={s.error} onDismiss={() => s.setError(null)} />
          </>
        )}
      </Dialog>
      {panel === 'story' && (
        <ChatSettingsPanel
          key={s.selected}
          state={s}
          onClose={onClosePanel}
          onOpenHelper={onOpenHelper}
          onAskHelper={onAskChatSettingsHelper}
          initialSection={settingsSection}
          onGlobalSettings={onOpenGlobalSettings}
        />
      )}
      {panel === 'model' && s.library && s.detail?.profile && (
        <ChatModelPicker
          key={s.viewKey}
          open
          scopeKey={s.viewKey}
          library={s.library}
          selectedModelId={pinned?.mainModel?.id}
          defaultModelId={s.promptWorkspace?.modelRoutes.main?.id}
          disabled={s.profileDirty || optionsDirty || optionsBusy || s.hasPendingRequest}
          pending={s.quickBusy}
          error={s.error}
          onSelect={(modelId) => {
            const scope = s.viewKey;
            void s.quickChange('model', modelId ?? '').then((saved) => {
              if (saved && modelPickerScope.current === scope) onClosePanel();
            });
          }}
          onClose={onClosePanel}
          onManage={onOpenConnectionsSettings}
        />
      )}
      <Dialog
        scopeKey={s.selected}
        open={panel === 'tasks'}
        title={'작업 현황'}
        onClose={onClosePanel}
        wide
      >
        {panel === 'tasks' && (
          <TasksPanel
            state={s}
            inspectedRun={inspectedRun}
            onInspect={onInspectRun}
            onClose={onClosePanel}
            onAskHelper={(kind, id) =>
              onAskTaskHelper({ kind: 'chat', chatId: s.selected }, kind, id)
            }
          />
        )}
      </Dialog>
      <Dialog
        open={panel === 'reading'}
        title={'읽기 설정'}
        onClose={onClosePanel}
        className="reading-settings-dialog"
      >
        {readingSettingsDialogContent}
      </Dialog>
      {panel === 'settings' && (
        <AppSettingsPanel
          onEditPrompt={onEditPromptFromSettings}
          onOpenGuide={onOpenGuide}
          onClose={onCloseSettings}
          initialTab={settingsTab}
          storyUiThemeTarget={storyUiThemeTarget}
          state={s}
          theme={theme}
          setTheme={setTheme}
          enterSend={enterSend}
          setEnterSend={setEnterSend}
          sidebarWidth={sidebarWidth}
          setSidebarWidth={setSidebarWidth}
          readingSettings={appSettingsReadingContent}
        />
      )}
    </>
  );
}
