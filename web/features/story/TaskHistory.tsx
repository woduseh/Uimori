import type { ChatJob } from '#contracts';
import type { ReaderActivity, ReaderRun } from '../../../core/types.js';
import { formatNumber, formatDate } from '../../lib/format.js';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { statusGlyph, type StatusTone } from './TurnStatus.js';
import { elapsedLabel } from '../workspace/activity-notices.js';
import { CopyIcon, DropdownIcon } from '../../ui/ui-icons.js';
import './task-history.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { Badge, type BadgeTone } from '../../ui/Badge.js';

export type TaskHistoryFilter = 'all' | 'running' | 'issue';

export function taskStatusTone(status: string): StatusTone {
  if (['sending', 'accepted', 'queued', 'running'].includes(status)) return 'running';
  if (status === 'completed') return 'done';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'uncertain') return 'uncertain';
  return 'issue';
}

export function matchesTaskHistoryFilter(tone: StatusTone, filter: TaskHistoryFilter) {
  if (filter === 'running') return tone === 'running';
  if (filter === 'issue') return tone === 'issue' || tone === 'uncertain';
  return true;
}

export function taskHistoryRows(
  runs: readonly ReaderRun[],
  jobs: readonly ChatJob[],
  illustrations: readonly ReaderActivity[],
  filter: TaskHistoryFilter,
  inspectedRun: string | null,
  illustrationCounts?: Record<TaskHistoryFilter, number>
) {
  // listChatJobs returns the latest translation per source. A standalone
  // scene has no writing run, so its translation gets its own row.
  const bySource = new Map(jobs.map((job) => [job.sourceRevision, job]));
  const counts =
    !inspectedRun && illustrationCounts
      ? { ...illustrationCounts }
      : { all: 0, running: 0, issue: 0 };
  function include(status: string, translation?: ChatJob) {
    const tone = taskStatusTone(status);
    const translationTone = translation && taskStatusTone(translation.status);
    const matches = (key: TaskHistoryFilter) =>
      matchesTaskHistoryFilter(tone, key) ||
      (!!translationTone && matchesTaskHistoryFilter(translationTone, key));
    counts.all++;
    if (matches('running')) counts.running++;
    if (matches('issue')) counts.issue++;
    return matches(filter);
  }
  const rows: { run: ReaderRun; translation?: ChatJob }[] = [];
  for (const run of runs.toReversed()) {
    if (inspectedRun && run.id !== inspectedRun) continue;
    const translation = run.sourceRevision ? bySource.get(run.sourceRevision) : undefined;
    if (translation) bySource.delete(translation.sourceRevision);
    if (include(run.status, translation) || inspectedRun) rows.push({ run, translation });
  }
  const translations = inspectedRun
    ? []
    : [...bySource.values()].reverse().filter((job) => include(job.status));
  const visibleIllustrations = inspectedRun
    ? []
    : illustrations.filter((item) =>
        illustrationCounts
          ? matchesTaskHistoryFilter(taskStatusTone(item.status), filter)
          : include(item.status)
      );
  return { counts, runs: rows, translations, illustrations: visibleIllustrations };
}

function useNow(intervalMs: number, ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, ticking]);
  return now;
}

const relativeUnits: [Intl.RelativeTimeFormatUnit, number][] = [
  ['second', 60],
  ['minute', 60],
  ['hour', 24],
  ['day', 7],
];

function formatRelativeTime(at: string, now: number) {
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) return '';
  const format = new Intl.RelativeTimeFormat('ko-KR', { numeric: 'auto' });
  let value = Math.round((timestamp - now) / 1000);
  for (const [unit, limit] of relativeUnits) {
    if (Math.abs(value) < limit) return format.format(value, unit);
    value = Math.round(value / limit);
  }
  return formatDate(timestamp, { dateStyle: 'medium' });
}

export function TaskHistoryTime({ at }: { at: string }) {
  const now = useNow(30_000, true);
  return (
    <time dateTime={at} title={formatDate(at, { dateStyle: 'medium', timeStyle: 'medium' })}>
      {formatRelativeTime(at, now)}
    </time>
  );
}

export function TaskHistoryDuration({
  startedAt,
  finishedAt,
}: {
  startedAt: string;
  finishedAt: string | null;
}) {
  const now = useNow(1000, !finishedAt);
  const label = elapsedLabel(startedAt, finishedAt ? Date.parse(finishedAt) : now);
  return label ? <span className="task-history-duration">{label}</span> : null;
}

const statusBadgeTone = {
  running: 'info',
  done: 'success',
  cancelled: 'outline',
  issue: 'error',
  uncertain: 'warning',
} as const satisfies Record<StatusTone, BadgeTone>;

export function TaskStatusBadge({ tone, label }: { tone: StatusTone; label: string }) {
  const Glyph = statusGlyph[tone];
  return (
    <Badge tone={statusBadgeTone[tone]}>
      <Glyph
        size={14}
        aria-hidden="true"
        className={tone === 'running' ? 'activity-spinner' : undefined}
      />
      {label}
    </Badge>
  );
}

