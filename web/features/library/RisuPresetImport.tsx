import { risuPresetEndpoints } from '#contracts';
import { formatNumber } from '../../lib/format.js';
import { UiError } from '../../lib/ui-error.js';

import { presetFindingMessage } from './risu-finding-messages.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { readImportSource as readSource } from './import-source.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useAction } from '../../lib/useAction.js';
import type { PromptPreset } from '../../../core/product.js';
import { RISU_IMPORT_MAX_BYTES, type RisuImportSource } from '../../../core/risu-import.js';
import type {
  RisuPresetImportApply,
  RisuPresetImportPreview,
  RisuPresetImportResult,
} from '../../../core/risu-preset.js';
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

export function RisuPresetImport({
  showTrigger = true,
  open: controlledOpen,
  onOpenChange,
  reload,
  onImported,
  onOpenBackups,
}: {
  showTrigger?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  reload: () => Promise<void>;
  onImported: (preset: PromptPreset) => void;
  onOpenBackups?: () => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const action = useAction();
  const busy = action.busy;
  const error = action.error;
  const preparation = useRef<AbortController | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [source, setSource] = useState<RisuImportSource | null>(null);
  const [preview, setPreview] = useState<RisuPresetImportPreview | null>(null);
  const [allowPartial, setAllowPartial] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<RisuPresetImportResult | null>(null);
  const [uimoriSelection, setUimoriSelection] = useState<UimoriResourceSelection | null>(null);
  const [uimoriResult, setUimoriResult] = useState<{ count: number } | null>(null);
  const [backupGuidance, setBackupGuidance] = useState<UimoriBackupGuidance | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const submission = useRef<RisuPresetImportApply | null>(null);
  const requestKey = useRef<string | null>(null);
  const completed = !!result || !!uimoriResult;
  const unsupported = preview?.findings.some((finding) => finding.level === 'unsupported');
  const ready = !!source && !!preview && (uncertain || !unsupported || allowPartial);

  function clearImport() {
    setResult(null);
    setSource(null);
    setPreview(null);
    setAllowPartial(false);
    setUimoriSelection(null);
    setUimoriResult(null);
    setBackupGuidance(null);
    action.reset();
    setNotice(null);
    submission.current = null;
    requestKey.current = null;
  }

  const setOpen = (next: boolean) => {
    if (next && completed && !action.isRunning()) {
      clearImport();
    }
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const wasOpen = useRef(open);
  const resetOnReopen = useEffectEvent(() => {
    if (completed && !action.isRunning()) clearImport();
  });
  useEffect(() => {
    const prev = wasOpen.current;
    wasOpen.current = open;
    if (open && !prev) resetOnReopen();
  }, [open]);
  useEffect(() => () => preparation.current?.abort(), []);

  function discardAndClose() {
    if (action.isRunning() || uncertain || completed) return;
    clearImport();
    setOpen(false);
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
          if (!file.size) throw new UiError('빈 파일은 가져올 수 없어요.');
          const prepared = await prepareUimoriBackupFile(file, controller.signal);
          if (prepared.kind === 'redirect') {
            setBackupGuidance(prepared.guidance);
            return;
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
        if (!/\.(risup|risupreset|json|zip)$/i.test(file.name))
          throw new UiError(
            '.risup, .risupreset, 프리셋 JSON, 프로젝트 ZIP 또는 .uimori 자료 백업을 선택해 주세요.'
          );
        if (!file.size) throw new UiError('빈 파일은 가져올 수 없어요.');
        if (file.size > RISU_IMPORT_MAX_BYTES)
          throw new UiError(
            `파일은 ${Math.round(RISU_IMPORT_MAX_BYTES / 1024 / 1024)} MiB 이하여야 해요.`
          );
        const nextSource = await readSource(file, controller.signal);
        const nextPreview = (await callEndpoint(
          risuPresetEndpoints.prepare,
          {
            source: nextSource,
          },
          controller.signal
        )) as RisuPresetImportPreview;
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
          setNotice('가져오기는 완료했어요. 목록을 새로고침하면 추가된 자료를 확인할 수 있어요.');
        }
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        if (confirmedFailure) setUimoriSelection(null);
        action.fail(toUiMessage(cause));
      }
    });
  }

  async function apply() {
    if (!source || !preview || !ready || result) return;
    await action.run(async () => {
      const payload = submission.current ?? {
        source,
        digest: preview.digest,
        allowPartial,
        idempotencyKey: (requestKey.current ??= crypto.randomUUID()),
      };
      submission.current = payload;
      setNotice(null);
      try {
        const imported = (await callEndpoint(
          risuPresetEndpoints.apply,
          payload
        )) as RisuPresetImportResult;
        setResult(imported);
        setUncertain(false);
        try {
          await reload();
        } catch {
          setNotice('가져오기는 완료했어요. 목록을 다시 열면 저장한 프롬프트를 확인할 수 있어요.');
        }
      } catch (cause) {
        const confirmedFailure = definiteImportFailure(cause, uncertain);
        setUncertain(!confirmedFailure);
        if (confirmedFailure) submission.current = null;
        action.fail(toUiMessage(cause));
      }
    });
  }

  return (
    <>
      {showTrigger && (
        <IconButton
          label={'프롬프트 가져오기'}
          text={'가져오기'}
          className="secondary"
          icon={UploadIcon}
          onClick={() => setOpen(true)}
        />
      )}
      <Dialog
        open={open}
        title={'프롬프트 가져오기'}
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
          aria-label={'Risu 프리셋 검토'}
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
                  : `.risup, .risupreset, 프리셋 JSON, 프로젝트 ZIP, .uimori, 최대 ${Math.round(RISU_IMPORT_MAX_BYTES / 1024 / 1024)} MiB`}
            </span>
            <input
              type="file"
              aria-label={'Risu 프리셋 파일 선택'}
              accept=".risup,.risupreset,.json,.zip,.uimori,application/json,application/zip"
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
                <small className="muted">{'창작 프롬프트'}</small>
                <dl className="risu-import-counts">
                  <div>
                    <dt>{'블록'}</dt>
                    <dd>{formatNumber(preview.summary.blocks)}</dd>
                  </div>
                  <div>
                    <dt>{'옵션'}</dt>
                    <dd>{formatNumber(preview.summary.controls)}</dd>
                  </div>
                  <div>
                    <dt>{'정규식'}</dt>
                    <dd>{formatNumber(preview.summary.regex)}</dd>
                  </div>
                </dl>
              </div>
              {preview.findings.length > 0 && (
                <section
                  className={`risu-import-findings${unsupported ? ' warn' : ''}`}
                  aria-label={'프리셋 가져오기 지원 범위'}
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
                        {presetFindingMessage(finding)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {unsupported && (
                <label className="risu-import-choice risu-import-partial">
                  <SelectionCheckbox
                    checked={allowPartial}
                    disabled={busy || uncertain || !!result}
                    onChange={(event) => {
                      setAllowPartial(event.target.checked);
                      submission.current = null;
                      requestKey.current = null;
                      action.reset();
                    }}
                  />
                  <span>{'위의 미지원 항목을 적용하지 않고 가져오는 데 동의해요.'}</span>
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
                  <h3>{'프롬프트를 가져왔어요'}</h3>
                  <p className="muted">{preview.title}</p>
                  <p role="status">{'새 창작 프롬프트로 저장했어요.'}</p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setOpen(false);
                      onImported(result.preset);
                    }}
                  >
                    {'가져온 프롬프트 편집'}
                  </button>
                </div>
              ) : (
                <button type="button" disabled={busy || !ready} onClick={() => void apply()}>
                  {uncertain ? '같은 요청으로 다시 확인' : '창작 프롬프트로 저장'}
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
