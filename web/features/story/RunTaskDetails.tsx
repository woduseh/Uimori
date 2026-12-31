import { type ChatJob, readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { isJudgeRefusalRun } from '../../../core/partial-run-recovery.js';
import type { Job, ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { ContextSummaryStatus } from './ContextSummaryStatus.js';
import { AcceptPartialRunButton } from './AcceptPartialRunButton.js';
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

export function TranslationTaskDetails({
  job,
  revision,
  refresh,
  onError,
}: {
  job: ChatJob;
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  return (
    <LazyDiagnostics<Job>
      source={endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<Job>}
      revision={revision}
      disclosure={false}
      title={`번역, ${runStatusLabels[job.status]}, 작업 관리`}
    >
      {(full) => <JobCard job={full} refresh={refresh} onError={onError} hideText />}
    </LazyDiagnostics>
  );
}

export function RunTaskDetails({
  run,
  translation,
  revision,
  refresh,
  onError,
  isNativeWork = false,
  canAcceptPartial = false,
  acceptPartialDisabled = false,
  onAcceptPartial,
}: {
  run: ReaderRun;
  translation?: ChatJob;
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  isNativeWork?: boolean;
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
  const trace = useChatTrace(run.chatId, revision, true, run.id);
  const calls = trace.value?.filter((call) => call.sceneRunId === run.id) ?? [];
  const settled = !['queued', 'running'].includes(run.status);
  const partial = !authored && settled && run.partialText;
  const cancelledStream =
    !authored && run.status === 'cancelled' && !run.partialText && !run.sourceRevision;
  const showTranslation =
    translation && (translation.status !== 'completed' || !!translation.error);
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
                  <AcceptPartialRunButton
                    judgeRefusal={isJudgeRefusalRun(run)}
                    judgmentPending={run.canRejudge}
                    disabled={acceptPartialDisabled}
                    onClick={onAcceptPartial}
                  />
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
              <StreamingResponse
                taskKind="main"
                taskId={run.id}
                taskStatus={run.status}
                isNativeWork={isNativeWork}
                settled
              />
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
      {(calls.length > 0 || showTranslation || snapshot?.loreContext) && (
        <TaskHistorySection title={'실행 흐름'}>
          {calls.length > 0 && (
            <TraceCallTable calls={calls} revision={revision} label={'실행 흐름'} />
          )}
          {showTranslation && (
            <TranslationTaskDetails
              job={translation}
              revision={revision}
              refresh={refresh}
              onError={onError}
            />
          )}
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
