import { readerEndpoints, type SceneContextChange } from '#contracts';
import { storyUiEditableText } from '#story-ui/scan';
import { useQueryClient } from '@tanstack/react-query';
import { Languages } from 'lucide-react';
import {
  type ComponentProps,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { extractStandaloneCustomViewTag } from '../../../core/custom-views.js';
import type { Illustration, IllustrationDirectingMode } from '../../../core/illustration.js';
import type { ReaderTarget } from '../../../core/reader-target.js';
import {
  displayTranslationJob,
  latestStaleTranslation,
  latestTranslation,
} from '../../../core/translation-display.js';
import type { Job, ReaderRun, SceneBranchInfo, Source } from '../../../core/types.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import {
  readOptionalStorage,
  removeOptionalStorage,
  writeOptionalStorage,
} from '../../lib/optional-storage.js';
import { usePackagePresentation } from '../library/PackagePresentation.js';
import type { PackageStartSelection } from '../library/PackageStartPicker.js';
import { retainReaderNavigation } from './reader-navigation-scroll.js';
import {
  getActiveTimeAnchor,
  updateFlashbackAnchor,
  useTurnFrame,
} from '../story/flashback-anchor.js';
import { RequestMessage } from '../story/RequestMessage.js';
import type { RisuInteractionDialog as RisuInteractionDialogPanel } from './RisuInteractionDialog.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { themeBodyScroll } from '../settings/theme-body-scroll.js';
import { ThemeFrame } from '../settings/ThemeFrame.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import { Dialog } from '../../ui/Dialog.js';
import { useTransientNotice } from '../../ui/TransientNotice.js';
import { UiError } from '../../lib/ui-error.js';
import { activityViewedEvent } from '../workspace/useActivityFeed.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';
import { registerSceneInteraction } from './reader-interaction-hub.js';
import { SceneActionBar } from './SceneActionBar.js';
import type {
  SceneInfoDialog as SceneInfoDialogPanel,
  SceneRewriteDialog as SceneRewriteDialogPanel,
} from './SceneDialogs.js';
import { SceneHeader, type SceneHeaderSlots } from './SceneHeader.js';
import type { SceneIllustrationDialogProps } from './SceneIllustrationDialog.js';
import { SceneLedgerStrip } from './SceneLedgerStrip.js';
import { SceneProseBody } from './SceneProseBody.js';
import type { SceneTextEditor } from './SceneTextEditor.js';
import { hasUnsavedSceneTextDraft, type ReaderMode } from './scene-text-draft.js';
import { deriveSceneRepresentation } from './scene-representation.js';
import {
  type AnchorPosition,
  type EditorOrigin,
  buildRevisionTarget,
  currentAnchor,
  deriveSceneJobs,
  initialMode,
  restoreScrollAnchor,
  selectionInside,
} from './source-reader-dom.js';
import { useOptionalPresentation } from '../workspace/PresentationContext.js';
import { useSourceReaderEnv, useSourceReaderVolatile } from './SourceReaderEnvContext.js';
import { createNativeRisuAction } from './useNativeRisuAction.js';
import './source-edit.css';
import { Badge } from '../../ui/Badge.js';
import { EditIcon } from '../../ui/ui-icons.js';

const DeferredSceneTextEditor = deferredPanel<ComponentProps<typeof SceneTextEditor>>(
  '장면 편집',
  async () => ({ default: (await import('./SceneTextEditor.js')).SceneTextEditor }),
  (content, props) => (
    <div className="scene-editor-loading">
      {content}
      <button type="button" className="secondary" onClick={props.onCancel}>
        {'편집 취소'}
      </button>
    </div>
  )
);

const RisuInteractionDialog = deferredPanel<ComponentProps<typeof RisuInteractionDialogPanel>>(
  '카드 상호작용',
  async () => ({ default: (await import('./RisuInteractionDialog.js')).RisuInteractionDialog }),
  () => null
);

const SceneRewriteDialog = deferredPanel<ComponentProps<typeof SceneRewriteDialogPanel>>(
  '다시 쓰기',
  async () => ({ default: (await import('./SceneDialogs.js')).SceneRewriteDialog }),
  (content, props) => (
    <Dialog
      open={props.open}
      onClose={() => {
        if (!props.pending) props.onClose();
      }}
      title={'다시 쓰기'}
      className="source-retry-dialog"
    >
      {content}
    </Dialog>
  )
);

