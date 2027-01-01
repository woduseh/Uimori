import type { StoryUiSegment } from '#story-ui/scan';
import {
  type CSSProperties,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Illustration } from '../../../core/illustration.js';
import {
  scanCustomViewTags,
  type CustomViewMetaContext,
  type NativeCustomViewDefinition,
  type ParsedCustomViewOccurrence,
} from '../../../core/custom-views.js';
import {
  canContinueTranslation,
  canRejudgeTranslation,
} from '../../../core/translation-recovery.js';
import {
  compileReadingMarkdown,
  isSafeReadingImageUrl,
  type ReadingMediaSlot,
} from '../../../core/reading-markdown.js';
import type { Asset } from '../../../core/product.js';
import type { Job, Source } from '../../../core/types.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { CustomViewSurface } from './CustomViewSurface.js';
import { LazyReaderSelectionTools } from './LazyReaderSelectionTools.js';
import { LegacyStoryUi, LazyStoryUi } from './LazyStoryUi.js';
import {
  PackagePresentationIssues,
  type usePackagePresentation,
} from '../library/PackagePresentation.js';
import { Prose } from './Prose.js';
import type { ReaderRevisionTarget } from './ReaderSelectionTools.js';
import { RisuMessageSurface } from './RisuMessageSurface.js';
import type { IllustrationSlotResolution } from './risu-message-surface.js';
import { hasStoryUi, parseStoryUiSync } from './story-ui-parser.js';
import { StreamingResponse } from './StreamingResponse.js';
import { LoadingState } from '../../ui/LoadingState.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';
import { useIllustrationLayout } from '../illustration/useIllustrationLayout.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';
import { AuxiliaryError, JobActions, activeJob, jobTitle, retryable } from './SceneJobWidgets.js';
import type { ReaderMode } from './scene-text-draft.js';
import { useSourceReaderEnv, useSourceReaderVolatile } from './SourceReaderEnvContext.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { translationPlaceholderMessages } from './source-reader-dom.js';
import type { createNativeRisuAction } from './native-risu-action.js';
import { useOptionalPresentation } from '../workspace/PresentationContext.js';
import { InlineBeatCut } from './visuals/InlineBeatCut.js';
import { NativeFigure } from './visuals/NativeFigure.js';
import { SceneDivider } from './visuals/SceneDivider.js';
import { useVisualStageActions } from './visuals/VisualStageContext.js';
import {
  classifyMediaSlotDisplay,
  hasRenderableStage,
  matchMediaSlotsToBeats,
  mergeResolvedReaderPresentation,
  resolveEffectiveFigureScale,
  resolveEffectiveFigureStyle,
  resolveEffectiveStageStyle,
  resolveEffectiveVisualDensity,
  shouldEnableWorkDialogue,
} from './visuals/visual-state.js';
import './visuals/reader-visuals.css';

const EMPTY_IMAGE_ALIASES: Record<string, string> = {};

