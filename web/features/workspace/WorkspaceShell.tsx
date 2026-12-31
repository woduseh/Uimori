import { narrativeEndpoints } from '#contracts';
import type { GalleryLocation } from '../illustration/IllustrationGallery.js';
import type { DirectingSection } from '../story/DirectingPanel.js';
import { useQuery } from '@tanstack/react-query';
import {
  type ComponentProps,
  type CSSProperties,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import {
  applyComposerPrefillText,
  type ComposerDraft,
  useComposerDraftText,
} from '../story/composer-draft.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RegionErrorBoundary } from '../../ui/DeferredPanel.js';
import type { RequestPreviewDialog as RequestPreviewDialogPanel } from '../story/RequestPreviewDialog.js';
import {
  SidePanelResizer,
  syncShellPanelWidth,
  syncShellSidebarWidth,
} from '../../ui/SidePanelResizer.js';
import { MIN_CENTER_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH } from '../../ui/side-panel.js';
import { CloseIcon, HelperIcon } from '../../ui/ui-icons.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import {
  BotChatImportDialog,
  ChatContextDialog,
  ChatPromptOptions,
  DirectingPanel,
  HelperPanel,
  IllustrationGallery,
  LibraryPanel,
  ManuscriptExportDialog,
  OnboardingGuideDialog,
  PromptLibrary,
  RequestPreviewDialog,
  SceneDeleteDialog,
  destinationFallback,
} from './deferred-panels.js';
import { usePresentation, useShellLayout } from './PresentationContext.js';
import { useFocusReading } from './SceneNavContext.js';
import { AppUpdateBanner } from './AppUpdateBanner.js';
import { PreferenceSyncNotice } from './PreferenceSyncNotice.js';
import { StoryComposerDock } from './StoryComposerDock.js';
import { StoryReaderStage } from './StoryReaderStage.js';
import { RisuOnboardingModal } from '../reader/RisuOnboarding.js';
import { useStoryBoardContext } from './StoryBoardContext.js';
import { useStoryContext } from './StoryContext.js';
import { StoryWorkspaceHeader } from './StoryWorkspaceHeader.js';
import { WorkspaceDialogs } from './WorkspaceDialogs.js';
import { useWorkspaceActions, useWorkspaceNavState } from './WorkspaceNavContext.js';
import { MobileNavigationButton, WorkspaceNavigation } from './WorkspaceNavigation.js';
import { useWorkspaceChromeInsets } from './chrome-insets.js';

function DraftRequestPreviewDialog({
  draft,
  refreshKey,
  ...props
}: Omit<ComponentProps<typeof RequestPreviewDialogPanel>, 'request'> & { draft: ComposerDraft }) {
  const frameQuery = useQuery({
    queryKey: queryKeys.narrativeFrame(props.chatId),
    queryFn: ({ signal }) =>
      callEndpoint(narrativeEndpoints.readTurnFrame, { chatId: props.chatId }, signal),
    enabled: Boolean(props.open && props.chatId),
  });
  const frameRevision = frameQuery.data?.revision ?? 0;
  return (
    <RequestPreviewDialog
      {...props}
      refreshKey={`${refreshKey}:${frameRevision}`}
      request={useComposerDraftText(draft)}
    />
  );
}

function DirectingPanelHost(
  props: Omit<
    ComponentProps<typeof DirectingPanel>,
    'board' | 'botAssetsEnabled' | 'dockedPinSlot' | 'onDockedPinSlotChange'
  >
) {
  const { storyBoard, effectiveBotAssets, dockedPinSlot, setDockedPinSlot } =
    useStoryBoardContext();
  return (
    <DirectingPanel
      {...props}
      board={storyBoard}
      botAssetsEnabled={effectiveBotAssets}
      dockedPinSlot={dockedPinSlot}
      onDockedPinSlotChange={setDockedPinSlot}
    />
  );
}