const SceneIllustrationDialog = deferredPanel<SceneIllustrationDialogProps>(
  '삽화 생성',
  async () => ({
    default: (await import('./SceneIllustrationDialog.js')).SceneIllustrationDialog,
  }),
  (content, props) => (
    <Dialog
      open={props.open}
      className="illustration-request-dialog"
      onClose={() => {
        if (props.pending !== 'illustrate') props.onClose();
      }}
      title={'삽화 생성'}
    >
      {content}
    </Dialog>
  )
);

const SceneInfoDialog = deferredPanel<ComponentProps<typeof SceneInfoDialogPanel>>(
  '작업 상세',
  async () => ({ default: (await import('./SceneDialogs.js')).SceneInfoDialog }),
  (content, props) => (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title={props.hasActivityNode ? '원문 연결 정보' : '작업 상세'}
      className="source-info-dialog"
    >
      {content}
    </Dialog>
  )
);

type ReaderProps = {
  source: Source;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations?: Illustration[];
  latest?: boolean;
  readerTarget?: ReaderTarget;
  branchInfo?: SceneBranchInfo;
  run?: ReaderRun;
  startSelection?: PackageStartSelection;
  presentationRefreshKey?: string | number;
  onRetry?: (mode?: 'replace' | 'copy', text?: string) => Promise<boolean>;
  retryCanReplace?: boolean;
  onCheckRequest?: () => Promise<boolean>;
  activity?: (slots: SceneHeaderSlots) => ReactNode;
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
    botId,
    isNativeWork,
    workPresentation,
    hasNarrativeGraph,
    portrait,
    requestPersona,
    assets,
    refresh: refreshSource,
    onSceneContextSaved,
    onError,
    onNativeNotice,
    onFork,
    onSelectBranch,
    onRewindBranch,
    onDeleteScene,
    onModelSettings,
    onEditingChange,
    onAskHelper: askSelectionHelper,
    onStartChanged,
  } = useSourceReaderEnv();
  const { deletionDisabled, retryDisabled, nativeInteractionRevision } = useSourceReaderVolatile();
  const request = run?.request ?? source.requestText ?? undefined;
  const requestImages = run?.snapshot.requestImages;
  const contextSummary = run?.contextSummary;
  const packageStart = run?.packageStart;
  const opening = Boolean(run?.opening || source.isOpening);
  const hasPackages = !!run?.hasPackages;
  const onAskHelper = useMemo(
    () =>
      askSelectionHelper
        ? (sourceId: string, text: string) => askSelectionHelper(sourceId, source.hash, text)
        : undefined,
    [askSelectionHelper, source.hash]
  );
  const interacted = useRef(false);
  const onRequestEditing = useCallback(
    (editing: boolean) => {
      if (editing) interacted.current = true;
      onEditingChange?.(`${source.id}:request`, editing);
    },
    [onEditingChange, source.id]
  );
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refresh = useCallback(async () => {
    if (mounted.current) await refreshSource();
  }, [refreshSource]);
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
  const nativeActionMeta = projected?.nativeAction;
  const nativeAction = useMemo(
    () =>
      createNativeRisuAction({
        source,
        nativeActionMeta,
        refresh,
        onError,
        onNativeNotice,
      }),
    [source, nativeActionMeta, refresh, onError, onNativeNotice]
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
  const [editing, setEditing] = useState<{ role: ReaderMode; start: number } | null>(null);
  const editor = editing?.role ?? null;
  const [draftCheckVersion, setDraftCheckVersion] = useState(0);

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
    if (!scrollport.isConnected) return;
    if (!button.isConnected) {
      container.current
        ?.querySelector<HTMLElement>('.source-reading-content')
        ?.focus({ preventScroll: true });
      return;
    }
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
    const position = currentAnchor(container.current);
    const text = role === 'original' ? source.text : (displayTranslation?.result?.text ?? '');
    const ranges =
      role === 'original' ? source.blocks : displayTranslation?.translationLayout?.blocks;
    const matchedRangeIndex =
      role === mode && position?.anchors.length === 1 && ranges?.length
        ? ranges.findIndex((range) => range.anchor === position.anchors[0])
        : -1;
    const index =
      position && ranges?.length
        ? matchedRangeIndex >= 0
          ? matchedRangeIndex
          : role === mode && position.count === ranges.length
            ? position.index
            : Math.round(position.indexRatio * (ranges.length - 1))
        : 0;
    const offset = ranges?.[index]?.start ?? 0;
    setEditing({
      role,
      start: storyUiEditableText(text.slice(0, offset)).replace(/\r\n/g, '\n').length,
    });
  };
  const closeEditor = () => {
    restoreEditor.current = true;
    onEditingChange?.(source.id, false);
    setEditing(null);
    setDraftCheckVersion((value) => value + 1);
  };

  const context = source.sceneContext;
  const sceneEnabled = context?.sceneEnabled !== false;
  const effectiveRequest = context?.requestText ?? request ?? '';
  const saveSceneContext = async (
    change: SceneContextChange,
    expectedRevision = context?.revision ?? 0
  ) => {
    const saved = await callEndpoint(readerEndpoints.updateSceneContext, {
      sourceId: source.id,
      expectedRevision,
      ...change,
    });
    const current = onSceneContextSaved(source, saved);
    try {
      await refresh();
    } catch {
      if (mounted.current) onError('변경 사항은 저장했지만 화면을 새로 불러오지 못했어요.');
    }
    return current;
  };

  const requestPending = useRef(false);
  const queryClient = useQueryClient();
  const turnFrameQuery = useTurnFrame(source.chatId);
  const activeTimeAnchor = getActiveTimeAnchor(turnFrameQuery.data);
  const flashbackAnchored = activeTimeAnchor?.sourceId === source.id;
  const flashbackDisabled = !turnFrameQuery.isSuccess || !turnFrameQuery.data;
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

  const blocks = useMemo(
    () =>
      source.blocks?.length
        ? source.blocks
        : [{ anchor: 'full', index: 0, text: source.text, start: 0, end: source.text.length }],
    [source.blocks, source.text]
  );
  const translationBlocks = useMemo(
    () => displayTranslation?.translationLayout?.blocks ?? [],
    [displayTranslation?.translationLayout?.blocks]
  );
  const { displayJobs } = deriveSceneJobs({
    source,
    jobs,
    translation,
  });
  const translationText = validTranslation?.text ?? '';

  const [illustrationDialog, setIllustrationDialog] = useState(false);
  const [retryDialog, setRetryDialog] = useState(false);
  const [rewriteText, setRewriteText] = useState('');
  const [rewriteNotKept, setRewriteNotKept] = useState(false);
  const rewriteKey = storageKeys.requestEdit(source.runId ?? source.id);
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
    '' | IllustrationDirectingMode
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
    restoreScrollAnchor(container.current, previous);
  }, [mode, source.hash, displayTranslation?.translationLayout?.textHash]);

  const switchMode = (next: ReaderMode) => {
    setTranslationReady(false);
    if (next === mode) return;
    restoreAnchor.current = currentAnchor(container.current);
    setMode(next);
    writeOptionalStorage('session', storageKeys.readerMode(source.id), next);
  };
  const toggleFlashbackAnchor = async () => {
    const frame = turnFrameQuery.data;
    if (!frame) return;
    const result = await updateFlashbackAnchor({
      chatId: source.chatId,
      queryClient,
      action: { kind: 'toggle', source: { id: source.id, hash: source.hash } },
      expectedHeadRevision: frame.chatHeadRevision,
    });
    if (!result.ok) {
      throw new UiError(result.message);
    }
    if (mounted.current) {
      showNotice(
        result.anchored
          ? opening
            ? '초기 설정 시점을 회상 기준으로 잡았어요. 입력창에서 회상 장면을 이어 써 보세요.'
            : '이 장면 직후 시점을 회상 기준으로 잡았어요. 입력창에서 회상 장면을 이어 써 보세요.'
          : '회상 시점 설정을 해제하고 현재 시점으로 되돌렸어요.'
      );
    }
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
    const shouldContinue =
      representation.control.kind === 'toggle' &&
      representation.control.translationAction === 'continue' &&
      !!translation;
    void action('translation', async () => {
      if (!mounted.current) return;
      if (shouldContinue && translation) {
        await callEndpoint(readerEndpoints.continueJob, { jobId: translation.id });
      } else {
        await callEndpoint(readerEndpoints.requestSourceTranslation, { sourceId: source.id });
      }
      switchMode('translation');
      await refresh();
    });
  };
  const retranslate = () => {
    void action('translation', async () => {
      if (!mounted.current) return;
      await callEndpoint(readerEndpoints.retranslateSource, { sourceId: source.id });
      switchMode('translation');
      await refresh();
    });
  };

  const bookmark = useRef<{ add: () => void }>(null);
  const revisionTarget = buildRevisionTarget({
    source,
    mode,
    translation,
    displayTranslation,
    validTranslation,
  });
  const applyRevision = async (req: SelectionRevisionTarget, text: string) => {
    const position = currentAnchor(container.current);
    try {
      if (req.target === 'translation')
        await callEndpoint(readerEndpoints.editSourceTranslation, {
          sourceId: source.id,
          text,
          expectedRevision: req.expectedRevision,
          expectedSourceHash: req.expectedSourceHash,
          expectedTextHash: req.expectedTextHash,
        });
      else
        await callEndpoint(readerEndpoints.editSourceText, {
          sourceId: source.id,
          text,
          expectedRevision: req.expectedRevision,
        });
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

  const leading = (
    <span className="folio">
      {opening
        ? packageStart
          ? `첫 메시지: ${packageStart.title}`
          : '첫 메시지'
        : `장면 ${formatNumber(sceneNumber ?? index + 1)}`}
    </span>
  );
  const unsavedDrafts = useMemo(() => {
    void draftCheckVersion;
    if (editor) return { original: false, translation: false };
    return {
      original: hasUnsavedSceneTextDraft(source.id, 'original', storyUiEditableText(source.text)),
      translation: hasUnsavedSceneTextDraft(
        source.id,
        'translation',
        storyUiEditableText(displayTranslation?.result?.text ?? '')
      ),
    };
  }, [draftCheckVersion, editor, source.id, source.text, displayTranslation?.result?.text]);

  const badges = (
    <>
      {!sceneEnabled && <Badge className="scene-badge">{'컨텍스트에서 제외됨'}</Badge>}
      {validTranslation?.manual && mode === 'translation' && (
        <Badge className="scene-badge">{'직접 수정한 번역'}</Badge>
      )}
      {unsavedDrafts.original && (
        <button
          type="button"
          className="ui-badge scene-badge scene-badge-action"
          data-tone="accent"
          data-testid="unsaved-original-draft-badge"
          aria-label={'저장하지 않은 원문 초안 이어서 편집'}
          onClick={(event) => openEditor('original', event.currentTarget)}
        >
          <EditIcon size={14} aria-hidden="true" />
          {'원문 초안 있음'}
        </button>
      )}
      {unsavedDrafts.translation && (
        <button
          type="button"
          className="ui-badge scene-badge scene-badge-action"
          data-tone="accent"
          data-testid="unsaved-translation-draft-badge"
          aria-label={'저장하지 않은 번역 초안 이어서 편집'}
          onClick={(event) => openEditor('translation', event.currentTarget)}
        >
          <EditIcon size={14} aria-hidden="true" />
          {'번역 초안 있음'}
        </button>
      )}
      {translationReady && mode === 'original' && validTranslation && (
        <button
          type="button"
          className="ui-badge scene-badge scene-badge-action"
          data-tone="accent"
          aria-label={'번역이 준비됐어요. 번역 보기'}
          onClick={() => switchMode('translation')}
        >
          <Languages size={14} aria-hidden="true" />
          {'번역이 준비됐어요'}
        </button>
      )}
    </>
  );
  const hasActivityNode = !!activity;
  const rewritable = !!(onRetry || onCheckRequest);

  const workDesignEnabled = useOptionalPresentation()?.workDesignEnabled ?? true;
  const standaloneLauncher = useMemo(
    () =>
      opening &&
      Boolean(
        isNativeWork &&
          workDesignEnabled &&
          !editor &&
          extractStandaloneCustomViewTag(source.text, workPresentation?.views)
      ),
    [opening, isNativeWork, workDesignEnabled, editor, source.text, workPresentation?.views]
  );
  const frameContent = (
    <>
      <div slot="request" data-uimori-part="request">
        {!opening && Boolean(effectiveRequest || request || requestImages?.length) && (
          <RequestMessage
            runId={source.runId ?? source.id}
            request={effectiveRequest}
            originalRequest={request}
            images={requestImages}
            displayText={
              context?.requestText == null ? presentation?.data?.request?.text : undefined
            }
            scene={{ source, save: saveSceneContext }}
            compactActions={latest ? 'always' : 'tap'}
            onRewrite={onRetry || onCheckRequest ? openRewrite : undefined}
            rewriteDisabled={retryDisabled && !onCheckRequest}
            disabled={retryDisabled}
            onEditingChange={onRequestEditing}
          />
        )}
      </div>
      <div slot="heading" data-uimori-part="heading">
        <SceneHeader
          leading={leading}
          badges={badges}
          activity={activity}
          representationControl={representation.control}
          branchInfo={branchInfo}
          latest={latest}
          editorOpen={!!editor}
          pending={pending}
          retryDisabled={retryDisabled}
          contextSummary={contextSummary}
          onSelectBranch={onSelectBranch}
          onAction={action}
          onViewTranslation={viewTranslation}
          onSwitchMode={switchMode}
        />
      </div>
      <div slot="body" data-uimori-part="body">
        <SceneProseBody
          source={source}
          mode={mode}
          latest={latest}
          hasPackages={hasPackages}
          presentation={presentation}
          nativeAction={nativeAction}
          editor={editor}
          pending={pending}
          translation={translation}
          displayTranslation={displayTranslation}
          validTranslation={validTranslation ?? undefined}
          translationOutdated={translationOutdated}
          translationLoading={translationLoading}
          blocks={blocks}
          translationBlocks={translationBlocks}
          illustrations={illustrations}
          assets={assets}
          jobs={jobs}
          displayJobs={displayJobs}
          hasActivityNode={hasActivityNode}
          revisionTarget={revisionTarget}
          bookmarkRef={bookmark}
          onAskHelper={onAskHelper}
          onRetranslate={retranslate}
          onSwitchMode={switchMode}
          onApplyRevision={applyRevision}
          onRefresh={refresh}
          onReportActionError={reportActionError}
        />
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
          request={effectiveRequest || request}
          requestImages={requestImages}
          translationText={translationText}
          canRetranslate={canRetranslate}
          rewritable={rewritable}
          retryDisabled={retryDisabled}
          onCheckRequest={onCheckRequest}
          illustrations={illustrations}
          sceneEnabled={sceneEnabled}
          startSelection={startSelection}
          hasActivityNode={hasActivityNode}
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
          flashbackAnchored={flashbackAnchored}
          flashbackDisabled={flashbackDisabled}
          onToggleFlashbackAnchor={toggleFlashbackAnchor}
          onSaveSceneContext={saveSceneContext}
          onAction={action}
          onRefresh={refresh}
          onOpenDetails={openDetails}
          onDeleteScene={onDeleteScene}
          onError={onError}
          onStartChanged={onStartChanged}
        />
        {retryDialog && (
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
        )}
        {illustrationDialog && (
          <SceneIllustrationDialog
            open={illustrationDialog}
            pending={pending}
            source={source}
            illustrations={illustrations}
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
        )}
        {detailsOpen && (
          <SceneInfoDialog
            open={detailsOpen}
            hasActivityNode={hasActivityNode}
            source={source}
            displayJobs={displayJobs}
            refresh={refresh}
            onReportActionError={reportActionError}
            onClose={() => setDetailsOpen(false)}
          />
        )}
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
    </>
  );

  return (
    <article
      ref={container}
      className={`source${!sceneEnabled ? ' scene-context-muted' : ''}`}
      id={`source-${source.id}`}
      data-testid="source"
      data-scene-editing={editor ?? undefined}
      data-source-id={source.id}
      data-representation={mode}
      data-standalone-launcher={standaloneLauncher ? 'true' : undefined}
      data-content-hash={
        mode === 'translation' ? displayTranslation?.translationLayout?.textHash : source.hash
      }
      data-uimori-part="scene"
    >
      {editing && (
        <div className="scene-editor-workspace">
          <DeferredSceneTextEditor
            key={editing.role}
            role={editing.role}
            start={editing.start}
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
        </div>
      )}
      {latest && projected?.format === 'risu-html' && (
        <RisuInteractionDialog
          chatId={source.chatId}
          refreshKey={nativeInteractionRevision}
          onError={onError}
        />
      )}
      {standaloneLauncher ? (
        <div className="standalone-launcher-frame">{frameContent}</div>
      ) : (
        <ThemeFrame
          portrait={portrait}
          requestPersona={effectiveRequest && !opening ? requestPersona : undefined}
        >
          {frameContent}
        </ThemeFrame>
      )}
      {latest &&
        botId &&
        !opening &&
        !editor &&
        ((run?.snapshot.narrativeReceipt?.consumedDirection?.revealAuthorizations?.length ?? 0) >
          0 ||
          isNativeWork ||
          hasNarrativeGraph ||
          Boolean(run?.snapshot.narrativeReceipt)) && (
          <SceneLedgerStrip
            chatId={source.chatId}
            botId={botId}
            sourceId={source.id}
            revealAuthorizations={
              run?.snapshot.narrativeReceipt?.consumedDirection?.revealAuthorizations ?? []
            }
            cast={run?.snapshot.narrativeReceipt?.cast}
            isNarrativeEligible={Boolean(
              isNativeWork || hasNarrativeGraph || run?.snapshot.narrativeReceipt
            )}
          />
        )}
    </article>
  );
});
