import { readerEndpoints } from '#contracts';
import { formatNumber } from './format.js';
import { UiError } from './ui-error.js';
import { toUiMessage } from './api-errors.js';

import type { RequestImage } from '../core/request-images.js';
import { REQUEST_TEXT_MAX_CHARS } from '../core/content-limits.js';
import { createImageOwnerDisplayText } from '../core/image-placement.js';
import { compileReadingMarkdown, projectReadingText } from '../core/reading-markdown.js';
import { themeBodyScroll, readerLocation } from './theme-body-scroll.js';
import { BookmarkButton } from './Bookmarks.js';
import { captureReaderLocation } from './useReadingSync.js';
import type { ReaderTarget } from '../core/reader-target.js';
import { ThemeFrame } from './ThemeFrame.js';
import { canRejudgeTranslation } from '../core/translation-recovery.js';
import { displayTranslationJob, latestTranslation } from '../core/translation-display.js';
import { resolveInlineImage } from './image-placement.js';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Asset } from '../core/product.js';
import type { Illustration } from '../core/illustration.js';
import type { ChatDetail, ImageTarget, Job, ReaderRun, RunReceipt, Source } from '../core/types.js';
import { useIllustrationLayout } from './IllustrationStrip.js';
import { illustrationActive } from './illustration-labels.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { api, ApiError, callEndpoint, definiteRejection, labels } from './api.js';
import { auxiliaryErrorDiagnostic } from './auxiliary-error.js';
import { ProviderRejectionNotice } from './provider-rejection.js';
import { Prose } from './Prose.js';
import { storyUiEditableText, type StoryUiSegment } from '../core/story-ui-scan.js';
import { InvalidStoryUi } from './InvalidStoryUi.js';
import { hasStoryUi, useStoryUiParser } from './story-ui-parser.js';
import { StoryUi } from './LazyStoryUi.js';
import { StreamingResponse } from './StreamingResponse.js';
import { selectedReaderText } from './reader-dom.js';
import { RisuMessageSurface } from './RisuMessageSurface.js';
import type { RisuAction } from './risu-message-surface.js';
import { retainReaderNavigation } from './reader-navigation-scroll.js';
import { RisuInteractionDialog } from './RisuInteractionDialog.js';
import { LazyDiagnostics } from './LazyDiagnostics.js';
import { endpointRecord, type RecordSource } from './useApiRecord.js';
import { LoadingState } from './LoadingState.js';
import { ActionMenu } from './ActionMenu.js';
import { IconButton } from './IconButton.js';
import {
  CopyIcon,
  DeleteIcon,
  DropdownIcon,
  EditIcon,
  ExpandIcon,
  HelperIcon,
  IllustrationIcon,
  ImagesIcon,
  RefreshIcon,
} from './ui-icons.js';
import { Check, Eye, EyeOff, GitFork, Info, Languages, ListRestart, Save, X } from 'lucide-react';
import { Dialog } from './Dialog.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { useTransientNotice } from './TransientNotice.js';
import { PackageStartPicker, type PackageStartSelection } from './PackageStartPicker.js';
import { SaveConflictDialog } from './SaveConflictDialog.js';
import { CodexContentWarningDialog } from './CodexContentWarningDialog.js';
import { useCodexContentWarning } from './useCodexContentWarning.js';
import { activityViewedEvent } from './useActivityFeed.js';

