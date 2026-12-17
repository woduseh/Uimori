import { readerEndpoints } from '#contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { canAcceptPartialRunAtHead } from '../../../core/partial-run-recovery.js';
import type { Job, ReaderRun } from '../../../core/types.js';
import { ActivityDetails } from '../workspace/ActivityStatus.js';
import { callEndpoint, labels } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import { RunCancelButton, RunNotices, RunTaskDetails } from './RunTaskDetails.js';
import {
  matchesTaskHistoryFilter,
  sumTaskHistoryValues,
  TaskHistoryDuration,
  TaskHistoryFilters,
  TaskHistoryRow,
  TaskHistorySummary,
  TaskHistoryTime,
  taskHistoryTotalLabel,
  taskStatusTone,
  type TaskHistoryFilter,
  type TaskHistoryTotal,
} from './TaskHistory.js';
import { ChatUsage } from './TaskTrace.js';
import { traceCostSummary } from './task-trace.js';
import { BranchIcon, HelperIcon, LibraryIcon } from '../../ui/ui-icons.js';
import type { StoryState } from './useStory.js';
import { EmptyState } from '../../ui/EmptyState.js';

export function TasksPanel({
  state,
  inspectedRun,
  onInspect,
  onClose,
  onAskHelper,
}: {
  state: StoryState;
  inspectedRun: string | null;
  onInspect: (runId: string) => void;
  onClose: () => void;
  onAskHelper?: (kind: 'run', id: string) => void;
}) {
  const [pending, setPending] = useState<string[]>([]);
  const detail = state.detail;
  const chatId = detail?.chat.id ?? '';
  const cursor = detail?.reader.cursor;
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');

  const runsQuery = useQuery<ReaderRun[]>({
    queryKey: queryKeys.readerRuns(chatId, cursor),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.listReaderRuns, { chatId }, signal) as Promise<ReaderRun[]>,
    enabled: Boolean(chatId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === chatId ? keepPreviousData(previousData) : undefined,
  });
  const jobsQuery = useQuery<
    Pick<Job, 'id' | 'sourceRevision' | 'kind' | 'status' | 'error' | 'attempt'>[]
  >({
    queryKey: queryKeys.chatJobs(chatId, cursor),
    queryFn: ({ signal }) => callEndpoint(readerEndpoints.listChatJobs, { chatId }, signal),
    enabled: Boolean(chatId),
  });

  const retryRuns = () => {
    void runsQuery.refetch();
  };
  const jobs = jobsQuery.data ?? null;
  const jobsError = jobsQuery.error ? toUiMessage(jobsQuery.error) : null;

  if (!detail) return <p className="muted">{'열린 채팅이 없어요.'}</p>;
  const listed = {
    chatId,
    runs: runsQuery.data ?? null,
    loading: runsQuery.isFetching,
    error: runsQuery.error ? toUiMessage(runsQuery.error) : null,
  };
  const allRuns = listed.runs;
  const tone = (run: ReaderRun) => taskStatusTone(run.status);
  const scoped = inspectedRun
    ? (allRuns?.filter((run) => run.id === inspectedRun) ?? [])
    : [...(allRuns ?? [])].reverse();
  const runs = inspectedRun
    ? scoped
    : scoped.filter((run) => matchesTaskHistoryFilter(tone(run), filter));
  const counts = {
    all: allRuns?.length ?? 0,
    running: allRuns?.filter((run) => matchesTaskHistoryFilter(tone(run), 'running')).length ?? 0,
    issue: allRuns?.filter((run) => matchesTaskHistoryFilter(tone(run), 'issue')).length ?? 0,
  };
  const times = new Map(
    (detail.reader.activity ?? [])
      .filter((item) => item.kind === 'main')
      .map((item) => [item.id, item])
  );
  const refresh = () => state.refresh(detail.chat.id);
  async function perform(key: string, operation: () => Promise<unknown>) {
    if (pending.includes(key)) return;
    setPending((old) => [...old, key]);
    state.setError(null);
    try {
      await operation();
    } catch (error) {
      state.setError(toUiMessage(error));
    } finally {
      setPending((old) => old.filter((item) => item !== key));
    }
  }
  return (
    <section className="tasks-panel" aria-label={'실행 기록'}>
      <div className="panel-intro">
        <p className="muted">{detail.chat.title}</p>
        {inspectedRun && (
          <button type="button" className="secondary" onClick={() => onInspect('')}>
            {'전체 작업 보기'}
          </button>
        )}
      </div>
      {!state.connected && (
        <p className="connection-notice" role="status">
          {'연결을 다시 확인하고 있어요.'}
        </p>
      )}
      <ActivityDetails activities={detail.reader.activity ?? []} />
      {allRuns && !inspectedRun && allRuns.length > 0 && (
        <div className="task-history-toolbar">
          <TaskHistoryFilters value={filter} counts={counts} onChange={setFilter} />
          <TaskHistorySummary items={runTotals(allRuns)} />
        </div>
      )}
      <LoadingState
        presentation={allRuns ? 'inline' : 'placeholder'}
        loading={!listed || listed.loading}
        error={listed?.error}
        label={'작업 목록을 불러오는 중이에요…'}
        errorLabel={'작업 목록을 불러오지 못했어요.'}
        onRetry={retryRuns}
        retryLabel={'작업 목록 다시 불러오기'}
      />
      {allRuns && !listed?.loading && !listed?.error && !scoped.length && (
        <p className="muted">
          {inspectedRun ? '선택한 작업을 찾을 수 없어요.' : '아직 실행한 작업이 없어요.'}
        </p>
      )}
      {scoped.length > 0 && !runs.length && (
        <EmptyState
          align="start"
          role="status"
          title={'조건에 맞는 작업이 없어요.'}
          actions={
            <button type="button" className="secondary" onClick={() => setFilter('all')}>
              {'전체 보기'}
            </button>
          }
        />
      )}
      {runs.length > 0 && (
        <div className="task-history-list">
          {runs.map((run) => {
            const time = times.get(run.id);
            const scene = run.sceneTokens;
            const count =
              scene &&
              sumTaskHistoryValues(
                [scene.inputTokens, scene.outputTokens],
                scene.inputPartial || scene.outputPartial
              );
            const tokens =
              count && !count.empty
                ? taskHistoryTotalLabel(count, (value) => `${formatNumber(Number(value))} 토큰`)
                : null;
            const cost = run.sceneCost ? traceCostSummary(run.sceneCost) : null;
            const failed = !!run.error || ['failed', 'interrupted', 'partial'].includes(run.status);
            return (
              <TaskHistoryRow
                key={run.id}
                tone={tone(run)}
                statusLabel={labels[run.status] ?? run.status}
                request={run.request}
                focused={run.id === inspectedRun}
                dataProps={{ 'data-testid': 'run', 'data-run-id': run.id }}
                meta={[
                  { key: 'model', value: run.modelTitle },
                  {
                    key: 'duration',
                    value: (
                      <TaskHistoryDuration
                        startedAt={time?.startedAt || run.createdAt}
                        finishedAt={
                          time ? time.finishedAt : tone(run) === 'running' ? null : run.updatedAt
                        }
                      />
                    ),
                  },
                  { key: 'tokens', value: tokens },
                  { key: 'cost', value: cost },
                  { key: 'time', value: <TaskHistoryTime at={run.createdAt} /> },
                ]}
                notice={<RunNotices run={run} readyContext={false} />}
                actions={
                  <>
                    <RunCancelButton run={run} refresh={refresh} onError={state.setError} />
                    {onAskHelper && failed && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onAskHelper('run', run.id)}
                      >
                        <HelperIcon size={18} aria-hidden="true" />
                        {'실패 원인 확인'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          state.chooseSource(run.sourceRevision!);
                          onClose();
                        }}
                      >
                        <LibraryIcon size={18} aria-hidden="true" />
                        {'원고 읽기'}
                      </button>
                    )}
                    {run.sourceRevision && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending.includes(run.id)}
                        onClick={() => {
                          void perform(run.id, async () => {
                            await state.fork(run.sourceRevision!);
                          });
                        }}
                      >
                        <BranchIcon size={18} aria-hidden="true" />
                        {'새 채팅으로 분기'}
                      </button>
                    )}
                  </>
                }
              >
                <RunTaskDetails
                  run={run}
                  jobs={jobs ?? []}
                  revision={detail.reader.cursor}
                  refresh={refresh}
                  onError={state.setError}
                  isNativeWork={Boolean(detail.reader.isNativeWork)}
                  canAcceptPartial={
                    !!run.canAcceptPartial &&
                    canAcceptPartialRunAtHead(run, {
                      headRevision: detail.chat.headRevision,
                      headSourceHash: detail.reader.headSourceHash,
                      hasActiveRun: Boolean(state.active),
                    })
                  }
                  acceptPartialDisabled={pending.includes(run.id) || state.reuseBlocked}
                  onAcceptPartial={() => {
                    void perform(run.id, async () => {
                      const accepted = await state.acceptPartialRun(run.id);
                      if (accepted) onClose();
                    });
                  }}
                />
              </TaskHistoryRow>
            );
          })}
        </div>
      )}
      <LoadingState
        presentation="inline"
        loading={!jobs && !jobsError}
        error={jobsError}
        label={'보조 작업 목록을 불러오는 중이에요…'}
        errorLabel={'보조 작업 목록을 불러오지 못했어요.'}
      />
      {allRuns && (
        <ChatUsage key={detail.chat.id} chatId={detail.chat.id} revision={detail.reader.cursor} />
      )}
    </section>
  );
}

