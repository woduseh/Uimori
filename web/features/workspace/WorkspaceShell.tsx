import { narrativeEndpoints } from '#contracts';
import type { StoryUiHostPanel } from '#story-ui/scan';
import { useQuery } from '@tanstack/react-query';
import { type ComponentProps, type CSSProperties, useMemo, useRef, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { queryKeys } from '../../lib/query-client.js';
import { CodexContentWarningDialog } from '../providers/CodexContentWarningDialog.js';
import {
  applyComposerPrefillText,
  type ComposerDraft,
  useComposerDraftText,
} from '../story/composer-draft.js';
import { DismissibleError } from '../../ui/DismissibleError.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { RegionErrorBoundary } from '../../ui/deferredPanel.js';
import type { RequestPreviewDialog as RequestPreviewDialogPanel } from '../story/RequestPreviewDialog.js';
import { SidePanelResizer } from '../../ui/SidePanelResizer.js';
import { MIN_CENTER_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH } from '../../ui/side-panel.js';
import { CloseIcon, HelperIcon } from '../../ui/ui-icons.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import {
  BotChatImportDialog,
  ChatContextDialog,
  ChatPromptOptions,
  DirectingPanel,
  EpisodeHandoverDialog,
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
import { StoryComposerDock } from './StoryComposerDock.js';
import { StoryReaderStage } from './StoryReaderStage.js';
import { useStoryContext, useStoryScroll } from './StoryContext.js';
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
    'board' | 'dockedPinSlot' | 'onDockedPinSlotChange'
  >
) {
  const { storyBoard, dockedPinSlot, setDockedPinSlot } = useStoryScroll();
  return (
    <DirectingPanel
      {...props}
      board={storyBoard}
      dockedPinSlot={dockedPinSlot}
      onDockedPinSlotChange={setDockedPinSlot}
    />
  );
}

