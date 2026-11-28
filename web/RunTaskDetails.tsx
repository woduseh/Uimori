import { readerEndpoints } from '#contracts';
import { formatNumber } from './format.js';
import { toUiMessage } from './api-errors.js';

import { useState } from 'react';
import type { Job, ReaderRun, Run } from '../core/types.js';
import { api, labels } from './api.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { ContextFailure } from './context-error.js';
import { LazyDiagnostics } from './LazyDiagnostics.js';
import { LoreContextDiagnostics } from './LoreContextDiagnostics.js';
import { ProviderRejectionNotice } from './provider-rejection.js';
import { JobCard } from './SourceReader.js';
import { mainJudgmentError } from './main-judgment-error.js';
import { SceneReceipt } from './SceneUsage.js';
import { PartialResponse, StreamingResponse } from './StreamingResponse.js';
import { CopyTextButton, TaskHistorySection } from './TaskHistory.js';
import {
  TraceCallTable,
  TraceFooter,
  TraceLoading,
  TraceSummary,
  useChatTrace,
} from './TaskTrace.js';
import { endpointRecord, type RecordSource, useApiRecord } from './useApiRecord.js';
import './run-task-details.css';

type RunJob = Pick<Job, 'id' | 'sourceRevision' | 'kind' | 'status' | 'error' | 'attempt'>;

export function LoreSelectionStatus({ snapshot }: { snapshot: Run['snapshot'] }) {
  const receipt = snapshot.loreSelection;
  if (!receipt?.entries.length) return null;
  const chars = (key: string, ids: string[]) => {
    const [reference, role] = key.split(':');
    const prefix = `package:${reference.split('@')[0]}:${role}:lore:`;
    return ids.reduce(
      (total, id) =>
        total + (snapshot.resources.find((item) => item.id === `${prefix}${id}`)?.text.length ?? 0),
      0
    );
  };
  return (
    <ul className="muted" aria-label={'로어 선별 결과'}>
      {receipt.entries.map((entry) => (
        <li key={entry.key}>
          {entry.error
            ? `로어 선별을 건너뛰었어요 (${entry.error})`
            : `로어 ${entry.selected.length}개 선택, 문자 ${formatNumber(chars(entry.key, entry.selected))} / 예산 ${formatNumber(entry.budget)}, 제외 ${entry.omitted.length}`}
        </li>
      ))}
    </ul>
  );
}

function RunError({ error }: { error: string }) {
  const judgment = mainJudgmentError(error);
  if (judgment) return <p className="error">{judgment}</p>;
  return error.startsWith('CONTEXT_') ||
    error.startsWith('MODEL_REQUIRED:') ||
    error === 'CONNECTION_NOT_AUTHORIZED' ? (
    <div className="error">
      <ContextFailure error={error} />
    </div>
  ) : (
    <p className="error">{error}</p>
  );
}

export function RunNotices({
  run,
  readyContext = true,
}: {
  run: ReaderRun;
  readyContext?: boolean;
}) {
  if (run.opening) return null;
  const shownError =
    run.error &&
    !(run.status === 'cancelled' && run.error === 'Run cancelled') &&
    !(run.contextSummary?.status === 'failed' && run.contextSummary.error === run.error)
      ? run.error
      : null;
  return (
    <>
      {(readyContext || run.contextSummary?.status !== 'ready') && (
        <ContextSummaryStatus summary={run.contextSummary} />
      )}
      {shownError && <RunError error={shownError} />}
      {run.rejection && <ProviderRejectionNotice rejection={run.rejection} />}
      {run.status === 'refused' && <p className="error">{'모델이 생성을 거절했어요.'}</p>}
    </>
  );
}

