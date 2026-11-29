import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { TransientNotice } from './TransientNotice.js';
import { SOURCE_TEXT_MAX_CHARS as CONTEXT_SUMMARY_MAX_CHARS } from '../core/content-limits.js';
import { useSettingsSaveHandler, type SettingsSaveRegistration } from './useSettingsSaveHandler.js';
import { SummaryEditor } from './SummaryEditor.js';
import { useEffect, useRef, useState } from 'react';
import type { ContextDetail, ContextJob as StoredContextJob } from '../core/context-plan.js';
import { ContextFailure } from './context-error.js';
import type { AuthorNote } from '../core/notes.js';
import { AuthorNotesEditor } from './AuthorNotesEditor.js';
import { api, ApiError } from './api.js';
import { queryKeys } from './lib/query-client.js';
import { contextJobPollDelay } from './poll-delays.js';
import './context.css';

type ContextJob = Omit<StoredContextJob, 'snapshot'>;
type SummaryDraft = { text: string; revision: number; headRevision: string | null };
const id = encodeURIComponent;
const pending = (job: ContextJob) => job.status === 'queued' || job.status === 'running';
const origins = () => ({
  automatic: '자동 압축',
  manual: '수동 압축',
  edit: '직접 편집',
  model: '모델 작성',
});