export function WorkspaceShell() {
  const { compact, readingLanguage } = usePresentation();
  const { setPanelWidth, desktopSidebarWidth, setSidebarWidth, viewportWidth } = useShellLayout();
  const { focus, setFocus } = useFocusReading();
  const {
    s,
    optionsDirty,
    setOptionsDirty,
    optionsBusy,
    setOptionsBusy,
    recentChatByContent,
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
  const reading = focus && !helperWorkspaceOpen && s.destination === 'story' && !!s.selected;
  const sidebarMaximum = Math.min(
    SIDEBAR_MAX_WIDTH,
    viewportWidth - MIN_CENTER_WIDTH - (workspacePanelOpen && !panelModal ? shownPanelWidth : 0)
  );
  const [optionsMounted, setOptionsMounted] = useState(false);
  if (optionsVisible && !optionsMounted) setOptionsMounted(true);
  const [directingMounted, setDirectingMounted] = useState(false);
  if (directingVisible && !directingMounted) setDirectingMounted(true);
  const workspaceRef = useRef<HTMLElement>(null);
  useWorkspaceChromeInsets(
    workspaceRef,
    s.destination === 'story' && !helperWorkspaceOpen,
    `${sidebarHidden ? 1 : 0}:${workspacePanelOpen ? 1 : 0}:${panelModal ? 1 : 0}:${focus ? 1 : 0}`
  );
  const navigationControls = useMemo(() => <MobileNavigationButton />, []);
  const destinationHelperControl = s.destination !== 'story' && !helperOpen && (
    <IconButton
      className="destination-helper"
      label={'도우미 열기'}
      icon={HelperIcon}
      aria-expanded={helperOpen}
      aria-controls="helper-panel"
      onClick={() => (helperOpen ? actions.closeHelper() : actions.showSidePanel('helper'))}
    />
  );

  const promptToEdit = library.openIntent?.kind === 'prompt' ? library.openIntent.id : null;
  const contentToOpen = library.openIntent?.kind === 'content' ? library.openIntent.id : null;
  const readComposerDraft = useStableHandler(() => s.composerDraft.read());
  const onApplyComposerPrefill = useStableHandler((mode: 'insert' | 'replace', text: string) => {
    const next = applyComposerPrefillText(s.composerDraft.read(), mode, text);
    s.editDraft(next);
    setFocus(false);
    requestAnimationFrame(() => {
      const node = s.input.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      node.setSelectionRange(next.length, next.length);
    });
  });
  const onOpenDirectingPanel = useStableHandler((panel: StoryUiHostPanel, pinSlot?: string) =>
    actions.showSidePanel('directing', panel, pinSlot)
  );

  return (
    <>
      <div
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
            onImported={s.loadChats}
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
          {s.destination === 'story' && <StoryWorkspaceHeader />}
          {!helperWorkspaceOpen && <AppUpdateBanner />}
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
          {s.destination === 'library' ? (
            <div className="destination-scroll">
              {library.tab === 'illustrations' ? (
                <IllustrationGallery
                  initialChatId={library.illustrationChatFilter}
                  onClearInitialChat={() =>
                    actions.dispatch({ type: 'CLEAR_ILLUSTRATION_CHAT_FILTER' })
                  }
                  onNavigateLibraryTab={(tab) => actions.showLibrary(tab)}
                  onOpenScene={(chatId, target) => actions.selectChat(chatId, target)}
                  headerLeading={navigationControls}
                  headerTrailing={destinationHelperControl}
                />
              ) : library.tab === 'prompts' ? (
                s.library ? (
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
                    headerLeading={navigationControls}
                    headerTrailing={destinationHelperControl}
                    library={s.library}
                    reload={s.loadLibrary}
                    onError={s.setError}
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
                      loading={!s.libraryError}
                      error={s.libraryError}
                      label={'프롬프트를 불러오는 중이에요…'}
                      errorLabel={'프롬프트 목록을 불러오지 못했어요.'}
                      onRetry={() => void s.retryLibrary().catch(() => {})}
                    />
                  )
                )
              ) : (
                <LibraryPanel
                  headerLeading={navigationControls}
                  headerTrailing={destinationHelperControl}
                  library={s.library}
                  reload={s.retryLibrary}
                  libraryError={s.libraryError}
                  onError={s.setError}
                  onStartStory={actions.newStory}
                  onConfigureStartStory={actions.configureNewStory}
                  onBotTheme={actions.openBotThemeSettings}
                  onUseContent={actions.useContent}
                  recentChatByContent={recentChatByContent}
                  onContinueChat={actions.selectChat}
                  initialTab={library.tab}
                  listRequest={library.listRequest}
                  initialContentId={contentToOpen}
                  onInitialContentHandled={(id) =>
                    actions.dispatch({ type: 'CONSUME_LIBRARY_INTENT', kind: 'content', id })
                  }
                  onTabChange={(tab) => actions.dispatch({ type: 'SET_LIBRARY_TAB', tab })}
                  onDirtyChange={(dirty) => actions.dispatch({ type: 'SET_LIBRARY_DIRTY', dirty })}
                  onEditingChange={(open) =>
                    actions.dispatch({ type: 'SET_LIBRARY_EDITOR_OPEN', open })
                  }
                  mainAvailable={mainAvailable}
                  chatCount={s.chats.length}
                  onOpenConnections={actions.openConnectionsSettings}
                  onOpenModels={actions.openModelSettings}
                  onOpenPromptLibrary={() => actions.showLibrary('prompts')}
                  onOpenIllustrationGallery={() => actions.showLibrary('illustrations')}
                  onNewStory={() => actions.newStory()}
                  onOpenGuide={actions.openOnboardingGuide}
                />
              )}
              <DismissibleError
                error={!s.library && s.errorFromLibrary ? null : s.error}
                onDismiss={() => s.setError(null)}
              />
            </div>
          ) : (
            <>
              {s.readingSync.other && (
                <NoticeBanner
                  compact
                  label={'읽기 위치 동기화'}
                  actions={
                    <>
                      <button
                        type="button"
                        aria-label={s.readingSync.resumeLabel}
                        onClick={s.readingSync.resumeOther}
                      >
                        {'이어 읽기'}
                      </button>
                      <IconButton
                        label={'읽기 위치 안내 닫기'}
                        icon={CloseIcon}
                        className="secondary"
                        onClick={s.readingSync.dismiss}
                      />
                    </>
                  }
                >
                  {s.readingSync.resumeOrigin === 'other-device'
                    ? '다른 기기에 저장된 읽기 위치가 있어요.'
                    : '저장된 읽기 위치가 있어요.'}
                </NoticeBanner>
              )}
              <RegionErrorBoundary label={'이야기 본문'} resetKey={s.viewKey}>
                <StoryReaderStage />
              </RegionErrorBoundary>
              {s.selected && (
                <RegionErrorBoundary label={'입력창'} presentation="inline" resetKey={s.viewKey}>
                  <StoryComposerDock />
                </RegionErrorBoundary>
              )}
            </>
          )}
        </main>
        {s.detail && s.destination === 'story' && (
          <>
            {currentChatTool === 'preview' && (
              <DraftRequestPreviewDialog
                key={`request-preview:${s.selected}`}
                open
                chatId={s.detail.chat.id}
                botId={s.detail.chat.botId}
                draft={s.composerDraft}
                requestImages={s.requestImagePreviews}
                loreContextReset={s.loreContextReset}
                refreshKey={`${s.detail.chat.headRevision}:${s.detail.chat.settingsRevision}:${s.detail.profile?.revision}:${s.detail.reader.cursor}:${s.promptWorkspace?.revision}:${s.pinnedPromptRevision}:${s.nativeInteractionRevision}`}
                unavailable={
                  !!s.active ||
                  s.hasPendingRequest ||
                  optionsBusy ||
                  optionsDirty ||
                  s.profileDirty ||
                  s.quickBusy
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
                key={`context-tools:${s.selected}`}
                mode={
                  currentChatTool === 'lore' || currentChatTool === 'compact'
                    ? currentChatTool
                    : null
                }
                chatId={s.detail.chat.id}
                headRevision={s.detail.chat.headRevision}
                refreshKey={s.detail.reader.cursor}
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLButtonElement>('button[data-composer-more]')?.focus()
                  );
                }}
                onRefresh={() => s.refresh(s.selected)}
                onError={s.setError}
              />
            )}
            {mountedChatTools.export && (
              <ManuscriptExportDialog
                key={`manuscript-export:${s.selected}`}
                open={currentChatTool === 'export'}
                chatId={s.detail.chat.id}
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLElement>('.chat-menu summary')?.focus()
                  );
                }}
              />
            )}
            {mountedChatTools.handover && (
              <EpisodeHandoverDialog
                key={`episode-handover:${s.selected}`}
                open={currentChatTool === 'handover'}
                chatId={s.detail.chat.id}
                chatTitle={s.detail.chat.title}
                botTitle={s.bot?.title}
                onClose={() => {
                  actions.closeChatTool();
                  requestAnimationFrame(() =>
                    document.querySelector<HTMLElement>('.chat-menu summary')?.focus()
                  );
                }}
                onCreated={async (chat) => {
                  try {
                    await s.loadChats();
                    actions.selectChat(chat.id);
                  } catch (cause) {
                    s.setError(
                      toUiMessage(
                        cause,
                        '새 채팅은 만들어졌지만 채팅 목록을 새로고치지 못했어요. 페이지를 새로고침해 주세요.'
                      )
                    );
                  }
                }}
              />
            )}
          </>
        )}
        {optionsMounted && (
          <ChatPromptOptions
            modal={panelModal}
            chatId={s.selected || undefined}
            open={optionsVisible}
            tabs={renderSidePanelTabs('창작 옵션 닫기')}
            workspace={s.promptWorkspace}
            isNativeWork={s.detail?.reader.isNativeWork}
            promptRevision={`${s.detail?.profile?.revision ?? 0}:${s.pinnedPromptRevision ?? 0}`}
            disabled={
              optionsBusy ||
              s.profileDirty ||
              s.quickBusy ||
              s.submitting.includes(s.viewKey) ||
              s.hasPendingRequest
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
        {directingMounted && s.detail && (
          <DirectingPanelHost
            key={`directing:${s.selected}`}
            open={directingVisible}
            modal={panelModal}
            tabs={renderSidePanelTabs('디렉팅 보드 닫기')}
            chatId={s.detail.chat.id}
            botId={s.detail.chat.botId}
            headRevision={s.detail.chat.headRevision}
            headSourceHash={s.detail.reader.headSourceHash}
            storyUiStyle={s.detail.chat.settings.storyUiStyle}
            storyUiEnabled={Boolean(s.detail.chat.settings.storyUi)}
            botAssetsEnabled={s.detail.chat.settings.botAssets !== false}
            isNativeWork={s.detail.reader.isNativeWork}
            translated={readingLanguage === 'translation'}
            authorNote={s.detail.profile?.authorNote ?? ''}
            profileRevision={s.detail.profile?.revision}
            workSession={s.detail.profile?.workSession}
            runActive={Boolean(s.active) || s.hasPendingRequest}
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
            onClose={() => actions.closeSidePanel('directing')}
            onRefreshChat={() => s.refresh(s.selected)}
            beginStoryUiAdmission={s.beginStoryUiAdmission}
            readComposerDraft={readComposerDraft}
            onApplyComposerPrefill={onApplyComposerPrefill}
            onOpenDirectingPanel={onOpenDirectingPanel}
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
        <CodexContentWarningDialog gate={s.codexWarning} />
        <CodexContentWarningDialog gate={s.inputTranslation.codexWarning} />
        <WorkspaceDialogs />
        {guide.mounted && (
          <OnboardingGuideDialog
            open={guide.open}
            onClose={() => actions.dispatch({ type: 'CLOSE_GUIDE' })}
            onOpenConnections={actions.openConnectionsSettings}
            onOpenModels={actions.openModelSettings}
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
            sceneDeletion.chatId === s.selected && s.destination === 'story' && !helperWorkspaceOpen
          }
          onClose={() => closeSceneDeletion(sceneDeletion)}
          onError={(error) => {
            if (sceneDeletion.chatId === s.selected && s.destination === 'story') s.setError(error);
          }}
          onDeleted={sceneDeletion.onDeleted}
        />
      )}
    </>
  );
}
