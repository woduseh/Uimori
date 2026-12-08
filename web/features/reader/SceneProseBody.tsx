import type { StoryUiSegment } from '#story-ui/scan';
import { Fragment, memo, type RefObject, useCallback, useMemo, useRef, useState } from 'react';
import type { Illustration } from '../../../core/illustration.js';
import { createImageOwnerDisplayText } from '../../../core/image-placement.js';
import { canContinueTranslation } from '../../../core/translation-recovery.js';
import { compileReadingMarkdown, projectReadingText } from '../../../core/reading-markdown.js';
import type { Asset } from '../../../core/product.js';
import type { Job, Source } from '../../../core/types.js';
import { labels } from '../../lib/api.js';
import { resolveInlineImage } from '../illustration/image-placement.js';
import { InvalidStoryUi } from './InvalidStoryUi.js';
import { LazyReaderSelectionTools } from './LazyReaderSelectionTools.js';
import { StoryUi } from './LazyStoryUi.js';
import {
  PackagePresentationIssues,
  type usePackagePresentation,
} from '../library/PackagePresentation.js';
import { Prose } from './Prose.js';
import type { ReaderRevisionTarget } from './ReaderSelectionTools.js';
import { RisuMessageSurface } from './RisuMessageSurface.js';
import type { IllustrationSlotResolution } from './risu-message-surface.js';
import { hasStoryUi, useStoryUiParser } from './story-ui-parser.js';
import { StreamingResponse } from './StreamingResponse.js';
import { LoadingState } from '../../ui/LoadingState.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';
import { useIllustrationLayout } from '../illustration/IllustrationStrip.js';
import { AuxiliaryError, JobActions, activeJob, jobTitle, retryable } from './SceneJobWidgets.js';
import { type ReaderMode, SceneTextEditor } from './SceneTextEditor.js';
import { useSourceReaderEnv } from './SourceReaderEnvContext.js';
import { useStableHandler } from '../../ui/useStableHandler.js';
import { translationPlaceholderMessages } from './source-reader-dom.js';
import type { createNativeRisuAction } from './useNativeRisuAction.js';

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
  imageOwner,
  annotations,
  jobs,
  displayJobs,
  hasActivityNode,
  revisionTarget,
  bookmarkRef,
  onAskHelper,
  onCloseEditor,
  onEditorSaved,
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
  imageOwner: boolean;
  annotations: NonNullable<NonNullable<Job['result']>['annotations']>;
  jobs: Job[];
  displayJobs: Job[];
  hasActivityNode: boolean;
  revisionTarget: ReaderRevisionTarget | null;
  bookmarkRef: RefObject<{ add: () => void } | null>;
  onAskHelper?: (sourceId: string, text: string) => void;
  onCloseEditor: () => void;
  onEditorSaved: () => Promise<void>;
  onRetranslate: () => void;
  onSwitchMode: (next: ReaderMode) => void;
  onApplyRevision: (req: SelectionRevisionTarget, text: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onReportActionError: (error: string | null) => void;
}) {
  const {
    illustrationsCollapsed = false,
    onRegisterLore,
    beginStoryUiAdmission,
    storyUiStyle,
  } = useSourceReaderEnv();
  const readingContent = useRef<HTMLDivElement>(null);
  const [streamingTranslationJob, setStreamingTranslationJob] = useState('');
  const translationStreaming =
    translation?.status === 'running' && streamingTranslationJob === translation.id;

  const projected = presentation?.data;
  const translationText = validTranslation?.text ?? '';
  const showingOriginalDuringTranslation =
    mode === 'translation' && !validTranslation && translationLoading && !translationStreaming;
  const effectiveMode: ReaderMode = showingOriginalDuringTranslation ? 'original' : mode;
  const displayText = useMemo(
    () => createImageOwnerDisplayText({ image: imageOwner, chatId: source.chatId }, assets),
    [imageOwner, source.chatId, assets]
  );
  const allowedImageUrls = useMemo(
    () =>
      assets
        .filter((asset) => asset.chatId === source.chatId && asset.allowedUse !== 'profile')
        .map((asset) => asset.url),
    [assets, source.chatId]
  );
  const nativeDisplay =
    !translationStreaming &&
    projected?.format === 'risu-html' &&
    (effectiveMode === 'original' ||
      (!!validTranslation && projected.translation?.html !== undefined));
  const plainBlockDisplay = !nativeDisplay && !translationStreaming;
  const canonicalText = effectiveMode === 'original' ? source.text : translationText;
  const canonicalBlocks = effectiveMode === 'original' ? blocks : translationBlocks;
  const plainProjection = useMemo(() => {
    if (!plainBlockDisplay) return { text: '', blocks: [] };
    return imageOwner
      ? projectReadingText(canonicalText, canonicalBlocks, displayText)
      : { text: canonicalText, blocks: canonicalBlocks };
  }, [plainBlockDisplay, imageOwner, canonicalText, canonicalBlocks, displayText]);
  const storyUiTagged =
    hasStoryUi(source.text) || hasStoryUi(canonicalText) || hasStoryUi(plainProjection.text);
  const storyUiParser = useStoryUiParser(storyUiTagged);
  const storyUiLoading = storyUiTagged && !storyUiParser;
  const storyUiBlocks = useCallback(
    (text: string): StoryUiSegment[] =>
      storyUiParser && hasStoryUi(text)
        ? storyUiParser(text).filter((part) => part.kind !== 'prose')
        : [],
    [storyUiParser]
  );
  const originalStorySegments = useMemo(
    () => storyUiBlocks(source.text),
    [source.text, storyUiBlocks]
  );
  const canonicalStorySegments = useMemo(
    () => (canonicalText === source.text ? originalStorySegments : storyUiBlocks(canonicalText)),
    [canonicalText, source.text, originalStorySegments, storyUiBlocks]
  );
  const storySegments = useMemo(
    () =>
      plainProjection.text === canonicalText
        ? canonicalStorySegments
        : storyUiBlocks(plainProjection.text),
    [plainProjection.text, canonicalText, canonicalStorySegments, storyUiBlocks]
  );
  const plainDocument = useMemo(
    () =>
      !plainBlockDisplay || storyUiLoading
        ? { html: '', inlineAnchors: [] }
        : compileReadingMarkdown(
            plainProjection.text,
            plainProjection.blocks,
            allowedImageUrls,
            storySegments
          ),
    [plainBlockDisplay, storyUiLoading, plainProjection, allowedImageUrls, storySegments]
  );

  const renderStoryPart = useStableHandler(
    (part: (typeof canonicalStorySegments)[number] | undefined, partIndex: number) => {
      if (!part || part.kind === 'pending') return null;
      if (part.kind !== 'ui') return <InvalidStoryUi text={part.text} />;
      const canonical = canonicalStorySegments[partIndex];
      const original = originalStorySegments[partIndex];
      const displayed = canonical?.kind === 'ui' ? canonical : part;
      const matchingOriginal =
        original?.kind === 'ui' && original.expression === displayed.expression
          ? original
          : undefined;
      return (
        <StoryUi
          key={`${source.id}:${source.hash}:${mode}:${part.id}:${JSON.stringify(displayed.messages)}`}
          segment={displayed}
          style={storyUiStyle}
          chatId={source.chatId}
          sourceId={source.id}
          sourceHash={source.hash}
          latest={latest && !!matchingOriginal}
          actionBlockId={matchingOriginal?.id}
          beginAdmission={beginStoryUiAdmission}
          refresh={onRefresh}
        />
      );
    }
  );
  const renderStorySlot = useStableHandler((id: string) => {
    const slotIndex = storySegments.findIndex((part) => part.id === id);
    return renderStoryPart(storySegments[slotIndex], slotIndex);
  });
  const renderNativeStoryUi = useStableHandler((idx: number) =>
    renderStoryPart(canonicalStorySegments[idx], idx)
  );

  const displayedNative =
    effectiveMode === 'original' ? projected?.original : projected?.translation;
  const [nativeResolution, setNativeResolution] = useState<{
    html?: string;
    resolution: IllustrationSlotResolution;
  }>({ resolution: {} });
  const [plainExcerptResolution, setPlainExcerptResolution] = useState<IllustrationSlotResolution>(
    {}
  );
  const receiveNativeResolution = useCallback(
    (resolution: IllustrationSlotResolution, html: string) => {
      setNativeResolution({ html, resolution });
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
    inlineAnchors: nativeDisplay ? undefined : plainDocument.inlineAnchors,
    nativeMode: nativeDisplay,
    nativeResolution:
      nativeDisplay && nativeResolution.html === displayedNative?.html
        ? nativeResolution.resolution
        : undefined,
    plainExcerptResolution: nativeDisplay ? undefined : plainExcerptResolution,
    defaultCollapsed: illustrationsCollapsed,
    refresh: onRefresh,
    onError: onReportActionError,
  });

  const handleNativePinSelect = useStableHandler(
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

  const inline = useCallback(
    (anchor: string) =>
      annotations
        .filter((annotation) => annotation.blockAnchor === anchor)
        .map((annotation) => {
          const asset = resolveInlineImage(assets, source.chatId, annotation);
          return asset ? (
            <figure
              className="inline-asset"
              key={`${anchor}:${asset.id}`}
              data-testid="inline-annotation"
              data-asset-ref={asset.id}
            >
              <img src={asset.url} alt={asset.description || asset.title} loading="lazy" />
              <figcaption>{annotation.caption || asset.title}</figcaption>
            </figure>
          ) : null;
        }),
    [annotations, assets, source.chatId]
  );
  const renderAfterBlock = useCallback(
    (anchor: string) => (
      <>
        {inline(anchor)}
        {illustrationLayout.inline(anchor)}
      </>
    ),
    [inline, illustrationLayout.inline]
  );

  const attentionJobs = displayJobs.filter((job) => activeJob(job) || retryable(job.status));

  return (
    <>
      {editor && (
        <SceneTextEditor
          key={editor}
          role={editor}
          source={source}
          translation={translation}
          onCancel={onCloseEditor}
          onSaved={onEditorSaved}
        />
      )}
      <div ref={readingContent} hidden={!!editor} className="source-reading-content" tabIndex={-1}>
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
        {mode === 'translation' && !validTranslation && translation?.status === 'running' && (
          <StreamingResponse
            key={translation.id}
            taskKind="translation"
            taskId={translation.id}
            taskStatus="running"
            quietUntilText
            onText={(arrived) => setStreamingTranslationJob(arrived ? translation.id : '')}
          />
        )}
        {translationStreaming ? null : hasPackages && !presentation ? (
          <LoadingState presentation="placeholder" label={'봇 화면을 준비하고 있어요…'} />
        ) : storyUiLoading ? (
          <LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />
        ) : nativeDisplay ? (
          <div data-testid={effectiveMode === 'original' ? 'source-text' : 'translation-text'}>
            <RisuMessageSurface
              html={displayedNative?.html ?? ''}
              css={displayedNative?.css}
              blocks={canonicalBlocks}
              sourceId={source.id}
              displayHints={projected?.displayHints}
              renderStoryUi={renderNativeStoryUi}
              onAction={nativeAction}
              disabled={presentation?.pending}
              revisionKey={`${source.id}:${source.hash}:${projected.nativeAction?.expectedHeadRevision ?? ''}:${projected.nativeAction?.expectedVariableRevision ?? ''}`}
              illustrationTargets={illustrationLayout.nativeTargets}
              renderIllustration={illustrationLayout.inlineByKey}
              onIllustrationResolution={receiveNativeResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handleNativePinSelect}
            />
          </div>
        ) : effectiveMode === 'original' ? (
          <div className="prose" data-testid="source-text">
            <Prose
              text={plainProjection.text}
              blocks={plainProjection.blocks}
              alignmentBlocks={canonicalBlocks}
              compiled={plainDocument}
              renderStorySlot={renderStorySlot}
              sourceId={source.id}
              allowedImageUrls={allowedImageUrls}
              excerptTargets={illustrationLayout.plainExcerptTargets}
              renderExcerptCut={illustrationLayout.inlineByKey}
              onExcerptResolution={setPlainExcerptResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handlePlainPinSelect}
              afterBlock={renderAfterBlock}
            />
            {blocks
              .filter((block) => !plainDocument.inlineAnchors.includes(block.anchor))
              .map((block) => (
                <Fragment key={block.anchor}>{inline(block.anchor)}</Fragment>
              ))}
          </div>
        ) : validTranslation ? (
          <div className="prose translated" data-testid="translation-text">
            <Prose
              text={plainProjection.text}
              blocks={plainProjection.blocks}
              alignmentBlocks={canonicalBlocks}
              compiled={plainDocument}
              renderStorySlot={renderStorySlot}
              sourceId={source.id}
              allowedImageUrls={allowedImageUrls}
              excerptTargets={illustrationLayout.plainExcerptTargets}
              renderExcerptCut={illustrationLayout.inlineByKey}
              onExcerptResolution={setPlainExcerptResolution}
              pinMode={illustrationLayout.pinMode}
              onPinSelect={handlePlainPinSelect}
              afterBlock={renderAfterBlock}
            />
            {translationBlocks
              .filter((block) => !plainDocument.inlineAnchors.includes(block.anchor))
              .map((block) => (
                <Fragment key={block.anchor}>{inline(block.anchor)}</Fragment>
              ))}
          </div>
        ) : (
          <div className="translation-placeholder" role="status">
            <p>
              {translation
                ? (translationPlaceholderMessages[translation.status] ??
                  '한국어 번역이 아직 준비되지 않았어요.')
                : '이 장면에는 아직 한국어 번역이 없어요.'}
            </p>
            <div className="form-actions">
              {translation && canContinueTranslation(translation) && (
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
                    <span>{labels[job.status]}</span>
                  </span>
                  {job.error && <AuxiliaryError error={job.error} />}
                  <JobActions job={job} refresh={onRefresh} onError={onReportActionError} compact />
                </div>
              ))
            : jobs.length > 0 && (
                <p className="muted ui-meta-row">
                  {displayJobs.map((job) => (
                    <span key={job.id}>
                      {jobTitle(job)} {labels[job.status]}
                    </span>
                  ))}
                </p>
              )}
        </div>
      )}
    </>
  );
});
