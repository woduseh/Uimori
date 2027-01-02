import { type ChatJob, illustrationEndpoints, readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import type { IllustrationUsageReport } from '../../../core/illustration.js';
import { isJudgeRefusalRun } from '../../../core/partial-run-recovery.js';
import type { Job, ReaderRun, Run } from '../../../core/types.js';
import { callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatDate, formatNumber } from '../../lib/format.js';
import { usageCompact } from '../../lib/usage-display.js';
import { SettingsIcon } from '../../ui/ui-icons.js';
import {
  activityStatusBadgeLabel,
  activityTaskTitle,
  formatActivityDiagnosticCopy,
  resolveActivityDiagnostic,
  type ActivitySettingsTarget,
} from '../workspace/activity-diagnostics.js';
import { elapsedLabel } from '../workspace/activity-notices.js';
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
import { IllustrationUsageReportView } from '../illustration/IllustrationActivity.js';
import { JobCard, TranslationRecord } from '../reader/SceneJobWidgets.js';
import { PartialResponse, StreamingResponse } from '../reader/StreamingResponse.js';
import { CopyTextButton, TaskHistorySection } from './TaskHistory.js';
import {
  summarizeCallBuckets,
  TraceCallTable,
  TraceFold,
  TraceFooter,
  TraceLoading,
  TraceSummary,
  useChatTrace,
} from './TaskTrace.js';
import './run-task-details.css';

export { RunCancelButton, RunNotices };

export function TranslationTaskDetails({
  job,
  revision,
  refresh,
  onError,
  sceneLabel,
  onOpenSettings,
  focused = false,
  actionsDisabled = false,
}: {
  job: ChatJob;
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  sceneLabel?: string | null;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  focused?: boolean;
  actionsDisabled?: boolean;
}) {
  const completed = job.status === 'completed' && !job.error;
  const details = (
    <LazyDiagnostics<Job>
      source={endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<Job>}
      revision={revision}
      disclosure={false}
      title={`번역, ${runStatusLabels[job.status]}, 작업 관리`}
    >
      {(full) => {
        if (full.status === 'completed' && !full.error && !full.rejection)
          return <TranslationRecord job={full} onError={onError} />;
        const diagnostic = !['queued', 'running', 'completed'].includes(full.status)
          ? resolveActivityDiagnostic({
              kind: 'translation',
              status: full.status,
              error: full.error,
              executionUncertain: full.status === 'interrupted',
              rejection: full.rejection,
            })
          : null;
        return (
          <>
            <JobCard
              job={full}
              refresh={refresh}
              onError={onError}
              hideText
              actionsDisabled={actionsDisabled}
            />
            {diagnostic && (
              <div className="task-detail-diagnostic-actions">
                {diagnostic.settingsTarget && onOpenSettings && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => onOpenSettings(diagnostic.settingsTarget!)}
                  >
                    <SettingsIcon size={14} aria-hidden="true" />
                    {diagnostic.settingsTarget.label}
                  </button>
                )}
                <CopyTextButton
                  text={() => {
                    const rawTimestamp = full.createdAt ?? full.updatedAt;
                    const parsedTimestamp = rawTimestamp ? new Date(rawTimestamp) : null;
                    const startedAtDate =
                      parsedTimestamp && !Number.isNaN(parsedTimestamp.getTime())
                        ? parsedTimestamp
                        : new Date();
                    return formatActivityDiagnosticCopy({
                      title: activityTaskTitle('translation'),
                      statusLabel:
                        runStatusLabels[full.status] ?? activityStatusBadgeLabel(full.status),
                      sceneLabel,
                      startedAt: formatDate(startedAtDate, {
                        dateStyle: 'medium',
                        timeStyle: 'medium',
                      }),
                      attempt: full.attempt,
                      diagnostic,
                      runId: full.id,
                    });
                  }}
                  label={'진단 복사'}
                  copiedLabel={'진단 복사됨'}
                  onFailure={() => onError('진단 정보를 복사하지 못했어요.')}
                />
              </div>
            )}
          </>
        );
      }}
    </LazyDiagnostics>
  );
  return completed ? (
    <TraceFold title={'번역 기록'} defaultOpen={focused}>
      {details}
    </TraceFold>
  ) : (
    <div className="run-task-recovery">{details}</div>
  );
}

function IllustrationUsageDetails({
  sourceId,
  revision,
  onError,
}: {
  sourceId: string;
  revision: number;
  onError: (error: string) => void;
}) {
  return (
    <TraceFold title={'삽화 누적 사용량'}>
      <LazyDiagnostics<IllustrationUsageReport>
        source={
          endpointRecord(illustrationEndpoints.readSourceUsage, {
            id: sourceId,
          }) as RecordSource<IllustrationUsageReport>
        }
        revision={revision}
        disclosure={false}
        title={'삽화 누적 사용량'}
      >
        {(report) => (
          <>
            <CopyTextButton
              text={() => JSON.stringify(report, null, 2)}
              label={'삽화 사용량 JSON 복사'}
              copiedLabel={'복사됨'}
              onFailure={() => onError('삽화 사용량을 복사하지 못했어요.')}
            />
            <IllustrationUsageReportView report={report} />
          </>
        )}
      </LazyDiagnostics>
    </TraceFold>
  );
}

function receiptFoldDigest(run: ReaderRun): string | null {
  const parts: string[] = [];
  const usage = run.sceneUsage;
  const ctx = usage?.context;
  if (ctx && ctx.inputTokenLimit > 0) {
    const actual = usage.inputScope !== 'turn' ? usage.inputTokens : null;
    const input = actual ?? ctx.estimatedInputTokens;
    const pct = formatNumber((input / ctx.inputTokenLimit) * 100, { maximumFractionDigits: 1 });
    parts.push(`${pct}% (${usageCompact(input)} / ${usageCompact(ctx.inputTokenLimit)})`);
  }
  const promptTitle = usage?.receipt?.prompt?.title;
  if (promptTitle) parts.push(promptTitle);
  return parts.length ? parts.join(', ') : null;
}

