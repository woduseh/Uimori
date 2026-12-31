import { memo, useMemo, useState, type ReactNode } from 'react';
import type { AcpPlanEntry, AcpToolCallState } from '../../../core/acp.js';
import { DoneIcon, DropdownIcon, IssueIcon, RunningIcon, ThoughtIcon } from '../../ui/ui-icons.js';
import { Prose } from '../reader/Prose.js';
import { DEFAULT_READABILITY } from '../reader/reading-preferences.js';
import {
  extractThoughtPreview,
  groupToolCalls,
  summarizePlanActivity,
  summarizeToolActivity,
  type ToolActivitySummary,
} from './acp-activity.js';

function ControlledDisclosure({
  open,
  onToggleOpen,
  className,
  summary,
  children,
}: {
  open: boolean;
  onToggleOpen: (next: boolean) => void;
  className?: string;
  summary: ReactNode;
  children: ReactNode;
}) {
  return (
    <details
      className={className ? `acp-disclosure ${className}` : 'acp-disclosure'}
      open={open}
      onToggle={(event) => {
        const domOpen = event.currentTarget.open;
        if (domOpen !== open) onToggleOpen(domOpen);
      }}
    >
      <summary
        className="acp-disclosure-summary"
        onClick={(event) => {
          event.preventDefault();
          onToggleOpen(!open);
        }}
      >
        {summary}
        <DropdownIcon size={14} className="acp-disclosure-chevron" aria-hidden="true" />
      </summary>
      <div className="acp-disclosure-body">{children}</div>
    </details>
  );
}

function ToolToneIcon({
  tone,
  animate = true,
}: {
  tone: ToolActivitySummary['tone'];
  animate?: boolean;
}) {
  if (tone === 'running') {
    return (
      <RunningIcon size={14} className={animate ? 'acp-spin' : undefined} aria-hidden="true" />
    );
  }
  if (tone === 'completed') {
    return <DoneIcon size={14} aria-hidden="true" />;
  }
  if (tone === 'failed') {
    return <IssueIcon size={14} aria-hidden="true" />;
  }
  return <RunningIcon size={14} aria-hidden="true" />;
}

function ToolRowStatusIcon({
  status,
  isStreaming,
}: {
  status: AcpToolCallState['status'];
  isStreaming: boolean;
}) {
  if (status === 'pending' || status === 'in_progress') {
    return (
      <RunningIcon size={14} className={isStreaming ? 'acp-spin' : undefined} aria-hidden="true" />
    );
  }
  if (status === 'completed') {
    return <DoneIcon size={14} aria-hidden="true" />;
  }
  return <IssueIcon size={14} aria-hidden="true" />;
}

function toolRowStateText(status: AcpToolCallState['status'], isStreaming: boolean): string | null {
  if (status === 'in_progress') return isStreaming ? '실행 중' : '중단됨';
  if (status === 'pending') return isStreaming ? '대기 중' : '중단됨';
  if (status === 'failed') return '실패';
  return null;
}

const AcpThoughtDisclosure = memo(function AcpThoughtDisclosure({
  thought,
  isThinkingLive,
}: {
  thought: string;
  isThinkingLive: boolean;
}) {
  const [open, setOpen] = useState(false);
  const preview = useMemo(
    () => extractThoughtPreview(thought, isThinkingLive),
    [thought, isThinkingLive]
  );

  return (
    <ControlledDisclosure
      open={open}
      onToggleOpen={setOpen}
      className={`acp-thought-disclosure${isThinkingLive ? ' is-live' : ''}`}
      summary={
        <span className="acp-disclosure-lead">
          <span className="acp-disclosure-icon">
            {isThinkingLive ? (
              <RunningIcon size={14} className="acp-spin" aria-hidden="true" />
            ) : (
              <ThoughtIcon size={14} aria-hidden="true" />
            )}
          </span>
          <span className="acp-disclosure-title">
            {isThinkingLive ? '생각하는 중' : '생각 과정'}
          </span>
          {preview && !open && <span className="acp-disclosure-preview">{preview}</span>}
        </span>
      }
    >
      {open && (
        <div className="acp-thought-prose">
          <Prose text={thought} reading={DEFAULT_READABILITY} />
        </div>
      )}
    </ControlledDisclosure>
  );
});