import { PackagePresentationIssues, usePackagePresentation } from './PackagePresentation.js';
import './source-edit.css';
import { SourceVersions } from './SourceVersions.js';
import { RequestMessage } from './RequestMessage.js';
import { StoredRequestImages } from './RequestImages.js';
import { SelectionRevision } from './SelectionRevision.js';
import { ReaderSelectionTools, type ReaderRevisionTarget } from './ReaderSelectionTools.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';
import { useShortcut } from './shortcuts.js';
import {
  readOptionalJson,
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from './optional-storage.js';
import { storageKeys } from './storage-keys.js';

type NativeActionReceipt = {
  created: boolean;
  notifications?: { kind: string; text: string }[];
};
type NativeActionCommand = {
  path: string;
  body: Record<string, unknown>;
  acknowledged: boolean;
  uncertain: boolean;
  unchanged: boolean;
  inFlight?: Promise<boolean>;
  waiters: number;
  confirmationFailed: boolean;
};
const pendingNativeActions = new Map<string, NativeActionCommand>();

type ReaderMode = 'original' | 'translation';
type SceneHeaderSlots = { leading: ReactNode; badges: ReactNode };
type ReaderProps = {
  portrait?: ReactNode;
  requestPersona?: ReactNode;
  readerTarget?: ReaderTarget;
  source: Source;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations?: Illustration[];
  illustrationsCollapsed?: boolean;
  assets: Asset[];
  imageOwner?: boolean;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onNativeNotice?: (messages: string[]) => void;
  onFork: (sourceId: string) => Promise<void>;
  onDeleteScene?: (chatId: string, sourceId: string) => void;
  deletionDisabled?: boolean;
  onRetry?: (mode?: 'replace' | 'copy', text?: string) => Promise<boolean>;
  retryCanReplace?: boolean;
  onModelSettings?: () => void;
  retryDisabled?: boolean;
  onEditingChange?: (sourceId: string, editing: boolean) => void;
  request?: string;
  requestImages?: RequestImage[];
  latest?: boolean;
  onCheckRequest?: () => Promise<boolean>;
  onAskHelper?: (sourceId: string, text: string) => void;
  contextSummary?: ReaderRun['contextSummary'];
  packageStart?: { mode: 'authored'; title: string };
  opening?: boolean;
  startSelection?: PackageStartSelection;
  onStartChanged?: () => void;
  activity?: (slots: SceneHeaderSlots) => ReactNode;
  hasPackages?: boolean;
  presentationRefreshKey?: string | number;
  nativeInteractionRevision?: number;
  beginStoryUiAdmission?: () => (run: RunReceipt) => void;
  storyUiStyle?: import('../core/story-ui-style.js').StoryUiStyleSetting;
};
type AnchorPosition = {
  anchors: string[];
  index: number;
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
  if (!themeBodyScroll(container)) {
    const viewport = outer.getBoundingClientRect();
    const elements = [...container.querySelectorAll<HTMLElement>('[data-block-anchor]')];
    const index = elements.findIndex((element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const nearest = elements[index];
    return nearest
      ? {
          anchors: nearest.dataset.blockAnchor!.split(' '),
          index,
          count: elements.length,
          top: nearest.getBoundingClientRect().top,
          scrollport: outer,
        }
      : undefined;
  }
  const location = readerLocation(outer, container);
  const elements = [...container.querySelectorAll('[data-block-anchor]')];
  return location?.block
    ? {
        anchors: location.block.dataset.blockAnchor!.split(' '),
        index: elements.indexOf(location.block),
        count: elements.length,
        top: location.block.getBoundingClientRect().top,
        scrollport: location.scrollport,
      }
    : undefined;
}
function translationEditRevision(source: Source, translation?: Job) {
  return translation?.revision ?? source.translationRevision ?? (translation ? 1 : 0);
}
function selectionInside(node: HTMLElement) {
  return !!selectedReaderText(node);
}
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const retryable = (status: string) =>
  ['failed', 'cancelled', 'partial', 'interrupted'].includes(status);
const activeJob = (job: Job) => job.status === 'queued' || job.status === 'running';
export const jobTitle = (job: Job) =>
  job.kind === 'translation'
    ? '한국어 번역'
    : job.kind === 'status'
      ? '이전 보조 작업'
      : `${job.imageTarget?.mode === 'translation' ? '번역' : '원문'} 이미지 배치`;
const translationPlaceholderMessages: Partial<Record<Job['status'], string>> = {
  failed: '한국어 번역을 완료하지 못했어요.',
  cancelled: '한국어 번역을 취소했어요.',
  interrupted: '한국어 번역이 중단됐어요.',
  partial: '한국어 번역이 일부만 생성됐어요.',
};

export function SourceReader(props: ReaderProps) {
  return <SourceReaderContent key={props.source.id} {...props} />;
}
function SourceReaderContent({
  portrait,
  requestPersona,
  readerTarget,
  source,
  index,
  sceneNumber,
  jobs,
  illustrations = [],
  illustrationsCollapsed = false,
  assets,
  imageOwner = false,
  refresh: refreshSource,
  onError,
  onNativeNotice,
  onFork,
  onDeleteScene,
  deletionDisabled,
  onRetry,
  retryCanReplace = false,
  onModelSettings,
  retryDisabled,
  onEditingChange,
  request,
  requestImages,
  latest,
  onCheckRequest,
  onAskHelper,
  contextSummary,
  packageStart,
  opening = false,
  startSelection,
  onStartChanged,
  activity,
  hasPackages,
  presentationRefreshKey,
  nativeInteractionRevision,
  beginStoryUiAdmission,
  storyUiStyle,
}: ReaderProps) {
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
  const translation = latestTranslation(source, jobs);
  const displayTranslation = displayTranslationJob(source, translation);
  const presentation = usePackagePresentation(
    source,
    displayTranslation,
    hasPackages === true,
    String(presentationRefreshKey ?? '')
  );
  const projected = presentation?.data;
  const nativeAction: RisuAction = async (kind, name, payload) => {
    if (!projected?.nativeAction) return;
    try {
      const path = `/chats/${source.chatId}/sources/${source.id}/risu-action`;
      const identity = JSON.stringify({
        chatId: source.chatId,
        program: projected.nativeAction.program ?? source.id,
        sourceIdentity: projected.nativeAction.sourceIdentity ?? source.id,
        sourceHash: source.hash,
        kind,
        name,
        ...payload,
      });
      const command: NativeActionCommand = pendingNativeActions.get(identity) ?? {
        path,
        body: {
          expectedHeadRevision: projected.nativeAction.expectedHeadRevision,
          expectedHeadHash: projected.nativeAction.expectedHeadHash,
          expectedVariableRevision: projected.nativeAction.expectedVariableRevision,
          kind,
          name,
          ...(payload?.data !== undefined ? { data: payload.data } : {}),
          ...(payload?.triggerId !== undefined ? { triggerId: payload.triggerId } : {}),
          idempotencyKey: crypto.randomUUID(),
        },
        acknowledged: false,
        uncertain: false,
        unchanged: false,
        waiters: 0,
        confirmationFailed: false,
      };
      pendingNativeActions.set(identity, command);
      const joined = !!command.inFlight;
      if (!joined) command.confirmationFailed = false;
      const operation = (command.inFlight ??= (async () => {
        const confirmationOnly = command.acknowledged;
        if (!command.acknowledged) {
          const result = await api<NativeActionReceipt>(command.path, command.body);
          command.acknowledged = true;
          command.unchanged = result.created === false;
          if (result.notifications?.length)
            onNativeNotice?.(result.notifications.map((notice) => notice.text));
        }
        await refresh();
        return command.unchanged || confirmationOnly;
      })());
      command.waiters++;
      try {
        const unchanged = await operation;
        if (joined) await refresh();
        if (unchanged || joined) return { unchanged: true };
      } catch (error) {
        command.confirmationFailed = true;
        const terminalReceipt =
          error instanceof ApiError &&
          error.status === 409 &&
          [
            'RISU_NATIVE_ACTION_FAILED',
            'RISU_NATIVE_ACTION_CANCELLED',
            'RISU_NATIVE_ACTION_INTERRUPTED',
          ].includes(error.code ?? '');
        if (
          !command.acknowledged &&
          (terminalReceipt || (!command.uncertain && definiteRejection(error)))
        ) {
          if (pendingNativeActions.get(identity) === command) pendingNativeActions.delete(identity);
        } else command.uncertain = true;
        throw error;
      } finally {
        command.waiters--;
        if (!command.waiters && command.inFlight === operation) {
          command.inFlight = undefined;
          if (
            command.acknowledged &&
            !command.confirmationFailed &&
            pendingNativeActions.get(identity) === command
          )
            pendingNativeActions.delete(identity);
        }
      }
    } catch (error) {
      onError(toUiMessage(error));
      throw error;
    }
  };
  const [mode, setMode] = useState<ReaderMode>(() =>
    initialMode(source.id, !!displayTranslation?.result)
  );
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
  const translationActive = !!translation && activeJob(translation);
  useEffect(() => {
    if (translationActive) interacted.current = false;
  }, [translationActive]);
  useEffect(() => {
    const node = container.current;
    const scrollport = node?.closest<HTMLElement>('[data-reader-scrollport]');
    if (!node || !scrollport) return;
    const visibility = new IntersectionObserver(
      ([entry]) => {
        sceneVisible.current = entry.isIntersecting;
      },
      { root: scrollport }
    );
    visibility.observe(node);
    const mark = () => {
      if (sceneVisible.current) interacted.current = true;
    };
    const key = (event: KeyboardEvent) => {
      if (
        SCROLL_KEYS.has(event.key) &&
        !(event.target instanceof Element && event.target.closest(EDITABLE))
      )
        mark();
    };
    const scrollbar = (event: PointerEvent) => {
      if (event.target === scrollport || event.target === themeBodyScroll(node)) mark();
    };
    const selected = () => {
      if (selectionInside(node)) interacted.current = true;
    };
    scrollport.addEventListener('wheel', mark, { passive: true });
    scrollport.addEventListener('touchmove', mark, { passive: true });
    scrollport.addEventListener('keydown', key);
    scrollport.addEventListener('pointerdown', scrollbar);
    document.addEventListener('selectionchange', selected);
    return () => {
      visibility.disconnect();
      scrollport.removeEventListener('wheel', mark);
      scrollport.removeEventListener('touchmove', mark);
      scrollport.removeEventListener('keydown', key);
      scrollport.removeEventListener('pointerdown', scrollbar);
      document.removeEventListener('selectionchange', selected);
    };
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
  const [pending, setPending] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionErrorSource, setActionErrorSource] = useState('');
  const reportActionError = (error: string | null) => {
    setActionErrorSource('');
    setActionError(error);
  };
  const translationLoading = pending === 'translation' || !!(translation && activeJob(translation));
  const [streamingTranslationJob, setStreamingTranslationJob] = useState('');
  const translationStreaming =
    translation?.status === 'running' && streamingTranslationJob === translation.id;
  const validTranslation =
    displayTranslation?.result?.sourceRevision === source.id &&
    displayTranslation.result.sourceHash === source.hash
      ? displayTranslation.result
      : null;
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
      imageOwner
        ? []
        : assets
            .filter((asset) => asset.chatId === source.chatId && asset.allowedUse !== 'profile')
            .map((asset) => asset.url),
    [assets, imageOwner, source.chatId]
  );
  const translationBlocks = useMemo(
    () => displayTranslation?.translationLayout?.blocks ?? [],
    [displayTranslation?.translationLayout?.blocks]
  );
  const nativeDisplay =
    projected?.format === 'risu-html' &&
    (mode === 'original' || (!!validTranslation && projected.translation?.html !== undefined));
  const plainBlockDisplay =
    !nativeDisplay &&
    !(mode === 'original' ? projected?.original.changed : projected?.translation?.changed);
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
    index: number
  ) => {
    if (!part || part.kind === 'pending') return null;
    if (part.kind !== 'ui') return <InvalidStoryUi text={part.text} />;
    const canonical = canonicalStorySegments[index];
    const original = originalStorySegments[index];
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
    const index = storySegments.findIndex((part) => part.id === id);
    return renderStoryPart(storySegments[index], index);
  };
  const displayedNative = mode === 'original' ? projected?.original : projected?.translation;
  const [nativeAnchors, setNativeAnchors] = useState<{ html?: string; anchors: string[] }>({
    anchors: [],
  });
  const receiveNativeAnchors = useCallback(
    (anchors: string[]) => {
      setNativeAnchors({ html: displayedNative?.html, anchors });
    },
    [displayedNative?.html]
  );
  const illustrationLayout = useIllustrationLayout({
    sourceId: source.id,
    sourceHash: source.hash,
    illustrations,
    mode,
    translationHash:
      mode === 'translation' ? displayTranslation?.translationLayout?.textHash : undefined,
    anchors: (mode === 'original' ? blocks : translationBlocks).map((block) => block.anchor),
    canInline:
      nativeDisplay ||
      !(mode === 'original' ? projected?.original.changed : projected?.translation?.changed),
    inlineAnchors: nativeDisplay
      ? nativeAnchors.html === displayedNative?.html
        ? nativeAnchors.anchors
        : []
      : plainDocument.inlineAnchors,
    defaultCollapsed: illustrationsCollapsed,
    refresh,
    onError: reportActionError,
  });
  const [illustrationDialog, setIllustrationDialog] = useState(false);
  const [retryDialog, setRetryDialog] = useState(false);
  const [rewriteText, setRewriteText] = useState('');
  const [rewriteNotKept, setRewriteNotKept] = useState(false);
  const rewriteInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (retryDialog) rewriteInput.current?.focus({ preventScroll: true });
  }, [retryDialog]);
  const rewriteKey = storageKeys.requestEdit(source.runId);
  const openRewrite = () => {
    setRewriteText(readOptionalStorage('session', rewriteKey) ?? effectiveRequest);
    setRetryDialog(true);
  };
  const rewrite = (mode: 'replace' | 'copy') =>
    void action('retry', async () => {
      const accepted = onCheckRequest ? await onCheckRequest() : await onRetry?.(mode, rewriteText);
      if (accepted === false || !mounted.current) return;
      removeOptionalStorage('session', rewriteKey);
      setRetryDialog(false);
    });
  const [startPickerOpen, setStartPickerOpen] = useState(false);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const moreActionsId = useId();
  const collapseMoreActionsWithMenu = useCallback((button: HTMLButtonElement | null) => {
    const menu = button?.closest('details');
    if (!menu) return;
    const collapse = () => {
      if (!menu.open) setMoreActionsOpen(false);
    };
    menu.addEventListener('toggle', collapse);
    return () => menu.removeEventListener('toggle', collapse);
  }, []);
  const [illustrationCount, setIllustrationCount] = useState(1);
  const [illustrationDirection, setIllustrationDirection] = useState('');
  const illustrationRequestKey = useRef('');
  const previousHash = useRef(source.hash);
  useLayoutEffect(() => {
    if (previousHash.current !== source.hash) {
      previousHash.current = source.hash;
      if (illustrationRequestKey.current) illustrationRequestKey.current = crypto.randomUUID();
      setMode('original');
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
      ) ?? (elements.length === previous.count ? elements[previous.index] : undefined);
    if (target) previous.scrollport.scrollTop += target.getBoundingClientRect().top - previous.top;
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
    if (validTranslation || (translation && activeJob(translation))) {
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
      await api(`/sources/${source.id}/translation`, {});
      await refresh();
    });
  };
  const translationActionLabel =
    validTranslation || (translation && activeJob(translation))
      ? '번역 보기'
      : translation
        ? '번역 다시 시도'
        : '번역 생성';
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
  const showToggle = !!translation || mode === 'translation';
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
  const directRepresentation =
    latest ||
    pending === 'translation' ||
    (translation && (activeJob(translation) || retryable(translation.status)));
  const trailing = directRepresentation ? (
    <div className="segmented compact" role="group" aria-label={'원문과 번역 보기'}>
      <button
        type="button"
        aria-label={translationActionLabel}
        aria-pressed={mode === 'translation'}
        disabled={pending === 'translation'}
        onClick={viewTranslation}
      >
        {translationActionLabel}
      </button>
      {showToggle && (
        <button
          type="button"
          aria-label={'원문 보기'}
          aria-pressed={mode === 'original'}
          onClick={() => switchMode('original')}
        >
          {'원문'}
        </button>
      )}
    </div>
  ) : mode !== preferredMode(targetTranslationAvailable) ? (
    <span className="scene-badge" data-testid="scene-representation">
      {mode === 'translation' ? '번역' : '원문'}
    </span>
  ) : null;
  const activityNode = activity?.({ leading, badges }) || null;
  const canRetranslate = !!translation && !activeJob(translation) && !retryable(translation.status);
  const rewritable = !!(onRetry || onCheckRequest);
  const sceneTextActionCount =
    (latest ? 0 : 2) + (directRepresentation ? 0 : 1) + (rewritable ? 1 : 0);
  const translationShown = mode === 'translation' && !!validTranslation;
  const retranslate = () => {
    void action('translation', async () => {
      const proceed = await codexWarning.check(
        (signal) =>
          callEndpoint(readerEndpoints.preflightSourceContent, { sourceId: source.id }, signal),
        'translation'
      );
      if (!proceed || !mounted.current) return;
      await api(`/sources/${source.id}/retranslate`, {});
      switchMode('translation');
      await refresh();
    });
  };
  const otherEditor: ReaderMode = mode === 'translation' ? 'original' : 'translation';
  const editorLabel = (role: ReaderMode) => (role === 'translation' ? '번역 수정' : '원문 수정');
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
  const applyRevision = async (request: SelectionRevisionTarget, text: string) => {
    const position = currentAnchor(container.current);
    try {
      if (request.target === 'translation')
        await api(
          `/sources/${source.id}/translation`,
          {
            text,
            expectedRevision: request.expectedRevision,
            expectedSourceHash: request.expectedSourceHash,
            expectedTextHash: request.expectedTextHash,
          },
          'PUT'
        );
      else
        await api(
          `/sources/${source.id}/text`,
          { text, expectedRevision: request.expectedRevision },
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
            <div className="scene-header-tools">{trailing}</div>
          </div>
          {!activityNode && <ContextSummaryStatus summary={contextSummary} />}
        </div>
        <div slot="body" data-uimori-part="body">
          {editor && (
            <TextEditor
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
            {validTranslation && translationLoading && mode === 'translation' && (
              <LoadingState presentation="inline" label={'한국어 번역을 준비하고 있어요.'} />
            )}
            {hasPackages && !presentation ? (
              <LoadingState presentation="placeholder" label={'봇 화면을 준비하고 있어요…'} />
            ) : storyUiLoading ? (
              <LoadingState presentation="placeholder" label={'결과 불러오는 중…'} />
            ) : nativeDisplay ? (
              <div
                data-testid={mode === 'original' ? 'source-text' : 'translation-text'}
                data-block-anchor={(mode === 'original' ? blocks : translationBlocks)
                  .map((block) => block.anchor)
                  .join(' ')}
              >
                <RisuMessageSurface
                  html={displayedNative?.html ?? ''}
                  css={displayedNative?.css}
                  renderStoryUi={(index) => renderStoryPart(canonicalStorySegments[index], index)}
                  onAction={nativeAction}
                  disabled={presentation?.pending}
                  revisionKey={`${source.id}:${source.hash}:${projected.nativeAction?.expectedHeadRevision ?? ''}:${projected.nativeAction?.expectedVariableRevision ?? ''}`}
                  onIllustrationAnchors={receiveNativeAnchors}
                  illustrations={(nativeAnchors.html === displayedNative?.html
                    ? nativeAnchors.anchors
                    : []
                  ).flatMap((anchor) => {
                    const content = illustrationLayout.inline(anchor);
                    return content ? [{ anchor, content }] : [];
                  })}
                />
              </div>
            ) : mode === 'original' && projected?.original.changed ? (
              <div className="prose" data-testid="source-text">
                <div
                  className="source-block"
                  data-block-anchor={blocks.map((block) => block.anchor).join(' ')}
                >
                  <Prose
                    text={displayText(projected.original.text)}
                    allowedImageUrls={allowedImageUrls}
                  />
                </div>
                {annotations.length > 0 && (
                  <p className="muted" role="status">
                    {'표시 변환 후 이미지 위치를 확인할 수 없어 이 보기에서는 이미지를 생략했어요.'}
                  </p>
                )}
              </div>
            ) : mode === 'translation' && validTranslation && projected?.translation?.changed ? (
              <div className="prose translated" data-testid="translation-text">
                <div className="source-block">
                  <Prose
                    text={displayText(projected.translation.text)}
                    allowedImageUrls={allowedImageUrls}
                  />
                </div>
                {annotations.length > 0 && (
                  <p className="muted" role="status">
                    {'표시 변환 후 이미지 위치를 확인할 수 없어 이 보기에서는 이미지를 생략했어요.'}
                  </p>
                )}
              </div>
            ) : mode === 'original' ? (
              <div className="prose" data-testid="source-text">
                <Prose
                  text={plainProjection.text}
                  blocks={plainProjection.blocks}
                  compiled={plainDocument}
                  renderStorySlot={renderStorySlot}
                  sourceId={source.id}
                  allowedImageUrls={allowedImageUrls}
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
                  compiled={plainDocument}
                  renderStorySlot={renderStorySlot}
                  allowedImageUrls={allowedImageUrls}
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
          <ReaderSelectionTools
            body={readingContent}
            chatId={source.chatId}
            sourceId={source.id}
            enabled={!editor}
            revision={revisionTarget}
            onAskHelper={onAskHelper ? (text) => onAskHelper(source.id, text) : undefined}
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
          {latest && (
            <>
              <IconButton
                label={copied ? '본문 복사됨' : '본문 복사'}
                icon={copied ? Check : CopyIcon}
                size={18}
                className="scene-action"
                disabled={!!editor || !!pending}
                onClick={() => copyCurrent('button')}
              />
              <span className="sr-only" role="status">
                {copied ? '본문을 복사했어요.' : ''}
              </span>
              <IconButton
                label={editorLabel(mode)}
                icon={EditIcon}
                size={18}
                className="scene-action"
                disabled={!!editor || !!pending}
                onClick={(event) => openEditor(mode, event.currentTarget)}
              />
            </>
          )}
          <BookmarkButton
            handle={bookmark}
            title={sceneNumber ? `장면 ${formatNumber(sceneNumber)}` : '첫 메시지'}
            disabled={!!editor || !!pending}
            capture={() => {
              const article = container.current;
              const scrollport = article?.closest<HTMLElement>('[data-reader-scrollport]');
              if (!article || !scrollport) return null;
              const target = captureReaderLocation(scrollport, source.chatId, article);
              return target
                ? {
                    target,
                    quote: (
                      selectedReaderText(article) ||
                      (mode === 'translation' ? translationText : source.text)
                    ).slice(0, 300),
                  }
                : null;
            }}
          />
          <ActionMenu label={'장면 작업 메뉴'} placement="top" viewport>
            {sceneTextActionCount > 0 && (
              <div className="action-menu-group" role="group" aria-label={'본문'}>
                {sceneTextActionCount > 1 && <span className="action-menu-heading">{'본문'}</span>}
                {!latest && (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!editor || !!pending}
                      onClick={() => copyCurrent('menu')}
                    >
                      <CopyIcon size={18} aria-hidden="true" />
                      {'본문 복사'}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!editor || !!pending}
                      onClick={(event) => openEditor(mode, event.currentTarget)}
                    >
                      <EditIcon size={18} aria-hidden="true" />
                      {editorLabel(mode)}
                    </button>
                  </>
                )}
                {!directRepresentation && (
                  <button
                    type="button"
                    className="secondary"
                    data-keep-open=""
                    disabled={!!editor || !!pending}
                    onClick={(event) => {
                      if (translationShown) {
                        switchMode('original');
                        return;
                      }
                      if (!validTranslation && !(translation && activeJob(translation))) {
                        const menu = event.currentTarget.closest('details');
                        if (menu) {
                          menu.open = false;
                          menu.querySelector('summary')?.focus({ preventScroll: true });
                        }
                      }
                      viewTranslation();
                    }}
                  >
                    {translationShown ? (
                      <Eye size={18} aria-hidden="true" />
                    ) : (
                      <Languages size={18} aria-hidden="true" />
                    )}
                    {translationShown ? '원문 보기' : translationActionLabel}
                  </button>
                )}
                {rewritable && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!editor || !!pending || (retryDisabled && !onCheckRequest)}
                    onClick={() => {
                      openRewrite();
                    }}
                  >
                    <RefreshIcon size={18} aria-hidden="true" />
                    {'다시 쓰기'}
                  </button>
                )}
              </div>
            )}
            <div className="action-menu-group" role="group" aria-label={'창작 도구'}>
              {onAskHelper && <span className="action-menu-heading">{'창작 도구'}</span>}
              {onAskHelper && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    const selected = selectedReaderText(container.current);
                    onAskHelper(source.id, selected || source.text);
                  }}
                >
                  <HelperIcon size={18} aria-hidden="true" />
                  {'도우미에게 물어보기'}
                </button>
              )}
              <button
                type="button"
                className="secondary"
                data-testid="illustrate"
                disabled={
                  !!editor ||
                  !!pending ||
                  illustrations.some(
                    (item) =>
                      item.sourceHash === source.hash &&
                      item.task === 'plan' &&
                      illustrationActive(item)
                  )
                }
                onClick={() => {
                  if (!illustrationRequestKey.current)
                    illustrationRequestKey.current = crypto.randomUUID();
                  setIllustrationDialog(true);
                }}
              >
                <IllustrationIcon size={18} aria-hidden="true" />
                {illustrations.some(
                  (item) =>
                    item.sourceHash === source.hash &&
                    item.task === 'plan' &&
                    illustrationActive(item)
                )
                  ? '삽화 구간을 고르는 중…'
                  : illustrations.some((item) => item.images.length > 0)
                    ? '새 삽화 생성'
                    : '삽화 생성'}
              </button>
            </div>
            <div className="action-menu-group" role="group" aria-label={'복사와 내보내기'}>
              <button
                type="button"
                className="secondary"
                disabled={!!editor || !!pending}
                onClick={() => {
                  void action('fork', () => onFork(source.id));
                }}
              >
                <GitFork size={18} aria-hidden="true" />
                {pending === 'fork' ? '채팅 복사 중…' : '이 장면까지 새 채팅으로 분기'}
              </button>
            </div>
            <div className="action-menu-group">
              <button
                ref={collapseMoreActionsWithMenu}
                type="button"
                className="secondary"
                data-keep-open=""
                aria-expanded={moreActionsOpen}
                aria-controls={moreActionsId}
                onClick={() => setMoreActionsOpen((open) => !open)}
              >
                {moreActionsOpen ? (
                  <DropdownIcon size={18} aria-hidden="true" />
                ) : (
                  <ExpandIcon size={18} aria-hidden="true" />
                )}
                {moreActionsOpen ? '접기' : '더 보기'}
              </button>
              {moreActionsOpen && (
                <div
                  id={moreActionsId}
                  className="action-menu-group scene-more-actions"
                  role="group"
                  aria-label={'더 보기'}
                >
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!editor || !!pending}
                    onClick={(event) => openEditor(otherEditor, event.currentTarget)}
                  >
                    <EditIcon size={18} aria-hidden="true" />
                    {editorLabel(otherEditor)}
                  </button>
                  {canRetranslate && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!pending || !!editor}
                      onClick={retranslate}
                    >
                      <Languages size={18} aria-hidden="true" />
                      {'현재 설정으로 새 번역'}
                    </button>
                  )}
                  {startSelection && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!editor || !!pending || retryDisabled}
                      onClick={(event) => {
                        const menu = event.currentTarget.closest('details');
                        if (menu) {
                          menu.open = false;
                          menu.querySelector('summary')?.focus({ preventScroll: true });
                        }
                        setStartPickerOpen(true);
                      }}
                    >
                      <ListRestart size={18} aria-hidden="true" />
                      {'첫 메시지 바꾸기'}
                    </button>
                  )}
                  {(opening || (!request && !requestImages?.length)) && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!editor || !!pending || retryDisabled}
                      onClick={() =>
                        void action('scene-context', async () => {
                          await saveSceneContext({ sceneEnabled: !sceneEnabled });
                        })
                      }
                    >
                      {sceneEnabled ? (
                        <EyeOff size={18} aria-hidden="true" />
                      ) : (
                        <Eye size={18} aria-hidden="true" />
                      )}
                      {sceneEnabled ? '장면을 컨텍스트에서 제외' : '장면을 컨텍스트에 포함'}
                    </button>
                  )}
                  {imageOwner && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={
                        !!editor || !!pending || !imageTarget || (!!image && activeJob(image))
                      }
                      onClick={() =>
                        void action('images', async () => {
                          await callEndpoint(readerEndpoints.requestImages, {
                            sourceId: source.id,
                            expectedSourceHash: source.hash,
                            expectedRevision: latestImageJob?.revision ?? 0,
                            ...(imageTarget?.mode === 'translation'
                              ? {
                                  target: 'translation' as const,
                                  expectedTranslationJobId: imageTarget.translationJobId,
                                  expectedTranslationRevision: imageTarget.translationRevision,
                                }
                              : { target: 'original' as const }),
                          });
                          await refresh();
                        })
                      }
                    >
                      <ImagesIcon size={18} aria-hidden="true" />
                      {pending === 'images' || (image && activeJob(image))
                        ? '이미지를 배치하는 중…'
                        : image?.status === 'completed'
                          ? '이미지 다시 배치'
                          : '이미지 자동 배치'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    onClick={(event) => openDetails(event.currentTarget)}
                  >
                    <Info size={18} aria-hidden="true" />
                    {activityNode ? '원문 연결 정보' : '작업 상세'}
                  </button>
                </div>
              )}
            </div>
            {onDeleteScene && (
              <div className="action-menu-group" role="group" aria-label={'장면 삭제'}>
                <span className="delete-control">
                  <button
                    type="button"
                    className="secondary delete-button"
                    disabled={!!editor || !!pending || deletionDisabled}
                    aria-haspopup="dialog"
                    onClick={(event) => {
                      const menu = event.currentTarget.closest('details');
                      if (menu) {
                        menu.open = false;
                        menu.querySelector<HTMLElement>(':scope > summary')?.focus();
                      }
                      onDeleteScene(source.chatId, source.id);
                    }}
                  >
                    <DeleteIcon size={18} aria-hidden="true" />
                    {'장면 삭제'}
                  </button>
                </span>
              </div>
            )}
          </ActionMenu>
          {startSelection && (
            <PackageStartPicker
              open={startPickerOpen}
              onClose={() => setStartPickerOpen(false)}
              source={source}
              selection={startSelection}
              disabled={!!editor || !!pending || retryDisabled}
              refresh={refresh}
              onError={onError}
              onChanged={onStartChanged}
            />
          )}
          <Dialog
            open={retryDialog}
            onClose={() => {
              if (!pending) setRetryDialog(false);
            }}
            title={'다시 쓰기'}
            className="source-retry-dialog"
          >
            <StoredRequestImages images={requestImages} />
            <label>
              {'생성에 사용할 요청'}
              <textarea
                ref={rewriteInput}
                aria-label={'다시 쓸 요청'}
                rows={6}
                maxLength={REQUEST_TEXT_MAX_CHARS}
                value={rewriteText}
                disabled={!!pending || !!onCheckRequest}
                onChange={(event) => {
                  setRewriteText(event.target.value);
                  setRewriteNotKept(
                    !writeOptionalStorage('session', rewriteKey, event.target.value)
                  );
                }}
              />
            </label>
            <div className="form-actions">
              <button
                type="button"
                className="secondary"
                disabled={!!pending}
                onClick={() => setRetryDialog(false)}
              >
                {'닫기'}
              </button>
              {onCheckRequest ? (
                <button
                  type="button"
                  className="primary"
                  disabled={!!pending}
                  onClick={() => rewrite('copy')}
                >
                  {'이전 요청 확인'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={retryCanReplace ? 'secondary' : 'primary'}
                    disabled={
                      !!pending || retryDisabled || (!rewriteText.trim() && !requestImages?.length)
                    }
                    onClick={() => rewrite('copy')}
                  >
                    <GitFork size={18} aria-hidden="true" />
                    {'새 채팅에서 다시 요청'}
                  </button>
                  <button
                    type="button"
                    className={retryCanReplace ? 'primary' : 'secondary'}
                    disabled={
                      !!pending ||
                      retryDisabled ||
                      !retryCanReplace ||
                      (!rewriteText.trim() && !requestImages?.length)
                    }
                    onClick={() => rewrite('replace')}
                  >
                    <RefreshIcon size={18} aria-hidden="true" />
                    {'다시 쓰기'}
                  </button>
                </>
              )}
            </div>
            {rewriteNotKept && (
              <p className="error" role="alert">
                {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
              </p>
            )}
            {actionError && (
              <p className="error" role="alert">
                {actionError}
              </p>
            )}
          </Dialog>
          <Dialog
            open={illustrationDialog}
            className="illustration-request-dialog"
            onClose={() => {
              if (pending !== 'illustrate') setIllustrationDialog(false);
            }}
            title={'삽화 생성'}
          >
            <label>
              {'최대 컷 수'}
              <select
                aria-label={'최대 컷 수'}
                value={illustrationCount}
                disabled={pending === 'illustrate'}
                onChange={(event) => {
                  setIllustrationCount(Number(event.target.value));
                  illustrationRequestKey.current = crypto.randomUUID();
                }}
              >
                {Array.from({ length: 8 }, (_, index) => (
                  <option key={index + 1} value={index + 1}>
                    {`${index + 1}컷`}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {'이번 삽화 연출 (선택)'}
              <textarea
                rows={3}
                maxLength={8000}
                value={illustrationDirection}
                disabled={pending === 'illustrate'}
                onChange={(event) => {
                  setIllustrationDirection(event.target.value);
                  illustrationRequestKey.current = crypto.randomUUID();
                }}
              />
            </label>
            {actionError && (
              <p className="error" role="alert">
                {actionError}
              </p>
            )}
            <div className="form-actions">
              <button
                type="button"
                className="secondary"
                disabled={pending === 'illustrate'}
                onClick={() => setIllustrationDialog(false)}
              >
                {'닫기'}
              </button>
              <button
                type="button"
                className="primary"
                disabled={pending === 'illustrate'}
                onClick={() =>
                  void action('illustrate', async () => {
                    await api(`/sources/${source.id}/illustrations`, {
                      expectedSourceHash: source.hash,
                      maxTargets: illustrationCount,
                      direction: illustrationDirection.trim() || undefined,
                      idempotencyKey: illustrationRequestKey.current,
                    });
                    setIllustrationDialog(false);
                    setIllustrationDirection('');
                    illustrationRequestKey.current = '';
                    await refresh();
                  })
                }
              >
                {pending === 'illustrate' ? '예약 중…' : '삽화 만들기'}
              </button>
            </div>
          </Dialog>
          <Dialog
            open={detailsOpen}
            onClose={() => setDetailsOpen(false)}
            title={activityNode ? '원문 연결 정보' : '작업 상세'}
            className="source-info-dialog"
          >
            {detailsOpen && (
              <>
                {!activityNode && (
                  <div className="derived">
                    {displayJobs.map((job) => (
                      <JobCard
                        key={job.id}
                        job={job}
                        refresh={refresh}
                        onError={reportActionError}
                        hideText={job.kind === 'translation'}
                      />
                    ))}
                  </div>
                )}
                <div className="inspector">
                  <dl>
                    <dt>{'수정 번호'}</dt>
                    <dd>{source.id}</dd>
                    <dt>{'이전 수정 번호'}</dt>
                    <dd>{source.parentRevision || '시작'}</dd>
                    <dt>SHA-256</dt>
                    <dd>{source.hash}</dd>
                  </dl>
                  <details>
                    <summary>{'현재 원문'}</summary>
                    <pre data-testid="source-raw">{source.text}</pre>
                  </details>
                </div>
              </>
            )}
          </Dialog>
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
}

type Draft = { text: string; expectedRevision: number; expectedSourceHash: string };
function readDraft(key: string, fallback: Draft): Draft {
  const value = readOptionalJson('session', key, null) as Partial<Draft> | null;
  if (
    value &&
    typeof value.text === 'string' &&
    Number.isInteger(value.expectedRevision) &&
    typeof value.expectedSourceHash === 'string'
  )
    return value as Draft;
  return fallback;
}
function TextEditor({
  role,
  source,
  translation,
  onCancel,
  onSaved,
}: {
  role: ReaderMode;
  source: Source;
  translation?: Job;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const key = storageKeys.textDraft(source.id, role);
  const displayed = displayTranslationJob(source, translation);
  const savedText =
    role === 'original' ? storyUiEditableText(source.text) : (displayed?.result?.text ?? '');
  const revision =
    role === 'original' ? (source.editRevision ?? 0) : translationEditRevision(source, translation);
  const [draft, setDraft] = useState(() =>
    readDraft(key, { text: savedText, expectedRevision: revision, expectedSourceHash: source.hash })
  );
  const [saving, setSaving] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const draftVersion = useRef(0);
  const [selection, setSelection] = useState({ start: 0, end: 0, version: 0 });
  const [error, setError] = useState<string | null>(null);
  const [draftNotKept, setDraftNotKept] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useShortcut('editor.save', () => saveButton.current?.click(), { scope: form });
  useLayoutEffect(() => {
    const field = input.current;
    field?.focus({ preventScroll: true });
    const form = field?.form;
    const reader = form?.closest<HTMLElement>('[data-reader-scrollport], .reader-scrollport');
    if (!form || !reader) return;
    // https://drafts.csswg.org/cssom-view/#scroll-a-target-into-view (2026-11-20): scrolling a target
    // into view scrolls every ancestor scrolling box, innermost to outermost.
    // https://drafts.csswg.org/css-overflow-3/#valdef-overflow-hidden (2026-11-20): an
    // overflow: hidden box must still be scrollable programmatically.
    const body = themeBodyScroll(form);
    if (body) body.scrollTop += form.getBoundingClientRect().top - body.getBoundingClientRect().top;
    reader.scrollTop += form.getBoundingClientRect().top - reader.getBoundingClientRect().top - 12;
  }, []);
  const appliedSelection = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const range = appliedSelection.current;
    appliedSelection.current = null;
    if (!range) return;
    input.current?.focus({ preventScroll: true });
    input.current?.setSelectionRange(range.start, range.end);
  });
  const title = role === 'original' ? '원문' : '번역';
  const conflict = draft.expectedSourceHash !== source.hash || draft.expectedRevision !== revision;
  const persist = (next: Draft) => {
    draftVersion.current++;
    setDraft(next);
    setDraftNotKept(!writeOptionalStorage('session', key, JSON.stringify(next)));
  };
  const clear = () => removeOptionalStorage('session', key);
  const cancel = () => {
    if (busy.current) return;
    clear();
    onCancel();
  };
  const requestCancel = () => {
    if (busy.current) return;
    if (draft.text === savedText) cancel();
    else setDiscardOpen(true);
  };
  return (
    <form
      ref={form}
      className="source-text-editor"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('dialog')) return;
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229)
          return;
        event.preventDefault();
        event.stopPropagation();
        requestCancel();
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy.current) return;
        if (conflict) {
          setConflictOpen(true);
          return;
        }
        busy.current = true;
        setSaving(true);
        setError(null);
        try {
          await api(
            `/sources/${source.id}/${role === 'original' ? 'text' : 'translation'}`,
            role === 'original'
              ? { text: draft.text, expectedRevision: draft.expectedRevision }
              : draft,
            'PUT'
          );
          await onSaved();
          clear();
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 409) setConflictOpen(true);
          setError(toUiMessage(cause, '저장하지 못했어요.'));
        } finally {
          busy.current = false;
          setSaving(false);
        }
      }}
    >
      <label>
        {`${String(role) === 'original' ? '원문 수정' : '번역 수정'}`}
        <textarea
          ref={input}
          aria-label={`${title} 수정 내용`}
          rows={12}
          maxLength={2000000}
          value={draft.text}
          disabled={saving}
          onChange={(event) => persist({ ...draft, text: event.target.value })}
          onSelect={(event) => {
            const { selectionStart: start, selectionEnd: end } = event.currentTarget;
            setSelection((previous) =>
              previous.start === start && previous.end === end
                ? previous
                : { start, end, version: previous.version + 1 }
            );
          }}
        />
      </label>
      {role === 'original' && (
        <SourceVersions
          sourceId={source.id}
          revision={draft.expectedRevision}
          draft={draft.text}
          disabled={saving || conflict}
          onApply={(text) => persist({ ...draft, text })}
        />
      )}
      {role === 'original' && (
        <SelectionRevision
          sourceId={source.id}
          chatId={source.chatId}
          text={draft.text}
          draftVersion={draftVersion.current}
          selection={selection}
          expectedRevision={draft.expectedRevision}
          expectedSourceHash={draft.expectedSourceHash}
          disabled={saving || conflict}
          onApply={(text, start, end) => {
            appliedSelection.current = { start, end };
            persist({ ...draft, text });
          }}
        />
      )}
      {conflict && (
        <div role="alert" className="error">
          <p>{'편집 중 저장된 내용이 바뀌었어요.'}</p>
          <button
            type="button"
            className="secondary"
            disabled={saving}
            onClick={() => setConflictOpen(true)}
          >
            {'저장 충돌 확인'}
          </button>
        </div>
      )}
      <div className="form-actions source-edit-actions">
        <IconButton
          icon={X}
          label={'편집 취소'}
          className="secondary"
          disabled={saving}
          onClick={requestCancel}
        />
        <IconButton
          ref={saveButton}
          icon={Save}
          className="primary"
          label={saving ? '저장 중…' : `${title} 저장`}
          type="submit"
          disabled={saving || !draft.text.trim()}
        />
      </div>
      <ConfirmDialog
        open={discardOpen}
        title={'편집 취소'}
        body={'저장하지 않은 편집 내용을 버릴까요?'}
        action={'초안 버리고 닫기'}
        onCancel={() => {
          setDiscardOpen(false);
          input.current?.focus({ preventScroll: true });
        }}
        onConfirm={() => {
          setDiscardOpen(false);
          cancel();
        }}
      />
      <SaveConflictDialog
        open={conflictOpen}
        title={`${title} 저장 충돌`}
        onClose={() => setConflictOpen(false)}
        readSaved={async () => {
          const detail = await api<ChatDetail>(`/chats/${source.chatId}`);
          const current = detail.sources.find((item) => item.id === source.id);
          if (!current) throw new UiError('현재 장면을 찾지 못했어요.');
          const currentTranslation = displayTranslationJob(
            current,
            latestTranslation(current, detail.jobs)
          );

          return () => {
            const text =
              role === 'original'
                ? current.text
                : (currentTranslation?.result?.text ?? '저장된 번역 없음');
            return {
              content: (
                <>
                  <p className="source-saved-review-text">{text}</p>
                  <p className="muted">
                    {
                      '작성한 내용을 먼저 복사해 두세요. ‘편집 취소’를 누르면 저장된 본문으로 돌아가요.'
                    }
                  </p>
                </>
              ),
            };
          };
        }}
      />
      {draftNotKept && (
        <p className="error" role="alert">
          {'입력한 초안을 브라우저에 보관하지 못했어요. 이 화면을 닫지 말아 주세요.'}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function JobActions({
  job,
  refresh,
  onError,
  compact = false,
}: {
  job: Job;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  compact?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const perform = async (operation: 'retry' | 'cancel' | 'rejudge') => {
    setPending(true);
    setError(null);
    onError(null);
    try {
      await api(`/jobs/${job.id}/${operation}`, {});
      await refresh();
    } catch (error) {
      const message = toUiMessage(error, '요청을 완료하지 못했어요.');
      setError(message);
      onError(
        `${String(job.kind) === 'translation' ? '한국어 번역' : String(job.kind) === 'status' ? '이전 보조 작업' : `${String(job.imageTarget?.mode ?? 'original') === 'translation' ? '번역' : '원문'} 이미지 배치`}: ${message}`
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      {canRejudgeTranslation(job) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => void perform('rejudge')}
        >
          {'번역 판정만 다시 시도'}
        </button>
      )}
      {job.kind !== 'status' && retryable(job.status) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => {
            void perform('retry');
          }}
        >
          {job.kind === 'translation'
            ? '현재 설정으로 번역 다시 시도'
            : compact
              ? `${jobTitle(job)} 다시 시도`
              : '이 작업만 다시 시도'}
        </button>
      )}
      {job.kind !== 'status' && activeJob(job) && (
        <button
          type="button"
          className="secondary"
          disabled={pending}
          onClick={() => {
            void perform('cancel');
          }}
        >
          {`${jobTitle(job)} 취소`}
        </button>
      )}
      {error && (
        <small className="error" role="alert">
          {error}
        </small>
      )}
    </>
  );
}

export const jobPayloadRecord = (value: Job & { input?: unknown }) =>
  JSON.stringify(
    {
      jobId: value.id,
      sourceRevision: value.sourceRevision,
      sourceHash: value.sourceHash,
      error: auxiliaryErrorDiagnostic(value.error).code,
      input: value.input,
    },
    null,
    2
  );

export function JobCard({
  job,
  refresh,
  onError,
  hideText = false,
}: {
  job: Job;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  hideText?: boolean;
}) {
  const title = jobTitle(job);
  return (
    <section
      className="job"
      data-testid={`job-${job.kind}`}
      data-source-id={job.sourceRevision}
      data-job-id={job.id}
    >
      <h3>
        {`${String(!!job.result?.mock) === 'true' ? `모의 ${title}` : `${title}`}`}{' '}
        <small>{labels[job.status]}</small>
      </h3>
      {!hideText && job.result && (job.kind !== 'translation' || job.status === 'completed') && (
        <p>
          {job.result.text ||
            job.result.label ||
            (job.kind === 'image' ? `이미지 ${job.result.annotations?.length ?? 0}개 표시` : '')}
        </p>
      )}
      {job.error && <AuxiliaryError error={job.error} />}
      {job.rejection && <ProviderRejectionNotice rejection={job.rejection} />}
      <JobActions job={job} refresh={refresh} onError={onError} />
      <LazyDiagnostics<Job & { input?: unknown }>
        source={
          endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<
            Job & { input?: unknown }
          >
        }
        revision={`${job.status}:${job.attempt}:${job.revision}`}
        title={'보조 작업의 실제 입력과 도구'}
      >
        {(value) => <pre>{jobPayloadRecord(value)}</pre>}
      </LazyDiagnostics>
    </section>
  );
}

export function AuxiliaryError({ error }: { error: string }) {
  const diagnostic = auxiliaryErrorDiagnostic(error);
  return (
    <div className="error" role="alert">
      <p>{diagnostic.summary}</p>
      <p>{diagnostic.action}</p>
      {diagnostic.code && <small>{`오류 코드: ${diagnostic.code}`}</small>}
    </div>
  );
}
