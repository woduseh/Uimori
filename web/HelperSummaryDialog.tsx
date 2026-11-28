import { useEffect, useRef, useState } from 'react';
import type { HelperContextSummaryView } from '../core/helper.js';
import { helperEndpoints } from '#contracts';
import { ApiError, callEndpoint } from './api.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Dialog } from './Dialog.js';
import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { SummaryEditor } from './SummaryEditor.js';
import './helper-summary.css';
const _ko_helperSummary_origin: Record<string, string> = {
  automatic: '자동 정리',
  manual: '수동 정리',
  edit: '직접 편집',
  model: '모델 작성',
};

export type HelperSummaryDraft = { text: string; revision: number };

export function HelperSummaryDialog({
  open,
  conversationId,
  checkpointRevision,
  busy,
  draft,
  onDraftChange,
  onChanged,
  onClose,
}: {
  open: boolean;
  conversationId: string;
  checkpointRevision: number | undefined;
  busy: boolean;
  draft: HelperSummaryDraft | null;
  onDraftChange: (draft: HelperSummaryDraft | null) => void;
  onChanged: (notice: string) => Promise<void>;
  onClose: () => void;
}) {
  const [current, setCurrent] = useState<HelperContextSummaryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const sequence = useRef(0);
  const editorInput = useRef<HTMLTextAreaElement>(null);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const focus = useRef<'editor' | 'trigger' | null>(null);

  function show(view: HelperContextSummaryView) {
    sequence.current++;
    setCurrent(view);
    setReadFailed(false);
  }
  async function load() {
    const request = ++sequence.current;
    try {
      const view = await callEndpoint(helperEndpoints.readContextSummary, { id: conversationId });
      if (request !== sequence.current) return null;
      setCurrent(view);
      setReadFailed(false);
      return view;
    } catch (caught) {
      if (request === sequence.current) {
        setReadFailed(true);
        setError(toUiMessage(caught, '요약을 불러오지 못했어요.'));
      }
      return null;
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new summary revision refreshes the read without depending on render-local callbacks.
  useEffect(() => {
    if (open) void load();
  }, [open, checkpointRevision]);
  const editing = draft !== null;
  useEffect(() => {
    if (focus.current === 'editor' && editing) editorInput.current?.focus();
    if (focus.current === 'trigger' && !editing) editTrigger.current?.focus();
    focus.current = null;
  }, [editing]);

  const blocked = busy || saving || !current?.editable;
  const resetBlocked = busy || saving || current?.blockedReason === 'HELPER_COMPACTION_BUSY';
  const conflict = Boolean(
    draft && current && (draft.revision !== current.checkpointRevision || current.summary === null)
  );

  async function save() {
    if (!draft || saving || conflict || blocked || !draft.text.trim()) return;
    setSaving(true);
    setError(null);
    try {
      show(
        await callEndpoint(helperEndpoints.editContextSummary, {
          id: conversationId,
          expectedRevision: draft.revision,
          summary: draft.text,
        })
      );
      focus.current = 'trigger';
      onDraftChange(null);
      await onChanged('요약을 저장했어요. 다음 요청부터 이 요약을 써요.');
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        const latest = await load();
        if (latest?.summary === draft.text) {
          focus.current = 'trigger';
          onDraftChange(null);
          await onChanged('요약을 저장했어요. 다음 요청부터 이 요약을 써요.');
          return;
        }
      }
      setError(toUiMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function reset() {
    if (!current || saving) return;
    setSaving(true);
    setError(null);
    try {
      show(
        await callEndpoint(helperEndpoints.resetContextSummary, {
          id: conversationId,
          expectedRevision: current.checkpointRevision,
        })
      );
      setConfirmReset(false);
      await onChanged('요약을 초기화했어요. 다음 요청부터 전체 대화를 보내요.');
    } catch (caught) {
      setConfirmReset(false);
      setError(toUiMessage(caught));
      if (caught instanceof ApiError && caught.status === 409) await load();
    } finally {
      setSaving(false);
    }
  }

  const origin = current?.origin;
  const latest = current?.summary ? (
    <div className="helper-summary-current">
      <ul className="helper-summary-meta" aria-label={'요약 정보'}>
        {origin && <li>{_ko_helperSummary_origin[origin] ?? origin}</li>}
        <li>{`메시지 ${formatNumber(Number(current.compactedMessages))}개 요약`}</li>
        <li>{`${formatNumber(Number(current.summary.length))}자`}</li>
        {current.summaryTokens !== null && (
          <li>
            {current.budgetTokens === null
              ? `약 ${formatNumber(current.summaryTokens)} 토큰`
              : `약 ${formatNumber(current.summaryTokens)} / 자동 정리 기준 ${formatNumber(current.budgetTokens)} 토큰`}
          </li>
        )}
      </ul>
      <p className="context-text" data-testid="helper-summary-text">
        {current.summary}
      </p>
    </div>
  ) : null;

  return (
    <Dialog
      open={open}
      title={'대화 요약'}
      className="helper-summary-dialog"
      scopeKey={conversationId}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="helper-summary">
        {current && error && (
          <NoticeBanner
            tone="error"
            actions={
              readFailed ? (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setError(null);
                    void load();
                  }}
                >
                  {'다시 시도'}
                </button>
              ) : undefined
            }
          >
            {error}
          </NoticeBanner>
        )}
        {!current ? (
          <LoadingState
            presentation="placeholder"
            loading={!error}
            error={error}
            label={'요약을 불러오는 중이에요…'}
            onRetry={() => {
              setError(null);
              void load();
            }}
          />
        ) : (
          <>
            {draft && !conflict
              ? null
              : (latest ?? (
                  <p className="muted">
                    {'저장된 요약이 없어요. 다음 요청에는 전체 대화를 보내요.'}
                  </p>
                ))}
            {draft && (
              <SummaryEditor
                value={draft.text}
                saved={current.summary ?? ''}
                busy={saving}
                conflict={conflict}
                conflictMessage={'저장된 요약이 바뀌었어요. 최신 요약과 내용을 비교해 주세요.'}
                saveDisabled={blocked || conflict || !draft.text.trim()}
                rebaseDisabled={saving || current.summary === null}
                inputRef={editorInput}
                onChange={(text) => onDraftChange({ ...draft, text })}
                onRebase={() => {
                  onDraftChange({ ...draft, revision: current.checkpointRevision });
                  setError(null);
                }}
                onCancel={() => {
                  focus.current = 'trigger';
                  onDraftChange(null);
                  setError(null);
                }}
                onSave={() => void save()}
              />
            )}
            {!draft && current.summary !== null && (
              <div className="form-actions">
                <button
                  ref={editTrigger}
                  type="button"
                  className="secondary"
                  disabled={blocked}
                  onClick={() => {
                    focus.current = 'editor';
                    setError(null);
                    onDraftChange({
                      text: current.summary ?? '',
                      revision: current.checkpointRevision,
                    });
                  }}
                >
                  {'요약 편집'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={resetBlocked}
                  onClick={() => setConfirmReset(true)}
                >
                  {'요약 초기화'}
                </button>
              </div>
            )}
            {current.summary !== null &&
              (busy || current.blockedReason === 'HELPER_COMPACTION_BUSY' ? (
                <p className="muted">{'진행 중인 작업이나 정리가 끝난 뒤 바꿀 수 있어요.'}</p>
              ) : current.blockedReason === 'MODEL_REQUIRED:helper' ? (
                <p className="muted">
                  {'설정 > 역할별 모델에서 도우미 모델을 선택하면 바꿀 수 있어요.'}
                </p>
              ) : null)}
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmReset}
        title={'요약을 초기화할까요?'}
        body={
          '요약을 지우고 다음 요청부터 전체 대화를 보내요. 대화가 길면 자동 정리 요청이 다시 실행될 수 있어요.'
        }
        action={'초기화'}
        busy={saving}
        disabled={resetBlocked}
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => void reset()}
      />
    </Dialog>
  );
}
