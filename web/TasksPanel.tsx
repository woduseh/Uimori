import { readerEndpoints } from '#contracts';
import { GitFork } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Job, ReaderRun } from '../core/types.js';
import { ActivityDetails } from './ActivityStatus.js';
import { api, callEndpoint, labels } from './api.js';
import { toUiMessage } from './api-errors.js';
import { formatNumber } from './format.js';
import { LoadingState } from './LoadingState.js';
import { formatUsdSubtotal, formatUsdSummary } from './pricing-display.js';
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
import { HelperIcon, LibraryIcon } from './ui-icons.js';
import { useRetryableEffect } from './useRetryableEffect.js';
import type { StoryState } from './useStory.js';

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
  const [jobs, setJobs] = useState<
    Pick<Job, 'id' | 'sourceRevision' | 'kind' | 'status' | 'error' | 'attempt'>[] | null
  >(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');
  const [runList, setRunList] = useState<{
    chatId: string;
    runs: ReaderRun[] | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Full summaries are fetched only while this panel is mounted and on chat/event changes.
  const retryRuns = useRetryableEffect(() => {
    if (!detail) return;
    let alive = true;
    const chatId = detail.chat.id;
    setRunList((old) => ({
      chatId,
      runs: old?.chatId === chatId ? old.runs : null,
      loading: true,
      error: null,
    }));
    void api<ReaderRun[]>(`/chats/${chatId}/reader-runs`)
      .then((runs) => {
        if (alive) setRunList({ chatId, runs, loading: false, error: null });
      })
      .catch((error) => {
        if (alive)
          setRunList((old) => ({
            chatId,
            runs: old?.chatId === chatId ? old.runs : null,
            loading: false,
            error: toUiMessage(error),
          }));
      });
    return () => {
      alive = false;
    };
  }, [detail?.chat.id, detail?.reader.cursor]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Job reads follow the chat and event cursor, not unrelated reader snapshot changes.
  useEffect(() => {
    let alive = true;
    setJobs(null);
    setJobsError(null);
    if (detail)
      void callEndpoint(readerEndpoints.listChatJobs, { chatId: detail.chat.id })
        .then((value) => {
          if (alive) setJobs(value);
        })
        .catch((error) => {
          if (alive) setJobsError(toUiMessage(error));
        });
    return () => {
      alive = false;
    };
  }, [detail?.chat.id, detail?.reader.cursor]);
  if (!detail) return <p className="muted">{'열린 채팅이 없어요.'}</p>;
  const listed = runList?.chatId === detail.chat.id ? runList : null;
  const allRuns = listed?.runs ?? null;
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
        <div className="task-history-empty" role="status">
          <p className="muted">{'조건에 맞는 작업이 없어요.'}</p>
          <button type="button" className="secondary" onClick={() => setFilter('all')}>
            {'전체 보기'}
          </button>
        </div>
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
                        <GitFork size={18} aria-hidden="true" />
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
