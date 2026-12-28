import { risuEndpoints } from '#contracts';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { importFindingMessage } from './risu-finding-messages.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { readLargeImportSource as readSource } from './import-source.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useAction } from '../../lib/useAction.js';
import { RISU_IMPORT_MAX_BYTES, RISU_IMPORT_MAX_UPLOAD_BYTES } from '../../../core/risu-import.js';
import type {
  RisuImportApply,
  RisuImportKind,
  RisuImportPreview,
  RisuImportResult,
  RisuImportSource,
  RisuImportStagedSource,
} from '../../../core/risu-import.js';
import { callEndpoint, definiteImportFailure } from '../../lib/api.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { CheckIcon, UploadIcon } from '../../ui/ui-icons.js';
import {
  applyUimoriResourceSelection,
  isUimoriBackupFileName,
  prepareUimoriBackupFile,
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
  onOpenBackups,
}: {
  showTrigger?: boolean;
  defaultKind?: RisuImportKind | '';
  openRequest?: number;
  reload: () => Promise<void>;
  onContinueChat?: (chatId: string) => void;
  onOpenBackups?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const action = useAction();
  const busy = action.busy;
  const error = action.error;
  const preparation = useRef<AbortController | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [source, setSource] = useState<RisuImportSource | RisuImportStagedSource | null>(null);
  const [kind, setKind] = useState<RisuImportKind | ''>('');
  const [preview, setPreview] = useState<RisuImportPreview | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [createChat, setCreateChat] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<RisuImportResult | null>(null);
  const [uimoriSelection, setUimoriSelection] = useState<UimoriResourceSelection | null>(null);
  const [uimoriResult, setUimoriResult] = useState<{ count: number } | null>(null);
  const [backupGuidance, setBackupGuidance] = useState<UimoriBackupGuidance | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const submission = useRef<RisuImportApply | null>(null);
  const requestKey = useRef<string | null>(null);
  const unsupported = preview?.findings.some((finding) => finding.level === 'unsupported');
  const completed = !!result || !!uimoriResult;
  const locked = busy || uncertain || completed;
  const ready = !!source && !!preview && (uncertain || !unsupported || allowPartial);

  function selectionChanged() {
    submission.current = null;
    requestKey.current = null;
    action.reset();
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
        if (isUimoriBackupFileName(file.name)) {
          if (file.size === 0) throw new UiError('빈 파일은 가져올 수 없어요.');
          const prepared = await prepareUimoriBackupFile(file, controller.signal);
          if (prepared.kind === 'redirect') {
            setBackupGuidance(prepared.guidance);
            return;
          }
          const previousPreparedId = preview?.preparedId;
          const previousUploadId = source?.uploadId;
          if (previousPreparedId || previousUploadId) {
            void callEndpoint(risuEndpoints.discard, {
              ...(previousPreparedId ? { preparedId: previousPreparedId } : {}),
              ...(previousUploadId ? { uploadId: previousUploadId } : {}),
            }).catch(() => {});
          }
          setSource(null);
          setPreview(null);
          setAllowPartial(false);
          setResult(null);
          submission.current = null;
          requestKey.current = null;
          setUimoriSelection(prepared.selection);
          setUimoriResult(null);
          return;
        }
        if (!/\.(charx|jpe?g|png|risum|json|zip)$/i.test(file.name))
          throw new UiError(
            'v3 CHARX, JPEG, PNG, JSON, .risum, 모듈 프로젝트 ZIP 또는 .uimori 자료 백업을 선택해 주세요.'
          );
        if (file.size === 0) throw new UiError('빈 파일은 가져올 수 없어요.');
        if (file.size > RISU_IMPORT_MAX_UPLOAD_BYTES)
          throw new UiError(
            `파일은 ${formatNumber(Number(Math.round(RISU_IMPORT_MAX_UPLOAD_BYTES / 1024 / 1024)))} MiB 이하여야 해요.`
          );
        if (file.size > RISU_IMPORT_MAX_BYTES)
          setNotice(
            `${formatNumber(Number(Math.round(RISU_IMPORT_MAX_BYTES / 1024 / 1024)))} MiB가 넘는 파일이라 먼저 올린 뒤 확인해요. 원본 파일은 앱에 보관하지 않아요.`
          );
        const nextSource = await readSource(file, controller.signal);
        const nextPreview = (await callEndpoint(
          risuEndpoints.prepare,
          {
            source: nextSource,
            ...(kind ? { kind } : {}),
          },
          controller.signal
        )) as RisuImportPreview;
        setUimoriSelection(null);
        setUimoriResult(null);
        setSource(nextSource);
        setPreview(nextPreview);
        setAllowPartial(false);
        setResult(null);
        submission.current = null;
        requestKey.current = null;
      } catch (cause) {
        if (controller.signal.aborted) setNotice('자료 확인을 취소했어요.');
        else
          action.fail(
            `${toUiMessage(cause)}${preview || uimoriSelection ? ' 앞서 확인한 파일은 유지했어요.' : ''}`
          );
      } finally {
        preparation.current = null;
        setPreparing(false);
      }
    });
  }

  async function changeKind(nextKind: RisuImportKind | '') {
    if (action.isRunning() || uncertain || result) return;
    if (!source) {
      setKind(nextKind);
      selectionChanged();
      return;
    }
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
        ...(kind ? { kind } : {}),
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
    if (!result) return;
    await action.run(async () => {
      setNotice(null);
      await refreshAndOpen(result);
    });
  }

  function clearImport() {
    setSource(null);
    setPreview(null);
    setKind(defaultKind);
    setAllowPartial(false);
    setCreateChat(false);
    setResult(null);
    setUimoriSelection(null);
    setUimoriResult(null);
    setBackupGuidance(null);
    action.reset();
    setNotice(null);
    submission.current = null;
    requestKey.current = null;
  }

  function discardAndClose() {
    if (action.isRunning() || uncertain || completed) return;
    const preparedId = preview?.preparedId;
    const uploadId = source?.uploadId;
    clearImport();
    setOpen(false);
    if (preparedId || uploadId)
      void callEndpoint(risuEndpoints.discard, {
        ...(preparedId ? { preparedId } : {}),
        ...(uploadId ? { uploadId } : {}),
      }).catch(() => {});
  }

  const lastOpenRequest = useRef(openRequest);
  const openForRequest = useEffectEvent(() => {
    if (completed && !action.isRunning()) clearImport();
    else if (!source && !uimoriSelection && !action.isRunning()) setKind(defaultKind);
    setOpen(true);
  });
  useEffect(() => {
    if (openRequest === lastOpenRequest.current) return;
    lastOpenRequest.current = openRequest;
    openForRequest();
  }, [openRequest]);
  useEffect(() => () => preparation.current?.abort(), []);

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
            else if (!source && !uimoriSelection && !action.isRunning()) setKind(defaultKind);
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
            className={`risu-import-file${preview || uimoriSelection ? ' risu-import-file-ready' : ''}`}
          >
            <span>
              {preview
                ? source?.name
                : uimoriSelection
                  ? uimoriSelection.name
                  : `v3 CHARX, JPEG, PNG, JSON, .risum, 모듈 ZIP, .uimori, 최대 ${formatNumber(Number(Math.round(RISU_IMPORT_MAX_UPLOAD_BYTES / 1024 / 1024)))} MiB`}
            </span>
            <input
              type="file"
              aria-label={'Risu 파일 선택'}
              accept=".charx,.jpg,.jpeg,.png,.risum,.json,.zip,.uimori,application/json,application/zip,image/png,image/jpeg"
              disabled={busy || uncertain}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void prepare(file);
              }}
            />
            {(preview || uimoriSelection) && (
              <span className="risu-import-change">{'파일 변경'}</span>
            )}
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
          {!uimoriSelection && (
            <label className="risu-import-processing">
              {preview ? '자료 종류' : '가져올 자료 종류'}
              <select
                value={kind}
                disabled={locked}
                onChange={(event) => void changeKind(event.target.value as RisuImportKind | '')}
              >
                <option value="">{'자동'}</option>
                <option value="bot">{'봇'}</option>
                <option value="persona">{'페르소나'}</option>
                <option value="module">{'모듈'}</option>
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
          {preview && (
            <>
              <div className="risu-import-summary risu-import-hero">
                <h3>{preview.title}</h3>
                {preview.description && <p>{preview.description}</p>}
                <dl className="risu-import-counts">
                  <div>
                    <dt>{'로어'}</dt>
                    <dd>{formatNumber(preview.summary.lore)}</dd>
                  </div>
                  <div>
                    <dt>{'첫 메시지'}</dt>
                    <dd>{formatNumber(preview.summary.starts)}</dd>
                  </div>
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