export function TaskHistoryFilters({
  value,
  counts,
  onChange,
}: {
  value: TaskHistoryFilter;
  counts: Record<TaskHistoryFilter, number>;
  onChange: (value: TaskHistoryFilter) => void;
}) {
  const labels: Record<TaskHistoryFilter, string> = {
    all: '전체',
    running: '진행 중',
    issue: '확인 필요',
  };
  return (
    <SegmentedControl
      label={'작업 상태로 거르기'}
      className="task-history-filters"
      value={value}
      options={(['all', 'running', 'issue'] as const).map((filter) => ({
        value: filter,
        label: labels[filter],
        count: formatNumber(counts[filter]),
      }))}
      onChange={onChange}
    />
  );
}

export type TaskHistoryTotal = { amount: number; partial: boolean; empty: boolean };

export function sumTaskHistoryValues(
  values: (number | null | undefined)[],
  partial = false
): TaskHistoryTotal {
  const known = values.filter((value): value is number => value != null);
  return {
    amount: known.reduce((total, value) => total + value, 0),
    partial: partial || known.length < values.length,
    empty: !known.length,
  };
}

export function taskHistoryTotalLabel(
  value: TaskHistoryTotal,
  format: (amount: number) => string,
  formatSubtotal = format
) {
  if (value.empty) return '미확인';
  return value.partial ? `${formatSubtotal(value.amount)}+` : format(value.amount);
}

export function TaskHistorySummary({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="task-history-summary" aria-label={'작업 요약'}>
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function TaskHistoryRow({
  tone,
  statusLabel,
  request,
  meta = [],
  notice,
  actions,
  focused = false,
  focusTrigger,
  unacknowledged = false,
  unacknowledgedTone,
  dataProps,
  children,
}: {
  tone: StatusTone;
  statusLabel: string;
  request: string;
  meta?: { key: string; value: ReactNode }[];
  notice?: ReactNode;
  actions?: ReactNode;
  focused?: boolean;
  focusTrigger?: number;
  unacknowledged?: boolean;
  unacknowledgedTone?: StatusTone;
  dataProps?: Record<string, string>;
  children: ReactNode;
}) {
  const id = useId();
  const rowRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(focused);
  useEffect(() => {
    setExpanded(focused);
    if (!focused || !focusTrigger) return;
    const frame = requestAnimationFrame(() => {
      rowRef.current?.scrollIntoView({ block: 'nearest' });
      toggleRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, focusTrigger]);
  const shownMeta = meta.filter((item) => item.value);
  return (
    <article
      ref={rowRef}
      className={`task-history-row task-history-row-${tone}`}
      data-unacknowledged={unacknowledged ? 'true' : undefined}
      data-unacknowledged-tone={unacknowledged ? (unacknowledgedTone ?? tone) : undefined}
      data-focused={focused && focusTrigger ? 'true' : undefined}
      {...dataProps}
    >
      <div className="task-history-row-head">
        <TaskStatusBadge tone={tone} label={statusLabel} />
        {unacknowledged && <Badge tone="accent">{'미확인'}</Badge>}
        {shownMeta.length > 0 && (
          <span className="ui-meta-row task-history-meta">
            {shownMeta.map((item) => (
              <span key={item.key}>{item.value}</span>
            ))}
          </span>
        )}
      </div>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Pointer shortcut preserving text selection; keyboard users toggle via the adjacent aria-expanded button. */}
      <p
        className="task-request task-history-request"
        data-clamped={expanded ? undefined : ''}
        onClick={() => {
          if (window.getSelection()?.toString()) return;
          setExpanded((old) => !old);
        }}
      >
        {request}
      </p>
      {notice && <div className="task-history-notice">{notice}</div>}
      <div className="task-history-row-actions">
        {actions}
        <button
          ref={toggleRef}
          type="button"
          className="ghost task-history-toggle"
          aria-expanded={expanded}
          aria-controls={`${id}-detail`}
          onClick={() => setExpanded((old) => !old)}
        >
          <DropdownIcon size={16} aria-hidden="true" />
          {expanded ? '접기' : '자세히 보기'}
        </button>
      </div>
      <div id={`${id}-detail`} className="task-history-detail" hidden={!expanded}>
        {expanded && children}
      </div>
    </article>
  );
}

export function TaskHistorySection({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="task-history-section" aria-labelledby={id}>
      <div className="task-history-section-head">
        <h3 id={id}>{title}</h3>
        {actions && <div className="task-history-section-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function CopyTextButton({
  text,
  label,
  copiedLabel,
  onFailure,
}: {
  text: () => string;
  label: string;
  copiedLabel: string;
  onFailure: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="secondary"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text());
          setCopied(true);
        } catch {
          setCopied(false);
          onFailure();
        }
      }}
    >
      <CopyIcon size={16} aria-hidden="true" />
      {copied ? copiedLabel : label}
    </button>
  );
}
