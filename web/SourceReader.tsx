import { ChevronLeft, ChevronRight, Languages, RotateCcw, StickyNote } from 'lucide-react';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { readerEndpoints } from '#contracts';
import type { Illustration } from '../core/illustration.js';
import { createImageOwnerDisplayText } from '../core/image-placement.js';
import type { ReaderTarget } from '../core/reader-target.js';
import { compileReadingMarkdown, projectReadingText } from '../core/reading-markdown.js';
import type { StoryUiSegment } from '#story-ui/scan';
import {
  displayTranslationJob,
  latestStaleTranslation,
  latestTranslation,
} from '../core/translation-display.js';
import type { ImageTarget, Job, ReaderRun, SceneBranchInfo, Source } from '../core/types.js';
import { api, ApiError, callEndpoint, labels } from './api.js';
import { toUiMessage } from './api-errors.js';
import { CodexContentWarningDialog } from './CodexContentWarningDialog.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { SceneActionBar } from './features/reader/SceneActionBar.js';
import {
  SceneIllustrationDialog,
  SceneInfoDialog,
  SceneRewriteDialog,
} from './features/reader/SceneDialogs.js';
import {
  AuxiliaryError,
  activeJob,
  JobActions,
  JobCard,
  jobPayloadRecord,
  jobTitle,
  retryable,
} from './features/reader/SceneJobWidgets.js';
import { deriveSceneRepresentation } from './features/reader/scene-representation.js';
import { SceneRepresentationControl } from './features/reader/SceneRepresentationControl.js';
import {
  type ReaderMode,
  SceneTextEditor,
  translationEditRevision,
} from './features/reader/SceneTextEditor.js';
import { useSourceReaderEnv } from './features/reader/SourceReaderEnvContext.js';
import { createNativeRisuAction } from './features/reader/useNativeRisuAction.js';
import { formatNumber } from './format.js';
import { useIllustrationLayout } from './IllustrationStrip.js';
import { resolveInlineImage } from './image-placement.js';
import { InvalidStoryUi } from './InvalidStoryUi.js';
import { StoryUi } from './LazyStoryUi.js';
import { LoadingState } from './LoadingState.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { PackagePresentationIssues, usePackagePresentation } from './PackagePresentation.js';
import type { PackageStartSelection } from './PackageStartPicker.js';
import { Prose } from './Prose.js';
import { selectedReaderText } from './reader-dom.js';
import { retainReaderNavigation } from './reader-navigation-scroll.js';
import { LazyReaderSelectionTools } from './LazyReaderSelectionTools.js';
import type { ReaderRevisionTarget } from './ReaderSelectionTools.js';
import { registerSceneInteraction } from './features/reader/reader-interaction-hub.js';
import { RequestMessage } from './RequestMessage.js';
import { RisuInteractionDialog } from './RisuInteractionDialog.js';
import { RisuMessageSurface } from './RisuMessageSurface.js';
import type { IllustrationSlotResolution } from './risu-message-surface.js';
import './source-edit.css';
import { storageKeys } from './storage-keys.js';
import { hasStoryUi, useStoryUiParser } from './story-ui-parser.js';
import { StreamingResponse } from './StreamingResponse.js';
import { readerLocation, themeBodyScroll } from './theme-body-scroll.js';
import { ThemeFrame } from './ThemeFrame.js';
import { useTransientNotice } from './TransientNotice.js';
import { UiError } from './ui-error.js';
import { activityViewedEvent } from './useActivityFeed.js';
import { useCodexContentWarning } from './useCodexContentWarning.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';

export { AuxiliaryError, JobActions, JobCard, jobPayloadRecord, jobTitle };

type SceneHeaderSlots = { leading: ReactNode; badges: ReactNode };
type ReaderProps = {
  source: Source;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations?: Illustration[];
  latest?: boolean;
  readerTarget?: ReaderTarget;
  memo?: string;
  branchInfo?: SceneBranchInfo;
  run?: ReaderRun;
  startSelection?: PackageStartSelection;
  presentationRefreshKey?: string | number;
  onRetry?: (mode?: 'replace' | 'copy', text?: string) => Promise<boolean>;
  retryCanReplace?: boolean;
  onCheckRequest?: () => Promise<boolean>;
  activity?: (slots: SceneHeaderSlots) => ReactNode;
};
type AnchorPosition = {
  anchors: string[];
  index: number;
  indexRatio: number;
  scrollRatio: number;
  top: number;
  scrollport: HTMLElement;
  count: number;
};
type EditorOrigin = {
  button: HTMLElement;
  scrollport: HTMLElement;
  offset: number;
  body?: HTMLElement;
  bodyTop?: number;
};

