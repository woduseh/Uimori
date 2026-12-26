import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, ListRestart } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { chatEndpoints, storyEndpoints } from '#contracts';
import type { DirectingSection } from '../story/DirectingPanel.js';
import type { ChatGenerationDefaults } from '../../../core/chat-settings.js';
import { canUseContentAs, type Asset } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import type { Illustration } from '../../../core/illustration.js';
import { libraryCategory } from '../../../core/library-organization.js';
import { canAcceptPartialRunAtHead } from '../../../core/partial-run-recovery.js';
import { canDismissReaderRun } from '../../../core/reader-conversation.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import { resolveDisplayTranslationJob } from '../reader/scene-representation.js';
import type {
  Job,
  ReaderActivity,
  ReaderRun,
  SceneBranchInfo,
  Source,
} from '../../../core/types.js';
import { CancelledRun } from '../story/CancelledRun.js';
import { contentPortraitUrl } from '../library/content-portrait.js';
import { ContentAvatar } from '../library/ContentAvatar.js';
import {
  PackagePresentationBatchProvider,
  usePackagePresentationBatch,
  type PackagePresentationBatchItem,
} from '../library/PackagePresentation.js';
import { PackageStartPicker, type PackageStartSelection } from '../library/PackageStartPicker.js';
import { ReaderGallery, ReaderPortraitButton } from '../reader/ReaderGallery.js';
import { PinnedBoardDock } from '../reader/PinnedBoardDock.js';
import { SceneStage } from '../reader/visuals/SceneStage.js';
import { VisualStageProvider, useVisualStageState } from '../reader/visuals/VisualStageContext.js';
import {
  resolveEffectiveVisualDensity,
  resolveWorkProseAttributes,
} from '../reader/visuals/visual-state.js';
import '../reader/visuals/reader-visuals.css';
import { ReaderLoadingState } from '../reader/ReaderLoadingState.js';
import { RisuOnboardingBanner, RisuOnboardingFloatingButton } from '../reader/RisuOnboarding.js';
import { ReaderPages } from '../reader/ReaderPages.js';
import { RequestMessage } from '../story/RequestMessage.js';
import { RetryFailure } from '../story/RetryFailure.js';
import type { SceneHeaderSlots } from '../reader/SceneHeader.js';
import { SceneNavigator } from '../reader/SceneNavigator.js';
import { useReaderReflow } from '../reader/useReaderReflow.js';
import { SourceReader } from '../reader/SourceReader.js';
import { ResponseDisplay } from '../reader/StreamingResponse.js';
import { ThemeBackground } from '../settings/ThemeBackground.js';
import { THEME_BODY_SCROLL_SELECTOR } from '../settings/theme-body-scroll.js';
import { TurnActivity } from '../story/TurnActivity.js';
import { WorkStartControlsBanner, WorkStartSummaryCard } from '../story/WorkStartSummaryCard.js';
import { RegionErrorBoundary } from '../../ui/deferredPanel.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { applyComposerPrefillText } from '../story/composer-draft.js';
import type { StoryState } from '../story/useStory.js';
import {
  extractStandaloneCustomViewTag,
  type CustomViewMetaContext,
} from '../../../core/custom-views.js';
import type { WorkScriptUiEffect } from '../../../core/work-script-types.js';
import type {
  CustomViewScriptRuntimeEnv,
  WorkScriptActionCall,
  WorkScriptActionCallResult,
} from '../reader/CustomViewSurface.js';
import { WorkAudioPlayer } from '../reader/WorkAudioPlayer.js';
import { SceneBgmPlayer } from '../bgm/SceneBgmPlayer.js';
import { WorkCustomStyleMount } from '../reader/WorkCustomStyleMount.js';
import { WorkStageLayer } from '../reader/WorkStageLayer.js';
import {
  type SourceReaderEnv,
  SourceReaderEnvContext,
  type SourceReaderVolatileEnv,
  SourceReaderVolatileContext,
} from '../reader/SourceReaderEnvContext.js';
import { OnboardingWelcome } from './deferred-panels.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading, useScenePosition } from './SceneNavContext.js';
import { useStoryBoardContext } from './StoryBoardContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';
import { EmptyState } from '../../ui/EmptyState.js';

const EMPTY_JOBS: Job[] = [];
const EMPTY_ILLUSTRATIONS: Illustration[] = [];
const EMPTY_ACTIVITIES: ReaderActivity[] = [];
const EMPTY_ASSETS: Asset[] = [];

const runFailed = (status: string) =>
  ['failed', 'cancelled', 'interrupted', 'refused', 'partial'].includes(status);

