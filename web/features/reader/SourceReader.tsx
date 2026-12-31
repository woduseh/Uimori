import { narrativeEndpoints, readerEndpoints, type SceneContextChange } from '#contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Languages } from 'lucide-react';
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
import type { ChatTurnFrameState } from '../../../core/narrative-ledger.js';
import type { Illustration } from '../../../core/illustration.js';
import type { ReaderNavigationTarget } from './reader-navigation.js';
import type { Job, ReaderRun, SceneBranchInfo, Source } from '../../../core/types.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { formatNumber } from '../../lib/format.js';
import { removeOptionalStorage } from '../../lib/optional-storage.js';
import { queryKeys } from '../../lib/query-client.js';
import { activeFlashback, changeFlashback, clearSceneOmission } from '../story/flashback.js';
import { usePackagePresentation } from '../library/PackagePresentation.js';
import type { PackageStartSelection } from '../library/PackageStartPicker.js';
import { RequestMessage } from '../story/RequestMessage.js';
import type { RisuInteractionDialog as RisuInteractionDialogPanel } from './RisuInteractionDialog.js';
import { storageKeys } from '../../lib/storage-keys.js';
import { ThemeFrame } from '../settings/ThemeFrame.js';
import { deferredPanel } from '../../ui/DeferredPanel.js';
import { Dialog } from '../../ui/Dialog.js';
import { useTransientNotice } from '../../ui/TransientNotice.js';
import { UiError } from '../../lib/ui-error.js';
import type { SelectionRevisionTarget } from './useSelectionRevision.js';
import { SceneActionBar } from './SceneActionBar.js';
import type {
  SceneInfoDialog as SceneInfoDialogPanel,
  SceneRewriteDialog as SceneRewriteDialogPanel,
} from './SceneDialogs.js';
import { SceneHeader, type SceneHeaderSlots } from './SceneHeader.js';
import { jobActionEndpoints, TranslationCandidateAction } from './SceneJobWidgets.js';
import type {
  SceneIllustrationDialogProps,
  SceneIllustrationDraft,
} from './SceneIllustrationDialog.js';
import { SceneLedgerStrip } from './SceneLedgerStrip.js';
import { SceneProseBody } from './SceneProseBody.js';
import type { SceneTextEditor } from './SceneTextEditor.js';
import { useSceneReading } from './useSceneReading.js';
import { buildRevisionTarget, currentAnchor, deriveSceneJobs } from './source-reader-dom.js';
import { useOptionalPresentation } from '../workspace/PresentationContext.js';
import { useSourceReaderEnv, useSourceReaderVolatile } from './SourceReaderEnvContext.js';
import { createNativeRisuAction } from './native-risu-action.js';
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
        if (props.pending !== 'illustrate') props.onClose(props.initialDraft);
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
  focusReading?: boolean;
  source: Source;
  index: number;
  sceneNumber?: number;
  jobs: Job[];
  illustrations?: Illustration[];
  latest?: boolean;
  readerTarget?: ReaderNavigationTarget;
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
  focusReading,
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
  const narrativeReceipt = run?.snapshot.narrativeReceipt;
  const revealAuthorizations = narrativeReceipt?.consumedDirection?.revealAuthorizations;
  // Servers predating the head hint still need a ledger read to discover a writeback.
  const checkWriteback =
    run?.hasWriterWriteback ?? Boolean(isNativeWork || hasNarrativeGraph || narrativeReceipt);
  const opening = Boolean(run?.opening || source.isOpening);
  const hasPackages = !!run?.hasPackages;
  const onAskHelper = useMemo(
    () =>
      askSelectionHelper
        ? (sourceId: string, text: string) => askSelectionHelper(sourceId, source.hash, text)
        : undefined,
    [askSelectionHelper, source.hash]
  );
  const [toolsExpanded, setToolsExpanded] = useState(false);
  useLayoutEffect(() => {
    // Only request matches navigate without selecting a body language.
    if (readerTarget?.highlightQuery && !readerTarget.representation) setToolsExpanded(true);
  }, [readerTarget]);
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
  const [pending, setPending] = useState('');
  const {
    container,
    mode,
    representation,
    editorSession,
    requestEditing,
    onRequestEditing,
    switchMode,
    translationReady,
    restoreAnchor,
  } = useSceneReading({
    source,
    jobs,
    readerTarget,
    translationRequestPending: pending === 'translation',
    onEditingChange,
  });
  const { editing, editor, openEditor, closeEditor, unsavedDrafts } = editorSession;
  const {
    translation,
    displayTranslation,
    validTranslation,
    translationOutdated,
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

  const queryClient = useQueryClient();
  const narrativeFrameQuery = useQuery<ChatTurnFrameState>({
    queryKey: queryKeys.narrativeFrame(source.chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readTurnFrame,
        { chatId: source.chatId },
        signal
      ) as Promise<ChatTurnFrameState>,
    enabled: Boolean(source.chatId),
  });
  const context = source.sceneContext;
  const sceneEnabled = context?.sceneEnabled !== false;
  const isSceneOmitted =
    narrativeFrameQuery.data?.defaults.sceneOverrides?.[source.id]?.kind === 'omitted';
  const sceneExcluded = !sceneEnabled || isSceneOmitted;
  const isFlashbackAnchoredHere = activeFlashback(narrativeFrameQuery.data)?.sourceId === source.id;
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
  const toggleSceneContext = async () => {
    if (sceneExcluded) {
      if (!sceneEnabled) {
        await saveSceneContext({ sceneEnabled: true });
      }
      if (isSceneOmitted) {
        await clearSceneOmission(queryClient, source.chatId, source.id);
      }
      return;
    }
    await saveSceneContext({ sceneEnabled: false });
  };
  const toggleFlashbackAnchor = async () => {
    const frame =
      narrativeFrameQuery.data ??
      ((await queryClient.fetchQuery({
        queryKey: queryKeys.narrativeFrame(source.chatId),
        queryFn: ({ signal }) =>
          callEndpoint(
            narrativeEndpoints.readTurnFrame,
            { chatId: source.chatId },
            signal
          ) as Promise<ChatTurnFrameState>,
      })) as ChatTurnFrameState);
    const next = isFlashbackAnchoredHere ? null : { sourceId: source.id, sourceHash: source.hash };
    await changeFlashback(queryClient, frame, next);
    if (mounted.current) {
      showNotice(
        next
          ? '이 장면 직후 시점을 회상 기준으로 잡았어요. 입력창에서 회상 장면을 이어 써 보세요.'
          : '회상 시점 설정을 해제하고 현재 시점으로 되돌렸어요.'
      );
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
  const rewriteKey = storageKeys.requestEdit(source.runId ?? source.id);
  const openRewrite = () => setRetryDialog(true);
  const rewrite = (rewriteMode: 'replace' | 'copy', rewriteText: string) =>
    void action('retry', async () => {
      const accepted = onCheckRequest
        ? await onCheckRequest()
        : await onRetry?.(rewriteMode, rewriteText);
      if (accepted === false || !mounted.current) return;
      removeOptionalStorage('session', rewriteKey);
      setRetryDialog(false);
    });
  const [illustrationDraft, setIllustrationDraft] = useState<SceneIllustrationDraft>();
  const illustrationRequestKey = useRef('');
  const previousHash = useRef(source.hash);
  useLayoutEffect(() => {
    if (previousHash.current !== source.hash) {
      previousHash.current = source.hash;
      if (illustrationRequestKey.current) illustrationRequestKey.current = crypto.randomUUID();
    }
  }, [source.hash]);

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
  const requestTranslation = (
    operation: 'request' | 'retranslate' | 'continue' | 'rejudge' | 'accept'
  ) => {
    void action('translation', async () => {
      if (!mounted.current) return;
      if (operation === 'request' || operation === 'retranslate') {
        await callEndpoint(
          operation === 'request'
            ? readerEndpoints.requestSourceTranslation
            : readerEndpoints.retranslateSource,
          { sourceId: source.id }
        );
      } else {
        if (!translation) return;
        await callEndpoint(jobActionEndpoints[operation], { jobId: translation.id });
      }
      switchMode('translation');
      await refresh();
    });
  };
  const viewTranslation = () => {
    const operation =
      representation.control.kind === 'toggle'
        ? representation.control.translationAction
        : 'request';
    if (operation === 'switch') switchMode('translation');
    else requestTranslation(operation);
  };
  const retranslate = () => requestTranslation('retranslate');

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
      {opening ? (
        packageStart?.title ? (
          <>
            <span className="sr-only">첫 메시지 </span>
            {packageStart.title}
          </>
        ) : (
          '첫 메시지'
        )
      ) : (
        `장면 ${formatNumber(sceneNumber ?? index + 1)}`
      )}
    </span>
  );
  const badges = (
    <>
      {!sceneEnabled && <Badge className="scene-badge">{'컨텍스트에서 제외됨'}</Badge>}
      {validTranslation?.manual && mode === 'translation' && (
        <Badge className="scene-badge">{'직접 수정한 번역'}</Badge>
      )}
      {translation && activity && (validTranslation || mode === 'original') && (
        <TranslationCandidateAction
          job={translation}
          disabled={!!pending || !!editor}
          onAccept={() => requestTranslation('accept')}
        />
      )}
      {validTranslation && representation.canRejudge && (
        <button
          type="button"
          className="secondary scene-translation-action"
          disabled={!!pending || !!editor}
          onClick={() => requestTranslation('rejudge')}
        >
          {'번역 판정만 다시 시도'}
        </button>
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
  const canFoldTools =
    focusReading &&
    !standaloneLauncher &&
    !editor &&
    !requestEditing &&
    !unsavedDrafts.original &&
    !unsavedDrafts.translation &&
    !translationReady &&
    !translationLoading &&
    !pending &&
    !actionError;
  const toolsHidden = canFoldTools && !toolsExpanded;
  const frameContent = (
    <>
      <div slot="request" data-uimori-part="request" hidden={toolsHidden}>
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
      <div slot="heading" data-uimori-part="heading" hidden={toolsHidden}>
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
          translationText={translationText}
          canRetranslate={canRetranslate}
          rewritable={rewritable}
          retryDisabled={retryDisabled}
          onCheckRequest={onCheckRequest}
          illustrations={illustrations}
          sceneExcluded={sceneExcluded}
          isFlashbackAnchoredHere={isFlashbackAnchoredHere}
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
          onToggleFlashback={toggleFlashbackAnchor}
          onToggleSceneContext={toggleSceneContext}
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
            initialRequest={effectiveRequest}
            rewriteKey={rewriteKey}
            actionError={actionError}
            onCheckRequest={onCheckRequest}
            retryCanReplace={retryCanReplace}
            retryDisabled={retryDisabled}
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
            initialDraft={illustrationDraft}
            actionError={actionError}
            requestKey={illustrationRequestKey}
            onAction={action}
            onRefresh={refresh}
            onClose={(draft) => {
              setIllustrationDraft(draft);
              setIllustrationDialog(false);
            }}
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

  useLayoutEffect(() => {
    if (!standaloneLauncher) return;
    const readerEl = container.current?.closest<HTMLElement>('.reader');
    if (!readerEl) return;
    readerEl.dataset.hasStandaloneLauncher = 'true';
    return () => {
      delete readerEl.dataset.hasStandaloneLauncher;
    };
  }, [standaloneLauncher, container]);

  useLayoutEffect(() => {
    if (!editor) return;
    const stage = container.current?.closest<HTMLElement>('.reader-stage');
    if (!stage) return;
    stage.dataset.sceneEditingActive = 'true';
    return () => {
      delete stage.dataset.sceneEditingActive;
    };
  }, [editor, container]);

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
            translation={displayTranslation}
            translationOutdated={translationOutdated}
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
      {canFoldTools && (
        <button
          type="button"
          className="ghost focus-scene-toggle"
          aria-expanded={toolsExpanded}
          onClick={() => setToolsExpanded((expanded) => !expanded)}
        >
          {!toolsExpanded && leading}
          <span>
            {!opening && (effectiveRequest || request || requestImages?.length)
              ? '요청과 장면 도구'
              : '장면 도구'}
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      )}
      {standaloneLauncher ? (
        <div className="standalone-launcher-frame">{frameContent}</div>
      ) : (
        <ThemeFrame
          portrait={portrait}
          requestPersona={!toolsHidden && effectiveRequest && !opening ? requestPersona : undefined}
          toolsHidden={toolsHidden}
        >
          {frameContent}
        </ThemeFrame>
      )}
      {latest &&
        botId &&
        !opening &&
        !editor &&
        (checkWriteback || Boolean(revealAuthorizations?.length)) && (
          <SceneLedgerStrip
            chatId={source.chatId}
            botId={botId}
            sourceId={source.id}
            revealAuthorizations={revealAuthorizations}
            cast={narrativeReceipt?.cast}
            checkWriteback={checkWriteback}
          />
        )}
    </article>
  );
});