function preferredMode(hasTranslation: boolean): ReaderMode {
  if (!hasTranslation) return 'original';
  return readOptionalStorage('local', storageKeys.readingLanguage) === 'original'
    ? 'original'
    : 'translation';
}
function initialMode(sourceId: string, hasTranslation: boolean): ReaderMode {
  if (!hasTranslation) return 'original';
  try {
    const saved = sessionStorage.getItem(storageKeys.readerMode(sourceId));
    if (saved === 'original' || saved === 'translation') return saved;
  } catch {
    return 'translation';
  }
  return preferredMode(true);
}
function currentAnchor(container: HTMLElement | null): AnchorPosition | undefined {
  const outer = container?.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport');
  if (!container || !outer) return;
  const containerRect = container.getBoundingClientRect();
  if (!themeBodyScroll(container)) {
    const viewport = outer.getBoundingClientRect();
    const elements = [...container.querySelectorAll<HTMLElement>('[data-block-anchor]')];
    const index = elements.findIndex((element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const nearest = elements[index];
    const scrollRatio =
      containerRect.height > 1
        ? Math.min(1, Math.max(0, (viewport.top - containerRect.top) / containerRect.height))
        : 0;
    return nearest
      ? {
          anchors: nearest.dataset.blockAnchor!.split(' '),
          index,
          indexRatio: elements.length > 1 ? index / (elements.length - 1) : 0,
          scrollRatio,
          count: elements.length,
          top: nearest.getBoundingClientRect().top,
          scrollport: outer,
        }
      : {
          anchors: [],
          index: 0,
          indexRatio: scrollRatio,
          scrollRatio,
          count: elements.length,
          top: viewport.top,
          scrollport: outer,
        };
  }
  const location = readerLocation(outer, container);
  const elements = [...container.querySelectorAll('[data-block-anchor]')];
  const scrollport = location?.scrollport ?? outer;
  const scrollRatio =
    scrollport.scrollHeight > scrollport.clientHeight
      ? scrollport.scrollTop / (scrollport.scrollHeight - scrollport.clientHeight)
      : 0;
  const index = location?.block ? elements.indexOf(location.block) : -1;
  return location?.block
    ? {
        anchors: location.block.dataset.blockAnchor!.split(' '),
        index,
        indexRatio: elements.length > 1 && index >= 0 ? index / (elements.length - 1) : scrollRatio,
        scrollRatio,
        count: elements.length,
        top: location.block.getBoundingClientRect().top,
        scrollport,
      }
    : undefined;
}
function selectionInside(node: HTMLElement) {
  return !!selectedReaderText(node);
}
const translationPlaceholderMessages: Partial<Record<Job['status'], string>> = {
  failed: '한국어 번역을 완료하지 못했어요.',
  cancelled: '한국어 번역을 취소했어요.',
  interrupted: '한국어 번역이 중단됐어요.',
  partial: '한국어 번역이 일부만 생성됐어요.',
};

export const SourceReader = memo(function SourceReader(props: ReaderProps) {
  return <SourceReaderContent key={props.source.id} {...props} />;
});
const SourceReaderContent = memo(function SourceReaderContent({
  source,
  index,
  sceneNumber,
  jobs,
  illustrations = [],
  latest,
  readerTarget,
  memo = '',
  branchInfo,
  run,
  startSelection,
  presentationRefreshKey,
  onRetry,
  retryCanReplace = false,
  onCheckRequest,
  activity,
}: ReaderProps) {
  const {
    portrait,
    requestPersona,
    illustrationsCollapsed = false,
    assets,
    imageOwner = false,
    refresh: refreshSource,
    onError,
    onNativeNotice,
    onFork,
    onSelectBranch,
    onRewindBranch,
    onDeleteScene,
    deletionDisabled,
    onModelSettings,
    retryDisabled,
    onEditingChange,
    onAskHelper: askSelectionHelper,
    onRegisterLore,
    onStartChanged,
    nativeInteractionRevision,
    beginStoryUiAdmission,
    storyUiStyle,
  } = useSourceReaderEnv();
  const request = run?.request;
  const requestImages = run?.snapshot.requestImages;
  const contextSummary = run?.contextSummary;
  const packageStart = run?.packageStart;
  const opening = !!run?.opening;
  const hasPackages = !!run?.hasPackages;
  const onAskHelper = askSelectionHelper
    ? (sourceId: string, text: string) => askSelectionHelper(sourceId, source.hash, text)
    : undefined;
  const interacted = useRef(false);
  const onRequestEditing = useCallback(
    (editing: boolean) => {
      if (editing) interacted.current = true;
      onEditingChange?.(`${source.id}:request`, editing);
    },
    [onEditingChange, source.id]
  );
  const codexWarning = useCodexContentWarning();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = async () => {
    if (mounted.current) await refreshSource();
  };
  const container = useRef<HTMLElement>(null);
  const restoreAnchor = useRef<AnchorPosition | undefined>(undefined);
  const [mode, setMode] = useState<ReaderMode>(() =>
    initialMode(
      source.id,
      !!(
        displayTranslationJob(source, latestTranslation(source, jobs)) ??
        latestStaleTranslation(source, jobs)
      )?.result
    )
  );
  const [pending, setPending] = useState('');
  const representation = deriveSceneRepresentation({
    source,
    jobs,
    mode,
    translationRequestPending: pending === 'translation',
  });
  const {
    translation,
    displayTranslation,
    validTranslation,
    translationOutdated,
    translationActive,
    translationLoading,
    canRetranslate,
  } = representation;
  const presentation = usePackagePresentation(
    source,
    displayTranslation,
    hasPackages === true,
    String(presentationRefreshKey ?? '')
  );
  const projected = presentation?.data;
  const nativeAction = createNativeRisuAction({
    source,
    nativeActionMeta: projected?.nativeAction,
    refresh,
    onError,
    onNativeNotice,
  });
  const [memoEditing, setMemoEditing] = useState(false);
  const [memoDraft, setMemoDraft] = useState(memo);
  const [memoSaving, setMemoSaving] = useState(false);
  useEffect(() => {
    if (!memoEditing) setMemoDraft(memo);
  }, [memo, memoEditing]);
  async function saveMemo() {
    if (memoSaving) return;
    setMemoSaving(true);
    try {
      await callEndpoint(readerEndpoints.saveSourceMemo, {
        sourceId: source.id,
        memo: memoDraft,
      });
      setMemoEditing(false);
      await refresh();
    } catch (error) {
      onError(toUiMessage(error, '장면 메모를 저장하지 못했어요.'));
    } finally {
      setMemoSaving(false);
    }
  }
  useEffect(() => {
    if (readerTarget?.sourceId === source.id && readerTarget.representation !== mode) return;
    const node = container.current;
    if (!node || !('IntersectionObserver' in window)) return;
    let sent = false;
    const observer = new IntersectionObserver((entries) => {
      if (sent || !entries.some((entry) => entry.isIntersecting)) return;
      sent = true;
      window.dispatchEvent(
        new CustomEvent(activityViewedEvent, {
          detail: { chatId: source.chatId, sourceId: source.id, representation: mode },
        })
      );
      observer.disconnect();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [source.chatId, source.id, mode, readerTarget]);
  const appliedTarget = useRef<ReaderTarget | undefined>(undefined);
  const targetTranslationAvailable = !!displayTranslation?.result;
  const translationPreviouslyAvailable = useRef(targetTranslationAvailable);
  const [translationReady, setTranslationReady] = useState(false);
  const sceneVisible = useRef(false);
  const [editor, setEditor] = useState<ReaderMode | null>(null);
  useEffect(() => {
    const justCompleted = !translationPreviouslyAvailable.current && targetTranslationAvailable;
    translationPreviouslyAvailable.current = targetTranslationAvailable;
    if (!justCompleted || readerTarget?.sourceId === source.id) return;
    try {
      if (sessionStorage.getItem(storageKeys.readerMode(source.id))) return;
      if (localStorage.getItem(storageKeys.readingLanguage) === 'original') return;
    } catch {
      return;
    }
    const node = container.current;
    if (sceneVisible.current && (interacted.current || editor || (node && selectionInside(node)))) {
      setTranslationReady(true);
      return;
    }
    restoreAnchor.current = currentAnchor(container.current);
    setMode('translation');
  }, [readerTarget?.sourceId, source.id, targetTranslationAvailable, editor]);
  useEffect(() => {
    if (translationActive) interacted.current = false;
  }, [translationActive]);
  useEffect(() => {
    const node = container.current;
    const scrollport = node?.closest<HTMLElement>('[data-reader-scrollport]');
    if (!node || !scrollport) return;
    return registerSceneInteraction(
      scrollport,
      node,
      () => {
        interacted.current = true;
      },
      (visible) => {
        sceneVisible.current = visible;
      }
    );
  }, []);
  useLayoutEffect(() => {
    if (appliedTarget.current === readerTarget) return;
    appliedTarget.current = readerTarget;
    if (readerTarget?.sourceId === source.id)
      setMode(
        readerTarget.representation === 'translation' && targetTranslationAvailable
          ? 'translation'
          : 'original'
      );
  }, [readerTarget, source.id, targetTranslationAvailable]);
  useEffect(() => {
    if (editor) interacted.current = true;
  }, [editor]);
  const editorOrigin = useRef<EditorOrigin | undefined>(undefined);
  const restoreEditor = useRef(false);
  useLayoutEffect(() => () => onEditingChange?.(source.id, false), [onEditingChange, source.id]);
  useLayoutEffect(() => {
    if (editor || !restoreEditor.current) return;
    restoreEditor.current = false;
    const origin = editorOrigin.current;
    editorOrigin.current = undefined;
    if (!origin) return;
    const { button, scrollport, offset } = origin;
    if (!button.isConnected || !scrollport.isConnected) return;
    let focused = false;
    return retainReaderNavigation(
      scrollport,
      {
        kind: 'source',
        element: button,
        ...(origin.body?.isConnected ? { bodyTop: origin.bodyTop } : {}),
        offset: Math.max(
          0,
          Math.min(offset, scrollport.clientHeight - button.getBoundingClientRect().height - 8)
        ),
      },
      () => button.isConnected && scrollport.isConnected,
      () => {
        if (!focused) button.focus({ preventScroll: true });
        focused = true;
      }
    );
  }, [editor]);
  const openEditor = (role: ReaderMode, button: HTMLButtonElement) => {
    const menu = button.closest<HTMLDetailsElement>('.action-menu');
    const origin = menu?.querySelector('summary') ?? button;
    const scrollport = origin.closest<HTMLElement>('[data-reader-scrollport]');
    const body = themeBodyScroll(container.current);
    editorOrigin.current = scrollport
      ? {
          button: origin,
          scrollport,
          offset: origin.getBoundingClientRect().top - scrollport.getBoundingClientRect().top,
          ...(body ? { body, bodyTop: body.scrollTop } : {}),
        }
      : undefined;
    if (menu) menu.open = false;
    onEditingChange?.(source.id, true);
    setEditor(role);
  };
  const closeEditor = () => {
    restoreEditor.current = true;
    onEditingChange?.(source.id, false);
    setEditor(null);
  };
  const context = source.sceneContext;
  const sceneEnabled = context?.sceneEnabled !== false;
  const requestEnabled = context?.requestEnabled !== false;
  const effectiveRequest = context?.requestText ?? request ?? '';
  const saveSceneContext = async (change: {
    requestText?: string;
    requestEnabled?: boolean;
    sceneEnabled?: boolean;
  }): Promise<boolean> => {
    try {
      await api(
        `/sources/${source.id}/scene-context`,
        { expectedRevision: context?.revision ?? 0, ...change },
        'PATCH'
      );
      await refresh();
      return true;
    } catch (error) {
      onError(toUiMessage(error, '기록 변경에 실패했어요.'));
      return false;
    }
  };
  const requestPending = useRef(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const showNotice = useTransientNotice();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const openDetails = (button: HTMLButtonElement) => {
    const menu = button.closest<HTMLDetailsElement>('.action-menu');
    if (menu) {
      menu.open = false;
      menu.querySelector('summary')?.focus({ preventScroll: true });
    }
    setDetailsOpen(true);
  };
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionErrorSource, setActionErrorSource] = useState('');
  const reportActionError = (error: string | null) => {
    setActionErrorSource('');
    setActionError(error);
  };
  const [streamingTranslationJob, setStreamingTranslationJob] = useState('');
  const translationStreaming =
    translation?.status === 'running' && streamingTranslationJob === translation.id;
  const blocks = useMemo(
    () =>
      source.blocks?.length
        ? source.blocks
        : [{ anchor: 'full', index: 0, text: source.text, start: 0, end: source.text.length }],
    [source.blocks, source.text]
  );
  const imageTarget: ImageTarget | undefined =
    mode === 'original'
      ? { mode: 'original', textHash: source.hash }
      : validTranslation && displayTranslation?.translationLayout
        ? {
            mode: 'translation',
            textHash: displayTranslation.translationLayout.textHash,
            translationJobId: displayTranslation.id,
            translationRevision: displayTranslation.revision ?? 1,
          }
        : undefined;
  const matchesImageTarget = (target?: ImageTarget) =>
    !!imageTarget &&
    !!target &&
    target.mode === imageTarget.mode &&
    target.textHash === imageTarget.textHash &&
    (target.mode === 'original' ||
      (imageTarget.mode === 'translation' &&
        target.translationJobId === imageTarget.translationJobId &&
        target.translationRevision === imageTarget.translationRevision));
  const latestImageJob = jobs
    .filter(
      (job) =>
        job.kind === 'image' &&
        job.sourceRevision === source.id &&
        (job.imageTarget?.mode ?? 'original') === mode
    )
    .sort((a, b) => (b.revision ?? 1) - (a.revision ?? 1))[0];
  const displayJobs = jobs.filter(
    (job) =>
      job.sourceHash === source.hash &&
      (job.kind !== 'translation' || job.id === translation?.id) &&
      job.kind !== 'status' &&
      (job.kind !== 'image' ||
        (job.id === latestImageJob?.id && matchesImageTarget(job.imageTarget)))
  );
  const attentionJobs = displayJobs.filter((job) => activeJob(job) || retryable(job.status));
  const image =
    latestImageJob && matchesImageTarget(latestImageJob.imageTarget) ? latestImageJob : undefined;
  const annotations =
    imageOwner &&
    image?.status === 'completed' &&
    image.result?.sourceRevision === source.id &&
    image.result.sourceHash === source.hash &&
    matchesImageTarget(image.result.imageTarget)
      ? (image.result.annotations ?? [])
      : [];
  const translationText = validTranslation?.text ?? '';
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
  const translationBlocks = useMemo(
    () => displayTranslation?.translationLayout?.blocks ?? [],
    [displayTranslation?.translationLayout?.blocks]
  );
  const nativeDisplay =
    projected?.format === 'risu-html' &&
    (mode === 'original' || (!!validTranslation && projected.translation?.html !== undefined));
  const plainBlockDisplay = !nativeDisplay;
  const canonicalText = mode === 'original' ? source.text : translationText;
  const canonicalBlocks = mode === 'original' ? blocks : translationBlocks;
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
  const renderStoryPart = (
    part: (typeof canonicalStorySegments)[number] | undefined,
    partIndex: number
  ) => {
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
        refresh={refresh}
      />
    );
  };
  const renderStorySlot = (id: string) => {
    const slotIndex = storySegments.findIndex((part) => part.id === id);
    return renderStoryPart(storySegments[slotIndex], slotIndex);
  };
  const displayedNative = mode === 'original' ? projected?.original : projected?.translation;
  const [nativeResolution, setNativeResolution] = useState<{
    html?: string;
    resolution: IllustrationSlotResolution;
  }>({
    resolution: {},
  });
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
    mode === 'original' ? source.hash : (displayTranslation?.translationLayout?.textHash ?? '');
  const illustrationLayout = useIllustrationLayout({
    sourceId: source.id,
    sourceHash: source.hash,
    contentHash: currentContentHash,
    illustrations,
    mode,
    translationHash:
      mode === 'translation' ? displayTranslation?.translationLayout?.textHash : undefined,
    anchors: (mode === 'original' ? blocks : translationBlocks).map((block) => block.anchor),
    canInline: true,
    inlineAnchors: nativeDisplay ? undefined : plainDocument.inlineAnchors,
    nativeMode: nativeDisplay,
    nativeResolution:
      nativeDisplay && nativeResolution.html === displayedNative?.html
        ? nativeResolution.resolution
        : undefined,
    plainExcerptResolution: nativeDisplay ? undefined : plainExcerptResolution,
    defaultCollapsed: illustrationsCollapsed,
    refresh,
    onError: reportActionError,
  });
  const [illustrationDialog, setIllustrationDialog] = useState(false);
  const [retryDialog, setRetryDialog] = useState(false);
  const [rewriteText, setRewriteText] = useState('');
  const [rewriteNotKept, setRewriteNotKept] = useState(false);
  const rewriteKey = storageKeys.requestEdit(source.runId);
  const openRewrite = () => {
    setRewriteText(readOptionalStorage('session', rewriteKey) ?? effectiveRequest);
    setRetryDialog(true);
  };
  const rewrite = (rewriteMode: 'replace' | 'copy') =>
    void action('retry', async () => {
      const accepted = onCheckRequest
        ? await onCheckRequest()
        : await onRetry?.(rewriteMode, rewriteText);
      if (accepted === false || !mounted.current) return;
      removeOptionalStorage('session', rewriteKey);
      setRetryDialog(false);
    });
  const [illustrationCount, setIllustrationCount] = useState(1);
  const [illustrationDirection, setIllustrationDirection] = useState('');
  const [illustrationDirectingMode, setIllustrationDirectingMode] = useState<
    '' | import('../core/illustration.js').IllustrationDirectingMode
  >('');
  const [illustrationPresetId, setIllustrationPresetId] = useState('');
  const illustrationRequestKey = useRef('');
  const previousHash = useRef(source.hash);
  const hasDisplayTranslationRef = useRef(!!displayTranslation?.result);
  hasDisplayTranslationRef.current = !!displayTranslation?.result;
  useLayoutEffect(() => {
    if (previousHash.current !== source.hash) {
      previousHash.current = source.hash;
      if (illustrationRequestKey.current) illustrationRequestKey.current = crypto.randomUUID();
      if (!hasDisplayTranslationRef.current) setMode('original');
    }
  }, [source.hash]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore the captured scroll anchor after a reader mode or source hash change.
  useLayoutEffect(() => {
    const previous = restoreAnchor.current;
    restoreAnchor.current = undefined;
    if (!previous) return;
    const elements = [
      ...(container.current?.querySelectorAll<HTMLElement>('[data-block-anchor]') ?? []),
    ];
    const target =
      elements.find((element) =>
        element.dataset.blockAnchor?.split(' ').some((anchor) => previous.anchors.includes(anchor))
      ) ??
      (elements.length === previous.count
        ? elements[previous.index]
        : elements.length > 0
          ? elements[
              Math.min(
                elements.length - 1,
                Math.max(0, Math.round(previous.indexRatio * (elements.length - 1)))
              )
            ]
          : undefined);
    if (target) {
      previous.scrollport.scrollTop += target.getBoundingClientRect().top - previous.top;
    } else if (container.current && previous.scrollRatio > 0) {
      const rect = container.current.getBoundingClientRect();
      const viewport = previous.scrollport.getBoundingClientRect();
      const desiredTop = rect.top + rect.height * previous.scrollRatio;
      previous.scrollport.scrollTop += desiredTop - viewport.top;
    }
  }, [mode, source.hash, displayTranslation?.translationLayout?.textHash]);

  const switchMode = (next: ReaderMode) => {
    setTranslationReady(false);
    if (next === mode) return;
    restoreAnchor.current = currentAnchor(container.current);
    setMode(next);
    writeOptionalStorage('session', storageKeys.readerMode(source.id), next);
  };
  const action = async (name: string, operation: () => Promise<unknown>) => {
    if (requestPending.current) return;
    requestPending.current = true;
    setPending(name);
    setActionError(null);
    setActionErrorSource('');
    try {
      await operation();
    } catch (error) {
      if (mounted.current) {
        setActionErrorSource(name);
        setActionError(toUiMessage(error, '요청을 완료하지 못했어요.'));
      }
    } finally {
      requestPending.current = false;
      setPending('');
    }
  };
  const viewTranslation = () => {
    if (
      representation.control.kind === 'toggle' &&
      representation.control.translationAction === 'switch'
    ) {
      switchMode('translation');
      return;
    }
    void action('translation', async () => {
      const proceed = await codexWarning.check(
        (signal) =>
          callEndpoint(readerEndpoints.preflightSourceContent, { sourceId: source.id }, signal),
        'translation'
      );
      if (!proceed || !mounted.current) return;
      switchMode('translation');
      await callEndpoint(readerEndpoints.requestSourceTranslation, { sourceId: source.id });
      await refresh();
    });
  };
  const inline = (anchor: string) =>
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
      });
  const leading = (
    <span className="folio">
      {opening
        ? packageStart
          ? `첫 메시지: ${packageStart.title}`
          : '첫 메시지'
        : `장면 ${formatNumber(sceneNumber ?? index + 1)}`}
    </span>
  );
  const badges = (
    <>
      {!sceneEnabled && <span className="scene-badge">{'컨텍스트에서 제외됨'}</span>}
      {validTranslation?.manual && mode === 'translation' && (
        <span className="scene-badge">{'직접 수정한 번역'}</span>
      )}
      {translationReady && mode === 'original' && validTranslation && (
        <button
          type="button"
          className="scene-badge scene-badge-action"
          aria-label={'번역이 준비됐어요. 번역 보기'}
          onClick={() => switchMode('translation')}
        >
          <Languages size={14} aria-hidden="true" />
          {'번역이 준비됐어요'}
        </button>
      )}
    </>
  );
  const trailing = (
    <SceneRepresentationControl
      control={representation.control}
      onSelectTranslation={viewTranslation}
      onSelectOriginal={() => switchMode('original')}
    />
  );
  const activityNode = activity?.({ leading, badges }) || null;
  const rewritable = !!(onRetry || onCheckRequest);
  const retranslate = () => {
    void action('translation', async () => {
      const proceed = await codexWarning.check(
        (signal) =>
          callEndpoint(readerEndpoints.preflightSourceContent, { sourceId: source.id }, signal),
        'translation'
      );
      if (!proceed || !mounted.current) return;
      await callEndpoint(readerEndpoints.retranslateSource, { sourceId: source.id });
      switchMode('translation');
      await refresh();
    });
  };
  const readingContent = useRef<HTMLDivElement>(null);
  const bookmark = useRef<{ add: () => void }>(null);
  const sourceVersion = `${source.hash}:${source.editRevision ?? 0}`;
  const shownTranslationHash = displayTranslation?.translationLayout?.textHash;
  const revisionTarget: ReaderRevisionTarget | null =
    mode === 'original'
      ? {
          representation: 'original',
          text: source.text,
          request: {
            target: 'source',
            expectedSourceHash: source.hash,
            expectedRevision: source.editRevision ?? 0,
          },
          parts: { source: sourceVersion, translation: '' },
        }
      : typeof validTranslation?.text === 'string' && shownTranslationHash
        ? {
            representation: 'translation',
            text: validTranslation.text,
            originalText: source.text,
            request: {
              target: 'translation',
              expectedSourceHash: source.hash,
              expectedRevision: translationEditRevision(source, translation),
              expectedTextHash: shownTranslationHash,
            },
            parts: {
              source: sourceVersion,
              translation: `${translationEditRevision(source, translation)}:${shownTranslationHash}`,
            },
          }
        : null;
  const applyRevision = async (req: SelectionRevisionTarget, text: string) => {
    const position = currentAnchor(container.current);
    try {
      if (req.target === 'translation')
        await api(
          `/sources/${source.id}/translation`,
          {
            text,
            expectedRevision: req.expectedRevision,
            expectedSourceHash: req.expectedSourceHash,
            expectedTextHash: req.expectedTextHash,
          },
          'PUT'
        );
      else
        await api(
          `/sources/${source.id}/text`,
          { text, expectedRevision: req.expectedRevision },
          'PUT'
        );
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) await refresh();
      throw error;
    }
    restoreAnchor.current = position;
    await refresh();
  };
  const copyCurrent = (from: 'button' | 'menu') =>
    void action('copy', async () => {
      const text = mode === 'translation' ? (validTranslation?.text ?? '') : source.text;
      if (!navigator.clipboard) throw new UiError('이 브라우저에서는 복사를 지원하지 않아요.');
      await navigator.clipboard.writeText(text);
      if (!mounted.current) return;
      if (from === 'menu') showNotice('본문을 복사했어요.');
      else setCopied(true);
    });
  return (
    <article
      ref={container}
      className={`source${!sceneEnabled ? ' scene-context-muted' : ''}`}
      id={`source-${source.id}`}
      data-testid="source"
      data-source-id={source.id}
      data-representation={mode}
      data-content-hash={
        mode === 'translation' ? displayTranslation?.translationLayout?.textHash : source.hash
      }
      data-uimori-part="scene"
    >
      <CodexContentWarningDialog gate={codexWarning} />
      {latest && projected?.format === 'risu-html' && (
        <RisuInteractionDialog
          chatId={source.chatId}
          refreshKey={nativeInteractionRevision}
          onError={onError}
        />
      )}
      <ThemeFrame
        portrait={portrait}
        requestPersona={request && !opening ? requestPersona : undefined}
      >
        <div slot="request" data-uimori-part="request">
          {!opening && (request || requestImages?.length) && (
            <RequestMessage
              runId={source.runId}
              request={effectiveRequest}
              originalRequest={request}
              images={requestImages}
              displayText={
                context?.requestText == null ? presentation?.data?.request?.text : undefined
              }
              requestEnabled={requestEnabled}
              onSave={(value) => saveSceneContext({ requestText: value })}
              onToggleRequest={async () => {
                await saveSceneContext({ requestEnabled: !requestEnabled });
              }}
              sceneEnabled={sceneEnabled}
              onToggleScene={async () => {
                await saveSceneContext({ sceneEnabled: !sceneEnabled });
              }}
              compactActions={latest ? 'always' : 'tap'}
              onRewrite={onRetry || onCheckRequest ? openRewrite : undefined}
              rewriteDisabled={retryDisabled && !onCheckRequest}
              disabled={retryDisabled}
              onEditingChange={onRequestEditing}
            />
          )}
        </div>
        <div slot="heading" data-uimori-part="heading">
          <div className="scene-header">
            {activityNode ?? (
              <div className="scene-header-lead">
                {leading}
                {badges}
              </div>
            )}
            <div className="scene-header-tools">
              {branchInfo && branchInfo.total > 1 && onSelectBranch && (
                <div
                  className="scene-branch-switcher"
                  data-testid="scene-branch-switcher"
                  role="group"
                  aria-label={'장면 갈림길 전환'}
                >
                  <button
                    type="button"
                    className="ghost"
                    aria-label={'이전 갈림길'}
                    disabled={
                      !branchInfo.prevHeadRevision || !!editor || !!pending || retryDisabled
                    }
                    onClick={() => {
                      if (branchInfo.prevHeadRevision) {
                        void action('branch', () =>
                          onSelectBranch(
                            branchInfo.prevHeadRevision!,
                            branchInfo.prevSiblingId ?? undefined
                          )
                        );
                      }
                    }}
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                  </button>
                  <span className="scene-branch-count">
                    {`${formatNumber(branchInfo.index)} / ${formatNumber(branchInfo.total)}`}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    aria-label={'다음 갈림길'}
                    disabled={
                      !branchInfo.nextHeadRevision || !!editor || !!pending || retryDisabled
                    }
                    onClick={() => {
                      if (branchInfo.nextHeadRevision) {
                        void action('branch', () =>
                          onSelectBranch(
                            branchInfo.nextHeadRevision!,
                            branchInfo.nextSiblingId ?? undefined
                          )
                        );
                      }
                    }}
                  >
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </div>
              )}
              {latest && branchInfo?.latestChildHeadRevision && onSelectBranch && (
                <button
                  type="button"
                  className="ghost scene-branch-restore"
                  data-testid="scene-branch-restore"
                  disabled={!!editor || !!pending || retryDisabled}
                  onClick={() => {
                    void action('branch', () =>
                      onSelectBranch(
                        branchInfo.latestChildHeadRevision!,
                        branchInfo.latestChildId ?? undefined
                      )
                    );
                  }}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>{'원래 전개로 돌아가기'}</span>
                </button>
              )}
              <button
                type="button"
                className={`ghost scene-memo-trigger${memo ? ' has-memo' : ''}`}
                aria-expanded={memoEditing}
                title={memo || '장면 메모 남기기'}
                onClick={() => {
                  setMemoDraft(memo);
                  setMemoEditing((open) => !open);
                }}
              >
                <StickyNote size={14} aria-hidden="true" />
                <span>{memo ? '메모' : '메모 추가'}</span>
              </button>
              {trailing}
            </div>
          </div>
          {memoEditing ? (
            <form
              className="scene-memo-editor"
              onSubmit={(event) => {
                event.preventDefault();
                void saveMemo();
              }}
            >
              <textarea
                rows={3}
                aria-label={'장면 빠른 메모'}
                placeholder={
                  '이 장면에 남길 복선·메모를 입력하세요 (비우고 저장하면 삭제, Ctrl+Enter 저장)'
                }
                maxLength={16000}
                value={memoDraft}
                disabled={memoSaving}
                onChange={(event) => setMemoDraft(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void saveMemo();
                  }
                }}
              />
              <button type="submit" className="secondary" disabled={memoSaving}>
                {memoSaving ? '저장 중…' : '저장'}
              </button>
              <button
                type="button"
                className="ghost"
                disabled={memoSaving}
                onClick={() => setMemoEditing(false)}
              >
                {'취소'}
              </button>
            </form>
          ) : (
            memo && (
              <button
                type="button"
                className="scene-memo-pill"
                onClick={() => {
                  setMemoDraft(memo);
                  setMemoEditing(true);
                }}
              >
                <StickyNote size={13} aria-hidden="true" />
                <span>{memo}</span>
              </button>
            )
          )}
          {!activityNode && <ContextSummaryStatus summary={contextSummary} />}
        </div>
        <div slot="body" data-uimori-part="body">
          {editor && (
            <SceneTextEditor
              key={editor}
              role={editor}
              source={source}
              translation={translation}
              onCancel={closeEditor}
              onSaved={async () => {
                await refresh();
                if (mounted.current) {
                  closeEditor();
                  if (editor === 'translation') switchMode('translation');
                }
              }}
            />
          )}
          <div
            ref={readingContent}
            hidden={!!editor}
            className="source-reading-content"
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
                  onClick={retranslate}
                >
                  {'다시 번역'}
                </button>
              </div>
            )}
            {validTranslation && translationLoading && mode === 'translation' && (
              <LoadingState presentation="inline" label={'한국어 번역을 준비하고 있어요.'} />
            )}
            {hasPackages && !presentation ? (
              <LoadingState presentation="placeholder" label={'봇 화면을 준비하고 있어요…'} />
            ) : storyUiLoading ? (
              <LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />
            ) : nativeDisplay ? (
              <div data-testid={mode === 'original' ? 'source-text' : 'translation-text'}>
                <RisuMessageSurface
                  html={displayedNative?.html ?? ''}
                  css={displayedNative?.css}
                  blocks={canonicalBlocks}
                  sourceId={source.id}
                  displayHints={projected?.displayHints}
                  renderStoryUi={(idx) => renderStoryPart(canonicalStorySegments[idx], idx)}
                  onAction={nativeAction}
                  disabled={presentation?.pending}
                  revisionKey={`${source.id}:${source.hash}:${projected.nativeAction?.expectedHeadRevision ?? ''}:${projected.nativeAction?.expectedVariableRevision ?? ''}`}
                  illustrationTargets={illustrationLayout.nativeTargets}
                  renderIllustration={illustrationLayout.inlineByKey}
                  onIllustrationResolution={receiveNativeResolution}
                  pinMode={illustrationLayout.pinMode}
                  onPinSelect={(choice) =>
                    void illustrationLayout.commitPin({
                      endExcerpt: choice.endExcerpt,
                      boundaryIndex: choice.boundaryIndex,
                    })
                  }
                />
              </div>
            ) : mode === 'original' ? (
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
                  onPinSelect={(choice) =>
                    void illustrationLayout.commitPin({ blockAnchor: choice.blockAnchor })
                  }
                  afterBlock={(anchor) => (
                    <>
                      {inline(anchor)}
                      {illustrationLayout.inline(anchor)}
                    </>
                  )}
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
                  onPinSelect={(choice) =>
                    void illustrationLayout.commitPin({ blockAnchor: choice.blockAnchor })
                  }
                  afterBlock={(anchor) => (
                    <>
                      {inline(anchor)}
                      {illustrationLayout.inline(anchor)}
                    </>
                  )}
                />
                {translationBlocks
                  .filter((block) => !plainDocument.inlineAnchors.includes(block.anchor))
                  .map((block) => (
                    <Fragment key={block.anchor}>{inline(block.anchor)}</Fragment>
                  ))}
              </div>
            ) : (
              <>
                {translation?.status === 'running' && (
                  <StreamingResponse
                    key={translation.id}
                    taskKind="translation"
                    taskId={translation.id}
                    taskStatus="running"
                    quietUntilText
                    onText={(arrived) => setStreamingTranslationJob(arrived ? translation.id : '')}
                  />
                )}
                <div
                  className={`translation-placeholder${translationLoading ? ' is-loading' : ''}`}
                  role={translationLoading ? undefined : 'status'}
                >
                  {translationStreaming ? null : translationLoading ? (
                    <LoadingState
                      presentation="placeholder"
                      label={'한국어 번역을 준비하고 있어요.'}
                    />
                  ) : (
                    <p>
                      {translation
                        ? (translationPlaceholderMessages[translation.status] ??
                          '한국어 번역이 아직 준비되지 않았어요.')
                        : '이 장면에는 아직 한국어 번역이 없어요.'}
                    </p>
                  )}
                  <div className="form-actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => switchMode('original')}
                    >
                      {'원문부터 읽기'}
                    </button>
                  </div>
                </div>
              </>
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
            onBookmark={() => bookmark.current?.add()}
            onApply={applyRevision}
          />
          {presentation?.error && (
            <p className="error" role="alert">
              {presentation.error}
            </p>
          )}
          <PackagePresentationIssues data={presentation?.data} />
          {!activityNode && (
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
                      <JobActions job={job} refresh={refresh} onError={reportActionError} compact />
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
        </div>
        <div slot="actions" data-uimori-part="actions" className="source-actions">
          <SceneActionBar
            container={container}
            bookmark={bookmark}
            source={source}
            sceneNumber={sceneNumber}
            mode={mode}
            editor={editor}
            pending={pending}
            latest={latest}
            copied={copied}
            opening={opening}
            request={request}
            requestImages={requestImages}
            translationText={translationText}
            canRetranslate={canRetranslate}
            rewritable={rewritable}
            retryDisabled={retryDisabled}
            onCheckRequest={onCheckRequest}
            illustrations={illustrations}
            imageOwner={imageOwner}
            imageTarget={imageTarget}
            image={image}
            latestImageJob={latestImageJob}
            sceneEnabled={sceneEnabled}
            startSelection={startSelection}
            hasActivityNode={!!activityNode}
            deletionDisabled={deletionDisabled}
            onCopyCurrent={copyCurrent}
            onOpenEditor={openEditor}
            onRetranslate={retranslate}
            onOpenRewrite={openRewrite}
            onAskHelper={onAskHelper}
            onOpenIllustrationDialog={() => {
              if (!illustrationRequestKey.current)
                illustrationRequestKey.current = crypto.randomUUID();
              setIllustrationDialog(true);
            }}
            onFork={onFork}
            onRewindBranch={onRewindBranch}
            onSaveSceneContext={saveSceneContext}
            onAction={action}
            onRefresh={refresh}
            onOpenDetails={openDetails}
            onDeleteScene={onDeleteScene}
            onError={onError}
            onStartChanged={onStartChanged}
          />
          <SceneRewriteDialog
            open={retryDialog}
            pending={pending}
            requestImages={requestImages}
            rewriteText={rewriteText}
            rewriteKey={rewriteKey}
            rewriteNotKept={rewriteNotKept}
            actionError={actionError}
            onCheckRequest={onCheckRequest}
            retryCanReplace={retryCanReplace}
            retryDisabled={retryDisabled}
            onChangeText={(value, notKept) => {
              setRewriteText(value);
              setRewriteNotKept(notKept);
            }}
            onRewrite={rewrite}
            onClose={() => setRetryDialog(false)}
          />
          <SceneIllustrationDialog
            open={illustrationDialog}
            pending={pending}
            source={source}
            count={illustrationCount}
            direction={illustrationDirection}
            directingMode={illustrationDirectingMode}
            presetId={illustrationPresetId}
            actionError={actionError}
            requestKey={illustrationRequestKey}
            onChangeCount={setIllustrationCount}
            onChangeDirection={setIllustrationDirection}
            onChangeDirectingMode={setIllustrationDirectingMode}
            onChangePresetId={setIllustrationPresetId}
            onAction={action}
            onRefresh={refresh}
            onClose={() => setIllustrationDialog(false)}
          />
          <SceneInfoDialog
            open={detailsOpen}
            hasActivityNode={!!activityNode}
            source={source}
            displayJobs={displayJobs}
            refresh={refresh}
            onReportActionError={reportActionError}
            onClose={() => setDetailsOpen(false)}
          />
        </div>
        {actionError && (
          <p className="error source-action-error" role="alert">
            {actionError}
            {onModelSettings &&
              (actionErrorSource === 'retry' || actionErrorSource === 'translation') && (
                <button type="button" className="secondary" onClick={onModelSettings}>
                  {'역할별 모델'}
                </button>
              )}
          </p>
        )}
      </ThemeFrame>
    </article>
  );
});