const StoryReaderSceneRow = memo(function StoryReaderSceneRow({
  source,
  focusReading,
  index,
  sceneNumber,
  jobs,
  illustrations,
  activities,
  latest,
  readerTarget,
  branchInfo,
  run,
  canChangePackageStart,
  isHead,
  settingsRevision,
  profileRevision,
  personaTitle,
  presentationRefreshKey,
  canReuse,
  isPendingEdited,
  connected,
  generate,
  onCheckPendingRequest,
  onRefresh,
  onError,
  onInspect,
}: {
  source: Source;
  focusReading: boolean;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations: Illustration[];
  activities: ReaderActivity[];
  latest: boolean;
  readerTarget?: ReaderTarget;
  branchInfo?: SceneBranchInfo;
  run?: ReaderRun;
  canChangePackageStart: boolean;
  isHead: boolean;
  settingsRevision: number;
  profileRevision?: number;
  personaTitle?: string;
  presentationRefreshKey?: string | number;
  canReuse: boolean;
  isPendingEdited: boolean;
  connected: boolean;
  generate: StoryState['generate'];
  onCheckPendingRequest: () => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onError: (value: string | Error | null) => void;
  onInspect: (runId: string) => void;
}) {
  const startSelection = useMemo(
    () =>
      canChangePackageStart && isHead && profileRevision !== undefined && run?.packageStart
        ? {
            ...run.packageStart,
            expectedSettingsRevision: settingsRevision,
            expectedProfileRevision: profileRevision,
            userName: personaTitle,
          }
        : undefined,
    [
      canChangePackageStart,
      isHead,
      profileRevision,
      run?.packageStart,
      settingsRevision,
      personaTitle,
    ]
  );

  const onRetry = useMemo(
    () =>
      canReuse && source.runId
        ? (mode?: 'replace' | 'copy', text?: string) =>
            generate(source.runId ?? undefined, text, false, mode)
        : undefined,
    [canReuse, generate, source.runId]
  );

  const onCheckRequest = isPendingEdited ? onCheckPendingRequest : undefined;

  const sceneRevision = useMemo(() => {
    const jobStamp = jobs.map((job) => `${job.id}:${job.status}:${job.revision ?? 0}`).join(',');
    const illusStamp = illustrations
      .map((item) => `${item.id}:${item.status}:${item.updatedAt}`)
      .join(',');
    const activityStamp = activities.map((item) => `${item.id}:${item.status}`).join(',');
    return `${run?.status ?? ''}:${run?.phase ?? ''}:${source.editRevision ?? 0}:${jobStamp}:${illusStamp}:${activityStamp}`;
  }, [run?.status, run?.phase, source.editRevision, jobs, illustrations, activities]);

  const activity = useMemo(
    () =>
      run
        ? (slots: SceneHeaderSlots) => (
            <TurnActivity
              leading={slots.leading}
              badges={slots.badges}
              renderHeader={slots.renderHeader}
              run={run}
              source={source}
              jobs={jobs}
              illustrations={illustrations}
              activities={activities}
              connected={connected}
              revision={sceneRevision}
              refresh={onRefresh}
              onError={onError}
              onInspect={onInspect}
            />
          )
        : undefined,
    [
      run,
      source,
      jobs,
      illustrations,
      activities,
      connected,
      sceneRevision,
      onRefresh,
      onError,
      onInspect,
    ]
  );

  return (
    <SourceReader
      source={source}
      focusReading={focusReading}
      index={index}
      sceneNumber={sceneNumber}
      jobs={jobs}
      illustrations={illustrations}
      latest={latest}
      readerTarget={readerTarget}
      branchInfo={branchInfo}
      run={run}
      startSelection={startSelection}
      presentationRefreshKey={presentationRefreshKey}
      onRetry={onRetry}
      retryCanReplace={isHead}
      onCheckRequest={onCheckRequest}
      activity={activity}
    />
  );
});

