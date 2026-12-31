import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { storyEndpoints } from '#contracts';
import type { DirectingSection } from '../story/DirectingPanel.js';
import { type Asset } from '../../../core/product.js';
import { callEndpoint } from '../../lib/api.js';
import { queryKeys } from '../../lib/query-client.js';
import type { ReaderRun } from '../../../core/types.js';
import { ReaderGallery } from '../reader/ReaderGallery.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { applyComposerPrefillText } from '../story/composer-draft.js';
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
import {
  type SourceReaderEnv,
  type SourceReaderVolatileEnv,
} from '../reader/SourceReaderEnvContext.js';
import { usePresentation } from './PresentationContext.js';
import { useFocusReading } from './FocusReadingContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';

const EMPTY_ASSETS: Asset[] = [];

export function useStoryReaderRuntime(
  effectiveBotAssetsEnabled: boolean,
  runsById: ReadonlyMap<string, ReaderRun>,
  refreshCurrentChat: () => Promise<void>
) {
  const {
    story,
    sourceEditing,
    onSourceEditing,
    optionsBusy,
    sceneDeletion,
    openSceneDeletion,
    pushNativeNotices,
    resolvedWorkPresentation,
    workVisualDefaults,
  } = useStoryContext();
  const { compact, illustrationsCollapsed } = usePresentation();
  const { focus, setFocus } = useFocusReading();
  const queryClient = useQueryClient();
  const actions = useWorkspaceActions();
  const sceneDeletionChatId = sceneDeletion?.chatId;
  const onStartChanged = useStableHandler(() => story.setNotice('첫 메시지를 바꿨어요.'));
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
  const activeWorkPresentation = story.detail?.reader.workPresentation;
  const activeChatId = story.detail?.chat.id;
  const activeHeadRevision = story.detail?.chat.headRevision ?? null;
  const shouldLoadWorkState = Boolean(
    activeChatId &&
      story.detail?.reader.isNativeWork &&
      (activeWorkPresentation?.views?.length ||
        activeWorkPresentation?.audio?.tracks?.length ||
        activeWorkPresentation?.scripts?.modules.length ||
        story.detail?.profile?.workSession?.fields.length)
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

  const customViewScriptRuntime = useMemo<CustomViewScriptRuntimeEnv | undefined>(() => {
    if (!activeWorkPresentation?.scripts?.modules.length) return undefined;
    return {
      workId: story.detail?.chat.botId ?? story.bot?.id ?? '',
      workTitle: story.bot?.title ?? '',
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
  }, [activeWorkPresentation, story.detail?.chat.botId, story.bot?.id, story.bot?.title]);

  const firstSource = story.sources[0];
  const firstRun = firstSource?.runId ? runsById.get(firstSource.runId) : undefined;
  const hasAuthoredOpening = firstRun?.packageStart?.mode === 'authored';
  const authoredOpeningId = hasAuthoredOpening ? (firstRun?.packageStart?.startId ?? null) : null;
  const authoredOpeningFallbackTitle = hasAuthoredOpening
    ? (firstRun?.packageStart?.title ?? null)
    : null;
  const customViewMeta = useMemo<CustomViewMetaContext | undefined>(() => {
    if (!story.detail?.reader.isNativeWork) return undefined;
    const openingTitle = authoredOpeningId
      ? (activeWorkPresentation?.openings?.find((o) => o.id === authoredOpeningId)?.title ??
        authoredOpeningFallbackTitle)
      : null;
    const sceneCount = story.detail.reader.total ?? story.sources.length;
    const turnNumber = Math.max(0, sceneCount - (hasAuthoredOpening ? 1 : 0));
    const bgm =
      typeof workStateQuery.data?.workState?.bgm === 'string'
        ? workStateQuery.data.workState.bgm
        : null;
    const latestScene = story.sources.at(-1);
    const recentScenes = story.sources.slice(-3).map((src) => ({
      sourceId: src.id,
      text: src.text,
    }));
    return {
      canChangeOpening: Boolean(story.detail.reader.canChangePackageStart),
      openingId: authoredOpeningId,
      openingTitle,
      userName: story.persona?.title?.trim() || 'User',
      sceneCount,
      turnNumber,
      bgm,
      openings: activeWorkPresentation?.openings ?? [],
      sceneText: latestScene?.text ?? '',
      recentScenes,
    };
  }, [
    story.detail?.reader.isNativeWork,
    story.detail?.reader.canChangePackageStart,
    story.detail?.reader.total,
    story.sources,
    hasAuthoredOpening,
    authoredOpeningId,
    authoredOpeningFallbackTitle,
    activeWorkPresentation?.openings,
    story.persona?.title,
    workStateQuery.data?.workState?.bgm,
  ]);

  const sourceReaderEnv = useMemo<SourceReaderEnv>(() => {
    const portrait =
      story.attachmentsReady && story.bot ? (
        <ReaderGallery scene bot={story.bot} persona={story.persona} />
      ) : undefined;
    const requestPersona =
      story.attachmentsReady && story.bot && story.persona ? (
        <ReaderGallery requestPersona bot={story.bot} persona={story.persona} />
      ) : undefined;
    return {
      botId: story.detail?.chat.botId ?? story.bot?.id,
      portrait,
      requestPersona,
      illustrationsCollapsed,
      assets: story.detail?.assets ?? EMPTY_ASSETS,
      refresh: refreshCurrentChat,
      onSceneContextSaved: story.onSceneContextSaved,
      onError: story.setError,
      onNativeNotice: pushNativeNotices,
      onFork: story.fork,
      onSelectBranch: story.selectBranch,
      onRewindBranch: story.rewindBranch,
      onDeleteScene: openSceneDeletion,
      onModelSettings: actions.openModelSettings,
      onEditingChange: onSourceEditing,
      onAskHelper: actions.askSelectionHelper,
      onRegisterLore: actions.registerLoreSelection,
      onOpenChatBulkReplace: actions.openChatBulkReplace,
      onStartChanged,
      beginStoryUiAdmission: story.beginStoryUiAdmission,
      storyUiStyle: story.detail?.chat.settings.storyUiStyle,
      storyUiEnabled: Boolean(story.detail?.chat.settings.storyUi),
      botAssetsEnabled: effectiveBotAssetsEnabled,
      imageAliases: effectiveBotAssetsEnabled ? story.detail?.reader.imageAliases : undefined,
      isNativeWork: story.detail?.reader.isNativeWork,
      hasNarrativeGraph: story.detail?.reader.hasNarrativeGraph,
      hasWorkControls: Boolean(story.detail?.profile?.workSession?.fields.length),
      resolvedWorkPresentation,
      workPresentation: activeWorkPresentation,
      workVisualDefaults,
      customViewScriptRuntime,
      readComposerDraft,
      onApplyComposerPrefill,
      onOpenDirectingPanel,
    };
  }, [
    story.attachmentsReady,
    story.bot,
    story.persona,
    illustrationsCollapsed,
    story.detail?.assets,
    story.detail?.chat.botId,
    story.detail?.chat.settings.storyUi,
    story.detail?.chat.settings.storyUiStyle,
    story.detail?.reader.isNativeWork,
    story.detail?.reader.hasNarrativeGraph,
    story.detail?.reader.imageAliases,
    story.detail?.profile?.workSession?.fields.length,
    resolvedWorkPresentation,
    activeWorkPresentation,
    workVisualDefaults,
    customViewScriptRuntime,
    effectiveBotAssetsEnabled,
    refreshCurrentChat,
    story.onSceneContextSaved,
    story.setError,
    onStartChanged,
    pushNativeNotices,
    story.fork,
    story.selectBranch,
    story.rewindBranch,
    openSceneDeletion,
    actions,
    onSourceEditing,
    story.beginStoryUiAdmission,
    readComposerDraft,
    onApplyComposerPrefill,
    onOpenDirectingPanel,
  ]);

  const deletionDisabled =
    !!story.active || sourceEditing || sceneDeletionChatId === story.selected;
  const retryDisabled = story.reuseBlocked || optionsBusy;
  const storyUiRunActive =
    Boolean(story.active) ||
    story.hasPendingRequest ||
    story.submitting.includes(story.viewKey) ||
    sourceEditing;
  const readerScenes = useMemo(
    () =>
      story.detail?.reader.isNativeWork
        ? story.sources.map((src) => ({ sourceId: src.id, text: src.text }))
        : undefined,
    [story.detail?.reader.isNativeWork, story.sources]
  );
  const sourceReaderVolatile = useMemo<SourceReaderVolatileEnv>(
    () => ({
      deletionDisabled,
      retryDisabled,
      nativeInteractionRevision: story.nativeInteractionRevision,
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
      story.nativeInteractionRevision,
      storyUiRunActive,
      workStateQuery.data?.workState,
      workStateReady,
      workStateQuery.data?.workControls,
      customViewMeta,
      readerScenes,
      onRunWorkScriptAction,
    ]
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
    () => story.conversation.some((entry) => entry.kind === 'pending'),
    [story.conversation]
  );
  const showWorkControlsTurn0Banner = Boolean(
    activeChatId &&
      !sourceEditing &&
      !(compact && focus) &&
      story.detail?.reader.isNativeWork &&
      story.detail.profile?.workSession?.fields.length &&
      hasAuthoredOpening &&
      (customViewMeta?.turnNumber ?? 0) === 0 &&
      !story.active &&
      !story.hasPendingRequest &&
      !hasPendingOrFailedTurn &&
      !firstSourceIsFramelessLauncher
  );

  return {
    sourceReaderEnv,
    sourceReaderVolatile,
    showWorkControlsTurn0Banner,
    headWorkStateRevision: workStateQuery.data?.workStateRevision ?? 0,
  };
}