const AcpToolDisclosure = memo(function AcpToolDisclosure({
  calls,
  isStreaming,
}: {
  calls: readonly AcpToolCallState[];
  isStreaming: boolean;
}) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => summarizeToolActivity(calls, isStreaming), [calls, isStreaming]);
  const grouped = useMemo(() => (open ? groupToolCalls(calls) : []), [open, calls]);

  const summaryContent = (
    <span className="acp-disclosure-lead">
      <span className={`acp-disclosure-icon is-${summary.tone}`}>
        <ToolToneIcon tone={summary.tone} animate={isStreaming} />
      </span>
      <span className="acp-disclosure-title">{summary.headline}</span>
      {summary.countLabel && <span className="acp-disclosure-meta">{summary.countLabel}</span>}
      {summary.failedCount > 0 && (
        <span className="acp-disclosure-meta is-error">{`실패 ${summary.failedCount}`}</span>
      )}
    </span>
  );

  if (!summary.expandable) {
    return (
      <div
        className={`acp-activity-static is-${summary.tone}`}
        aria-label={`실행한 도구: ${summary.headline}`}
      >
        {summaryContent}
      </div>
    );
  }

  return (
    <ControlledDisclosure
      open={open}
      onToggleOpen={setOpen}
      className={`acp-tool-disclosure is-${summary.tone}`}
      summary={summaryContent}
    >
      <ul className="acp-tool-timeline" aria-label={'실행한 도구 목록'}>
        {grouped.map((entry) => {
          const stateText = toolRowStateText(entry.call.status, isStreaming);
          const toneClass =
            (entry.call.status === 'in_progress' || entry.call.status === 'pending') && !isStreaming
              ? 'is-stopped'
              : `is-${entry.call.status}`;
          return (
            <li key={entry.key} className={`acp-tool-row ${toneClass}`}>
              <div className="acp-tool-row-main">
                <span className="acp-tool-row-icon">
                  <ToolRowStatusIcon status={entry.call.status} isStreaming={isStreaming} />
                </span>
                <span className="acp-tool-row-title">
                  <span>{entry.base}</span>
                  {entry.detail && (
                    <span className="acp-tool-row-detail">{` (${entry.detail})`}</span>
                  )}
                </span>
                {entry.count > 1 && <span className="acp-tool-row-count">{`×${entry.count}`}</span>}
                {stateText && <span className="acp-tool-row-state">{stateText}</span>}
              </div>
              {entry.call.summary && <p className="acp-tool-row-summary">{entry.call.summary}</p>}
              {entry.call.error && (
                <p className="acp-tool-row-error" role="alert">
                  {entry.call.error}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </ControlledDisclosure>
  );
});

function PlanRowStatusIcon({
  status,
  isStreaming,
}: {
  status: AcpPlanEntry['status'];
  isStreaming: boolean;
}) {
  if (status === 'completed') return <DoneIcon size={14} aria-hidden="true" />;
  if (status === 'in_progress') {
    return (
      <RunningIcon size={14} className={isStreaming ? 'acp-spin' : undefined} aria-hidden="true" />
    );
  }
  if (status === 'cancelled') return <IssueIcon size={14} aria-hidden="true" />;
  return <span className="acp-plan-dot" aria-hidden="true" />;
}

function planRowStateText(status: AcpPlanEntry['status'], isStreaming: boolean): string | null {
  if (status === 'in_progress') return isStreaming ? '진행 중' : '중단됨';
  if (status === 'cancelled') return '건너뜀';
  return null;
}

const AcpPlanDisclosure = memo(function AcpPlanDisclosure({
  entries,
  isStreaming,
}: {
  entries: readonly AcpPlanEntry[];
  isStreaming: boolean;
}) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(
    () => summarizePlanActivity(entries, isStreaming),
    [entries, isStreaming]
  );

  return (
    <ControlledDisclosure
      open={open}
      onToggleOpen={setOpen}
      className={`acp-plan-disclosure is-${summary.tone}`}
      summary={
        <span className="acp-disclosure-lead">
          <span className={`acp-disclosure-icon is-${summary.tone}`}>
            <ToolToneIcon tone={summary.tone} animate={isStreaming} />
          </span>
          <span className="acp-disclosure-title">{summary.headline}</span>
          <span className="acp-disclosure-meta">{summary.progressLabel}</span>
        </span>
      }
    >
      <ol className="acp-tool-timeline acp-plan-list" aria-label={'진행 단계 목록'}>
        {entries.map((entry, index) => {
          const stateText = planRowStateText(entry.status, isStreaming);
          const toneClass =
            entry.status === 'in_progress' && !isStreaming ? 'is-stopped' : `is-${entry.status}`;
          return (
            <li
              key={`${index}-${entry.content}`}
              className={`acp-tool-row acp-plan-row ${toneClass}`}
            >
              <div className="acp-tool-row-main">
                <span className="acp-tool-row-icon">
                  <PlanRowStatusIcon status={entry.status} isStreaming={isStreaming} />
                </span>
                <span className="acp-tool-row-title acp-plan-row-title">{entry.content}</span>
                {stateText && <span className="acp-tool-row-state">{stateText}</span>}
              </div>
            </li>
          );
        })}
      </ol>
    </ControlledDisclosure>
  );
});

export const AcpActivityBlock = memo(function AcpActivityBlock({
  thought,
  plan,
  calls,
  isStreaming,
  hasAnswer,
}: {
  thought?: string;
  plan?: readonly AcpPlanEntry[];
  calls: readonly AcpToolCallState[];
  isStreaming: boolean;
  hasAnswer: boolean;
}) {
  const trimmedThought = thought?.trim() ?? '';
  const hasThought = trimmedThought.length > 0;
  const hasPlan = Boolean(plan && plan.length > 0);
  const hasTools = calls.length > 0;
  if (!hasThought && !hasPlan && !hasTools) return null;

  const hasActiveTool =
    isStreaming && calls.some((item) => item.status === 'in_progress' || item.status === 'pending');
  const isThinkingLive = isStreaming && hasThought && !hasAnswer && !hasActiveTool;

  return (
    <div className="acp-activity">
      {hasThought && (
        <AcpThoughtDisclosure thought={trimmedThought} isThinkingLive={isThinkingLive} />
      )}
      {hasPlan && plan && <AcpPlanDisclosure entries={plan} isStreaming={isStreaming} />}
      {hasTools && <AcpToolDisclosure calls={calls} isStreaming={isStreaming} />}
    </div>
  );
});
