import { formatNumber } from './format.js';

import { toUiMessage } from './api-errors.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import { useRef, useState } from 'react';
import type { HelperActivity as Activity, HelperActivityEvent } from '../core/helper-activity.js';
import type { HelperStatus } from '../core/helper.js';
import { api, labels } from './api.js';
import { helperActivityStages, helperRetrySentence } from './helper-activity.js';
import {
  groupHelperActivity,
  type HelperActivityRow,
  type HelperActivityStage,
  type HelperActivityState,
} from './helper-activity-groups.js';
import { requestFileError } from './request-file-errors.js';
import { TaskHistoryTimeline, type TaskHistoryStep } from './TaskHistory.js';
import { formatDurationMs } from './task-trace.js';
import { statusGlyph, type StatusTone } from './TurnStatus.js';
import { useRetryableEffect } from './useRetryableEffect.js';
import { useBottomFollow } from './useBottomFollow.js';
import { watchLive } from './live-stream.js';
import { helperPollDelay, helperRefreshSpacing } from './poll-delays.js';

export type HelperActivityView = {
  taskId?: string;
  data: Activity | null;
  error: string | null;
  reading?: boolean;
  retry?: () => void;
};

export function useHelperActivity(
  taskId: string | undefined,
  status: HelperStatus | undefined,
  visible: boolean
): HelperActivityView {
  const [view, setView] = useState<HelperActivityView>({ data: null, error: null });
  const retry = useRetryableEffect(() => {
    if (!taskId || !visible) return;
    let disposed = false;
    const read = async () => {
      setView((old) => ({
        taskId,
        data: old.taskId === taskId ? old.data : null,
        error: old.taskId === taskId ? old.error : null,
        reading: true,
      }));
      try {
        const data = await api<Activity>(`/helper/tasks/${encodeURIComponent(taskId)}/activity`);
        if (!disposed) setView({ taskId, data, error: null });
      } catch (cause) {
        if (!disposed)
          setView((old) => ({
            taskId,
            data: old.data?.taskId === taskId ? old.data : null,
            error: toUiMessage(cause, '활동 내역을 읽지 못했어요.'),
          }));
      } finally {
        if (!disposed) setView((old) => ({ ...old, reading: false }));
      }
    };
    const live = watchLive({
      match: (frame) => frame.event === 'helper' && frame.taskId === taskId,
      refresh: read,
      fallbackMs: () => (status === 'running' ? helperPollDelay.task : undefined),
      minIntervalMs: helperRefreshSpacing,
    });
    live.request();
    return () => {
      disposed = true;
      live.dispose();
    };
  }, [taskId, status, visible]);
  return { ...(view.taskId === taskId ? view : { data: null, error: null }), retry };
}

const stateLabels = {
  running: '진행 중',
  completed: '마침',
  issue: '확인 필요',
  stopped: '종료됨',
  recorded: '기록',
};

const eventError = (error: string | undefined): string =>
  requestFileError(error) ?? (error ? error : '실행이 허용되지 않았어요.');

function StageGlyph({ state }: { state: HelperActivityState }) {
  const Glyph =
    statusGlyph[
      state === 'running'
        ? 'running'
        : state === 'issue'
          ? 'issue'
          : state === 'stopped'
            ? 'cancelled'
            : 'done'
    ];
  return (
    <Glyph
      size={14}
      aria-hidden="true"
      className={state === 'running' ? 'activity-spinner' : undefined}
    />
  );
}

function recordOutcome(stage: HelperActivityStage, event: HelperActivityEvent) {
  if (event.kind === 'attempt.finished')
    return `${String(event.status ?? 'error') === 'waiting' ? '응답을 기다리고 있어요' : String(event.status ?? 'error') === 'completed' ? '응답을 받았어요' : String(event.status ?? 'error') === 'tool_calls' ? '도구 사용을 요청했어요' : String(event.status ?? 'error') === 'cancelled' ? '중단됐어요' : String(event.status ?? 'error') === 'refused' ? '응답이 거절됐어요' : String(event.status ?? 'error') === 'partial' ? '응답이 중간에 끊겼어요' : '오류로 끝났어요'}`;
  if (event.kind === 'attempt.started')
    return stage.state === 'running'
      ? `${String('waiting') === 'waiting' ? '응답을 기다리고 있어요' : String('waiting') === 'completed' ? '응답을 받았어요' : String('waiting') === 'tool_calls' ? '도구 사용을 요청했어요' : String('waiting') === 'cancelled' ? '중단됐어요' : String('waiting') === 'refused' ? '응답이 거절됐어요' : String('waiting') === 'partial' ? '응답이 중간에 끊겼어요' : '오류로 끝났어요'}`
      : undefined;
  if (event.retry) return helperRetrySentence(event.retry);
  return event.name && event.status ? labels[event.status] : undefined;
}

