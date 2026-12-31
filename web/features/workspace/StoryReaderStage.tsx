import { useQuery } from '@tanstack/react-query';
import { memo, useLayoutEffect, useMemo } from 'react';
import { syncShellPanelWidth } from '../../ui/SidePanelResizer.js';
import { useShellLayout } from './PresentationContext.js';
import { chatEndpoints } from '#contracts';
import type { ChatGenerationDefaults } from '../../../core/chat-settings.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import { resolveDisplayTranslationJob } from '../reader/scene-representation.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import {
  PackagePresentationBatchProvider,
  usePackagePresentationBatch,
  type PackagePresentationBatchItem,
} from '../library/PackagePresentation.js';
import { ReaderGallery, ReaderPortraitButton } from '../reader/ReaderGallery.js';
import { PinnedBoardDock } from '../reader/PinnedBoardDock.js';
import { SceneStage } from '../reader/visuals/SceneStage.js';
import { VisualStageProvider, useVisualStageState } from '../reader/visuals/VisualStageContext.js';
import {
  resolveEffectiveVisualDensity,
  resolveWorkProseAttributes,
} from '../reader/visuals/visual-state.js';
import { ReaderLoadingState } from '../reader/ReaderLoadingState.js';
import { RisuOnboardingBanner, RisuOnboardingFloatingButton } from '../reader/RisuOnboarding.js';
import { SceneNavigator } from '../reader/SceneNavigator.js';
import { useReaderReflow } from '../reader/useReaderReflow.js';
import { ThemeBackground } from '../settings/ThemeBackground.js';
import { WorkStartControlsBanner } from '../story/WorkStartSummaryCard.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { WorkAudioPlayer } from '../reader/WorkAudioPlayer.js';
import { WorkCustomStyleMount } from '../reader/WorkCustomStyleMount.js';
import { WorkStageLayer } from '../reader/WorkStageLayer.js';
import {
  SourceReaderEnvContext,
  SourceReaderVolatileContext,
} from '../reader/SourceReaderEnvContext.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading } from './FocusReadingContext.js';
import { useScenePosition } from './ScenePositionContext.js';
import { useStoryBoardContext } from './StoryBoardContext.js';
import { presentationRefreshKey, useReaderSceneIndex } from './useReaderSceneIndex.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';
import '../reader/visuals/reader-visuals.css';
import { ReaderFirstScene, ReaderWelcome } from './StoryReaderStart.js';
import { StoryReaderConversation } from './StoryReaderConversation.js';
import { useStoryReaderRuntime } from './useStoryReaderRuntime.js';
import { useFocusReadingChrome } from './useFocusReadingChrome.js';