export function RunCancelButton({
  run,
  refresh,
  onError,
}: {
  run: Pick<ReaderRun, 'id' | 'status'>;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const [cancelling, setCancelling] = useState(false);
  if (!['queued', 'running'].includes(run.status)) return null;
  return (
    <button
      type="button"
      className="secondary"
      disabled={cancelling}
      onClick={async () => {
        if (cancelling) return;
        setCancelling(true);
        onError(null);
        try {
          await api(`/runs/${run.id}/cancel`, {});
          await refresh();
        } catch (error) {
          onError(toUiMessage(error));
        } finally {
          setCancelling(false);
        }
      }}
    >
      {'원문 생성 취소'}
    </button>
  );
}

function RunJobs({
  jobs,
  revision,
  refresh,
  onError,
}: {
  jobs: RunJob[];
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  return (
    <>
      {jobs.map((job) => (
        <LazyDiagnostics<Job>
          key={job.id}
          source={endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<Job>}
          revision={revision}
          disclosure={false}
          title={`${
            {
              translation: '번역',
              image: '이미지',
              status: '이전 보조 작업',
            }[job.kind]
          }, ${labels[job.status]}, 작업 관리`}
        >
          {(full) => <JobCard job={full} refresh={refresh} onError={onError} hideText />}
        </LazyDiagnostics>
      ))}
    </>
  );
}

export const rawRunRecord = (full: Run) =>
  JSON.stringify(
    { snapshot: full.snapshot, inputs: full.inputs, toolEvents: full.toolEvents },
    null,
    2
  );

export function RunTaskDetails({
  run,
  jobs,
  revision,
  refresh,
  onError,
}: {
  run: ReaderRun;
  jobs: RunJob[];
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const authored = !!run.opening;
  const record = useApiRecord<Run>(`/runs/${run.id}`, revision, !authored);
  const trace = useChatTrace(run.chatId, revision);
  const calls = trace.value?.filter((call) => call.sceneRunId === run.id) ?? [];
  const settled = !['queued', 'running'].includes(run.status);
  const partial = !authored && settled && run.partialText;
  const cancelledStream =
    !authored && run.status === 'cancelled' && !run.partialText && !run.sourceRevision;
  const pendingJobs = jobs.filter(
    (job) =>
      run.sourceRevision &&
      job.sourceRevision === run.sourceRevision &&
      (job.status !== 'completed' || !!job.error)
  );
  const snapshot = record.value?.snapshot;
  return (
    <div className="run-task-details task-history-sections">
      {(partial || cancelledStream) && (
        <TaskHistorySection
          title={'결과'}
          actions={
            partial && (
              <CopyTextButton
                text={() => run.partialText!}
                label={'출력 복사'}
                copiedLabel={'출력 복사됨'}
                onFailure={() => onError('출력을 복사하지 못했어요.')}
              />
            )
          }
        >
          {partial && (
            <div className="partial-result">
              <p>{'보관된 응답 (본문에 미반영)'}</p>
              <pre>{run.partialText}</pre>
            </div>
          )}
          {cancelledStream && (
            <PartialResponse>
              <StreamingResponse taskKind="main" taskId={run.id} taskStatus={run.status} settled />
            </PartialResponse>
          )}
        </TaskHistorySection>
      )}
      {(!authored || !trace.value || trace.error || calls.length > 0) && (
        <TaskHistorySection title={'호출과 비용'}>
          {trace.value && <TraceSummary calls={calls} groups />}
          {(!trace.value || trace.error) && (
            <TraceLoading error={trace.error} retry={trace.retry} />
          )}
          {!authored &&
            (run.sceneUsage ? (
              <SceneReceipt usage={run.sceneUsage} contextSummary={run.contextSummary} />
            ) : (
              run.contextSummary?.status === 'ready' && (
                <ContextSummaryStatus summary={run.contextSummary} />
              )
            ))}
        </TaskHistorySection>
      )}
      {(calls.length > 0 || pendingJobs.length > 0 || snapshot?.loreContext) && (
        <TaskHistorySection title={'실행 흐름'}>
          {calls.length > 0 && (
            <TraceCallTable calls={calls} revision={revision} label={'실행 흐름'} />
          )}
          <RunJobs jobs={pendingJobs} revision={revision} refresh={refresh} onError={onError} />
          {snapshot?.loreContext && (
            <LoreContextDiagnostics
              snapshot={snapshot.loreContext}
              reset={snapshot.loreContextReset}
            />
          )}
          {snapshot && <LoreSelectionStatus snapshot={snapshot} />}
        </TaskHistorySection>
      )}
      {!authored && (!record.value || record.error) && (
        <TraceLoading error={record.error} retry={record.retry} />
      )}
      {!authored && (
        <TraceFooter
          id={run.id}
          raw={record.value ? () => rawRunRecord(record.value!) : undefined}
          onCopyFailed={() => onError('복사하지 못했어요.')}
        />
      )}
    </div>
  );
}