export function WorkspaceShell() {
  const [galleryLocation, setGalleryLocation] = useState<GalleryLocation | null>(null);
  const { compact, readingLanguage } = usePresentation();
  const { setPanelWidth, desktopSidebarWidth, setSidebarWidth, viewportWidth } = useShellLayout();
  const { focus, setFocus } = useFocusReading();
  const {
    story,
    optionsDirty,
    setOptionsDirty,
    optionsBusy,
    setOptionsBusy,
    creativePresets,
    chatsByBot,
    mainAvailable,
    sceneDeletion,
    closeSceneDeletion,
  } = useStoryContext();
  const {
    state,
    directingVisible,
    optionsVisible,
    helperOpen,
    helperExpanded,
    helperWorkspaceOpen,
    workspacePanelOpen,
    panelMinimum,
    shownPanelWidth,
    panelMaximum,
    panelModal,
    sidebarHidden,
    currentChatTool,
    notificationBlocked,
    renderSidePanelTabs,
  } = useWorkspaceNavState();
  const actions = useWorkspaceActions();

  const { modal, library, mountedChatTools, guide, importBot, pendingNotification } = state;
  const reading =
    focus && !helperWorkspaceOpen && story.destination === 'story' && !!story.selected;
  const sidebarMaximum = Math.min(
    SIDEBAR_MAX_WIDTH,
    viewportWidth - MIN_CENTER_WIDTH - (workspacePanelOpen && !panelModal ? shownPanelWidth : 0)
  );
  const [optionsMounted, setOptionsMounted] = useState(false);
  if (optionsVisible && !optionsMounted) setOptionsMounted(true);
  const [directingMounted, setDirectingMounted] = useState(false);
  if (directingVisible && !directingMounted) setDirectingMounted(true);
  const shellRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const shellTargetKey = `${workspacePanelOpen ? 1 : 0}:${panelModal ? 1 : 0}:${helperOpen ? 1 : 0}:${directingVisible ? 1 : 0}:${optionsVisible ? 1 : 0}:${story.destination}:${story.selected}`;
  useLayoutEffect(() => {
    if (!shellTargetKey) return;
    syncShellPanelWidth(shellRef.current, shownPanelWidth);
    syncShellSidebarWidth(shellRef.current, desktopSidebarWidth);
  }, [shownPanelWidth, desktopSidebarWidth, shellTargetKey]);
  useWorkspaceChromeInsets(
    workspaceRef,
    story.destination === 'story' && !helperWorkspaceOpen,
    `${sidebarHidden ? 1 : 0}:${workspacePanelOpen ? 1 : 0}:${panelModal ? 1 : 0}:${focus ? 1 : 0}`
  );
  const navigationControls = useMemo(() => <MobileNavigationButton />, []);
  const destinationHelperControl = story.destination !== 'story' && !helperOpen && (
    <IconButton
      className="destination-helper"
      label={'도우미 열기'}
      icon={HelperIcon}
      aria-expanded={helperOpen}
      aria-controls="helper-panel"
      onPointerEnter={() => HelperPanel.preload()}
      onFocus={() => HelperPanel.preload()}
      onClick={() => (helperOpen ? actions.closeHelper() : actions.showSidePanel('helper'))}
    />
  );

  const promptToEdit = library.openIntent?.kind === 'prompt' ? library.openIntent.id : null;
  const contentToOpen = library.openIntent?.kind === 'content' ? library.openIntent.id : null;
  const openNewWork = library.openIntent?.kind === 'new-work';
  const openRisuImport = library.openIntent?.kind === 'import-risu';
  const readComposerDraft = useStableHandler(() => story.composerDraft.read());
  const onApplyComposerPrefill = useStableHandler((mode: 'insert' | 'replace', text: string) => {
    const next = applyComposerPrefillText(story.composerDraft.read(), mode, text);
    story.editDraft(next);
    setFocus(false);
    requestAnimationFrame(() => {
      const node = story.input.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      node.setSelectionRange(next.length, next.length);
    });
  });
  const onOpenDirectingPanel = useStableHandler((panel: DirectingSection, pinSlot?: string) =>
    actions.showSidePanel('directing', panel, pinSlot)
  );

  return (
    <>
      <div
        ref={shellRef}
        className={`app-shell ${reading ? 'focus-reading' : ''} ${sidebarHidden ? 'sidebar-collapsed' : ''} ${directingVisible ? 'directing-open' : ''} ${optionsVisible ? 'options-open' : ''} ${helperOpen ? 'helper-open' : ''} ${helperWorkspaceOpen ? 'helper-expanded' : ''} ${workspacePanelOpen ? (panelModal ? 'panel-overlay' : 'panel-docked') : ''}`}
        style={
          {
            '--panel-w': `${shownPanelWidth}px`,
            '--sidebar-w': `${desktopSidebarWidth}px`,
          } as CSSProperties
        }
      >
        {importBot && (
          <BotChatImportDialog
            bot={importBot}
            onClose={() => actions.dispatch({ type: 'SET_IMPORT_BOT', bot: null })}
            onImported={story.loadChats}
            onOpenBackups={() => {
              actions.dispatch({ type: 'SET_IMPORT_BOT', bot: null });
              actions.openSettingsTab('data');
            }}
          />
        )}
        <aside id="workspace-sidebar" className="sidebar" aria-label={'탐색'}>
          {!compact && modal.kind !== 'navigation' && (
            <WorkspaceNavigation quickActions collapsed={sidebarHidden} />
          )}
        </aside>
        {!compact && !reading && !sidebarHidden && sidebarMaximum > SIDEBAR_MIN_WIDTH && (
          <SidePanelResizer
            side="left"
            width={desktopSidebarWidth}
            minimum={SIDEBAR_MIN_WIDTH}
            maximum={sidebarMaximum}
            controls="workspace-sidebar"
            onResize={(width) => {
              if (workspacePanelOpen && !panelModal)
                actions.dispatch({ type: 'SET_SIDEBAR_OVERRIDE', panelExpanded: true });
              setSidebarWidth(width);
            }}
          />
        )}
        <main ref={workspaceRef} className="story-workspace" hidden={helperWorkspaceOpen}>
          {story.destination === 'story' && <StoryWorkspaceHeader />}
          {!helperWorkspaceOpen && <AppUpdateBanner />}
          {modal.kind !== 'settings' && modal.kind !== 'reading' && <PreferenceSyncNotice />}
          {pendingNotification && (
            <NoticeBanner
              label={'알림의 장면 이동'}
              actions={
                <>
                  <button
                    type="button"
                    disabled={notificationBlocked}
                    onClick={() => {
                      actions.selectChat(pendingNotification.chatId, pendingNotification.target);
                      actions.dispatch({ type: 'SET_PENDING_NOTIFICATION', intent: null });
                    }}
                  >
                    {'알림으로 이동'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      actions.dispatch({ type: 'SET_PENDING_NOTIFICATION', intent: null })
                    }
                  >
                    {'알림 이동 닫기'}
                  </button>
                </>
              }
            >
              {'편집을 마친 뒤 알림의 장면으로 이동할 수 있어요.'}
            </NoticeBanner>
          )}
          {story.destination === 'library' ? (
            <div className="destination-scroll">
              {library.tab === 'illustrations' ? (
                <IllustrationGallery
                  initialChatId={library.illustrationChatFilter}
                  onClearInitialChat={() =>
                    actions.dispatch({ type: 'CLEAR_ILLUSTRATION_CHAT_FILTER' })
                  }
                  onNavigateLibraryTab={(tab) => actions.showLibrary(tab)}
                  returnLocation={galleryLocation}
                  onLocationChange={setGalleryLocation}
                  onOpenScene={(chatId, target) => actions.selectChat(chatId, target)}
                  headerLeading={navigationControls}
                  headerTrailing={destinationHelperControl}
                />
              ) : library.tab === 'prompts' ? (
                story.library ? (
                  <PromptLibrary
                    listRequest={library.listRequest}
                    onNavigateLibraryTab={(tab) => actions.showLibrary(tab)}
                    initialPresetId={promptToEdit}
                    onInitialPresetHandled={() =>
                      actions.dispatch({ type: 'CONSUME_LIBRARY_INTENT', kind: 'prompt' })
                    }
                    onEditorOpened={() => actions.dispatch({ type: 'CLEAR_HELPER_RESOURCE' })}
                    onAskHelper={(preset) =>
                      actions.dispatch({
                        type: 'ASK_HELPER_RESOURCE',
                        resource: {
                          kind: 'prompt-preset',
                          id: preset.id,
                          revision: preset.revision,
                          title: preset.title,
                        },
                      })
                    }
                    onOpenCurrentPrompts={() => actions.openSettingsTab('prompts')}
                    onOpenBackups={() => actions.openSettingsTab('data')}
                    headerLeading={navigationControls}
                    headerTrailing={destinationHelperControl}
                    library={story.library}
                    reload={story.loadLibrary}
                    onError={story.setError}
                    onDirtyChange={(dirty) =>
                      actions.dispatch({ type: 'SET_LIBRARY_DIRTY', dirty })
                    }
                    onEditingChange={(open) =>
                      actions.dispatch({ type: 'SET_LIBRARY_EDITOR_OPEN', open })
                    }
                  />
                ) : (
                  destinationFallback(
                    '프롬프트',
                    navigationControls,
                    <LoadingState
                      presentation="region"
                      loading={!story.libraryError}
                      error={story.libraryError}
                      label={'프롬프트를 불러오는 중이에요…'}
                      errorLabel={'프롬프트 목록을 불러오지 못했어요.'}
                      onRetry={() => void story.retryLibrary().catch(() => {})}
                    />
                  )
                )
              ) : (
                <LibraryPanel
                  headerLeading={navigationControls}
                  headerTrailing={destinationHelperControl}
                  library={story.library}
                  reload={story.retryLibrary}
                  libraryError={story.libraryError}
                  onError={story.setError}
                  onStartStory={actions.newStory}
                  onConfigureStartStory={actions.configureNewStory}
                  onBotTheme={actions.openBotThemeSettings}
                  onImportChat={actions.importChat}
                  onUseContent={actions.useContent}
                  chatsByBot={story.chatsLoaded ? chatsByBot : undefined}
                  returnToChat={
                    library.returnToChat
                      ? (() => {
                          const target = story.chats.find(
                            (chat) => chat.id === library.returnToChat?.chatId
                          );
                          return target
                            ? {
                                chatId: target.id,
                                chatTitle: target.title,
                                contentId: library.returnToChat.contentId,
                              }
                            : null;
                        })()
                      : null
                  }
                  onClearReturnToChat={() =>
                    actions.dispatch({ type: 'CLEAR_LIBRARY_RETURN_CHAT' })
                  }
                  onContinueChat={actions.selectChat}
                  initialTab={library.tab}
                  listRequest={library.listRequest}
                  initialContentId={contentToOpen}
                  onInitialContentHandled={(id) =>
                    actions.dispatch({ type: 'CONSUME_LIBRARY_INTENT', kind: 'content', id })
                  }
                  initialCreateWork={openNewWork}
                  onInitialCreateWorkHandled={() =>
                    actions.dispatch({ type: 'CONSUME_LIBRARY_INTENT', kind: 'new-work' })
                  }
                  initialImportRisu={openRisuImport}
                  onInitialImportRisuHandled={() =>
                    actions.dispatch({ type: 'CONSUME_LIBRARY_INTENT', kind: 'import-risu' })
                  }
                  onTabChange={(tab) => actions.dispatch({ type: 'SET_LIBRARY_TAB', tab })}
                  onDirtyChange={(dirty) => actions.dispatch({ type: 'SET_LIBRARY_DIRTY', dirty })}
                  onEditingChange={(open) =>
                    actions.dispatch({ type: 'SET_LIBRARY_EDITOR_OPEN', open })
                  }
                  mainAvailable={mainAvailable}
                  chatCount={story.chats.length}
                  onOpenConnections={() => actions.openSettingsTab('connections', 'providers')}
                  onOpenModels={actions.openModelSettings}
                  onInstallStarterWork={() => actions.installStarterWork()}
                  onOpenPromptLibrary={() => actions.showLibrary('prompts')}
                  onOpenIllustrationGallery={() => actions.showLibrary('illustrations')}
                  onNewStory={() => actions.newStory()}
                  onOpenGuide={actions.openOnboardingGuide}
                  onOpenBackups={() => actions.openSettingsTab('data')}
                />
              )}
              <DismissibleError
                error={!story.library && story.errorFromLibrary ? null : story.error}
                onDismiss={() => story.setError(null)}
              />
            </div>
          ) : (
            <>
              {story.readingSync.other && (
                <NoticeBanner
                  compact
                  label={'읽기 위치 동기화'}
                  actions={
                    <>
                      <button
                        type="button"
                        aria-label={story.readingSync.resumeLabel}
                        onClick={story.readingSync.resumeOther}
                      >
                        {'이어 읽기'}
                      </button>
                      <IconButton
                        label={'읽기 위치 안내 닫기'}
                        icon={CloseIcon}
                        className="secondary"
                        onClick={story.readingSync.dismiss}
                      />
                    </>
                  }
                >
                  {story.readingSync.resumeOrigin === 'other-device'
                    ? '다른 기기에 저장된 읽기 위치가 있어요.'
                    : '저장된 읽기 위치가 있어요.'}
                </NoticeBanner>
              )}
              <RegionErrorBoundary label={'이야기 본문'} resetKey={story.viewKey}>
                <StoryReaderStage />
              </RegionErrorBoundary>
              {story.selected && (
                <RegionErrorBoundary
                  label={'입력창'}
                  presentation="inline"
                  resetKey={story.viewKey}
                >
                  <StoryComposerDock />
                </RegionErrorBoundary>
              )}
            </>
          )}
        </main>
        {story.detail && story.destination === 'story' && (
          <>
            {currentChatTool === 'preview' && (
              <DraftRequestPreviewDialog
                key={`request-preview:${story.selected}`}
                open
                chatId={story.detail.chat.id}
                botId={story.detail.chat.botId}
                navigation={story.detail.reader.navigation}
                draft={story.composerDraft}
                requestImages={story.requestImagePreviews}
                loreContextReset={story.loreContextReset}
                refreshKey={`${story.detail.chat.headRevision}:${story.detail.chat.settingsRevision}:${story.detail.profile?.revision}:${story.promptWorkspace?.revision}:${story.pinnedPromptRevision}:${story.nativeInteractionRevision}`}
                unavailable={
                  !!story.active ||
                  story.hasPendingRequest ||
                  optionsBusy ||
                  optionsDirty ||
                  story.profileDirty ||
                  story.quickBusy
                }
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus()
                  );
                }}
              />
            )}
            {mountedChatTools.context && (
              <ChatContextDialog
                key={`context-tools:${story.selected}`}
                mode={currentChatTool === 'lore' ? 'lore' : null}
                chatId={story.detail.chat.id}
                headRevision={story.detail.chat.headRevision}
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus()
                  );
                }}
              />
            )}
            {currentChatTool === 'onboarding' && story.detail.reader.risuOnboarding && (
              <RisuOnboardingModal
                key={`risu-onboarding:${story.selected}`}
                open
                chatId={story.detail.chat.id}
                onboarding={story.detail.reader.risuOnboarding}
                disabled={!!story.active || story.hasPendingRequest}
                onClose={actions.closeChatTool}
                onRefresh={() => story.refresh(story.detail!.chat.id).then(() => undefined)}
              />
            )}
            {mountedChatTools.export && (
              <ManuscriptExportDialog
                key={`manuscript-export:${story.selected}`}
                open={currentChatTool === 'export'}
                chatId={story.detail.chat.id}
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLElement>('.chat-menu summary')?.focus()
                  );
                }}
              />
            )}
          </>
        )}
        {optionsMounted && (
          <ChatPromptOptions
            modal={panelModal}
            chatId={story.selected || undefined}
            open={optionsVisible}
            tabs={renderSidePanelTabs('창작 옵션 닫기')}
            workspace={story.promptWorkspace}
            combinations={creativePresets}
            isNativeWork={story.detail?.reader.isNativeWork}
            promptRevision={`${story.detail?.profile?.revision ?? 0}:${story.pinnedPromptRevision ?? 0}`}
            disabled={
              optionsBusy ||
              story.profileDirty ||
              story.quickBusy ||
              story.submitting.includes(story.viewKey) ||
              story.hasPendingRequest
            }
            onClose={() => {
              actions.closeSidePanel('options');
              requestAnimationFrame(() => {
                const target = actions.optionsButton.current;
                if (target?.checkVisibility()) target.focus();
                else
                  document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus();
              });
            }}
            onDirtyChange={setOptionsDirty}
            onBusyChange={setOptionsBusy}
          />
        )}
        {directingMounted && story.detail && (
          <DirectingPanelHost
            key={`directing:${story.selected}`}
            open={directingVisible}
            modal={panelModal}
            tabs={renderSidePanelTabs('디렉팅 보드 닫기')}
            chatId={story.detail.chat.id}
            botId={story.detail.chat.botId}
            headRevision={story.detail.chat.headRevision}
            headSourceHash={story.detail.reader.headSourceHash}
            navigation={story.detail.reader.navigation}
            storyUiStyle={story.detail.chat.settings.storyUiStyle}
            storyUiEnabled={Boolean(story.detail.chat.settings.storyUi)}
            translated={readingLanguage === 'translation'}
            authorNote={story.detail.profile?.authorNote ?? ''}
            profileRevision={story.detail.profile?.revision}
            settingsRevision={story.detail.chat.settingsRevision}
            refreshKey={`${story.detail.chat.headRevision ?? ''}:${story.detail.chat.settingsRevision}:${story.detail.profile?.revision ?? ''}`}
            workSession={story.detail.profile?.workSession}
            runActive={Boolean(story.active) || story.hasPendingRequest}
            requestedSection={
              state.sidePanel.kind === 'directing' &&
              (state.sidePanel.section || state.sidePanel.pinSlot)
                ? {
                    section: state.sidePanel.section ?? 'pinned',
                    ...(state.sidePanel.pinSlot ? { pinSlot: state.sidePanel.pinSlot } : {}),
                    seq: state.sidePanel.requestSeq ?? 0,
                  }
                : null
            }
            notesReturnTarget={
              state.sidePanel.kind === 'directing' ? state.sidePanel.notesReturnTarget : undefined
            }
            onReturnToSettings={
              state.sidePanel.kind === 'directing' &&
              state.sidePanel.notesFromSettings === story.selected
                ? () =>
                    state.sidePanel.kind === 'directing' &&
                    state.sidePanel.notesReturnTarget === 'authorNote'
                      ? actions.openChatSettings('prompts', 'note')
                      : actions.openChatSettings('story', 'userNotes')
                : undefined
            }
            onClose={() => actions.closeSidePanel('directing')}
            onRefreshChat={() => story.refresh(story.selected)}
            beginStoryUiAdmission={story.beginStoryUiAdmission}
            readComposerDraft={readComposerDraft}
            onApplyComposerPrefill={onApplyComposerPrefill}
            onOpenDirectingPanel={onOpenDirectingPanel}
            onOpenSceneTarget={actions.openSceneTarget}
          />
        )}
        {helperWorkspaceOpen && <AppUpdateBanner floating />}
        {state.helper.mounted && (
          <HelperPanel
            open={helperOpen}
            tabs={helperExpanded ? undefined : renderSidePanelTabs('도우미 닫기')}
          />
        )}
        {workspacePanelOpen && !panelModal && (
          <SidePanelResizer
            width={shownPanelWidth}
            minimum={panelMinimum}
            maximum={panelMaximum}
            controls={
              helperOpen
                ? 'helper-panel'
                : directingVisible
                  ? 'directing-panel'
                  : 'chat-prompt-options'
            }
            onResize={setPanelWidth}
          />
        )}
        <WorkspaceDialogs />
        {guide.mounted && (
          <OnboardingGuideDialog
            open={guide.open}
            onClose={() => actions.dispatch({ type: 'CLOSE_GUIDE' })}
            onOpenConnections={actions.openConnectionsSettings}
            onOpenModels={actions.openModelSettings}
            onCreateNativeWork={actions.openNewNativeWork}
            onInstallStarterWork={() => actions.installStarterWork()}
            onShowLibrary={() => actions.showLibrary()}
            onOpenPromptLibrary={() => actions.showLibrary('prompts')}
          />
        )}
      </div>
      {sceneDeletion && (
        <SceneDeleteDialog
          key={`${sceneDeletion.chatId}:${sceneDeletion.sourceId}`}
          chatId={sceneDeletion.chatId}
          sourceId={sceneDeletion.sourceId}
          visible={
            sceneDeletion.chatId === story.selected &&
            story.destination === 'story' &&
            !helperWorkspaceOpen
          }
          onClose={() => closeSceneDeletion(sceneDeletion)}
          onError={(error) => {
            if (sceneDeletion.chatId === story.selected && story.destination === 'story')
              story.setError(error);
          }}
          onDeleted={sceneDeletion.onDeleted}
        />
      )}
    </>
  );
}