function VisualStageDockHost() {
  const { story, sourceEditing } = useStoryContext();
  const {
    visualStageSize,
    setVisualStageSize,
    visualStageCollapsed,
    setVisualStageCollapsed,
    setVisualDensity,
  } = usePresentation();
  const { activeStage, vnStageEnabled } = useVisualStageState();
  const { panelWidth } = useShellLayout();
  const visible = Boolean(story.detail && !sourceEditing && vnStageEnabled && activeStage);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Collapsing or expanding SceneStage replaces the .scene-stage-dock element that holds --reader-stage-h and data-stage-tight.
  useLayoutEffect(() => {
    if (!visible) return;
    const readerNode = story.reader.current;
    const shell = readerNode?.closest<HTMLElement>('.app-shell');
    if (shell) {
      const current = Number.parseFloat(shell.style.getPropertyValue('--panel-w')) || panelWidth;
      syncShellPanelWidth(shell, current);
    }
    const stage = readerNode?.closest<HTMLElement>('.reader-stage');
    if (!stage) return;
    let lastHeight = 0;
    let lastTight: boolean | null = null;
    const syncStageMetrics = () => {
      const dock = stage.querySelector<HTMLElement>('.scene-stage-dock');
      if (!dock) return;
      const rect = stage.getBoundingClientRect();
      const h = Math.round(rect.height);
      const w = Math.round(rect.width);
      if (h <= 0 || w <= 0) return;
      if (h !== lastHeight) {
        lastHeight = h;
        dock.style.setProperty('--reader-stage-h', `${h}px`);
      } else if (!dock.style.getPropertyValue('--reader-stage-h')) {
        dock.style.setProperty('--reader-stage-h', `${h}px`);
      }
      const tight = h < 200 || (w <= 640 && h < 228);
      if (tight !== lastTight || dock.dataset.stageTight !== (tight ? 'true' : undefined)) {
        lastTight = tight;
        if (tight) dock.dataset.stageTight = 'true';
        else delete dock.dataset.stageTight;
      }
    };
    syncStageMetrics();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(syncStageMetrics);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [visible, panelWidth, visualStageCollapsed, story.reader]);

  if (!story.detail || sourceEditing || !vnStageEnabled || !activeStage) return null;

  return (
    <SceneStage
      mode="dock"
      backdrop={activeStage.backdrop}
      actors={activeStage.actors.map((actor) => ({
        slotKey: actor.slotKey,
        url: actor.url,
        label: actor.entityName ?? actor.entitySlug,
        alt: actor.alt,
        expression: actor.expression,
        framing: actor.framing,
      }))}
      focus={activeStage.focus}
      atmosphere={activeStage.atmosphere}
      aspect={activeStage.aspect}
      framing={activeStage.framing}
      locationName={activeStage.locationName}
      size={visualStageSize}
      collapsed={visualStageCollapsed}
      onSizeChange={setVisualStageSize}
      onCollapsedChange={setVisualStageCollapsed}
      onSwitchToInline={() => setVisualDensity('expressive')}
    />
  );
}

function PinnedBoardDockHost() {
  const { story, sourceEditing } = useStoryContext();
  const { storyBoard, dockedPinSlot, setDockedPinSlot } = useStoryBoardContext();
  const { readingLanguage } = usePresentation();
  const { focus } = useFocusReading();
  const actions = useWorkspaceActions();
  const { panelWidth } = useShellLayout();
  const dockedPin =
    story.detail && !focus && !sourceEditing && story.detail.chat.settings.storyUi && dockedPinSlot
      ? storyBoard.pins.find((item) => item.slot === dockedPinSlot)
      : undefined;
  useLayoutEffect(() => {
    if (!dockedPin) return;
    const shell = story.reader.current?.closest<HTMLElement>('.app-shell');
    if (shell) {
      const current = Number.parseFloat(shell.style.getPropertyValue('--panel-w')) || panelWidth;
      syncShellPanelWidth(shell, current);
    }
  }, [dockedPin, panelWidth, story.reader]);

  if (!dockedPin) return null;

  return (
    <PinnedBoardDock
      pin={dockedPin}
      translated={readingLanguage === 'translation'}
      onOpen={() => actions.showSidePanel('directing', 'pinned', dockedPin.slot)}
      onUndock={() => setDockedPinSlot(null)}
    />
  );
}

function SceneNavigatorHost() {
  const { story, sourceEditing } = useStoryContext();
  const { compact, sceneNavigatorEnabled } = usePresentation();
  const { focus } = useFocusReading();
  const {
    sceneList,
    setSceneList,
    sceneListOpener,
    progressHost,
    updateScenePosition,
    updateLatestPosition,
  } = useScenePosition();
  const { openSceneTarget } = useWorkspaceActions();
  const showSceneNavigator = sceneNavigatorEnabled && (compact || !focus);
  const handleReplaced = useStableHandler(() => {
    if (story.selected) void story.refresh(story.selected);
  });

  if (!story.detail) return null;
  return (
    <SceneNavigator
      key={story.viewKey}
      detail={story.detail}
      reader={story.reader}
      target={story.readSource}
      onTarget={openSceneTarget}
      onSelect={story.chooseSource}
      onLatest={story.chooseLatest}
      compact={compact}
      showRail={!compact && showSceneNavigator}
      progressEnabled={showSceneNavigator && !sourceEditing}
      onLatestVisibilityChange={compact ? updateLatestPosition : undefined}
      listOpen={sceneList}
      onListOpenChange={setSceneList}
      onCurrentLabel={updateScenePosition}
      compactListOpener={sceneListOpener}
      progressHost={progressHost}
      onReplaced={handleReplaced}
    />
  );
}

export const StoryReaderStage = memo(function StoryReaderStage() {
  const {
    story,
    readerContent,
    onReaderScroll,
    sourceEditing,
    resolvedWorkPresentation,
    workVisualDefaults,
  } = useStoryContext();
  const { compact, sceneNavigatorEnabled, visualDensity, workDesignEnabled } = usePresentation();
  const { focus } = useFocusReading();
  const actions = useWorkspaceActions();
  const showSceneNavigator = sceneNavigatorEnabled && !focus;
  const generationDefaultsQuery = useQuery<ChatGenerationDefaults>({
    queryKey: queryKeys.chatGenerationDefaults,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationDefaults, {}, signal),
  });
  const effectiveBotAssetsEnabled =
    story.detail?.chat.settings.botAssets ?? generationDefaultsQuery.data?.botAssets ?? true;
  useReaderReflow(story.reader, readerContent, !!story.detail && !sourceEditing);
  const refreshCurrentChat = useStableHandler(() => story.refresh(story.selected));
  useFocusReadingChrome(story.reader, story.viewKey, compact && focus && !sourceEditing);

  const activeWorkPresentation = story.detail?.reader.workPresentation;
  const activeChatId = story.detail?.chat.id;
  const activeHeadRevision = story.detail?.chat.headRevision ?? null;
  const sceneIndex = useReaderSceneIndex(story.detail, story.sources);
  const { jobsBySource, runsById } = sceneIndex;
  const {
    sourceReaderEnv,
    sourceReaderVolatile,
    showWorkControlsTurn0Banner,
    headWorkStateRevision,
  } = useStoryReaderRuntime(effectiveBotAssetsEnabled, runsById, refreshCurrentChat);
  const {
    customViewScriptRuntime,
    onOpenDirectingPanel,
    readComposerDraft,
    onApplyComposerPrefill,
  } = sourceReaderEnv;
  const {
    workState,
    workStateReady,
    workControls,
    customViewMeta,
    storyUiRunActive,
    onRunWorkScriptAction,
  } = sourceReaderVolatile;

  const effectiveVisualDensity = resolveEffectiveVisualDensity(visualDensity, workVisualDefaults);
  const vnStageEnabled = Boolean(
    story.detail?.reader.isNativeWork &&
      effectiveBotAssetsEnabled &&
      effectiveVisualDensity === 'vn'
  );
  const visibleSourceIds = useMemo(() => story.sources.map((source) => source.id), [story.sources]);
  const batchPresentationItems = useMemo<PackagePresentationBatchItem[]>(() => {
    const revisions = story.detail?.reader.presentationRevisions;
    if (!revisions) return [];
    const items: PackagePresentationBatchItem[] = [];
    for (const entry of story.conversation) {
      if (entry.kind !== 'source') continue;
      const { source } = entry;
      const sourceRun = source.runId ? runsById.get(source.runId) : undefined;
      if (!sourceRun?.hasPackages) continue;
      const jobs = jobsBySource.get(source.id) ?? [];
      const translation = resolveDisplayTranslationJob(source, jobs);
      items.push({
        source,
        translation,
        refreshKey: presentationRefreshKey(revisions[source.id], effectiveBotAssetsEnabled),
      });
    }
    return items;
  }, [
    story.detail?.reader.presentationRevisions,
    story.conversation,
    runsById,
    jobsBySource,
    effectiveBotAssetsEnabled,
  ]);
  const pendingBatchSourceIds = usePackagePresentationBatch(
    story.detail?.chat.id,
    batchPresentationItems
  );
  const workProseAttributes = useMemo(
    () => resolveWorkProseAttributes(resolvedWorkPresentation?.prose, workDesignEnabled),
    [resolvedWorkPresentation?.prose, workDesignEnabled]
  );
  return (
    <VisualStageProvider
      scrollportRef={story.reader}
      sourceIds={visibleSourceIds}
      vnStageEnabled={vnStageEnabled}
      stageStyleOverride={workDesignEnabled ? resolvedWorkPresentation?.stage : undefined}
    >
      <div
        className={`reader-stage ${!compact && showSceneNavigator && story.detail?.reader.navigation.length ? 'has-scenes' : ''}`}
        data-work-reader-stage=""
      >
        <WorkCustomStyleMount
          workPresentation={activeWorkPresentation}
          workDesignEnabled={workDesignEnabled}
          botAssetsEnabled={effectiveBotAssetsEnabled}
        />
        <ThemeBackground />
        {story.detail?.chat.id === story.selected && story.attachmentsReady && story.bot && (
          <ReaderGallery key={`gallery:${story.viewKey}`} bot={story.bot} persona={story.persona} />
        )}
        {activeChatId &&
        !sourceEditing &&
        story.detail?.reader.isNativeWork &&
        effectiveBotAssetsEnabled &&
        activeWorkPresentation?.audio?.tracks?.length ? (
          <WorkAudioPlayer
            chatId={activeChatId}
            headRevision={activeHeadRevision}
            audio={activeWorkPresentation.audio}
            sources={story.sources}
            headWorkStateRevision={headWorkStateRevision}
            workStateBgm={
              typeof workState?.bgm === 'string'
                ? workState.bgm
                : workState && 'bgm' in workState
                  ? null
                  : undefined
            }
          />
        ) : null}
        {activeChatId &&
        !sourceEditing &&
        story.detail?.reader.isNativeWork &&
        workDesignEnabled &&
        activeWorkPresentation?.views?.some((view) => view.placement === 'stage') ? (
          <WorkStageLayer
            chatId={activeChatId}
            views={activeWorkPresentation.views}
            workViewCss={activeWorkPresentation.css?.viewCss}
            workControls={workControls}
            workState={workState}
            workStateReady={workStateReady}
            viewMeta={customViewMeta}
            scriptRuntime={customViewScriptRuntime}
            imageAliases={effectiveBotAssetsEnabled ? story.detail.reader.imageAliases : undefined}
            disableBotAssets={!effectiveBotAssetsEnabled}
            interactive={!storyUiRunActive}
            onRunScriptAction={onRunWorkScriptAction}
            onOpenDirectingPanel={onOpenDirectingPanel}
            readComposerDraft={readComposerDraft}
            onApplyComposerPrefill={onApplyComposerPrefill}
          />
        ) : null}
        <PinnedBoardDockHost />
        <VisualStageDockHost />
        {activeChatId &&
        !sourceEditing &&
        !(compact && focus) &&
        story.detail?.reader.risuOnboarding?.floatingButton ? (
          <RisuOnboardingFloatingButton
            chatId={activeChatId}
            onboarding={story.detail.reader.risuOnboarding}
            refreshKey={`${story.detail.chat.settingsRevision}:${story.detail.reader.cursor}:${effectiveBotAssetsEnabled ? 1 : 0}`}
            onOpen={() => actions.openChatTool('onboarding')}
          />
        ) : null}
        <div
          ref={story.reader}
          className="reader-scrollport"
          data-reader-scrollport
          onScroll={onReaderScroll}
        >
          <section
            ref={readerContent}
            className={`reader${story.selected && !story.detail ? ' reader-awaiting' : story.selected && story.readerLoading ? ' reader-transitioning' : ''}`}
            data-reader-error={
              story.selected && !story.detail && !story.readerLoading && story.readerLoadError
                ? 'true'
                : undefined
            }
            aria-label={'원고'}
            aria-busy={!!story.selected && story.readerLoading}
            {...workProseAttributes}
          >
            {!story.selected ? (
              <ReaderWelcome />
            ) : !story.detail ? (
              <ReaderLoadingState
                key={story.viewKey}
                loading={story.readerLoading}
                error={story.readerLoadError}
                onRetry={() => void story.refresh(story.selected).catch(() => {})}
              />
            ) : (
              <SourceReaderEnvContext value={sourceReaderEnv}>
                <SourceReaderVolatileContext value={sourceReaderVolatile}>
                  <PackagePresentationBatchProvider value={pendingBatchSourceIds}>
                    {!(compact && focus) &&
                      (story.profileAsset ||
                        (story.sources.length > 0 &&
                          story.attachmentsReady &&
                          story.bot &&
                          contentPortraitUrl(story.bot))) && (
                        <div
                          className="story-context"
                          data-fallback={story.profileAsset ? undefined : true}
                        >
                          <ReaderPortraitButton
                            url={story.profileAsset?.url ?? contentPortraitUrl(story.bot)}
                            title={story.bot?.title ?? story.profileAsset?.title ?? '등장인물'}
                          >
                            {story.profileAsset ? (
                              <img
                                className="profile-asset"
                                data-testid="profile-asset"
                                src={story.profileAsset.url}
                                alt={story.profileAsset.description || story.profileAsset.title}
                              />
                            ) : (
                              <ContentAvatar content={story.bot} fullSize />
                            )}
                          </ReaderPortraitButton>
                          {story.bot && (
                            <strong className="reader-bot-name">{story.bot.title}</strong>
                          )}
                        </div>
                      )}
                    {!story.connected &&
                      !story.detail?.reader.activity?.some((item) =>
                        ['queued', 'running'].includes(item.status)
                      ) && (
                        <p className="connection-note" role="status">
                          {'연결을 다시 확인하는 중이에요.'}
                        </p>
                      )}
                    {story.detail.reader.risuOnboarding?.pending && (
                      <RisuOnboardingBanner
                        onboarding={story.detail.reader.risuOnboarding}
                        onOpen={() => actions.openChatTool('onboarding')}
                      />
                    )}
                    {showWorkControlsTurn0Banner &&
                      activeChatId &&
                      story.detail.profile?.workSession && (
                        <WorkStartControlsBanner
                          key={activeChatId}
                          chatId={activeChatId}
                          workSession={story.detail.profile.workSession}
                          onEditWorkControls={() => actions.showSidePanel('directing', 'work')}
                        />
                      )}
                    {!story.sources.length && !story.visibleRuns.length && !story.active && (
                      <ReaderFirstScene key={story.detail.chat.id} refresh={refreshCurrentChat} />
                    )}
                    <StoryReaderConversation
                      sceneIndex={sceneIndex}
                      effectiveBotAssetsEnabled={effectiveBotAssetsEnabled}
                      refreshCurrentChat={refreshCurrentChat}
                    />
                  </PackagePresentationBatchProvider>
                </SourceReaderVolatileContext>
              </SourceReaderEnvContext>
            )}
          </section>
        </div>
        <SceneNavigatorHost />
      </div>
    </VisualStageProvider>
  );
});
