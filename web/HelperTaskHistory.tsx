import { useState } from 'react';
import type { HelperTaskResultTarget } from '../core/helper.js';
import { labels } from './api.js';
import {
  HelperActivityTimeline,
  useHelperActivity,
  type HelperActivityView,
} from './HelperActivity.js';
import { helperTaskError } from './helper-task-error.js';
import {
  HelperTaskResultItems,
  HelperTaskUsageRecord,
  helperTaskHasResults,
  useHelperTaskResults,
} from './HelperTaskResults.js';
import { formatNumber } from './format.js';

import { LoadingState } from './LoadingState.js';
import {
  matchesTaskHistoryFilter,
  sumTaskHistoryValues,
  TaskHistoryDuration,
  TaskHistoryFilters,
  TaskHistoryRow,
  TaskHistorySection,
  TaskHistorySummary,
  TaskHistoryTime,
  taskHistoryTotalLabel,
  taskStatusTone,
  type TaskHistoryFilter,
} from './TaskHistory.js';
import { usageCompact } from './usage-display.js';
import type { HelperTaskView } from './useHelperConversation.js';
import type { TraceCostTotal } from '../core/task-trace.js';
import { formatUsdSubtotal, formatUsdSummary } from './pricing-display.js';
import { traceCostSummary } from './task-trace.js';
import { TraceCallTable, TraceDisclosure, TraceFooter } from './TaskTrace.js';

type ResultActions = {
  onOpenTarget?: (target: HelperTaskResultTarget) => void | Promise<void>;
};

const running = (task: HelperTaskView) => task.status === 'queued' || task.status === 'running';

function helperTaskTotals(tasks: HelperTaskView[], partial: boolean) {
  const count = formatNumber(tasks.length);
  return [
    {
      label: '작업',
      value: partial ? `${count}+` : count,
    },
    {
      label: '토큰',
      value: `입력 ${taskHistoryTotalLabel(
        sumTaskHistoryValues(
          tasks.map((task) => task.usage.inputTokens),
          partial
        ),
        formatNumber
      )} / 출력 ${taskHistoryTotalLabel(
        sumTaskHistoryValues(
          tasks.map((task) => task.usage.outputTokens),
          partial
        ),
        formatNumber
      )}`,
    },
    {
      label: '비용',
      value: taskHistoryTotalLabel(
        sumTaskHistoryValues(
          tasks.flatMap((task) => {
            const cost = taskCost(task);
            if (!cost) return [];
            return [cost.usd ?? (cost.subtotalUsd > 0 ? cost.subtotalUsd : null)];
          }),
          partial ||
            tasks.some((task) => {
              const cost = taskCost(task);
              return !!cost && cost.usd === null && cost.subtotalUsd > 0;
            })
        ),
        formatUsdSummary,
        formatUsdSubtotal
      ),
    },
  ];
}

function taskCost(task: HelperTaskView): TraceCostTotal | null {
  if (task.estimatedCost) return task.estimatedCost.attemptCount ? task.estimatedCost : null;
  if (!task.usage.modelCalls) return null;
  return {
    usd: task.usage.costUsd,
    subtotalUsd: task.usage.costUsd ?? 0,
    unknownCount: task.usage.costUsd === null ? task.usage.modelCalls : 0,
    attemptCount: task.usage.modelCalls,
  };
}

function HelperTaskHistoryDetail({
  task,
  visible,
  activity,
  ...actions
}: ResultActions & {
  task: HelperTaskView;
  visible: boolean;
  activity?: HelperActivityView;
}) {
  const results = useHelperTaskResults(task.id, task.status, visible);
  const own = useHelperActivity(task.id, task.status, visible && !activity);
  const steps = activity ?? own;
  const [copyFailed, setCopyFailed] = useState(false);
  const data = results.data;
  const raw = () => JSON.stringify({ task, results: data, activity: steps.data }, null, 2);
  const calls = data?.usage.attempts ?? [];
  return (
    <div className="task-history-sections">
      <TaskHistorySection title={'결과와 변경'}>
        {data && <HelperTaskResultItems data={data} onOpenTarget={actions.onOpenTarget} />}
        {data && !running(task) && !helperTaskHasResults(data) && <p>{'저장한 변경이 없어요.'}</p>}
        {data && data.unrecordedOperations > 0 && (
          <p className="helper-result-note">
            {`상세 결과가 없는 작업 ${formatNumber(Number(data.unrecordedOperations))}건`}
          </p>
        )}
        <LoadingState
          presentation="inline"
          loading={results.reading}
          error={
            results.failed
              ? data
                ? '결과를 새로 확인하지 못했어요.'
                : '결과를 불러오지 못했어요.'
              : null
          }
          errorLabel={'저장된 결과'}
          label={'결과를 불러오는 중이에요…'}
          onRetry={results.retry}
        />
      </TaskHistorySection>
      <TaskHistorySection title={'호출과 비용'}>
        {data ? (
          <HelperTaskUsageRecord usage={data.usage} />
        ) : (
          <p>
            {task.usage.outputTokens == null
              ? `실행 요청 ${formatNumber(task.usage.modelCalls)}회, 출력 미확인`
              : `실행 요청 ${formatNumber(task.usage.modelCalls)}회, 출력 ${usageCompact(task.usage.outputTokens)} 토큰`}
          </p>
        )}
      </TaskHistorySection>
      <TaskHistorySection title={'실행 흐름'}>
        <HelperActivityTimeline status={task.status} source={steps} />
        {calls.length > 0 && (
          <TraceDisclosure
            title={`호출별 내역 (${formatNumber(Number(calls.length))}회)`}
            testId="helper-call-list"
          >
            <TraceCallTable calls={calls} revision={task.updatedAt} label={'호출별 내역'} />
          </TraceDisclosure>
        )}
      </TaskHistorySection>
      {copyFailed && <p className="error">{'복사하지 못했어요.'}</p>}
      <TraceFooter id={task.id} raw={raw} onCopyFailed={() => setCopyFailed(true)} />
    </div>
  );
}

