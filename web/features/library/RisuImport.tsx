import { risuEndpoints, risuPresetEndpoints } from '#contracts';
import { type DragEvent, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { PromptPreset } from '../../../core/product.js';
import { RISU_IMPORT_MAX_UPLOAD_BYTES } from '../../../core/risu-import.js';
import { NATIVE_ARCHIVE_MAX_BYTES } from '../../../core/native-archive.js';
import type {
  RisuImportApply,
  RisuImportKind,
  RisuImportPreview,
  RisuImportResult,
  RisuImportSource,
  RisuImportStagedSource,
} from '../../../core/risu-import.js';
import type {
  RisuPresetImportApply,
  RisuPresetImportPreview,
  RisuPresetImportResult,
} from '../../../core/risu-preset.js';
import { callEndpoint, definiteImportFailure } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { useAction } from '../../lib/useAction.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CheckIcon, UploadIcon } from '../../ui/ui-icons.js';
import {
  applyBatchItems,
  type BatchImportItem,
  type BatchImportResult,
  batchHasUnsupported,
  discardBatchStaging,
  type ImportKindSelection,
  prepareBatchFiles,
  prepareUnifiedSingleFile,
  UNIFIED_IMPORT_ACCEPT,
} from './risu-batch-import.js';
import { importFindingMessage } from './risu-finding-messages.js';
import {
  personaImportHint,
  RisuBatchReviewSection,
  RisuPresetReviewSection,
} from './RisuImportSections.js';
import {
  applyUimoriResourceSelection,
  UimoriBackupGuidanceBanner,
  UimoriResourceReview,
  type UimoriBackupGuidance,
  type UimoriResourceSelection,
} from './UimoriBackupImport.js';
import './risu-import.css';

function loreLoadingLabel(entry: RisuImportPreview['lore'][number]): string {
  return entry.loading === 'pinned' ? '항상 포함' : '관련성 판단, 필요할 때 추가 조회';
}

export function RisuImport({
  showTrigger = true,
  defaultKind = '',
  openRequest = 0,
  reload,
  onContinueChat,
  onImportedPreset,
  onOpenBackups,
}: {
  showTrigger?: boolean;
  defaultKind?: ImportKindSelection;
  openRequest?: number;
  reload: () => Promise<void>;
  onContinueChat?: (chatId: string) => void;
  onImportedPreset?: (preset: PromptPreset) => void;
  onOpenBackups?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const action = useAction();
  const busy = action.busy;
  const error = action.error;
  const preparation = useRef<AbortController | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [source, setSource] = useState<RisuImportSource | RisuImportStagedSource | null>(null);
  const [kind, setKind] = useState<ImportKindSelection>(defaultKind);
  const [preview, setPreview] = useState<RisuImportPreview | null>(null);
  const [presetSource, setPresetSource] = useState<RisuImportSource | null>(null);
  const [presetPreview, setPresetPreview] = useState<RisuPresetImportPreview | null>(null);
  const [presetResult, setPresetResult] = useState<RisuPresetImportResult | null>(null);
  const [batchItems, setBatchItems] = useState<BatchImportItem[] | null>(null);
  const [batchCreateChat, setBatchCreateChat] = useState(true);
  const [batchResult, setBatchResult] = useState<BatchImportResult | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [createChat, setCreateChat] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<RisuImportResult | null>(null);
  const [uimoriSelection, setUimoriSelection] = useState<UimoriResourceSelection | null>(null);
  const [uimoriResult, setUimoriResult] = useState<{ count: number } | null>(null);
  const [backupGuidance, setBackupGuidance] = useState<UimoriBackupGuidance | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const submission = useRef<RisuImportApply | null>(null);
  const presetSubmission = useRef<RisuPresetImportApply | null>(null);
  const requestKey = useRef<string | null>(null);

  const singleUnsupported = Boolean(
    preview?.findings.some((finding) => finding.level === 'unsupported')
  );
  const presetUnsupported = Boolean(
    presetPreview?.findings.some((finding) => finding.level === 'unsupported')
  );
  const batchUnsupported = batchItems ? batchHasUnsupported(batchItems) : false;
  const unsupported = singleUnsupported;

  const completed = !!result || !!uimoriResult || !!presetResult || !!batchResult;
  const locked = busy || uncertain || completed;
  const ready = !!source && !!preview && (uncertain || !singleUnsupported || allowPartial);
  const presetReady =
    !!presetSource && !!presetPreview && (uncertain || !presetUnsupported || allowPartial);
  const batchReady =
    !!batchItems && batchItems.length > 0 && (uncertain || !batchUnsupported || allowPartial);

  function releaseCurrentStaging() {
    const previousPreparedId = preview?.preparedId;
    const previousUploadId = source?.uploadId;
    if (previousPreparedId || previousUploadId) {
      void callEndpoint(risuEndpoints.discard, {
        ...(previousPreparedId ? { preparedId: previousPreparedId } : {}),
        ...(previousUploadId ? { uploadId: previousUploadId } : {}),
      }).catch(() => {});
    }
    if (batchItems) discardBatchStaging(batchItems);
  }

  function selectionChanged() {
    submission.current = null;
    presetSubmission.current = null;
    requestKey.current = null;
    action.reset();
  }

  async function prepareFiles(selectedFiles: readonly File[]) {
    if (uncertain || selectedFiles.length === 0) return;
    if (selectedFiles.length === 1) {
      await prepare(selectedFiles[0]!);
      return;
    }
    await action.run(async () => {
      const controller = new AbortController();
      preparation.current = controller;
      setPreparing(true);
      setNotice(null);
      setBackupGuidance(null);
      try {
        const { items, skippedNotices } = await prepareBatchFiles(
          selectedFiles,
          kind,
          controller.signal
        );
        if (items.length === 0) {
          if (skippedNotices.length > 0) setNotice(skippedNotices.join(' '));
          return;
        }
        releaseCurrentStaging();
        setSource(null);
        setPreview(null);
        setResult(null);
        setPresetSource(null);
        setPresetPreview(null);
        setPresetResult(null);
        setUimoriSelection(null);
        setUimoriResult(null);
        setAllowPartial(false);
        setBatchItems(items);
        setBatchResult(null);
        setBatchCreateChat(
          items.some((item) => item.entryKind === 'risu' && item.preview.kind === 'bot')
        );
        submission.current = null;
        presetSubmission.current = null;
        requestKey.current = null;
        if (skippedNotices.length > 0) setNotice(skippedNotices.join(' '));
      } catch (cause) {
        if (controller.signal.aborted) setNotice('자료 확인을 취소했어요.');
        else
          action.fail(
            `${toUiMessage(cause)}${preview || presetPreview || uimoriSelection || batchItems ? ' 앞서 확인한 파일은 유지했어요.' : ''}`
          );
      } finally {
        preparation.current = null;
        setPreparing(false);
      }
    });
  }

  async function prepare(file: File) {
    if (uncertain) return;
    await action.run(async () => {
      const controller = new AbortController();
      preparation.current = controller;
      setPreparing(true);
      setNotice(null);
      setBackupGuidance(null);
      try {
        const prepared = await prepareUnifiedSingleFile(file, kind, controller.signal, setNotice);
        if (prepared.kind === 'redirect') {
          setBackupGuidance(prepared.guidance);
          return;
        }
        releaseCurrentStaging();
        setBatchItems(null);
        setBatchResult(null);
        setAllowPartial(false);
        setResult(null);
        setPresetResult(null);
        setUimoriResult(null);
        submission.current = null;
        presetSubmission.current = null;
        requestKey.current = null;

        if (prepared.kind === 'uimori') {
          setSource(null);
          setPreview(null);
          setPresetSource(null);
          setPresetPreview(null);
          setUimoriSelection(prepared.selection);
          return;
        }
        if (prepared.kind === 'preset') {
          setSource(null);
          setPreview(null);
          setUimoriSelection(null);
          setPresetSource(prepared.source);
          setPresetPreview(prepared.preview);
          return;
        }
        setUimoriSelection(null);
        setPresetSource(null);
        setPresetPreview(null);
        if (kind === 'preset') setKind('');
        setSource(prepared.source);
        setPreview(prepared.preview);
      } catch (cause) {
        if (controller.signal.aborted) setNotice('자료 확인을 취소했어요.');
        else
          action.fail(
            `${toUiMessage(cause)}${preview || presetPreview || uimoriSelection || batchItems ? ' 앞서 확인한 파일은 유지했어요.' : ''}`
          );
      } finally {
        preparation.current = null;
        setPreparing(false);
      }
    });
  }

  async function changeKind(nextKind: ImportKindSelection) {
    if (action.isRunning() || uncertain || result) return;
    if (!source) {
      setKind(nextKind);
      selectionChanged();
      return;
    }
    if (nextKind === 'preset') return;
    await action.run(async () => {
      setNotice(null);
      try {
        const nextPreview = (await callEndpoint(risuEndpoints.prepare, {
          source,
          ...(preview?.preparedId ? { preparedId: preview.preparedId } : {}),
          ...(nextKind ? { kind: nextKind } : {}),
        })) as RisuImportPreview;
        setKind(nextKind);
        setPreview(nextPreview);
        setAllowPartial(false);
        selectionChanged();
      } catch (cause) {
        action.fail(`${toUiMessage(cause)} 앞서 확인한 파일과 자료 종류는 유지했어요.`);
      }
    });
  }

  async function changeBatchItemKind(itemId: string, nextKind: RisuImportKind) {
    if (!batchItems || action.isRunning() || uncertain || batchResult) return;
    const target = batchItems.find((item) => item.id === itemId);
    if (!target || target.entryKind !== 'risu' || target.applied) return;
    await action.run(async () => {
      setNotice(null);
      try {
        const nextPreview = (await callEndpoint(risuEndpoints.prepare, {
          source: target.source,
          ...(target.preview.preparedId ? { preparedId: target.preview.preparedId } : {}),
          kind: nextKind,
        })) as RisuImportPreview;
        setBatchItems((current) =>
          current
            ? current.map((entry) =>
                entry.id === itemId && entry.entryKind === 'risu'
                  ? {
                      ...entry,
                      requestedKind: nextKind,
                      preview: nextPreview,
                      idempotencyKey: crypto.randomUUID(),
                    }
                  : entry
              )
            : current
        );
        setAllowPartial(false);
        selectionChanged();
      } catch (cause) {
        action.fail(`${toUiMessage(cause)} 앞서 확인한 자료 종류는 유지했어요.`);
      }
    });
  }

  function removeBatchItem(itemId: string) {
    if (!batchItems || locked) return;
    const removed = batchItems.find((item) => item.id === itemId);
    if (removed) discardBatchStaging([removed]);
    const remaining = batchItems.filter((item) => item.id !== itemId);
    if (remaining.length === 0) {
      clearImport();
      return;
    }
    setBatchItems(remaining);
    selectionChanged();
  }

  async function refreshAndOpen(imported: RisuImportResult) {
    try {
      await reload();
      if (preview?.kind !== 'bot') return;
      if (imported.chat && onContinueChat) {
        setOpen(false);
        onContinueChat(imported.chat.id);
      } else if (imported.chat) {
        setNotice('봇과 새 채팅을 만들었어요. 채팅 목록에서 이어갈 수 있어요.');
      }
    } catch {
      setNotice(
        preview?.kind === 'module'
          ? '모듈을 가져왔어요. 서재를 다시 불러온 뒤 기존 채팅의 사용 자료에서 추가해 주세요.'
          : preview?.kind === 'persona'
            ? '페르소나를 가져왔어요.'
            : imported.chat
              ? '가져오기는 완료했어요. 목록을 새로고침한 뒤 채팅을 열어 주세요.'
              : '봇을 가져왔어요.'
      );
    }
  }

  async function apply() {
    if (!source || !preview || !ready || result) return;
    await action.run(async () => {
      const payload = submission.current ?? {
        source,
        ...(preview.preparedId ? { preparedId: preview.preparedId } : {}),
        ...(kind && kind !== 'preset' ? { kind } : {}),
        digest: preview.digest,
        allowPartial,
        createChat: preview.kind === 'bot' && createChat,
        idempotencyKey: (requestKey.current ??= crypto.randomUUID()),
      };
      submission.current = payload;
      setNotice(null);
      try {
        const imported = (await callEndpoint(risuEndpoints.apply, payload)) as RisuImportResult;
        setResult(imported);
        setUncertain(false);
        await refreshAndOpen(imported);
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        if (confirmedFailure) submission.current = null;
        action.fail(toUiMessage(cause));
      }
    });
  }

  async function applyPreset() {
    if (!presetSource || !presetPreview || !presetReady || presetResult) return;
    await action.run(async () => {
      const payload = presetSubmission.current ?? {
        source: presetSource,
        digest: presetPreview.digest,
        allowPartial,
        idempotencyKey: (requestKey.current ??= crypto.randomUUID()),
      };
      presetSubmission.current = payload;
      setNotice(null);
      try {
        const imported = (await callEndpoint(
          risuPresetEndpoints.apply,
          payload
        )) as RisuPresetImportResult;
        setPresetResult(imported);
        setUncertain(false);
        try {
          await reload();
        } catch {
          setNotice(
            '프롬프트 가져오기는 완료했어요. 서재를 새로고침하면 저장한 프롬프트를 확인할 수 있어요.'
          );
        }
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        if (confirmedFailure) presetSubmission.current = null;
        action.fail(toUiMessage(cause));
      }
    });
  }

  async function applyBatch() {
    if (!batchItems || !batchReady || batchResult) return;
    await action.run(async () => {
      setNotice(null);
      try {
        const outcome = await applyBatchItems({
          items: batchItems,
          allowPartial,
          createChat: batchCreateChat,
          onItemApplied: (itemId, updated) => {
            setBatchItems((current) =>
              current ? current.map((entry) => (entry.id === itemId ? updated : entry)) : current
            );
          },
        });
        setBatchResult(outcome);
        setUncertain(false);
        try {
          await reload();
          if (outcome.createdChatId && onContinueChat && !outcome.profileAttachFailed) {
            setOpen(false);
            onContinueChat(outcome.createdChatId);
          }
        } catch {
          setNotice(
            '세트 자료 가져오기는 완료했어요. 목록을 새로고침한 뒤 추가된 자료와 채팅을 확인해 주세요.'
          );
        }
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        action.fail(toUiMessage(cause));
      }
    });
  }

  async function applyUimori() {
    if (!uimoriSelection || uimoriResult) return;
    await action.run(async () => {
      setNotice(null);
      try {
        const imported = await applyUimoriResourceSelection(uimoriSelection);
        setUimoriResult(imported);
        setUncertain(false);
        try {
          await reload();
        } catch {
          setNotice('가져오기는 완료했어요. 서재를 새로고침하면 추가된 자료를 확인할 수 있어요.');
        }
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        if (confirmedFailure) setUimoriSelection(null);
        action.fail(toUiMessage(cause));
      }
    });
  }

  async function openSavedChat() {
    if (batchResult?.createdChatId && onContinueChat) {
      setOpen(false);
      onContinueChat(batchResult.createdChatId);
      return;
    }
    if (!result) return;
    await action.run(async () => {
      setNotice(null);
      await refreshAndOpen(result);
    });
  }

  function clearImport() {
    setSource(null);
    setPreview(null);
    setPresetSource(null);
    setPresetPreview(null);
    setPresetResult(null);
    setBatchItems(null);
    setBatchResult(null);
    setBatchCreateChat(true);
    setKind(defaultKind);
    setAllowPartial(false);
    setCreateChat(false);
    setResult(null);
    setUimoriSelection(null);
    setUimoriResult(null);
    setBackupGuidance(null);
    setDragging(false);
    action.reset();
    setNotice(null);
    submission.current = null;
    presetSubmission.current = null;
    requestKey.current = null;
  }

  function discardAndClose() {
    if (action.isRunning() || uncertain || completed) return;
    releaseCurrentStaging();
    clearImport();
    setOpen(false);
  }

  const lastOpenRequest = useRef(openRequest);
  const openForRequest = useEffectEvent(() => {
    if (completed && !action.isRunning()) clearImport();
    else if (!source && !presetSource && !uimoriSelection && !batchItems && !action.isRunning())
      setKind(defaultKind);
    setOpen(true);
  });
  useEffect(() => {
    if (openRequest === lastOpenRequest.current) return;
    lastOpenRequest.current = openRequest;
    openForRequest();
  }, [openRequest]);
  useEffect(() => () => preparation.current?.abort(), []);

  const hasSelection = Boolean(preview || presetPreview || uimoriSelection || batchItems);

  function handleDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy || uncertain) return;
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) void prepareFiles(dropped);
  }

  return (
    <>
      {showTrigger && (
        <IconButton
          label={'자료 가져오기'}
          text={'가져오기'}
          className="secondary"
          icon={UploadIcon}
          onClick={() => {
            if (completed && !action.isRunning()) clearImport();
            else if (
              !source &&
              !presetSource &&
              !uimoriSelection &&
              !batchItems &&
              !action.isRunning()
            )
              setKind(defaultKind);
            setOpen(true);
          }}
        />
      )}
      <Dialog
        open={open}
        title={'자료 가져오기'}
        onClose={() => {
          if (preparing) {
            preparation.current?.abort();
            setOpen(false);
            return;
          }
          if (busy) return;
          setOpen(false);
        }}
        className="risu-import-dialog"
        wide
      >
        <section
          className={`risu-import-body${completed ? ' complete' : ''}`}
          aria-label={'Risu 파일 검토'}
          aria-busy={busy}
        >
          <label
            className={`risu-import-file${hasSelection ? ' risu-import-file-ready' : ''}${dragging ? ' risu-import-file-dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy && !uncertain) setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragging(false);
              }
            }}
            onDrop={handleDrop}
          >
            <span>
              {batchItems
                ? `선택한 파일 ${formatNumber(batchItems.length)}개`
                : preview
                  ? source?.name
                  : presetPreview
                    ? presetSource?.name
                    : uimoriSelection
                      ? uimoriSelection.name
                      : `CHARX, PNG, JPEG, .risum, .risup, JSON, .uimori (여러 파일 동시 드롭 가능, Risu 최대 ${formatNumber(RISU_IMPORT_MAX_UPLOAD_BYTES / 1024 ** 2)} MiB, .uimori 백업 최대 ${NATIVE_ARCHIVE_MAX_BYTES / 1024 ** 3} GiB)`}
            </span>
            <input
              type="file"
              multiple
              aria-label={'Risu 파일 선택'}
              accept={UNIFIED_IMPORT_ACCEPT}
              disabled={busy || uncertain}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                if (files.length > 0) void prepareFiles(files);
              }}
            />
            {hasSelection && <span className="risu-import-change">{'파일 변경'}</span>}
          </label>
          {backupGuidance && (
            <UimoriBackupGuidanceBanner
              guidance={backupGuidance}
              busy={busy}
              onOpenBackups={
                onOpenBackups
                  ? () => {
                      setOpen(false);
                      onOpenBackups();
                    }
                  : undefined
              }
            />
          )}
          {!uimoriSelection && !presetPreview && !batchItems && (
            <label className="risu-import-processing">
              {preview ? '자료 종류' : '가져올 자료 종류'}
              <select
                value={preview?.personaPng ? 'persona' : kind}
                disabled={locked || preview?.personaPng}
                onChange={(event) => void changeKind(event.target.value as ImportKindSelection)}
              >
                <option value="">{'자동'}</option>
                <option value="bot">{'봇'}</option>
                <option value="persona">{'페르소나'}</option>
                <option value="module">{'모듈'}</option>
                {!preview && <option value="preset">{'프롬프트 프리셋'}</option>}
              </select>
            </label>
          )}
          {uimoriSelection && (
            <UimoriResourceReview
              selection={uimoriSelection}
              result={uimoriResult}
              busy={busy}
              uncertain={uncertain}
              onApply={() => void applyUimori()}
              onDiscard={discardAndClose}
            />
          )}
          {presetPreview && (
            <RisuPresetReviewSection
              preview={presetPreview}
              result={presetResult}
              unsupported={presetUnsupported}
              allowPartial={allowPartial}
              locked={locked}
              busy={busy}
              ready={presetReady}
              uncertain={uncertain}
              onAllowPartialChange={(checked) => {
                setAllowPartial(checked);
                selectionChanged();
              }}
              onApply={() => void applyPreset()}
              onEditPreset={
                onImportedPreset
                  ? (preset) => {
                      setOpen(false);
                      onImportedPreset(preset);
                    }
                  : undefined
              }
              onDiscard={discardAndClose}
            />
          )}
          {batchItems && (
            <RisuBatchReviewSection
              items={batchItems}
              result={batchResult}
              unsupported={batchUnsupported}
              allowPartial={allowPartial}
              createChat={batchCreateChat}
              locked={locked}
              busy={busy}
              ready={batchReady}
              uncertain={uncertain}
              canOpenChat={Boolean(onContinueChat)}
              onChangeKind={(itemId, nextKind) => void changeBatchItemKind(itemId, nextKind)}
              onRemoveItem={removeBatchItem}
              onAllowPartialChange={(checked) => {
                setAllowPartial(checked);
                selectionChanged();
              }}
              onCreateChatChange={(checked) => {
                setBatchCreateChat(checked);
                selectionChanged();
              }}
              onApply={() => void applyBatch()}
              onOpenChat={() => void openSavedChat()}
              onDiscard={discardAndClose}
            />
          )}
          {preview && (
            <>
              <div className="risu-import-summary risu-import-hero">
                <h3>{preview.title}</h3>
                {(preview.personaPng || preview.nativePersona) && (
                  <p className="muted">{personaImportHint(preview)}</p>
                )}
                {preview.description && <p>{preview.description}</p>}
                <dl className="risu-import-counts">
                  {!preview.personaPng && (
                    <>
                      <div>
                        <dt>{'로어'}</dt>
                        <dd>{formatNumber(preview.summary.lore)}</dd>
                      </div>
                      <div>
                        <dt>{'첫 메시지'}</dt>
                        <dd>{formatNumber(preview.summary.starts)}</dd>
                      </div>
                    </>
                  )}
                  <div>
                    <dt>{'이미지'}</dt>
                    <dd>{formatNumber(preview.summary.images)}</dd>
                  </div>
                </dl>
              </div>
              {preview.findings.length > 0 && (
                <section
                  className={`risu-import-findings${unsupported ? ' warn' : ''}`}
                  aria-label={'가져오기 지원 범위'}
                >
                  <h3>{unsupported ? '실행 전에 확인이 필요해요' : '가져오기 안내'}</h3>
                  <ul>
                    {preview.findings.map((finding, index) => (
                      <li key={`${finding.code}:${index}`}>
                        <strong>
                          {finding.level === 'unsupported'
                            ? '미지원'
                            : finding.level === 'warning'
                              ? '확인 필요'
                              : '안내'}
                          {': '}
                        </strong>
                        {importFindingMessage(finding)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {preview.lore.length > 0 && (
                <details className="risu-import-preview" key={preview.digest}>
                  <summary>{`로어 미리보기 (${formatNumber(Number(preview.lore.length))}개)`}</summary>
                  {preview.lore.map((entry) => (
                    <details key={entry.id} className="risu-import-lore-entry">
                      <summary>{entry.title || '이름 없는 로어'}</summary>
                      <small className="muted ui-meta-row">
                        <span>{entry.enabled ? '사용 중' : '사용 안 함'}</span>
                        <span>{loreLoadingLabel(entry)}</span>
                      </small>
                      <p className="risu-import-lore-text">{entry.text || '(내용 없음)'}</p>
                    </details>
                  ))}
                </details>
              )}
              {unsupported && (
                <label className="risu-import-choice risu-import-partial">
                  <SelectionCheckbox
                    checked={allowPartial}
                    disabled={locked}
                    onChange={(event) => {
                      setAllowPartial(event.target.checked);
                      selectionChanged();
                    }}
                  />
                  <span>{'위의 미지원 항목을 적용하지 않고 가져오는 데 동의해요.'}</span>
                </label>
              )}
              {preview.kind === 'bot' && !result && (
                <label className="risu-import-choice">
                  <SelectionCheckbox
                    checked={createChat}
                    disabled={locked}
                    onChange={(event) => {
                      setCreateChat(event.target.checked);
                      selectionChanged();
                    }}
                  />
                  <span>{'가져온 뒤 새 채팅도 만들기'}</span>
                </label>
              )}
              {uncertain && (
                <NoticeBanner>
                  {
                    '응답이 중간에 끊겼어요. 같은 요청으로 다시 확인을 누르면 중복 없이 이어서 처리해요.'
                  }
                </NoticeBanner>
              )}
              {result ? (
                <div className="risu-import-result">
                  <CheckIcon size={28} aria-hidden="true" />
                  <h3>{'자료를 가져왔어요'}</h3>
                  <p className="muted">{preview.title}</p>
                  <p role="status">
                    {preview.kind === 'module'
                      ? '모듈을 가져왔어요. 기존 채팅의 사용 자료 설정에서 추가해 주세요.'
                      : preview.kind === 'persona'
                        ? '페르소나를 서재에 등록했어요.'
                        : result.chat
                          ? '봇과 새 채팅을 가져왔어요.'
                          : submission.current?.createChat === false
                            ? '봇을 서재로 가져왔어요.'
                            : '자료 가져오기는 완료됐어요. 연결된 채팅이 삭제되어 열 수 없어요.'}
                  </p>
                  {result.chat && onContinueChat && (
                    <button type="button" disabled={busy} onClick={() => void openSavedChat()}>
                      {'새 채팅 열기'}
                    </button>
                  )}
                </div>
              ) : (
                <button type="button" disabled={busy || !ready} onClick={() => void apply()}>
                  {uncertain
                    ? '같은 요청으로 다시 확인'
                    : preview.kind !== 'bot'
                      ? `${String(preview.kind) === 'module' ? '모듈' : String(preview.kind) === 'persona' ? '페르소나' : '봇'} 가져오기`
                      : createChat
                        ? '가져오고 새 채팅 열기'
                        : '봇 가져오기'}
                </button>
              )}
              {!result && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || uncertain}
                  title={uncertain ? '가져오기 완료 여부를 먼저 확인해 주세요.' : undefined}
                  onClick={discardAndClose}
                >
                  {'가져오지 않고 닫기'}
                </button>
              )}
            </>
          )}
          {busy && <LoadingState presentation="inline" label={'파일을 처리하고 있어요…'} />}
          {preparing && (
            <button type="button" onClick={() => preparation.current?.abort()}>
              {'자료 확인 취소'}
            </button>
          )}
          {notice && <NoticeBanner>{notice}</NoticeBanner>}
          {error && (
            <NoticeBanner className="error" tone="error">
              {error}
            </NoticeBanner>
          )}
        </section>
      </Dialog>
    </>
  );
}
