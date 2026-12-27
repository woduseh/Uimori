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
import { useFocusReading } from './SceneNavContext.js';
import { useStoryContext } from './StoryContext.js';
import { useWorkspaceActions } from './WorkspaceNavContext.js';

const EMPTY_ASSETS: Asset[] = [];

export function useStoryReaderRuntime(
  effectiveBotAssetsEnabled: boolean,
  runsById: ReadonlyMap<string, ReaderRun>,
  refreshCurrentChat: () => Promise<void>
) {
  const {
    s,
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
  const onStartChanged = useStableHandler(() => s.setNotice('첫 메시지를 바꿨어요.'));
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

  return {
    sourceReaderEnv,
    sourceReaderVolatile,
    showWorkControlsTurn0Banner,
    headWorkStateRevision: workStateQuery.data?.workStateRevision ?? 0,
  };
}