export function ContextPanel({
  mode = 'full',
  chatId,
  headRevision,
  notes,
  notesRevision,
  active,
  refreshKey,
  onRefreshStory,
  onChanged,
  onError,
  onDirtyChange,
  onSaveHandlerChange,
}: {
  mode?: 'full' | 'compact';
  chatId: string;
  headRevision: string | null;
  notes?: AuthorNote[];
  notesRevision?: number;
  active: boolean;
  refreshKey?: unknown;
  onRefreshStory: () => Promise<void>;
  onChanged: () => void;
  onError: (error: string | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaveHandlerChange?: SettingsSaveRegistration;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<SummaryDraft | null>(null);
  const [notesDirty, setNotesDirty] = useState(false);
  const [priorities, setPriorities] = useState('');
  const notesSave = useRef<(() => Promise<boolean>) | null>(null);
  const registerNotesSave = useRef((handler: (() => Promise<boolean>) | null) => {
    notesSave.current = handler;
  }).current;
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const alive = useRef(true);
  const actionLock = useRef(false);
  const scope = useRef({ key: '', generation: 0 });
  const scopeKey = JSON.stringify([chatId, headRevision]);
  if (scope.current.key !== scopeKey)
    scope.current = { key: scopeKey, generation: scope.current.generation + 1 };
  const notesCache = useRef({ notes: notes ?? [], revision: notesRevision ?? 0 });
  if (notes !== undefined && notesRevision !== undefined)
    notesCache.current = { notes, revision: notesRevision };
  const commandKey = useRef({ fingerprint: '', key: crypto.randomUUID() });
  const base = `/chats/${id(chatId)}/context`;

  const contextQuery = useQuery<ContextDetail>({
    queryKey: queryKeys.context(chatId),
    queryFn: ({ signal }) => api<ContextDetail>(base, undefined, 'GET', signal),
    enabled: active,
    refetchInterval: (query) =>
      query.state.data?.jobs.some(pending) ? contextJobPollDelay : false,
  });
  const detail = contextQuery.data ?? null;
  const readError = contextQuery.error
    ? toUiMessage(contextQuery.error, '컨텍스트를 불러오지 못했어요.')
    : null;
  const error = writeError ?? readError;
  const readFailed = !writeError && readError !== null;
  const current = detail?.headRevision === headRevision;
  const working = detail?.jobs.find(pending);
  const latest = [...(detail?.jobs ?? [])].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  )[0];
  const summary = detail?.checkpoint?.plan.summary ?? '';
  const conflict = Boolean(
    draft &&
      detail &&
      (draft.revision !== detail.activeRevision || draft.headRevision !== headRevision)
  );
  const editing = mode === 'full' && draft !== null;
  const editTrigger = useRef<HTMLButtonElement>(null);
  const editorInput = useRef<HTMLTextAreaElement>(null);
  const focusEditor = useRef(false);
  const returnFocus = useRef(false);
  const triggerEnabled = !busy && current;
  useEffect(() => {
    if (editing && focusEditor.current) {
      focusEditor.current = false;
      editorInput.current?.focus();
    }
    if (!editing && returnFocus.current && triggerEnabled && editTrigger.current) {
      returnFocus.current = false;
      editTrigger.current.focus();
    }
  }, [editing, triggerEnabled]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      onDirtyChange(false);
    };
  }, [onDirtyChange]);
  useEffect(() => {
    onDirtyChange(draft !== null || notesDirty || busy);
  }, [draft, notesDirty, busy, onDirtyChange]);
  function report(caught: unknown, fallback?: string) {
    const text = toUiMessage(caught, fallback);
    setWriteError(text);
    onError(text);
  }
  const onRefreshStoryRef = useRef(onRefreshStory);
  onRefreshStoryRef.current = onRefreshStory;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    if (detail && detail.notesRevision !== notesCache.current.revision) {
      void onRefreshStoryRef.current();
    }
  }, [detail]);
  useEffect(() => {
    if (readError) onErrorRef.current(readError);
  }, [readError]);
  const prevRefreshRef = useRef({ headRevision, refreshKey });
  useEffect(() => {
    const prev = prevRefreshRef.current;
    prevRefreshRef.current = { headRevision, refreshKey };
    if (active && (prev.headRevision !== headRevision || prev.refreshKey !== refreshKey)) {
      void queryClient.invalidateQueries(
        { queryKey: queryKeys.context(chatId) },
        { cancelRefetch: false }
      );
    }
  }, [active, chatId, headRevision, refreshKey, queryClient]);
  async function load() {
    await queryClient.fetchQuery({
      queryKey: queryKeys.context(chatId),
      queryFn: ({ signal }) => api<ContextDetail>(base, undefined, 'GET', signal),
      staleTime: 0,
    });
  }
  function keyed(command: Record<string, unknown>) {
    const fingerprint = JSON.stringify(command);
    if (commandKey.current.fingerprint !== fingerprint)
      commandKey.current = { fingerprint, key: crypto.randomUUID() };
    return { ...command, idempotencyKey: commandKey.current.key };
  }
  async function write(
    path: string,
    body: unknown,
    method: 'POST' | 'PUT',
    success: string,
    clearDraft = false
  ) {
    if (actionLock.current) return false;
    actionLock.current = true;
    setBusy(true);
    setWriteError(null);
    setMessage(null);
    const generation = scope.current.generation;
    try {
      await api(path, body, method);
      if (!alive.current) return false;
      commandKey.current = { fingerprint: '', key: crypto.randomUUID() };
      if (path === `${base}/compact`) setPriorities('');
      if (clearDraft) setDraft(null);
      setMessage(success);
      if (generation === scope.current.generation) await load();
      onChanged();
      return true;
    } catch (caught) {
      if (!alive.current) return false;
      report(caught);
      if (caught instanceof ApiError && caught.status === 409) await load();
      return false;
    } finally {
      actionLock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const command = () => ({
    expectedRevision: detail!.activeRevision,
    expectedHeadRevision: headRevision,
    ...(priorities.trim() ? { priorities } : {}),
  });
  async function refreshAll() {
    await Promise.all([load(), onRefreshStory()]);
  }
  async function saveSummary() {
    if (!draft) return true;
    if (
      busy ||
      conflict ||
      !current ||
      !draft.text.trim() ||
      draft.text.length > CONTEXT_SUMMARY_MAX_CHARS
    )
      return false;
    return write(
      `${base}/summary`,
      keyed({
        expectedRevision: draft.revision,
        expectedHeadRevision: draft.headRevision,
        summary: draft.text,
      }),
      'PUT',
      '요약을 저장했어요. 이후 요청부터 반영해요.',
      true
    );
  }
  useSettingsSaveHandler(onSaveHandlerChange, async () => {
    if (busy || actionLock.current) return false;
    if (notesDirty && !(await notesSave.current?.())) return false;
    return saveSummary();
  });
  return (
    <section
      className={`context-panel${mode === 'compact' ? ' context-panel-compact' : ''}`}
      aria-label={'컨텍스트 관리'}
      data-testid="context-panel"
    >
      <div className="context-heading">
        <h4>{'이야기 요약'}</h4>
      </div>
      <div className="context-content">
        {detail && error && (
          <NoticeBanner
            tone="error"
            actions={
              readFailed ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setWriteError(null);
                    void refreshAll();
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
        <TransientNotice content={message} />
        {!detail ? (
          <LoadingState
            presentation="placeholder"
            loading={!error}
            error={error}
            label={'컨텍스트를 불러오는 중이에요…'}
            onRetry={() => {
              setWriteError(null);
              void refreshAll();
            }}
          />
        ) : (
          <>
            {editing && !conflict ? null : summary ? (
              <div className="context-summary">
                {!detail.usable && (
                  <NoticeBanner>
                    {`이전 요약을 보존하고 있어요. ${detail.invalidReason === 'CONTEXT_INPUTS_CHANGED' ? '원문, 메모 또는 작문 설정이 바뀌어 다음 입력에 이 요약을 사용하지 않아요.' : '현재 요청에는 원문을 사용해요.'}`}
                  </NoticeBanner>
                )}
                <small>
                  {`${origins()[detail.checkpoint!.origin]}, 요약한 장면 ${detail.checkpoint!.plan.compacted.length}개`}
                </small>
                <p className="context-text" data-testid="context-summary-text">
                  {summary}
                </p>
              </div>
            ) : (
              <p className="muted">{'아직 저장된 요약이 없어요.'}</p>
            )}
            {mode === 'full' && draft && (
              <SummaryEditor
                value={draft.text}
                saved={summary ?? ''}
                busy={busy}
                conflict={conflict}
                conflictMessage={
                  '저장된 요약이나 대상 장면이 변경됐어요. 최신 요약과 내용을 비교해 주세요.'
                }
                saveDisabled={busy || conflict || !current || !draft.text.trim()}
                rebaseDisabled={busy || !current}
                inputRef={editorInput}
                onChange={(text) => setDraft({ ...draft, text })}
                onRebase={() => {
                  setDraft({ ...draft, revision: detail.activeRevision, headRevision });
                  setWriteError(null);
                }}
                onCancel={() => {
                  returnFocus.current = true;
                  setDraft(null);
                  setWriteError(null);
                }}
                onSave={() => {
                  returnFocus.current = true;
                  void saveSummary();
                }}
              />
            )}
            {!current && (
              <LoadingState
                presentation="inline"
                label={'대상 장면의 최신 컨텍스트를 확인하고 있어요.'}
              />
            )}
            <details className="context-priorities">
              <summary>{'이번 요약에서 우선할 내용 (선택)'}</summary>
              <label>
                <span className="sr-only">{'압축 우선순위'}</span>
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={priorities}
                  disabled={busy || Boolean(working)}
                  placeholder={
                    '예: 인물별로 알고 있는 사실과 아직 풀리지 않은 약속을 자세히 남겨 주세요.'
                  }
                  onChange={(event) => setPriorities(event.target.value)}
                />
              </label>
            </details>
            <div className="form-actions">
              {mode === 'full' && !draft && (
                <button
                  ref={editTrigger}
                  type="button"
                  className="secondary"
                  disabled={!triggerEnabled}
                  onClick={() => {
                    focusEditor.current = true;
                    setDraft({ text: summary, revision: detail.activeRevision, headRevision });
                    setWriteError(null);
                    setMessage(null);
                  }}
                >
                  {summary ? '요약 편집' : '직접 요약 작성'}
                </button>
              )}
              {!working ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || Boolean(draft) || notesDirty || !current}
                  onClick={() =>
                    void write(
                      `${base}/compact`,
                      keyed(command()),
                      'POST',
                      '컨텍스트 압축을 요청했어요.'
                    )
                  }
                >
                  {'컨텍스트 압축'}
                </button>
              ) : (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void write(
                      `${base}/jobs/${id(working.id)}/cancel`,
                      {},
                      'POST',
                      '압축 취소를 요청했어요.'
                    )
                  }
                >
                  {'압축 취소'}
                </button>
              )}
            </div>
            {working ? (
              <LoadingState
                presentation="inline"
                key={working.id}
                label={`${
                  working.status === 'queued'
                    ? '컨텍스트 압축을 기다리고 있어요.'
                    : '컨텍스트를 압축하고 있어요.'
                } 이 화면을 닫아도 작업은 계속돼요.`}
              />
            ) : (
              latest && (
                <div className="context-job-result" role="status">
                  {latest.noop
                    ? '압축할 구간이 없어요.'
                    : latest.status === 'completed'
                      ? '컨텍스트 압축을 마쳤어요.'
                      : latest.status === 'cancelled'
                        ? '압축을 취소했어요.'
                        : latest.status === 'interrupted'
                          ? '압축 작업이 중단됐어요.'
                          : '컨텍스트를 압축하지 못했어요.'}
                  {latest.error && (
                    <details>
                      <summary>{'오류 상세'}</summary>
                      <ContextFailure error={latest.error} collapsed />
                    </details>
                  )}
                </div>
              )
            )}
          </>
        )}
      </div>
      {mode === 'full' && (
        <AuthorNotesEditor
          headRevision={headRevision}
          notes={notesCache.current.notes}
          revision={notesCache.current.revision}
          disabled={notes === undefined || busy}
          onSave={async (value) => {
            await api(`/chats/${id(chatId)}/notes`, value);
          }}
          onRefresh={async () => {
            await refreshAll();
            onChanged();
          }}
          onError={onError}
          onDirtyChange={setNotesDirty}
          onSaveHandlerChange={registerNotesSave}
        />
      )}
    </section>
  );
}