export const SceneProseBody = memo(function SceneProseBody({
  source,
  mode,
  latest,
  hasPackages,
  presentation,
  nativeAction,
  editor,
  pending,
  translation,
  displayTranslation,
  validTranslation,
  translationOutdated,
  translationLoading,
  blocks,
  translationBlocks,
  illustrations,
  assets,
  jobs,
  displayJobs,
  hasActivityNode,
  revisionTarget,
  bookmarkRef,
  onAskHelper,
  onRetranslate,
  onSwitchMode,
  onApplyRevision,
  onRefresh,
  onReportActionError,
}: {
  source: Source;
  mode: ReaderMode;
  latest?: boolean;
  hasPackages: boolean;
  presentation: ReturnType<typeof usePackagePresentation>;
  nativeAction: ReturnType<typeof createNativeRisuAction>;
  editor: ReaderMode | null;
  pending: string;
  translation?: Job;
  displayTranslation?: Job;
  validTranslation?: Job['result'];
  translationOutdated: boolean;
  translationLoading: boolean;
  blocks: NonNullable<Source['blocks']>;
  translationBlocks: NonNullable<Source['blocks']>;
  illustrations: Illustration[];
  assets: Asset[];
  jobs: Job[];
  displayJobs: Job[];
  hasActivityNode: boolean;
  revisionTarget: ReaderRevisionTarget | null;
  bookmarkRef: RefObject<{ add: () => void } | null>;
  onAskHelper?: (sourceId: string, text: string) => void;
  onRetranslate: () => void;
  onSwitchMode: (next: ReaderMode) => void;
  onApplyRevision: (req: SelectionRevisionTarget, text: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onReportActionError: (error: string | null) => void;
}) {
  const {
    botId,
    illustrationsCollapsed = false,
    onRegisterLore,
    beginStoryUiAdmission,
    storyUiStyle,
    storyUiEnabled,
    botAssetsEnabled = true,
    imageAliases: envImageAliases,
    isNativeWork = false,
    hasWorkControls = false,
    resolvedWorkPresentation,
    workPresentation,
    workVisualDefaults: envWorkVisualDefaults,
    customViewScriptRuntime,
    readComposerDraft,
    onApplyComposerPrefill,
    onOpenDirectingPanel,
  } = useSourceReaderEnv();
  const readerPresentation = useOptionalPresentation();
  const visualDensity = readerPresentation?.visualDensity ?? 'work';
  const visualScale = readerPresentation?.visualScale ?? 'md';
  const hasExplicitVisualScale = readerPresentation?.hasExplicitVisualScale ?? false;
  const workDesignEnabled = readerPresentation?.workDesignEnabled ?? true;
  const readingPrefs = readerPresentation?.reading;
  const visualStage = useVisualStageActions();
  const {
    storyUiRunActive = false,
    workState,
    workStateReady = true,
    workControls,
    customViewMeta,
    readerScenes,
    onRunWorkScriptAction,
  } = useSourceReaderVolatile();
  const readingContent = useRef<HTMLDivElement>(null);
  const [streamingTranslationJob, setStreamingTranslationJob] = useState('');
  const translationStreaming =
    translation?.status === 'running' && streamingTranslationJob === translation.id;

  const projected = presentation?.data;
  const visualScene = projected?.visualScene;
  const effectiveWorkDefaults = useMemo(() => {
    const sceneDefaults = visualScene?.workVisualDefaults;
    if (!envWorkVisualDefaults && !sceneDefaults) return undefined;
    return {
      ...sceneDefaults,
      ...envWorkVisualDefaults,
      ...(sceneDefaults?.stage || envWorkVisualDefaults?.stage
        ? { stage: { ...sceneDefaults?.stage, ...envWorkVisualDefaults?.stage } }
        : {}),
      ...(sceneDefaults?.figure || envWorkVisualDefaults?.figure
        ? { figure: { ...sceneDefaults?.figure, ...envWorkVisualDefaults?.figure } }
        : {}),
    };
  }, [envWorkVisualDefaults, visualScene?.workVisualDefaults]);
  const effectiveReaderPresentation = useMemo(
    () =>
      mergeResolvedReaderPresentation(
        resolvedWorkPresentation,
        visualScene?.resolvedReaderPresentation
      ),
    [resolvedWorkPresentation, visualScene?.resolvedReaderPresentation]
  );
  const effectiveVisualDensity = resolveEffectiveVisualDensity(
    visualDensity,
    effectiveWorkDefaults
  );
  const effectiveFigureScale = resolveEffectiveFigureScale(
    { scale: visualScale, hasExplicitScale: hasExplicitVisualScale },
    effectiveWorkDefaults
  );
  const effectiveFigureStyle = workDesignEnabled
    ? resolveEffectiveFigureStyle(effectiveWorkDefaults)
    : 'plain';
  const effectiveStageStyle = resolveEffectiveStageStyle(
    effectiveWorkDefaults,
    effectiveReaderPresentation?.stage
  );
  const workDialogueEnabled = shouldEnableWorkDialogue(
    effectiveReaderPresentation?.prose,
    workDesignEnabled,
    readingPrefs?.settings.emphasis ?? 'off',
    readingPrefs?.hasExplicit ?? false
  );
  const translationText = validTranslation?.text ?? '';
  const showingOriginalDuringTranslation =
    mode === 'translation' && !validTranslation && translationLoading && !translationStreaming;
  const effectiveMode: ReaderMode = showingOriginalDuringTranslation ? 'original' : mode;
  const disableBotAssets = !botAssetsEnabled || projected?.botAssetsDisabled === true;
  const sceneStageActive =
    effectiveVisualDensity === 'vn' && !disableBotAssets && hasRenderableStage(visualScene);

  useEffect(() => {
    if (!isNativeWork) return;
    visualStage.registerScene(source.id, disableBotAssets ? undefined : visualScene);
    return () => {
      visualStage.unregisterScene(source.id);
    };
  }, [isNativeWork, source.id, visualScene, disableBotAssets, visualStage]);
  const allowedImageUrls = useMemo(() => {
    const urls = assets
      .filter(
        (asset) =>
          asset.chatId === source.chatId &&
          asset.allowedUse !== 'profile' &&
          (!disableBotAssets || !asset.packageOwner)
      )
      .map((asset) => asset.url);
    if (!disableBotAssets && projected?.allowedImageUrls?.length) {
      for (const url of projected.allowedImageUrls) urls.push(url);
    }
    return urls;
  }, [assets, source.chatId, disableBotAssets, projected?.allowedImageUrls]);
  const imageAliases = disableBotAssets
    ? undefined
    : isNativeWork
      ? (projected?.imageAliases ?? EMPTY_IMAGE_ALIASES)
      : (projected?.imageAliases ?? envImageAliases);
  const unresolvedImagePolicy = isNativeWork ? ('omit' as const) : ('literal' as const);
  const risuHtmlDisplay =
    !translationStreaming &&
    projected?.format === 'risu-html' &&
    (effectiveMode === 'original' ||
      (!!validTranslation && projected.translation?.html !== undefined));
  const plainBlockDisplay = !risuHtmlDisplay && !translationStreaming;
  const canonicalText = effectiveMode === 'original' ? source.text : translationText;
  const canonicalBlocks = effectiveMode === 'original' ? blocks : translationBlocks;
  const sceneViewMeta = useMemo<CustomViewMetaContext | undefined>(() => {
    if (!customViewMeta) return undefined;
    const idx = readerScenes?.findIndex((item) => item.sourceId === source.id) ?? -1;
    const recentScenes =
      idx >= 0 && readerScenes
        ? readerScenes
            .slice(Math.max(0, idx - 2), idx + 1)
            .map((item) =>
              item.sourceId === source.id ? { sourceId: item.sourceId, text: canonicalText } : item
            )
        : [{ sourceId: source.id, text: canonicalText }];
    return {
      ...customViewMeta,
      sceneText: canonicalText,
      recentScenes,
    };
  }, [customViewMeta, readerScenes, source.id, canonicalText]);
  const storyUiBlocks = useCallback(
    (text: string): StoryUiSegment[] =>
      hasStoryUi(text) ? parseStoryUiSync(text).filter((part) => part.kind !== 'prose') : [],
    []
  );
  const originalStorySegments = useMemo(
    () => storyUiBlocks(source.text),
    [source.text, storyUiBlocks]
  );
  const canonicalStorySegments = useMemo(
    () => (canonicalText === source.text ? originalStorySegments : storyUiBlocks(canonicalText)),
    [canonicalText, source.text, originalStorySegments, storyUiBlocks]
  );
  const customViewsByTag = useMemo(() => {
    const map = new Map<string, NativeCustomViewDefinition>();
    if (!workDesignEnabled || !workPresentation?.views?.length) return map;
    for (const view of workPresentation.views) {
      map.set(view.tag, view);
    }
    return map;
  }, [workDesignEnabled, workPresentation?.views]);
  const allowedCustomViewTags = useMemo(
    () => (customViewsByTag.size > 0 ? new Set(customViewsByTag.keys()) : undefined),
    [customViewsByTag]
  );
  const customViewOccurrences = useMemo<ParsedCustomViewOccurrence[]>(() => {
    if (!plainBlockDisplay || !allowedCustomViewTags || !canonicalText.includes('<ui:')) {
      return [];
    }
    return scanCustomViewTags(canonicalText, allowedCustomViewTags);
  }, [plainBlockDisplay, allowedCustomViewTags, canonicalText]);
  const customViewSlotById = useMemo(() => {
    const map = new Map<
      string,
      { occurrence: ParsedCustomViewOccurrence; view: NativeCustomViewDefinition }
    >();
    for (const occ of customViewOccurrences) {
      const view = customViewsByTag.get(occ.tag);
      if (view) map.set(`cv:${occ.id}`, { occurrence: occ, view });
    }
    return map;
  }, [customViewOccurrences, customViewsByTag]);
  const combinedStorySlots = useMemo(() => {
    if (customViewOccurrences.length === 0) return canonicalStorySegments;
    const merged: {
      id: string;
      start: number;
      end: number;
      kind?: string;
      inline?: boolean;
      standalone?: boolean;
    }[] = [
      ...canonicalStorySegments.map((seg) => ({
        id: seg.id,
        start: seg.start,
        end: seg.end,
        kind: seg.kind,
      })),
    ];
    for (const occ of customViewOccurrences) {
      const view = customViewsByTag.get(occ.tag);
      if (!view) continue;
      const overlaps = merged.some((s) => occ.start < s.end && occ.end > s.start);
      if (!overlaps) {
        merged.push({
          id: `cv:${occ.id}`,
          kind: 'custom-view',
          start: occ.start,
          end: occ.end,
          inline: view.placement === 'inline',
          standalone: occ.standalone,
        });
      }
    }
    merged.sort((a, b) => a.start - b.start);
    return merged;
  }, [canonicalStorySegments, customViewOccurrences, customViewsByTag]);
  const plainDocument = useMemo(() => {
    if (!plainBlockDisplay) {
      return { html: '', inlineAnchors: [], mediaSlots: [] };
    }
    const beats = visualScene?.beats;
    let beatCursor = 0;
    const resolveImageAlias =
      !disableBotAssets && isNativeWork && beats?.length
        ? (alias: string) => {
            const target = alias.trim().toLowerCase();
            for (let i = beatCursor; i < beats.length; i++) {
              const beat = beats[i]!;
              const rawMatch = /^\{\{\s*img::([^{}\r\n]+)\}\}$/iu.exec(beat.raw.trim());
              const beatAlias = rawMatch?.[1]?.trim().toLowerCase() ?? '';
              if (beatAlias === target && isSafeReadingImageUrl(beat.url)) {
                beatCursor = i + 1;
                return {
                  url: beat.url,
                  role: beat.role,
                  imageId: beat.imageId,
                  ...(beat.entityId ? { entityId: beat.entityId } : {}),
                  ...(beat.entitySlug ? { entitySlug: beat.entitySlug } : {}),
                };
              }
            }
            return undefined;
          }
        : undefined;
    return compileReadingMarkdown(
      canonicalText,
      canonicalBlocks,
      allowedImageUrls,
      combinedStorySlots,
      {
        imageAliases,
        disableBotAssets,
        unresolvedImagePolicy,
        ...(resolveImageAlias ? { resolveImageAlias } : {}),
      }
    );
  }, [
    plainBlockDisplay,
    canonicalText,
    canonicalBlocks,
    allowedImageUrls,
    combinedStorySlots,
    imageAliases,
    disableBotAssets,
    unresolvedImagePolicy,
    isNativeWork,
    visualScene?.beats,
  ]);

  const mediaSlotBeats = useMemo(
    () => matchMediaSlotsToBeats(plainDocument.mediaSlots, visualScene?.beats),
    [plainDocument.mediaSlots, visualScene?.beats]
  );

  const mediaSlotCount = plainDocument.mediaSlots.length;
  useEffect(() => {
    if (!sceneStageActive) return;
    if (mediaSlotCount >= 0 && effectiveMode) visualStage.recompute();
  }, [sceneStageActive, mediaSlotCount, effectiveMode, visualStage]);

  const renderMediaSlot = useCallback(
    (slot: ReadingMediaSlot) => {
      const beat = mediaSlotBeats.get(slot.id);
      const role = beat?.role ?? slot.role ?? 'illustration';
      const display = classifyMediaSlotDisplay({
        density: effectiveVisualDensity,
        role,
        stageActive: sceneStageActive,
      });
      if (display === 'hidden') return null;
      if (display === 'stage-anchor') {
        return (
          <span
            className="visual-stage-beat-anchor"
            data-visual-stage-beat={beat?.ordinal ?? slot.ordinal}
            data-beat-role={role}
            aria-hidden="true"
          />
        );
      }
      const src = beat?.url && isSafeReadingImageUrl(beat.url) ? beat.url : slot.url;
      if (display === 'banner') {
        const caption =
          beat?.alt && beat.alt.toLowerCase() !== slot.alias.toLowerCase() ? beat.alt : undefined;
        return (
          <SceneDivider
            src={src}
            alt={slot.alt}
            caption={caption}
            atmosphere={effectiveStageStyle.atmosphere}
            scale={effectiveFigureScale}
            framing={beat?.framing}
            embeddedImgClassName="prose-embedded-image"
          />
        );
      }
      if (display === 'inline-cut') {
        const inlineDensity =
          effectiveVisualDensity === 'subtle'
            ? 'subtle'
            : effectiveVisualDensity === 'vn'
              ? 'vn'
              : 'expressive';
        return (
          <InlineBeatCut
            src={src}
            alt={slot.alt}
            frame={effectiveFigureStyle}
            scale={effectiveFigureScale}
            density={inlineDensity}
            framing={beat?.framing}
            inline={!slot.standalone}
            embeddedImgClassName="prose-embedded-image"
          />
        );
      }
      const figureCaption =
        beat?.alt && beat.alt.toLowerCase() !== slot.alias.toLowerCase() ? beat.alt : undefined;
      return (
        <NativeFigure
          as="div"
          src={src}
          alt={slot.alt}
          caption={figureCaption}
          frame={effectiveFigureStyle}
          scale={effectiveFigureScale}
          framing={beat?.framing}
          defaultCollapsed={illustrationsCollapsed}
          embeddedImgClassName="prose-embedded-image"
        />
      );
    },
    [
      mediaSlotBeats,
      effectiveVisualDensity,
      sceneStageActive,
      effectiveStageStyle.atmosphere,
      effectiveFigureScale,
      effectiveFigureStyle,
      illustrationsCollapsed,
    ]
  );
  const effectiveRenderMediaSlot = isNativeWork && !disableBotAssets ? renderMediaSlot : undefined;

  const renderStoryPart = useStableHandler(
    (part: (typeof canonicalStorySegments)[number] | undefined, partIndex: number) => {
      if (!part || part.kind === 'prose') return null;
      if (part.kind !== 'ui') return <LegacyStoryUi text={part.text} />;
      const canonical = canonicalStorySegments[partIndex];
      const original = originalStorySegments[partIndex];
      const displayed = canonical?.kind === 'ui' ? canonical : part;
      const matchingOriginal = original?.kind === 'ui' ? original : undefined;
      return (
        <LazyStoryUi
          key={`${source.id}:${source.hash}:${mode}:${part.id}:${displayed.markup}`}
          segment={displayed}
          originalDoc={matchingOriginal?.doc}
          style={storyUiStyle}
          storyUiEnabled={storyUiEnabled}
          runActive={storyUiRunActive}
          allowedImageUrls={isNativeWork ? allowedImageUrls : undefined}
          disableBotAssets={disableBotAssets}
          hasWorkControls={hasWorkControls}
          chatId={source.chatId}
          sourceId={source.id}
          sourceHash={source.hash}
          latest={latest && !!matchingOriginal}
          actionBlockId={matchingOriginal?.id}
          beginAdmission={beginStoryUiAdmission}
          refresh={onRefresh}
          readComposerDraft={readComposerDraft}
          onApplyComposerPrefill={onApplyComposerPrefill}
          onOpenDirectingPanel={onOpenDirectingPanel}
        />
      );
    }
  );
  const renderStorySlot = useStableHandler((id: string) => {
    if (id.startsWith('cv:')) {
      const customSlot = customViewSlotById.get(id);
      if (!customSlot) return null;
      return (
        <CustomViewSurface
          key={`${source.id}:${source.hash}:${effectiveMode}:${id}`}
          view={customSlot.view}
          occurrence={customSlot.occurrence}
          workViewCss={workPresentation?.css?.viewCss}
          workControls={workControls}
          workState={workState}
          workStateReady={workStateReady}
          viewMeta={sceneViewMeta}
          scriptRuntime={customViewScriptRuntime}
          imageAliases={imageAliases}
          disableBotAssets={disableBotAssets}
          interactive={!storyUiRunActive}
          chatId={source.chatId}
          onRunScriptAction={onRunWorkScriptAction}
          onOpenDirectingPanel={onOpenDirectingPanel}
          readComposerDraft={readComposerDraft}
          onApplyComposerPrefill={onApplyComposerPrefill}
        />
      );
    }
    const slotIndex = canonicalStorySegments.findIndex((part) => part.id === id);
    return renderStoryPart(canonicalStorySegments[slotIndex], slotIndex);
  });
  const renderRisuStoryUi = useStableHandler((idx: number) =>
    renderStoryPart(canonicalStorySegments[idx], idx)
  );

  const displayedRisuHtml =
    effectiveMode === 'original' ? projected?.original : projected?.translation;
  const [risuHtmlResolution, setRisuHtmlResolution] = useState<{
    html?: string;
    resolution: IllustrationSlotResolution;
  }>({ resolution: {} });
  const [plainExcerptResolution, setPlainExcerptResolution] = useState<IllustrationSlotResolution>(
    {}
  );
  const receiveRisuHtmlResolution = useCallback(
    (resolution: IllustrationSlotResolution, html: string) => {
      setRisuHtmlResolution({ html, resolution });
    },
    []
  );
  const currentContentHash =
    effectiveMode === 'original'
      ? source.hash
      : (displayTranslation?.translationLayout?.textHash ?? '');
  const layoutAnchors = useMemo(
    () => (effectiveMode === 'original' ? blocks : translationBlocks).map((block) => block.anchor),
    [effectiveMode, blocks, translationBlocks]
  );
  const illustrationLayout = useIllustrationLayout({
    sourceId: source.id,
    sourceHash: source.hash,
    contentHash: currentContentHash,
    illustrations,
    mode: effectiveMode,
    translationHash:
      effectiveMode === 'translation' ? displayTranslation?.translationLayout?.textHash : undefined,
    anchors: layoutAnchors,
    canInline: true,
    inlineAnchors: risuHtmlDisplay ? undefined : plainDocument.inlineAnchors,
    risuHtmlMode: risuHtmlDisplay,
    risuHtmlResolution:
      risuHtmlDisplay && risuHtmlResolution.html === displayedRisuHtml?.html
        ? risuHtmlResolution.resolution
        : undefined,
    plainExcerptResolution: risuHtmlDisplay ? undefined : plainExcerptResolution,
    defaultCollapsed: illustrationsCollapsed,
    refresh: onRefresh,
    onError: onReportActionError,
  });

  const handleRisuPinSelect = useStableHandler(
    (choice: { endExcerpt: string; boundaryIndex: number }) => {
      void illustrationLayout.commitPin({
        endExcerpt: choice.endExcerpt,
        boundaryIndex: choice.boundaryIndex,
      });
    }
  );
  const handlePlainPinSelect = useStableHandler((choice: { blockAnchor: string }) => {
    void illustrationLayout.commitPin({ blockAnchor: choice.blockAnchor });
  });

  const renderAfterBlock = useCallback(
    (anchor: string) => illustrationLayout.inline(anchor),
    [illustrationLayout.inline]
  );

  const showingTranslationPlaceholder =
    !translationStreaming &&
    !(hasPackages && !presentation) &&
    !risuHtmlDisplay &&
    effectiveMode !== 'original' &&
    !validTranslation;
  const hiddenTranslationId = showingTranslationPlaceholder ? translation?.id : undefined;
  const derivedSummaryJobs = hiddenTranslationId
    ? displayJobs.filter((job) => job.id !== hiddenTranslationId)
    : displayJobs;
  const attentionJobs = derivedSummaryJobs.filter((job) => activeJob(job) || retryable(job.status));
  const showTranslationPlaceholderActions =
    !!translation &&
    (canContinueTranslation(translation) ||
      canRejudgeTranslation(translation) ||
      retryable(translation.status));

  const deferRender = !risuHtmlDisplay && !editor;
  // Latch the fallback intrinsic height per scene so live illustration or translation
  // updates never mutate `contain-intrinsic-block-size` on an ancestor of the scroll
  // anchor (which suppresses Chromium scroll anchoring). Once a scene renders once,
  // `auto` makes the browser remember its exact measured block size.
  const latchedEstimate = useRef<{ sourceId: string; style: CSSProperties } | null>(null);
  let estimatedSceneHeight: CSSProperties | undefined;
  if (deferRender) {
    if (latchedEstimate.current?.sourceId !== source.id) {
      const blockCount = canonicalBlocks.length || Math.ceil(canonicalText.length / 80);
      const completedIllustrations = illustrations.filter(
        (item) => item.sourceRevision === source.id && item.task === 'render' && item.images.length
      ).length;
      const pixels = Math.max(
        360,
        Math.round(blockCount * 96 + canonicalText.length * 0.25 + completedIllustrations * 520)
      );
      latchedEstimate.current = {
        sourceId: source.id,
        style: { containIntrinsicBlockSize: `auto ${pixels}px` },
      };
    }
    estimatedSceneHeight = latchedEstimate.current.style;
  }

  return (
    <>
      <div
        ref={readingContent}
        className="source-reading-content"
        data-defer-render={deferRender ? 'true' : undefined}
        style={estimatedSceneHeight}
        tabIndex={-1}
      >
        {illustrationLayout.header}
        {mode === 'translation' && translationOutdated && !translationLoading && (
          <div
            className="translation-outdated-banner"
            role="status"
            data-testid="translation-outdated-banner"
          >
            <span>{'원문이 수정되어 이전 번역과 일부 다를 수 있어요.'}</span>
            <button
              type="button"
              className="secondary"
              disabled={!!pending}
              onClick={onRetranslate}
            >
              {'다시 번역'}
            </button>
          </div>
        )}
        {translationLoading && !translationStreaming && (
          <div
            className="translation-loading-banner"
            role="status"
            data-testid="translation-loading-banner"
          >
            <LoadingState presentation="inline" label={'한국어 번역을 생성하고 있어요…'} />
          </div>
        )}
        {mode === 'translation' &&
          !validTranslation &&
          translation?.status === 'running' &&
          translation.executionMode !== 'batch' && (
            <StreamingResponse
              key={translation.id}
              taskKind="translation"
              taskId={translation.id}
              taskStatus="running"
              isNativeWork={isNativeWork}
              imageAliases={imageAliases}
              botAssetsEnabled={!disableBotAssets}
              quietUntilText
              onText={(arrived) => setStreamingTranslationJob(arrived ? translation.id : '')}
            />
          )}
        {translationStreaming ? null : hasPackages && !presentation ? (
          <LoadingState presentation="placeholder" label={'봇 화면을 준비하고 있어요…'} />
        ) : risuHtmlDisplay ? (
          <div data-testid={effectiveMode === 'original' ? 'source-text' : 'translation-text'}>
            <RisuMessageSurface
              html={displayedRisuHtml?.html ?? ''}
              css={displayedRisuHtml?.css}
              blocks={canonicalBlocks}
              sourceId={source.id}
              displayHints={projected?.displayHints}
              renderStoryUi={renderRisuStoryUi}
              onAction={nativeAction}
              disabled={presentation?.pending}
              revisionKey={`${source.id}:${source.hash}:${projected.nativeAction?.expectedHeadRevision ?? ''}:${projected.nativeAction?.expectedVariableRevision ?? ''}`}
              controlKey={JSON.stringify([
                source.id,
                source.hash,
                effectiveMode,
                currentContentHash,
                projected.nativeAction?.program,
                projected.nativeAction?.expectedHeadRevision,
              ])}
              illustrationTargets={illustrationLayout.risuHtmlTargets}
              renderIllustration={illustrationLayout.inlineByKey}
              onIllustrationResolution={receiveRisuHtmlResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handleRisuPinSelect}
            />
          </div>
        ) : effectiveMode === 'original' ? (
          <div className="prose" data-testid="source-text">
            <Prose
              text={canonicalText}
              blocks={canonicalBlocks}
              alignmentBlocks={canonicalBlocks}
              compiled={plainDocument}
              renderStorySlot={renderStorySlot}
              renderMediaSlot={effectiveRenderMediaSlot}
              workDialogue={workDialogueEnabled}
              sourceId={source.id}
              allowedImageUrls={allowedImageUrls}
              imageAliases={imageAliases}
              disableBotAssets={disableBotAssets}
              unresolvedImagePolicy={unresolvedImagePolicy}
              excerptTargets={illustrationLayout.plainExcerptTargets}
              renderExcerptCut={illustrationLayout.inlineByKey}
              onExcerptResolution={setPlainExcerptResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handlePlainPinSelect}
              afterBlock={renderAfterBlock}
            />
          </div>
        ) : validTranslation ? (
          <div className="prose translated" data-testid="translation-text">
            <Prose
              text={canonicalText}
              blocks={canonicalBlocks}
              alignmentBlocks={canonicalBlocks}
              compiled={plainDocument}
              renderStorySlot={renderStorySlot}
              renderMediaSlot={effectiveRenderMediaSlot}
              workDialogue={workDialogueEnabled}
              sourceId={source.id}
              allowedImageUrls={allowedImageUrls}
              imageAliases={imageAliases}
              disableBotAssets={disableBotAssets}
              unresolvedImagePolicy={unresolvedImagePolicy}
              excerptTargets={illustrationLayout.plainExcerptTargets}
              renderExcerptCut={illustrationLayout.inlineByKey}
              onExcerptResolution={setPlainExcerptResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handlePlainPinSelect}
              afterBlock={renderAfterBlock}
            />
          </div>
        ) : (
          <div className="translation-placeholder" role="status">
            <p>
              {translation
                ? (translationPlaceholderMessages[translation.status] ??
                  '한국어 번역이 아직 준비되지 않았어요.')
                : '이 장면에는 아직 한국어 번역이 없어요.'}
            </p>
            {translation?.error && <AuxiliaryError error={translation.error} />}
            {translation?.rejection && (
              <ProviderRejectionNotice rejection={translation.rejection} />
            )}
            <div className="form-actions">
              {showTranslationPlaceholderActions && (
                <JobActions
                  job={translation}
                  refresh={onRefresh}
                  onError={onReportActionError}
                  compact
                />
              )}
              <button type="button" className="secondary" onClick={() => onSwitchMode('original')}>
                {'원문부터 읽기'}
              </button>
            </div>
          </div>
        )}
        {illustrationLayout.footer}
      </div>
      <LazyReaderSelectionTools
        body={readingContent}
        chatId={source.chatId}
        botId={botId}
        sourceId={source.id}
        enabled={!editor}
        revision={revisionTarget}
        onAskHelper={onAskHelper ? (text) => onAskHelper(source.id, text) : undefined}
        onRegisterLore={onRegisterLore ? (text) => onRegisterLore(source.id, text) : undefined}
        onBookmark={() => bookmarkRef.current?.add()}
        onApply={onApplyRevision}
      />
      {presentation?.error && (
        <p className="error" role="alert">
          {presentation.error}
        </p>
      )}
      <PackagePresentationIssues data={presentation?.data} />
      {!hasActivityNode && (
        <div className="derived-summary" aria-label={'이 장면의 후속 작업'}>
          {attentionJobs.length
            ? attentionJobs.map((job) => (
                <div
                  className={retryable(job.status) ? 'job-summary has-error' : 'job-summary'}
                  key={job.id}
                  data-job-id={job.id}
                >
                  <span className="ui-meta-row">
                    <span>{jobTitle(job)}</span>
                    <span>{runStatusLabels[job.status]}</span>
                  </span>
                  {job.error && <AuxiliaryError error={job.error} />}
                  {job.rejection && <ProviderRejectionNotice rejection={job.rejection} />}
                  <JobActions job={job} refresh={onRefresh} onError={onReportActionError} compact />
                </div>
              ))
            : jobs.length > 0 &&
              derivedSummaryJobs.length > 0 && (
                <p className="muted ui-meta-row">
                  {derivedSummaryJobs.map((job) => (
                    <span key={job.id}>
                      {jobTitle(job)} {runStatusLabels[job.status]}
                    </span>
                  ))}
                </p>
              )}
        </div>
      )}
    </>
  );
});