export function HelperTaskHistory({
  tasks,
  focusedTaskId,
  visible,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  onShowAll,
  inConversation,
  onShowInConversation,
  liveActivity,
  ...actions
}: ResultActions & {
  tasks: HelperTaskView[];
  focusedTaskId?: string;
  visible: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onShowAll: () => void;
  inConversation: (taskId: string) => boolean;
  onShowInConversation: (taskId: string) => void;
  liveActivity?: { taskId: string; view: HelperActivityView };
}) {
  const [filter, setFilter] = useState<TaskHistoryFilter>('all');
  const tone = (task: HelperTaskView) => taskStatusTone(task.status);
  const scoped = focusedTaskId ? tasks.filter((task) => task.id === focusedTaskId) : tasks;
  const shown = focusedTaskId
    ? scoped
    : scoped.filter((task) => matchesTaskHistoryFilter(tone(task), filter));
  const counts = {
    all: tasks.length,
    running: tasks.filter((task) => matchesTaskHistoryFilter(tone(task), 'running')).length,
    issue: tasks.filter((task) => matchesTaskHistoryFilter(tone(task), 'issue')).length,
  };
  return (
    <>
      {focusedTaskId ? (
        <div className="task-history-toolbar">
          <button type="button" className="secondary" onClick={onShowAll}>
            {'전체 작업 보기'}
          </button>
        </div>
      ) : (
        tasks.length > 0 && (
          <div className="task-history-toolbar">
            <TaskHistoryFilters value={filter} counts={counts} onChange={setFilter} />
            <TaskHistorySummary items={helperTaskTotals(tasks, hasOlder)} />
          </div>
        )
      )}
      {!scoped.length && (
        <p className="muted" role="status">
          {'확인할 작업이 없어요.'}
        </p>
      )}
      {scoped.length > 0 && !shown.length && (
        <div className="task-history-empty" role="status">
          <p className="muted">{'조건에 맞는 작업이 없어요.'}</p>
          <button type="button" className="secondary" onClick={() => setFilter('all')}>
            {'전체 보기'}
          </button>
        </div>
      )}
      {shown.length > 0 && (
        <div className="task-history-list">
          {shown.map((task) => {
            const calls = task.usage.modelCalls;
            const tokens =
              calls > 0 && task.usage.inputTokens != null && task.usage.outputTokens != null
                ? `${formatNumber(Number(task.usage.inputTokens + task.usage.outputTokens))} 토큰`
                : null;
            const estimate = taskCost(task);
            const cost = estimate ? traceCostSummary(estimate) : null;
            return (
              <TaskHistoryRow
                key={task.id}
                tone={tone(task)}
                statusLabel={labels[task.status] ?? task.status}
                request={task.request}
                focused={task.id === focusedTaskId}
                dataProps={{ 'data-testid': 'helper-task-record', 'data-task-id': task.id }}
                meta={[
                  { key: 'model', value: task.modelTitle || null },
                  {
                    key: 'duration',
                    value: (
                      <TaskHistoryDuration
                        startedAt={task.startedAt ?? task.createdAt}
                        finishedAt={running(task) ? null : task.updatedAt}
                      />
                    ),
                  },
                  {
                    key: 'calls',
                    value: calls > 0 ? `실행 요청 ${formatNumber(calls)}회` : null,
                  },
                  { key: 'tokens', value: tokens },
                  { key: 'cost', value: cost },
                  { key: 'time', value: <TaskHistoryTime at={task.createdAt} /> },
                ]}
                notice={
                  <>
                    {task.error && <p className="error">{helperTaskError(task.error)}</p>}
                    {task.completedEffects && (
                      <p>
                        {`저장한 변경 ${formatNumber(task.completedEffects.count)}건, ${'완료된 도우미 작업'}`}
                      </p>
                    )}
                  </>
                }
                actions={
                  inConversation(task.id) && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => onShowInConversation(task.id)}
                    >
                      {'대화에서 보기'}
                    </button>
                  )
                }
              >
                <HelperTaskHistoryDetail
                  task={task}
                  visible={visible}
                  activity={liveActivity?.taskId === task.id ? liveActivity.view : undefined}
                  {...actions}
                />
              </TaskHistoryRow>
            );
          })}
        </div>
      )}
      {!focusedTaskId && hasOlder && (
        <button type="button" className="secondary" disabled={loadingOlder} onClick={onLoadOlder}>
          {'이전 작업 더 보기'}
        </button>
      )}
    </>
  );
}