export function RunTaskDetails({
  run,
  translation,
  hasIllustrations,
  revision,
  refresh,
  onError,
  isNativeWork = false,
  canAcceptPartial = false,
  acceptPartialDisabled = false,
  onAcceptPartial,
  onRejudge,
  sceneLabel,
  startedAt,
  finishedAt,
  onOpenSettings,
  forceShowTranslation = false,
  translationActionsDisabled = false,
}: {
  run: ReaderRun;
  translation?: ChatJob;
  hasIllustrations: boolean;
  revision: number;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  isNativeWork?: boolean;
  canAcceptPartial?: boolean;
  acceptPartialDisabled?: boolean;
  onAcceptPartial?: () => void;
  onRejudge?: () => void;
  sceneLabel?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
  onOpenSettings?: (target: ActivitySettingsTarget) => void;
  forceShowTranslation?: boolean;
  translationActionsDisabled?: boolean;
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
  const snapshot = record.value?.snapshot;
  const hasRequestComposition =
    !authored &&
    Boolean(
      run.sceneUsage ||
        (run.contextSummary?.status === 'ready' && run.contextSummary.compactedSources > 0) ||
        snapshot?.loreContext ||
        snapshot
    );
  const hasCallIssues = calls.some((call) =>
    ['error', 'refused', 'partial', 'cancelled'].includes(call.status)
  );
  const callDigest = calls.length > 0 ? summarizeCallBuckets(calls) : null;
  const receiptDigest = receiptFoldDigest(run);
  const diagnostic =
    !authored && settled && run.status !== 'completed'
      ? resolveActivityDiagnostic({
          kind: 'main',
          status: run.status,
          error: run.error,
          executionUncertain: run.status === 'interrupted',
          rejection: run.rejection,
        })
      : null;
  const effectiveStart = startedAt || run.createdAt;
  const durationLabel = effectiveStart
    ? elapsedLabel(effectiveStart, finishedAt ? Date.parse(finishedAt) : Date.now())
    : '';

  return (
    <div className="run-task-details">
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
                {run.canRejudge && onRejudge && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={acceptPartialDisabled}
                    onClick={onRejudge}
                  >
                    {'판정만 다시 시도'}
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
              <p>{`보관된 응답 (본문에 미반영, ${formatNumber(run.partialText!.length)}자)`}</p>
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
      {translation && (
        <TranslationTaskDetails
          job={translation}
          revision={revision}
          refresh={refresh}
          onError={onError}
          sceneLabel={sceneLabel}
          onOpenSettings={onOpenSettings}
          focused={forceShowTranslation}
          actionsDisabled={translationActionsDisabled}
        />
      )}
      {run.sourceRevision && hasIllustrations && (
        <IllustrationUsageDetails
          sourceId={run.sourceRevision}
          revision={revision}
          onError={onError}
        />
      )}
      {(!authored || !trace.value || trace.error || calls.length > 0) && (
        <div className="run-task-overview">
          {trace.value && <TraceSummary calls={calls} groups />}
          {(!trace.value || trace.error) && (
            <TraceLoading error={trace.error} retry={trace.retry} />
          )}
        </div>
      )}
      {hasRequestComposition && (
        <TraceFold title={'컨텍스트와 요청 구성'} summary={receiptDigest} testId="run-context-fold">
          {(run.sceneUsage ||
            (run.contextSummary?.status === 'ready' &&
              run.contextSummary.compactedSources > 0)) && (
            <SceneReceipt usage={run.sceneUsage} contextSummary={run.contextSummary} />
          )}
          {snapshot?.loreContext && (
            <LoreContextDiagnostics
              snapshot={snapshot.loreContext}
              reset={snapshot.loreContextReset}
            />
          )}
          {snapshot && <LoreSelectionStatus snapshot={snapshot} />}
        </TraceFold>
      )}
      {calls.length > 0 && (
        <TraceFold
          title={'호출 내역'}
          count={`${formatNumber(calls.length)}회`}
          summary={callDigest}
          defaultOpen={hasCallIssues}
          testId="run-calls-fold"
        >
          <TraceCallTable calls={calls} revision={revision} label={'호출 내역'} />
        </TraceFold>
      )}
      {diagnostic && (
        <div className="task-detail-diagnostic-actions">
          {diagnostic.settingsTarget && onOpenSettings && (
            <button
              type="button"
              className="secondary"
              onClick={() => onOpenSettings(diagnostic.settingsTarget!)}
            >
              <SettingsIcon size={14} aria-hidden="true" />
              {diagnostic.settingsTarget.label}
            </button>
          )}
          <CopyTextButton
            text={() =>
              formatActivityDiagnosticCopy({
                title: activityTaskTitle('main'),
                statusLabel: runStatusLabels[run.status] ?? activityStatusBadgeLabel(run.status),
                sceneLabel,
                startedAt: effectiveStart
                  ? formatDate(new Date(effectiveStart), {
                      dateStyle: 'medium',
                      timeStyle: 'medium',
                    })
                  : '',
                duration: durationLabel,
                modelOrGenerator: run.modelTitle ?? null,
                diagnostic,
                runId: run.id,
              })
            }
            label={'진단 복사'}
            copiedLabel={'진단 복사됨'}
            onFailure={() => onError('진단 정보를 복사하지 못했어요.')}
          />
        </div>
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