function stageRecords(stage: HelperActivityStage) {
  return stage.events.flatMap((event) => {
    const name = event.kind.startsWith('tool.') ? event.name : undefined;
    const outcome = recordOutcome(stage, event);
    const applied =
      event.applied === undefined
        ? undefined
        : event.applied
          ? '정리 결과 적용'
          : '정리 결과 미적용';
    return name || outcome || applied ? [{ seq: event.seq, name, outcome, applied }] : [];
  });
}

function StageRow({ stage }: { stage: HelperActivityStage }) {
  const toolCount = stage.events.filter((event) => event.kind === 'tool.finished').length;
  const records = stageRecords(stage);
  const head = (
    <>
      <StageGlyph state={stage.state} />
      <span>{stage.label}</span>
      {stage.target && <small>{stage.target}</small>}
      <span className="sr-only">{stateLabels[stage.state]}</span>
      {toolCount > 1 && <small>{`${formatNumber(Number(toolCount))}회`}</small>}
    </>
  );
  return (
    <li data-state={stage.state}>
      {records.length ? (
        <details className="helper-activity-stage">
          <summary className="helper-activity-stage-head">{head}</summary>
          <ul className="helper-activity-records">
            {records.map((record) => (
              <li key={record.seq} className="ui-meta-row">
                {record.name && <code>{record.name}</code>}
                {record.outcome && <span>{record.outcome}</span>}
                {record.applied && <span>{record.applied}</span>}
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <div className="helper-activity-stage helper-activity-stage-head helper-activity-stage-plain">
          {head}
        </div>
      )}
      {stage.events.map((event) =>
        event.error || event.denied ? (
          <NoticeBanner tone="error" key={event.seq}>
            {event.name ? `${event.name}: ` : ''}
            {eventError(event.error)}
          </NoticeBanner>
        ) : event.text ? (
          <p key={event.seq}>
            {event.text}
            {event.textTruncated ? '… (이후 메시지 생략)' : ''}
          </p>
        ) : null
      )}
    </li>
  );
}

export function HelperLiveActivity(props: {
  taskId: string;
  status: HelperStatus;
  visible: boolean;
  source: HelperActivityView;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const { onScroll } = useBottomFollow(scroller, content, props.visible, true);
  return (
    <div className="helper-current-activity-details" ref={scroller} onScroll={onScroll}>
      <div ref={content}>
        <HelperActivityDetails inline {...props} />
      </div>
    </div>
  );
}

export function HelperActivityDetails({
  taskId,
  status,
  visible,
  source,
  inline = false,
}: {
  taskId: string;
  status: HelperStatus;
  visible: boolean;
  source?: HelperActivityView;
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const active = inline ? visible : visible && open;
  const own = useHelperActivity(taskId, status, active && !source);
  const { data, error, reading, retry } = source ?? own;
  const body = (
    <>
      {(!data || error) && (
        <LoadingState
          presentation="inline"
          loading={reading || (!data && !error)}
          error={error}
          errorLabel={'활동 내역을 새로 읽지 못했어요.'}
          label={'활동 내역을 불러오는 중이에요…'}
          onRetry={retry}
        />
      )}
      {data && !data.events.length && <p className="muted">{'아직 기록된 활동이 없어요.'}</p>}
      {data?.hasEarlier && <p className="muted">{'앞선 단계는 여기에 나오지 않아요.'}</p>}
      {data && (
        <ol className="helper-activity-stages">
          {groupHelperActivity(helperActivityStages({ ...data, status })).map((row) =>
            row.kind === 'stage' ? (
              <StageRow key={row.stage.id} stage={row.stage} />
            ) : (
              <li key={`reads:${row.id}`} data-state={row.state}>
                <details className="helper-activity-stage helper-activity-reads">
                  <summary className="helper-activity-stage-head">
                    <StageGlyph state={row.state} />
                    <span>{'자료 확인'}</span>
                    <span className="helper-activity-read-summary">
                      {row.summary.scenes > 0 && (
                        <small>{`장면 ${formatNumber(Number(row.summary.scenes))}개`}</small>
                      )}
                      {row.summary.resources > 0 && (
                        <small>{`자료 ${formatNumber(Number(row.summary.resources))}개`}</small>
                      )}
                      {row.summary.lookups > 0 && (
                        <small>{`조회 ${formatNumber(Number(row.summary.lookups))}회`}</small>
                      )}
                    </span>
                    <span className="sr-only">{stateLabels[row.state]}</span>
                  </summary>
                  <ol className="helper-activity-read-calls">
                    {row.stages.map((stage) => (
                      <li key={stage.id} data-state={stage.state}>
                        <StageGlyph state={stage.state} />
                        <span>{stage.label}</span>
                        {stage.target && <small>{stage.target}</small>}
                        <code>{stage.events.at(-1)?.name}</code>
                        <span className="sr-only">{stateLabels[stage.state]}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              </li>
            )
          )}
        </ol>
      )}
    </>
  );
  if (inline)
    return (
      <div
        className="helper-activity-details helper-activity-inline"
        data-testid="helper-activity-details"
      >
        {body}
      </div>
    );
  return (
    <details
      className="helper-activity-details"
      data-testid="helper-activity-details"
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>{'활동 내역'}</summary>
      {open && body}
    </details>
  );
}

const stateTones: Record<HelperActivityState, StatusTone> = {
  running: 'running',
  completed: 'done',
  issue: 'issue',
  stopped: 'cancelled',
  recorded: 'done',
};

const routineOutcomes = new Set(['completed', 'tool_calls']);

function stageNotes(stage: HelperActivityStage) {
  return stage.events.flatMap((event) => {
    const outcome =
      event.kind.startsWith('tool.') ||
      (event.kind === 'attempt.finished' && routineOutcomes.has(event.status ?? ''))
        ? undefined
        : recordOutcome(stage, event);
    const applied =
      event.applied === undefined
        ? undefined
        : event.applied
          ? '정리 결과 적용'
          : '정리 결과 미적용';
    return [outcome, applied].filter((note): note is string => !!note);
  });
}

function stageMeasures(stage: HelperActivityStage) {
  return [
    stage.resultChars === undefined
      ? undefined
      : `결과 ${formatNumber(Number(stage.resultChars))}자`,
    stage.elapsedMs === undefined ? undefined : formatDurationMs(stage.elapsedMs),
  ];
}

function stageStep(stage: HelperActivityStage): TaskHistoryStep {
  const toolCount = stage.events.filter((event) => event.kind === 'tool.finished').length;
  return {
    key: stage.id,
    tone: stateTones[stage.state],
    stateLabel: stateLabels[stage.state],
    label: stage.label,
    meta: [
      stage.tool && stage.tool !== stage.label ? <code key="tool">{stage.tool}</code> : undefined,
      stage.target,
      toolCount > 1 ? `${formatNumber(Number(toolCount))}회` : undefined,
      ...stageMeasures(stage),
      ...stageNotes(stage),
    ],
    children: stage.events.map((event) =>
      event.error || event.denied ? (
        <NoticeBanner tone="error" key={event.seq}>
          {eventError(event.error)}
        </NoticeBanner>
      ) : event.text ? (
        <p key={event.seq} className="task-history-step-text">
          {event.text}
          {event.textTruncated ? '… (이후 메시지 생략)' : ''}
        </p>
      ) : null
    ),
  };
}

function readsStep(row: Extract<HelperActivityRow, { kind: 'reads' }>): TaskHistoryStep {
  const targets = [...new Set(row.stages.flatMap((stage) => (stage.target ? [stage.target] : [])))];
  const tools = [...new Set(row.stages.flatMap((stage) => (stage.tool ? [stage.tool] : [])))];
  const elapsed = row.stages.reduce((total, stage) => total + (stage.elapsedMs ?? 0), 0);
  return {
    key: `reads:${row.id}`,
    tone: stateTones[row.state],
    stateLabel: stateLabels[row.state],
    label: '자료 확인',
    meta: [
      row.summary.scenes > 0 ? `장면 ${formatNumber(Number(row.summary.scenes))}개` : undefined,
      row.summary.resources > 0
        ? `자료 ${formatNumber(Number(row.summary.resources))}개`
        : undefined,
      row.summary.lookups > 0 ? `조회 ${formatNumber(Number(row.summary.lookups))}회` : undefined,
      elapsed > 0 ? formatDurationMs(elapsed) : undefined,
    ],
    children: (targets.length > 0 || tools.length > 0) && (
      <p className="ui-meta-row task-history-step-text">
        {tools.map((tool) => (
          <code key={`tool:${tool}`}>{tool}</code>
        ))}
        {targets.map((target) => (
          <span key={target}>{target}</span>
        ))}
      </p>
    ),
  };
}

export function HelperActivityTimeline({
  status,
  source,
}: {
  status: HelperStatus;
  source: HelperActivityView;
}) {
  const { data, error, reading, retry } = source;
  const steps = data
    ? groupHelperActivity(helperActivityStages({ ...data, status })).map((row) =>
        row.kind === 'stage' ? stageStep(row.stage) : readsStep(row)
      )
    : [];
  return (
    <>
      {(!data || error) && (
        <LoadingState
          presentation="inline"
          loading={reading || (!data && !error)}
          error={error}
          errorLabel={'활동 내역을 새로 읽지 못했어요.'}
          label={'활동 내역을 불러오는 중이에요…'}
          onRetry={retry}
        />
      )}
      {data && !data.events.length && <p>{'아직 기록된 활동이 없어요.'}</p>}
      {data?.hasEarlier && <p>{'앞선 단계는 여기에 나오지 않아요.'}</p>}
      {steps.length > 0 && <TaskHistoryTimeline steps={steps} />}
    </>
  );
}
