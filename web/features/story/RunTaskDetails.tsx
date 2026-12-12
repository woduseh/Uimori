import { runCallLabel } from './storyLabels.js';
import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { isJudgeRefusalRun } from '../../../core/partial-run-recovery.js';
import type { Job, ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint, labels } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { LazyDiagnostics } from './LazyDiagnostics.js';
import { endpointRecord, queryKeys, type RecordSource } from '../../lib/query-client.js';
import { LoreContextDiagnostics } from './LoreContextDiagnostics.js';
import {
  LoreSelectionStatus,
  RunCancelButton,
  RunNotices,
  rawRunRecord,
} from './run-task-widgets.js';
import { SceneReceipt } from '../reader/SceneUsage.js';
import { JobCard } from '../reader/SceneJobWidgets.js';
import { PartialResponse, StreamingResponse } from '../reader/StreamingResponse.js';
import { CopyTextButton, TaskHistorySection } from './TaskHistory.js';
import {
  TraceCallTable,
  TraceFooter,
  TraceLoading,
  TraceSummary,
  useChatTrace,
} from './TaskTrace.js';
import './run-task-details.css';

export { LoreSelectionStatus, RunCancelButton, RunNotices, rawRunRecord };

type RunJob = Pick<Job, 'id' | 'sourceRevision' | 'kind' | 'status' | 'error' | 'attempt'>;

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

export function RunTaskDetails({
  run,
  jobs,
  revision,
  refresh,
  onError,
  canAcceptPartial = false,
  acceptPartialDisabled = false,
  onAcceptPartial,
}: {
  run: ReaderRun;
  jobs: RunJob[];
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  canAcceptPartial?: boolean;
  acceptPartialDisabled?: boolean;
  onAcceptPartial?: () => void;
}) {
  const authored = !!run.opening;
  const runPath = `/runs/${run.id}`;
  const runQuery = useQuery<Run>({
    queryKey: queryKeys.record(runPath, revision),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.readRun, { runId: run.id }, signal) as unknown as Promise<Run>,
    enabled: !authored,
  });
  const record = {
    value: runQuery.data ?? null,
    error: runQuery.error ? toUiMessage(runQuery.error) : null,
    retry: () => {
      void runQuery.refetch();
    },
  };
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
              <>
                {canAcceptPartial && onAcceptPartial && (
                  <button
                    type="button"
                    className={isJudgeRefusalRun(run) ? 'secondary' : 'primary'}
                    disabled={acceptPartialDisabled}
                    title={
                      isJudgeRefusalRun(run)
                        ? '거절 판정 오탐인 경우 이 응답을 정식 장면으로 반영해요.'
                        : '여기까지 받아온 본문의 불완전한 꼬리를 정리해 정식 장면으로 반영해요.'
                    }
                    onClick={onAcceptPartial}
                  >
                    {isJudgeRefusalRun(run) ? '그대로 본문에 반영' : '본문으로 살리기'}
                  </button>
                )}
                <CopyTextButton
                  text={() => run.partialText!}
                  label={'출력 복사'}
                  copiedLabel={'출력 복사됨'}
                  onFailure={() => onError('출력을 복사하지 못했어요.')}
                />
              </>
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
          {record.value && record.value.usage?.modelCalls > 0 && (
            <p className="muted">{`이번 실행은 ${runCallLabel(record.value)}`}</p>
          )}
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