function VisualStageDockHost() {
  const { s, sourceEditing } = useStoryContext();
  const {
    visualStageSize,
    setVisualStageSize,
    visualStageCollapsed,
    setVisualStageCollapsed,
    setVisualDensity,
  } = usePresentation();
  const { activeStage, vnStageEnabled } = useVisualStageState();

  if (!s.detail || sourceEditing || !vnStageEnabled || !activeStage) return null;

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
  const { s, sourceEditing } = useStoryContext();
  const { storyBoard, dockedPinSlot, setDockedPinSlot } = useStoryBoardContext();
  const { readingLanguage } = usePresentation();
  const { focus } = useFocusReading();
  const actions = useWorkspaceActions();

  if (!s.detail || focus || sourceEditing || !s.detail.chat.settings.storyUi || !dockedPinSlot)
    return null;
  const dockedPin = storyBoard.pins.find((item) => item.slot === dockedPinSlot);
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
  const { s, sourceEditing } = useStoryContext();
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
    if (s.selected) void s.refresh(s.selected);
  });

  if (!s.detail || (!compact && !showSceneNavigator)) return null;
  return (
    <SceneNavigator
      key={s.viewKey}
      detail={s.detail}
      reader={s.reader}
      target={s.readSource}
      onTarget={openSceneTarget}
      onSelect={s.chooseSource}
      onLatest={s.chooseLatest}
      compact={compact}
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
    s,
    readerContent,
    onReaderScroll,
    pendingObserver,
    sourceEditing,
    onSourceEditing,
    optionsBusy,
    sceneDeletion,
    mainAvailable,
    openSceneDeletion,
    pushNativeNotices,
    generate,
    resolvedWorkPresentation,
    workVisualDefaults,
  } = useStoryContext();
  const {
    compact,
    sceneNavigatorEnabled,
    illustrationsCollapsed,
    responseDisplay,
    visualDensity,
    workDesignEnabled,
  } = usePresentation();
  const { focus, setFocus } = useFocusReading();
  const queryClient = useQueryClient();
  const actions = useWorkspaceActions();
  const showSceneNavigator = sceneNavigatorEnabled && !focus;
  const sceneDeletionChatId = sceneDeletion?.chatId;
  const generationDefaultsQuery = useQuery<ChatGenerationDefaults>({
    queryKey: queryKeys.chatGenerationDefaults,
    queryFn: ({ signal }) => callEndpoint(chatEndpoints.readGenerationDefaults, {}, signal),
  });
  const effectiveBotAssetsEnabled =
    s.detail?.chat.settings.botAssets ?? generationDefaultsQuery.data?.botAssets ?? true;
  useReaderReflow(s.reader, readerContent, !!s.detail && !sourceEditing);
  const refreshCurrentChat = useStableHandler(() => s.refresh(s.selected));
  const onStartChanged = useStableHandler(() => s.setNotice('첫 메시지를 바꿨어요.'));
  const onCheckPendingRequest = useStableHandler(() => actions.submitRequest(true));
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
  const onOpenDirectingPanel = useStableHandler((panel: DirectingSection, pinSlot?: string) =>
    actions.showSidePanel('directing', panel, pinSlot)
  );
  const focusScrollState = useRef<{
    target: HTMLElement | null;
    lastTop: number;
    delta: number;
    hidden: boolean;
  }>({ target: null, lastTop: 0, delta: 0, hidden: false });
  const setFocusChromeHidden = useStableHandler((hidden: boolean) => {
    const workspace = s.reader.current?.closest('.story-workspace');
    focusScrollState.current.hidden = hidden;
    if (!workspace) return;
    if (hidden) workspace.setAttribute('data-focus-chrome-hidden', 'true');
    else workspace.removeAttribute('data-focus-chrome-hidden');
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset auto-hide state when view, mode, or edit state changes.
  useEffect(() => {
    focusScrollState.current = {
      target: s.reader.current,
      lastTop: s.reader.current?.scrollTop ?? 0,
      delta: 0,
      hidden: false,
    };
    setFocusChromeHidden(false);
    return () => setFocusChromeHidden(false);
  }, [focus, compact, sourceEditing, s.viewKey, setFocusChromeHidden]);
  useEffect(() => {
    if (!compact || !focus || sourceEditing) return;
    const node = s.reader.current;
    if (!node) return;
    const onFocusScroll = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        (target !== node && !target.matches(THEME_BODY_SCROLL_SELECTOR))
      ) {
        return;
      }
      const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
      if (maxTop <= 48) return;
      const top = Math.max(0, Math.min(target.scrollTop, maxTop));
      const state = focusScrollState.current;
      if (state.target !== target) {
        state.target = target;
        state.lastTop = top;
        state.delta = 0;
        if (top > 56 && maxTop - top > 24) setFocusChromeHidden(true);
        return;
      }
      const diff = top - state.lastTop;
      state.lastTop = top;
      if (top <= 24 || maxTop - top <= 24) {
        state.delta = 0;
        if (state.hidden) setFocusChromeHidden(false);
        return;
      }
      if (diff === 0) return;
      if ((diff > 0 && state.delta < 0) || (diff < 0 && state.delta > 0)) state.delta = 0;
      state.delta += diff;
      if (!state.hidden && state.delta >= 40 && top > 56) {
        state.delta = 0;
        setFocusChromeHidden(true);
      } else if (state.hidden && state.delta <= -18) {
        state.delta = 0;
        setFocusChromeHidden(false);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (!focusScrollState.current.hidden) return;
      if (window.getSelection()?.toString()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, a, input, textarea, select, summary, [role="button"]')) return;
      focusScrollState.current.delta = 0;
      setFocusChromeHidden(false);
    };
    node.addEventListener('scroll', onFocusScroll, { passive: true, capture: true });
    node.addEventListener('click', onClick);
    return () => {
      node.removeEventListener('scroll', onFocusScroll, true);
      node.removeEventListener('click', onClick);
    };
  }, [compact, focus, sourceEditing, s.reader, setFocusChromeHidden]);

  const activeWorkPresentation = s.detail?.reader.workPresentation;
  const activeChatId = s.detail?.chat.id;
  const activeHeadRevision = s.detail?.chat.headRevision ?? null;
  const shouldLoadWorkState = Boolean(
    activeChatId &&
      s.detail?.reader.isNativeWork &&
      (activeWorkPresentation?.views?.length ||
        activeWorkPresentation?.audio?.tracks?.length ||
        activeWorkPresentation?.scripts?.modules.length ||
        s.detail?.profile?.workSession?.fields.length)
  );
  const workStateQuery = useQuery({
    queryKey: queryKeys.workState(activeChatId ?? '', activeHeadRevision),
    queryFn: ({ signal }) =>
      callEndpoint(
        storyEndpoints.readWorkState,
        {
          chatId: activeChatId!,
          ...(activeHeadRevision ? { sourceId: activeHeadRevision } : {}),
        },
        signal
      ),
    enabled: shouldLoadWorkState,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === activeChatId ? keepPreviousData(previousData) : undefined,
  });
  const workStateReady =
    !shouldLoadWorkState || workStateQuery.data !== undefined || !workStateQuery.isPending;

  const onRunWorkScriptAction = useStableHandler(
    async (call: WorkScriptActionCall): Promise<WorkScriptActionCallResult | undefined> => {
      if (!activeChatId) return undefined;
      const result = await callEndpoint(storyEndpoints.runWorkScriptAction, {
        chatId: activeChatId,
        ...(activeHeadRevision ? { sourceId: activeHeadRevision } : {}),
        action: call.action,
        ...(call.payload !== undefined ? { payload: call.payload } : {}),
        ...(call.form ? { form: call.form } : {}),
        ...(call.viewTag ? { viewTag: call.viewTag } : {}),
        ...(call.dataset ? { dataset: call.dataset } : {}),
      });
      const nextSnapshot = {
        chatId: result.chatId,
        sourceId: result.sourceId,
        workState: result.workState,
        workStateRevision: result.workStateRevision,
        workControls: result.workControls,
        workControlsRevision: result.workControlsRevision,
      };
      queryClient.setQueryData(queryKeys.workState(activeChatId, result.sourceId), nextSnapshot);
      if (result.sourceId !== activeHeadRevision) {
        queryClient.setQueryData(
          queryKeys.workState(activeChatId, activeHeadRevision),
          nextSnapshot
        );
      }
      if (result.changedControls) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.workControls(activeChatId) });
      }
      if (result.openingChanged) {
        await refreshCurrentChat();
        onStartChanged();
      }
      return {
        uiEffects: result.uiEffects as WorkScriptUiEffect[],
        ...(result.notice ? { notice: result.notice } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    }
  );

  const jobsBySource = useMemo(() => {
    const map = new Map<string, Job[]>();
    for (const job of s.detail?.jobs ?? EMPTY_JOBS) {
      const list = map.get(job.sourceRevision);
      if (list) list.push(job);
      else map.set(job.sourceRevision, [job]);
    }
    return map;
  }, [s.detail?.jobs]);

  const illustrationsBySource = useMemo(() => {
    const map = new Map<string, Illustration[]>();
    for (const item of s.detail?.illustrations ?? EMPTY_ILLUSTRATIONS) {
      const list = map.get(item.sourceRevision);
      if (list) list.push(item);
      else map.set(item.sourceRevision, [item]);
    }
    return map;
  }, [s.detail?.illustrations]);

  const runsById = useMemo(() => {
    const map = new Map<string, ReaderRun>();
    for (const run of s.detail?.runs ?? []) map.set(run.id, run);
    return map;
  }, [s.detail?.runs]);

  const navNumberById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of s.detail?.reader.navigation ?? []) map.set(item.id, item.number);
    return map;
  }, [s.detail?.reader.navigation]);

  const activitiesBySource = useMemo(() => {
    const map = new Map<string, ReaderActivity[]>();
    const all = s.detail?.reader.responseActivity;
    if (!all?.length) return map;
    const mainByRunId = new Map<string, ReaderActivity[]>();
    for (const item of all) {
      if (item.kind === 'main') {
        const list = mainByRunId.get(item.id);
        if (list) list.push(item);
        else mainByRunId.set(item.id, [item]);
      } else if (item.sourceRevision) {
        const list = map.get(item.sourceRevision);
        if (list) list.push(item);
        else map.set(item.sourceRevision, [item]);
      }
    }
    if (mainByRunId.size > 0) {
      for (const source of s.sources) {
        if (!source.runId) continue;
        const mainItems = mainByRunId.get(source.runId);
        if (!mainItems) continue;
        const existing = map.get(source.id);
        map.set(source.id, existing ? [...mainItems, ...existing] : mainItems);
      }
    }
    return map;
  }, [s.detail?.reader.responseActivity, s.sources]);

  const [emptyStartPickerOpen, setEmptyStartPickerOpen] = useState(false);
  const emptyStartSelection = useMemo<PackageStartSelection | undefined>(() => {
    const detail = s.detail;
    if (
      !detail ||
      !detail.reader.canChangePackageStart ||
      detail.chat.headRevision !== null ||
      detail.profile?.revision === undefined
    )
      return undefined;
    const botAttachment = detail.profile.packageAttachments?.find(
      (item) => item.role === 'bot' && item.id === detail.chat.botId
    );
    if (!botAttachment) return undefined;
    return {
      packageId: botAttachment.id,
      packageRevision: botAttachment.revision,
      startId: null,
      expectedSettingsRevision: detail.chat.settingsRevision,
      expectedProfileRevision: detail.profile.revision,
      userName: s.persona?.title,
    };
  }, [s.detail, s.persona?.title]);

  const customViewScriptRuntime = useMemo<CustomViewScriptRuntimeEnv | undefined>(() => {
    if (!activeWorkPresentation?.scripts?.modules.length) return undefined;
    return {
      workId: s.detail?.chat.botId ?? s.bot?.id ?? '',
      workTitle: s.bot?.title ?? '',
      bundle: activeWorkPresentation.scripts,
      images: activeWorkPresentation.scriptImages,
      entities: activeWorkPresentation.scriptEntities,
      openings: activeWorkPresentation.openings,
      audio: activeWorkPresentation.audio
        ? {
            tracks: (activeWorkPresentation.audio.tracks ?? []).map((t) => ({
              id: t.id,
              title: t.title,
              kind: t.kind ?? 'bgm',
              ...(t.subtitle ? { subtitle: t.subtitle } : {}),
              ...(t.aliases?.length ? { aliases: t.aliases } : {}),
              ...(t.tags?.length ? { tags: t.tags } : {}),
            })),
            themes: Object.fromEntries(
              Object.entries(activeWorkPresentation.audio.themes ?? {}).map(([k, th]) => [
                k,
                { label: th.label, trackIds: th.trackIds },
              ])
            ),
          }
        : undefined,
    };
  }, [activeWorkPresentation, s.detail?.chat.botId, s.bot?.id, s.bot?.title]);

  const firstSource = s.sources[0];
  const firstRun = firstSource?.runId ? runsById.get(firstSource.runId) : undefined;
  const hasAuthoredOpening = firstRun?.packageStart?.mode === 'authored';
  const authoredOpeningId = hasAuthoredOpening ? (firstRun?.packageStart?.startId ?? null) : null;
  const authoredOpeningFallbackTitle = hasAuthoredOpening
    ? (firstRun?.packageStart?.title ?? null)
    : null;
  const customViewMeta = useMemo<CustomViewMetaContext | undefined>(() => {
    if (!s.detail?.reader.isNativeWork) return undefined;
    const openingTitle = authoredOpeningId
      ? (activeWorkPresentation?.openings?.find((o) => o.id === authoredOpeningId)?.title ??
        authoredOpeningFallbackTitle)
      : null;
    const sceneCount = s.detail.reader.total ?? s.sources.length;
    const turnNumber = Math.max(0, sceneCount - (hasAuthoredOpening ? 1 : 0));
    const bgm =
      typeof workStateQuery.data?.workState?.bgm === 'string'
        ? workStateQuery.data.workState.bgm
        : null;
    const latestScene = s.sources.at(-1);
    const recentScenes = s.sources.slice(-3).map((src) => ({
      sourceId: src.id,
      text: src.text,
    }));
    return {
      canChangeOpening: Boolean(s.detail.reader.canChangePackageStart),
      openingId: authoredOpeningId,
      openingTitle,
      userName: s.persona?.title?.trim() || 'User',
      sceneCount,
      turnNumber,
      bgm,
      openings: activeWorkPresentation?.openings ?? [],
      sceneText: latestScene?.text ?? '',
      recentScenes,
    };
  }, [
    s.detail?.reader.isNativeWork,
    s.detail?.reader.canChangePackageStart,
    s.detail?.reader.total,
    s.sources,
    hasAuthoredOpening,
    authoredOpeningId,
    authoredOpeningFallbackTitle,
    activeWorkPresentation?.openings,
    s.persona?.title,
    workStateQuery.data?.workState?.bgm,
  ]);

  const sourceReaderEnv = useMemo<SourceReaderEnv>(() => {
    const portrait =
      s.attachmentsReady && s.bot ? (
        <ReaderGallery scene bot={s.bot} persona={s.persona} />
      ) : undefined;
    const requestPersona =
      s.attachmentsReady && s.bot && s.persona ? (
        <ReaderGallery requestPersona bot={s.bot} persona={s.persona} />
      ) : undefined;
    return {
      botId: s.detail?.chat.botId ?? s.bot?.id,
      portrait,
      requestPersona,
      illustrationsCollapsed,
      assets: s.detail?.assets ?? EMPTY_ASSETS,
      refresh: refreshCurrentChat,
      onSceneContextSaved: s.onSceneContextSaved,
      onError: s.setError,
      onNativeNotice: pushNativeNotices,
      onFork: s.fork,
      onSelectBranch: s.selectBranch,
      onRewindBranch: s.rewindBranch,
      onDeleteScene: openSceneDeletion,
      onModelSettings: actions.openModelSettings,
      onEditingChange: onSourceEditing,
      onAskHelper: actions.askSelectionHelper,
      onRegisterLore: actions.registerLoreSelection,
      onOpenChatBulkReplace: actions.openChatBulkReplace,
      onStartChanged,
      beginStoryUiAdmission: s.beginStoryUiAdmission,
      storyUiStyle: s.detail?.chat.settings.storyUiStyle,
      storyUiEnabled: Boolean(s.detail?.chat.settings.storyUi),
      botAssetsEnabled: effectiveBotAssetsEnabled,
      imageAliases: effectiveBotAssetsEnabled ? s.detail?.reader.imageAliases : undefined,
      isNativeWork: s.detail?.reader.isNativeWork,
      hasNarrativeGraph: s.detail?.reader.hasNarrativeGraph,
      hasWorkControls: Boolean(s.detail?.profile?.workSession?.fields.length),
      resolvedWorkPresentation,
      workPresentation: activeWorkPresentation,
      workVisualDefaults,
      customViewScriptRuntime,
      readComposerDraft,
      onApplyComposerPrefill,
      onOpenDirectingPanel,
    };
  }, [
    s.attachmentsReady,
    s.bot,
    s.persona,
    illustrationsCollapsed,
    s.detail?.assets,
    s.detail?.chat.botId,
    s.detail?.chat.settings.storyUi,
    s.detail?.chat.settings.storyUiStyle,
    s.detail?.reader.isNativeWork,
    s.detail?.reader.hasNarrativeGraph,
    s.detail?.reader.imageAliases,
    s.detail?.profile?.workSession?.fields.length,
    resolvedWorkPresentation,
    activeWorkPresentation,
    workVisualDefaults,
    customViewScriptRuntime,
    effectiveBotAssetsEnabled,
    refreshCurrentChat,
    s.onSceneContextSaved,
    s.setError,
    onStartChanged,
    pushNativeNotices,
    s.fork,
    s.selectBranch,
    s.rewindBranch,
    openSceneDeletion,
    actions,
    onSourceEditing,
    s.beginStoryUiAdmission,
    readComposerDraft,
    onApplyComposerPrefill,
    onOpenDirectingPanel,
  ]);

  const deletionDisabled = !!s.active || sourceEditing || sceneDeletionChatId === s.selected;
  const retryDisabled = s.reuseBlocked || optionsBusy;
  const storyUiRunActive =
    Boolean(s.active) || s.hasPendingRequest || s.submitting.includes(s.viewKey) || sourceEditing;
  const readerScenes = useMemo(
    () =>
      s.detail?.reader.isNativeWork
        ? s.sources.map((src) => ({ sourceId: src.id, text: src.text }))
        : undefined,
    [s.detail?.reader.isNativeWork, s.sources]
  );
  const sourceReaderVolatile = useMemo<SourceReaderVolatileEnv>(
    () => ({
      deletionDisabled,
      retryDisabled,
      nativeInteractionRevision: s.nativeInteractionRevision,
      storyUiRunActive,
      workState: workStateQuery.data?.workState,
      workStateReady,
      workControls: workStateQuery.data?.workControls,
      customViewMeta,
      readerScenes,
      onRunWorkScriptAction,
    }),
    [
      deletionDisabled,
      retryDisabled,
      s.nativeInteractionRevision,
      storyUiRunActive,
      workStateQuery.data?.workState,
      workStateReady,
      workStateQuery.data?.workControls,
      customViewMeta,
      readerScenes,
      onRunWorkScriptAction,
    ]
  );

  const effectiveVisualDensity = resolveEffectiveVisualDensity(visualDensity, workVisualDefaults);
  const vnStageEnabled = Boolean(
    s.detail?.reader.isNativeWork && effectiveBotAssetsEnabled && effectiveVisualDensity === 'vn'
  );
  const visibleSourceIds = useMemo(() => s.sources.map((source) => source.id), [s.sources]);
  const batchPresentationItems = useMemo<PackagePresentationBatchItem[]>(() => {
    if (!s.detail) return [];
    const revisions = s.detail.reader.presentationRevisions;
    const assetsFlag = effectiveBotAssetsEnabled ? 1 : 0;
    const items: PackagePresentationBatchItem[] = [];
    for (const entry of s.conversation) {
      if (entry.kind !== 'source') continue;
      const { source } = entry;
      const sourceRun = source.runId ? runsById.get(source.runId) : undefined;
      if (!sourceRun?.hasPackages) continue;
      const jobs = jobsBySource.get(source.id) ?? EMPTY_JOBS;
      const translation = resolveDisplayTranslationJob(source, jobs);
      items.push({
        source,
        translation,
        refreshKey: `${revisions[source.id] ?? ''}:${assetsFlag}`,
      });
    }
    return items;
  }, [s.detail, s.conversation, runsById, jobsBySource, effectiveBotAssetsEnabled]);
  const pendingBatchSourceIds = usePackagePresentationBatch(
    s.detail?.chat.id,
    batchPresentationItems
  );
  const workProseAttributes = useMemo(
    () => resolveWorkProseAttributes(resolvedWorkPresentation?.prose, workDesignEnabled),
    [resolvedWorkPresentation?.prose, workDesignEnabled]
  );
  const firstSourceIsFramelessLauncher = useMemo(
    () =>
      Boolean(
        firstSource &&
          extractStandaloneCustomViewTag(firstSource.text, activeWorkPresentation?.views) !== null
      ),
    [firstSource, activeWorkPresentation?.views]
  );
  const hasPendingOrFailedTurn = useMemo(
    () => s.conversation.some((entry) => entry.kind === 'pending'),
    [s.conversation]
  );
  const showWorkControlsTurn0Banner = Boolean(
    activeChatId &&
      !sourceEditing &&
      !(compact && focus) &&
      s.detail?.reader.isNativeWork &&
      s.detail.profile?.workSession?.fields.length &&
      hasAuthoredOpening &&
      (customViewMeta?.turnNumber ?? 0) === 0 &&
      !s.active &&
      !s.hasPendingRequest &&
      !hasPendingOrFailedTurn &&
      !firstSourceIsFramelessLauncher
  );

  return (
    <VisualStageProvider
      scrollportRef={s.reader}
      sourceIds={visibleSourceIds}
      vnStageEnabled={vnStageEnabled}
      stageStyleOverride={workDesignEnabled ? resolvedWorkPresentation?.stage : undefined}
    >
      <div
        className={`reader-stage ${!compact && showSceneNavigator && s.detail?.reader.navigation.length ? 'has-scenes' : ''}`}
        data-work-reader-stage=""
      >
        <WorkCustomStyleMount
          workPresentation={activeWorkPresentation}
          workDesignEnabled={workDesignEnabled}
          botAssetsEnabled={effectiveBotAssetsEnabled}
        />
        <ThemeBackground />
        {s.detail?.chat.id === s.selected && s.attachmentsReady && s.bot && (
          <ReaderGallery key={`gallery:${s.viewKey}`} bot={s.bot} persona={s.persona} />
        )}
        {activeChatId &&
        !sourceEditing &&
        s.detail?.reader.isNativeWork &&
        effectiveBotAssetsEnabled &&
        activeWorkPresentation?.audio?.tracks?.length ? (
          <WorkAudioPlayer
            chatId={activeChatId}
            headRevision={activeHeadRevision}
            audio={activeWorkPresentation.audio}
            sources={s.sources}
            headWorkStateRevision={workStateQuery.data?.workStateRevision ?? 0}
            workStateBgm={
              typeof workStateQuery.data?.workState?.bgm === 'string'
                ? workStateQuery.data.workState.bgm
                : workStateQuery.data?.workState && 'bgm' in workStateQuery.data.workState
                  ? null
                  : undefined
            }
          />
        ) : null}
        {activeChatId && !sourceEditing ? (
          <SceneBgmPlayer
            chatId={activeChatId}
            hasScenes={s.sources.length > 0}
            hasWorkAudio={Boolean(
              s.detail?.reader.isNativeWork &&
                effectiveBotAssetsEnabled &&
                activeWorkPresentation?.audio?.tracks?.length
            )}
          />
        ) : null}
        {activeChatId &&
        !sourceEditing &&
        s.detail?.reader.isNativeWork &&
        workDesignEnabled &&
        activeWorkPresentation?.views?.some((view) => view.placement === 'stage') ? (
          <WorkStageLayer
            chatId={activeChatId}
            views={activeWorkPresentation.views}
            workViewCss={activeWorkPresentation.css?.viewCss}
            workControls={workStateQuery.data?.workControls}
            workState={workStateQuery.data?.workState}
            workStateReady={workStateReady}
            viewMeta={customViewMeta}
            scriptRuntime={customViewScriptRuntime}
            imageAliases={effectiveBotAssetsEnabled ? s.detail.reader.imageAliases : undefined}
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
        s.detail?.reader.risuOnboarding?.floatingButton ? (
          <RisuOnboardingFloatingButton
            chatId={activeChatId}
            onboarding={s.detail.reader.risuOnboarding}
            refreshKey={`${s.detail.chat.settingsRevision}:${s.detail.reader.cursor}:${effectiveBotAssetsEnabled ? 1 : 0}`}
            onOpen={() => actions.openChatTool('onboarding')}
          />
        ) : null}
        <div
          ref={s.reader}
          className="reader-scrollport"
          data-reader-scrollport
          onScroll={onReaderScroll}
        >
          <section
            ref={readerContent}
            className={`reader${s.selected && !s.detail ? ' reader-awaiting' : s.selected && s.readerLoading ? ' reader-transitioning' : ''}`}
            aria-label={'원고'}
            aria-busy={!!s.selected && s.readerLoading}
            {...workProseAttributes}
          >
            {!s.selected ? (
              (() => {
                const botCount = s.library
                  ? s.library.contents.filter(
                      (item) =>
                        canUseContentAs(item, 'bot') && libraryCategory(s.library!, item) === 'bot'
                    ).length
                  : 0;
                if (
                  s.library !== null &&
                  s.chatsLoaded &&
                  (botCount === 0 || s.chats.length === 0)
                ) {
                  return (
                    <OnboardingWelcome
                      hasModels={s.library.models.length > 0}
                      mainReady={mainAvailable}
                      botCount={botCount}
                      chatCount={s.chats.length}
                      onOpenConnections={() => actions.openSettingsTab('connections', 'providers')}
                      onOpenModels={actions.openModelSettings}
                      onCreateNativeWork={actions.openNewNativeWork}
                      onInstallStarterWork={() => actions.installStarterWork()}
                      onShowLibrary={() => actions.showLibrary()}
                      onOpenPromptLibrary={() => actions.showLibrary('prompts')}
                      onNewStory={() => actions.newStory()}
                      onOpenGuide={actions.openOnboardingGuide}
                    />
                  );
                }
                return (
                  <EmptyState
                    size="page"
                    className="reader-empty"
                    icon={BookOpen}
                    title={'어떤 채팅을 시작할까요?'}
                    actions={
                      <>
                        <button type="button" onClick={() => actions.newStory()}>
                          {'새 채팅'}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => actions.showLibrary()}
                        >
                          {'서재 둘러보기'}
                        </button>
                        <div className="reader-empty-guide">
                          <button
                            type="button"
                            className="ghost"
                            data-testid="open-onboarding-guide"
                            onClick={actions.openOnboardingGuide}
                          >
                            {'우이모리 시작 안내'}
                          </button>
                        </div>
                      </>
                    }
                  />
                );
              })()
            ) : !s.detail ? (
              <ReaderLoadingState
                key={s.viewKey}
                loading={s.readerLoading}
                error={s.readerLoadError}
                onRetry={() => void s.refresh(s.selected).catch(() => {})}
              />
            ) : (
              <SourceReaderEnvContext value={sourceReaderEnv}>
                <SourceReaderVolatileContext value={sourceReaderVolatile}>
                  <PackagePresentationBatchProvider value={pendingBatchSourceIds}>
                    {!(compact && focus) &&
                      (s.profileAsset ||
                        (s.sources.length > 0 &&
                          s.attachmentsReady &&
                          s.bot &&
                          contentPortraitUrl(s.bot))) && (
                        <div
                          className="story-context"
                          data-fallback={s.profileAsset ? undefined : true}
                        >
                          <ReaderPortraitButton
                            url={s.profileAsset?.url ?? contentPortraitUrl(s.bot)}
                            title={s.bot?.title ?? s.profileAsset?.title ?? '등장인물'}
                          >
                            {s.profileAsset ? (
                              <img
                                className="profile-asset"
                                data-testid="profile-asset"
                                src={s.profileAsset.url}
                                alt={s.profileAsset.description || s.profileAsset.title}
                              />
                            ) : (
                              <ContentAvatar content={s.bot} fullSize />
                            )}
                          </ReaderPortraitButton>
                          {s.bot && <strong className="reader-bot-name">{s.bot.title}</strong>}
                        </div>
                      )}
                    {!s.connected &&
                      !s.detail?.reader.activity?.some((item) =>
                        ['queued', 'running'].includes(item.status)
                      ) && (
                        <p className="connection-note" role="status">
                          {'연결을 다시 확인하는 중이에요.'}
                        </p>
                      )}
                    {s.detail.reader.risuOnboarding?.pending && (
                      <RisuOnboardingBanner
                        onboarding={s.detail.reader.risuOnboarding}
                        onOpen={() => actions.openChatTool('onboarding')}
                      />
                    )}
                    {showWorkControlsTurn0Banner &&
                      activeChatId &&
                      s.detail.profile?.workSession && (
                        <WorkStartControlsBanner
                          chatId={activeChatId}
                          workSession={s.detail.profile.workSession}
                          onEditWorkControls={() => actions.showSidePanel('directing', 'work')}
                        />
                      )}
                    {!s.sources.length && !s.visibleRuns.length && !s.active && (
                      <div className="first-scene">
                        {s.bot && contentPortraitUrl(s.bot) && (
                          <ContentAvatar content={s.bot} className="first-scene-avatar" fullSize />
                        )}
                        <h2>{'첫 장면을 들려주세요.'}</h2>
                        {s.detail?.profile?.workSession?.fields.length ? (
                          <WorkStartSummaryCard
                            chatId={s.detail.chat.id}
                            workSession={s.detail.profile.workSession}
                            onEditWorkControls={() => actions.showSidePanel('directing', 'work')}
                          />
                        ) : null}
                        {emptyStartSelection && s.detail && (
                          <>
                            <button
                              type="button"
                              className="secondary first-scene-start-button"
                              onClick={() => setEmptyStartPickerOpen(true)}
                            >
                              <ListRestart size={16} aria-hidden="true" />
                              {'첫 메시지 고르기'}
                            </button>
                            <PackageStartPicker
                              open={emptyStartPickerOpen}
                              onClose={() => setEmptyStartPickerOpen(false)}
                              chatId={s.detail.chat.id}
                              selection={emptyStartSelection}
                              refresh={refreshCurrentChat}
                              onError={s.setError}
                            />
                          </>
                        )}
                      </div>
                    )}
                    <ReaderPages
                      detail={s.detail}
                      head={s.detail?.chat.headRevision ?? null}
                      onSelect={s.chooseSource}
                    />
                    {s.conversation.map((entry) => {
                      if (entry.kind === 'source') {
                        const { source, index } = entry;
                        const sourceRun = source.runId ? runsById.get(source.runId) : undefined;
                        return (
                          <RegionErrorBoundary
                            key={source.id}
                            label={'장면'}
                            presentation="inline"
                            resetKey={`${source.id}:${source.hash}:${s.detail!.reader.presentationRevisions[source.id] ?? ''}`}
                          >
                            <StoryReaderSceneRow
                              source={source}
                              focusReading={compact && focus}
                              index={index + (s.detail?.reader?.start ?? 0)}
                              sceneNumber={navNumberById.get(source.id)}
                              jobs={jobsBySource.get(source.id) ?? EMPTY_JOBS}
                              illustrations={
                                illustrationsBySource.get(source.id) ?? EMPTY_ILLUSTRATIONS
                              }
                              activities={activitiesBySource.get(source.id) ?? EMPTY_ACTIVITIES}
                              latest={source.id === s.detail!.chat.headRevision}
                              readerTarget={
                                s.readerTarget?.sourceId === source.id ? s.readerTarget : undefined
                              }
                              branchInfo={s.detail!.reader.branchTree?.[source.id]}
                              run={sourceRun}
                              canChangePackageStart={!!s.detail!.reader.canChangePackageStart}
                              isHead={source.id === s.detail!.chat.headRevision}
                              settingsRevision={s.detail!.chat.settingsRevision}
                              profileRevision={s.detail!.profile?.revision}
                              personaTitle={s.persona?.title}
                              presentationRefreshKey={`${s.detail!.reader.presentationRevisions[source.id] ?? ''}:${effectiveBotAssetsEnabled ? 1 : 0}`}
                              canReuse={source.runId ? s.canReuseRun(source.runId) : false}
                              isPendingEdited={
                                source.runId !== null && s.pendingEditedRunId === source.runId
                              }
                              connected={s.connected}
                              generate={generate}
                              onCheckPendingRequest={onCheckPendingRequest}
                              onRefresh={refreshCurrentChat}
                              onError={s.setError}
                              onInspect={actions.inspectRun}
                            />
                          </RegionErrorBoundary>
                        );
                      }
                      const { run } = entry;
                      if (canDismissReaderRun(run))
                        return (
                          <CancelledRun
                            key={run.id}
                            run={run}
                            disabled={s.reuseBlocked || optionsBusy}
                            onAcceptPartial={
                              run.canAcceptPartial &&
                              s.canReuseRun(run.id) &&
                              canAcceptPartialRunAtHead(run, {
                                headRevision: s.detail!.chat.headRevision,
                                headSourceHash: s.detail!.reader.headSourceHash,
                                hasActiveRun: Boolean(s.active),
                              })
                                ? () => {
                                    void s.acceptPartialRun(run.id);
                                  }
                                : undefined
                            }
                            onRetry={
                              s.canReuseRun(run.id) ? () => void generate(run.id) : undefined
                            }
                            onSubmit={
                              s.canReuseRun(run.id) ? (text) => generate(run.id, text) : undefined
                            }
                            onConfirm={
                              s.pendingEditedRunId === run.id
                                ? () => actions.submitRequest(true)
                                : undefined
                            }
                            onDismiss={() => s.dismissCancelledRun(run.id)}
                            onHistory={() => actions.inspectRun(run.id)}
                          />
                        );
                      return (
                        <article
                          className="pending-turn"
                          key={run.id}
                          data-testid="pending-run"
                          data-run-id={run.id}
                          ref={(node) => {
                            if (node && runFailed(run.status)) {
                              const observer = pendingObserver.current;
                              observer?.observe(node);
                              return () => observer?.unobserve(node);
                            }
                          }}
                        >
                          <RequestMessage
                            runId={run.id}
                            request={run.request}
                            images={run.snapshot.requestImages}
                            disabled={s.reuseBlocked || optionsBusy}
                            editHint={'수정한 요청을 현재 설정으로 다시 실행해요.'}
                            onSubmit={
                              s.canReuseRun(run.id) ? (text) => generate(run.id, text) : undefined
                            }
                            onConfirm={
                              s.pendingEditedRunId === run.id
                                ? () => actions.submitRequest(true)
                                : undefined
                            }
                          />
                          <div className="run-outcome">
                            <TurnActivity
                              run={run}
                              jobs={[]}
                              activities={s.detail!.reader.activity ?? []}
                              connected={s.connected}
                              revision={s.detail!.reader.cursor}
                              refresh={() => s.refresh(s.selected)}
                              onError={s.setError}
                              onInspect={actions.inspectRun}
                            />
                            <ResponseDisplay
                              storyUiStyle={s.detail!.chat.settings.storyUiStyle}
                              isNativeWork={Boolean(s.detail!.reader.isNativeWork)}
                              imageAliases={
                                !effectiveBotAssetsEnabled
                                  ? undefined
                                  : s.detail!.reader.isNativeWork
                                    ? run.imageAliases
                                    : s.detail!.reader.imageAliases
                              }
                              botAssetsEnabled={effectiveBotAssetsEnabled}
                              mode={responseDisplay}
                              taskKind="main"
                              taskId={run.id}
                              taskStatus={run.status}
                              executionMode={run.executionMode}
                              executionProtocol={run.executionProtocol}
                            />
                            {runFailed(run.status) && (
                              <RetryFailure
                                onAcceptPartial={
                                  run.canAcceptPartial &&
                                  s.canReuseRun(run.id) &&
                                  canAcceptPartialRunAtHead(run, {
                                    headRevision: s.detail!.chat.headRevision,
                                    headSourceHash: s.detail!.reader.headSourceHash,
                                  })
                                    ? () => {
                                        void s.acceptPartialRun(run.id);
                                      }
                                    : undefined
                                }
                                partialText={run.partialText}
                                onRejudge={
                                  run.canRejudge && s.canReuseRun(run.id)
                                    ? () => {
                                        void generate(run.id, undefined, true);
                                      }
                                    : undefined
                                }
                                status={run.status}
                                error={run.error}
                                rejection={run.rejection}
                                disabled={s.reuseBlocked || optionsBusy}
                                onRetry={
                                  s.canReuseRun(run.id)
                                    ? () => {
                                        void generate(run.id);
                                      }
                                    : undefined
                                }
                                onSettings={(target) => {
                                  if (target.scope === 'app') actions.openSettingsTab(target.tab);
                                  else actions.openChatSettings(target.section);
                                }}
                                onDetails={() => actions.inspectRun(run.id)}
                                onHistory={() => actions.inspectRun('')}
                              />
                            )}
                          </div>
                        </article>
                      );
                    })}
                    <ReaderPages
                      detail={s.detail}
                      head={s.detail?.chat.headRevision ?? null}
                      onSelect={s.chooseSource}
                      end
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