function runTotals(runs: ReaderRun[]) {
  const estimates = runs.flatMap((run) => (run.sceneCost ? [run.sceneCost] : []));
  const cost: TaskHistoryTotal = {
    amount: estimates.reduce((total, item) => total + (item.usd ?? item.subtotalUsd), 0),
    partial: estimates.some((item) => item.usd === null),
    empty: !estimates.length || estimates.every((item) => item.usd === null && !item.subtotalUsd),
  };
  const tokens = runs.flatMap((run) => (run.sceneTokens ? [run.sceneTokens] : []));
  const input = sumTaskHistoryValues(
    tokens.map((usage) => usage.inputTokens),
    tokens.some((usage) => usage.inputPartial)
  );
  const output = sumTaskHistoryValues(
    tokens.map((usage) => usage.outputTokens),
    tokens.some((usage) => usage.outputPartial)
  );
  return [
    { label: '작업', value: formatNumber(runs.length) },
    {
      label: '토큰',
      value:
        input.empty && output.empty
          ? '미확인'
          : `입력 ${taskHistoryTotalLabel(input, formatNumber)} / 출력 ${taskHistoryTotalLabel(output, formatNumber)}`,
    },
    {
      label: '비용',
      value: taskHistoryTotalLabel(cost, formatUsdSummary, formatUsdSubtotal),
    },
  ];
}
