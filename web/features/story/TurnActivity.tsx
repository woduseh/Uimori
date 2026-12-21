import { type ComponentProps, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Job, ReaderActivity, ReaderRun, Source } from '../../../core/types.js';
import { deferredPanel } from '../../ui/deferredPanel.js';
import type { SceneInspector as SceneInspectorComponent } from '../reader/SceneInspector.js';
import { labels } from '../../lib/api.js';
import { ELAPSED_LABEL_REFRESH_MS, elapsedLabel } from '../workspace/activity-notices.js';
import type { Illustration } from '../../../core/illustration.js';
import { illustrationProgress } from '../illustration/illustration-progress.js';
import { TurnStatus } from './TurnStatus.js';
import { asyncExecutionLabel } from '../providers/pricing-display.js';
import { readOptionalStorage } from '../../lib/optional-storage.js';
import { storageKeys } from '../../lib/storage-keys.js';

const SceneInspector = deferredPanel<ComponentProps<typeof SceneInspectorComponent>>(
  '장면 상세',
  async () => ({
    default: (await import('../reader/SceneInspector.js')).SceneInspector,
  })
);

const active = (status: string) => ['queued', 'running'].includes(status);
const attention = (status: string) =>
  ['failed', 'interrupted', 'partial', 'stale', 'refused'].includes(status);
const names: Record<string, string> = {
  translation: '번역',
  status: '이전 보조 작업',
  illustration: '삽화',
};

const phaseLabels = {
  context: '컨텍스트를 정리하는 중',
  lore: '로어를 고르는 중',
} as const;

type Props = {
  run: ReaderRun;
  source?: Source;
  jobs: Job[];
  illustrations?: Illustration[];
  activities: ReaderActivity[];
  connected: boolean;
  revision: number | string;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onInspect?: (runId: string) => void;
  leading?: ReactNode;
  badges?: ReactNode;
  renderHeader?: (lead: ReactNode) => ReactNode;
};

export function TurnActivity(props: Props) {
  return <TurnActivityContent key={props.run.id} {...props} />;
}

function TurnActivityContent({
  run,
  source,
  jobs,
  illustrations: allIllustrations = [],
  activities,
  connected,
  revision,
  refresh,
  onError,
  onInspect,
  leading,
  badges,
  renderHeader,
}: Props) {
  const storageKey = storageKeys.turnActivity(run.chatId, run.id);
  const [open, setOpen] = useState(() => readOptionalStorage('session', storageKey) === 'open');
  const visibleRevision = useRef(revision);
  if (open) visibleRevision.current = revision;
  const [now, setNow] = useState(Date.now);
  const currentJobs = [
    ...new Map(
      jobs
        .filter(
          (job) =>
            job.kind !== 'status' &&
            source &&
            job.sourceRevision === source.id &&
            job.sourceHash === source.hash
        )
        .sort((a, b) => (a.revision ?? 1) - (b.revision ?? 1))
        .map((job) => [job.kind, job])
    ).values(),
  ];
  const related = activities.filter(
    (item) =>
      item.kind !== 'status' &&
      (item.kind === 'main' ? item.id === run.id : !!source && item.sourceRevision === source.id)
  );
  const illustrations = allIllustrations.filter(
    (item) => source && item.sourceRevision === source.id && item.sourceHash === source.hash
  );
  const progress = illustrations.length ? illustrationProgress(illustrations) : null;
  const entries: { id: string; kind: string; status: string; label?: string; summary?: string }[] =
    [
      ...currentJobs.map((job) => ({
        id: job.id,
        kind: job.kind,
        status: job.status,
        label: names[job.kind] ?? '작업',
        ...(job.kind === 'translation' && job.status === 'running' && job.executionMode === 'batch'
          ? { summary: `번역 ${asyncExecutionLabel(job.executionProtocol)} 처리 중…` }
          : {}),
      })),
      ...(progress
        ? [
            {
              id: 'illustrations',
              kind: 'illustration',
              status: progress.status,
              summary: progress.summary,
            },
          ]
        : []),
    ];
  const running = active(run.status) || entries.some((item) => active(item.status));
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_LABEL_REFRESH_MS);
    return () => clearInterval(timer);
  }, [running]);
  const authored = !!run.opening;
  const mainLabel = authored
    ? '첫 메시지'
    : run.status === 'running'
      ? run.phase && run.phase !== 'writing'
        ? phaseLabels[run.phase]
        : run.executionMode === 'batch'
          ? `${asyncExecutionLabel(run.executionProtocol)} 처리 중…`
          : '장면을 쓰는 중'
      : `본문 ${labels[run.status] ?? run.status}`;
  const important = entries.filter((item) => item.status !== 'completed');
  const summary = [
    ...(authored ? [] : [mainLabel]),
    ...important.map(
      (item) =>
        item.summary ??
        `${item.label ?? names[item.kind] ?? '작업'} ${labels[item.status] ?? item.status}`
    ),
  ].join(', ');
  const timing =
    related.find((item) => item.kind === 'main' && active(item.status)) ??
    related.find(
      (item) =>
        active(item.status) &&
        (entries.some((current) => current.id === item.id) ||
          illustrations.some((current) => current.id === item.id))
    );
  const elapsed = connected && running && timing ? elapsedLabel(timing.startedAt, now) : '';
  const uncertain = !connected && running;
  const hasIssue = attention(run.status) || entries.some((item) => attention(item.status));
  const tone = uncertain ? 'uncertain' : hasIssue ? 'issue' : running ? 'running' : 'done';
  const quiet = tone === 'done' && !!source;
  const text = uncertain ? '연결을 다시 확인하고 있어요…' : summary || '후속 작업 완료';
  if (authored && !entries.length) {
    const head = (
      <>
        {leading}
        {badges}
      </>
    );
    return renderHeader ? renderHeader(head) : <div className="turn-activity-head">{head}</div>;
  }
  return (
    <TurnStatus
      tone={tone}
      text={text}
      elapsed={elapsed}
      leading={leading}
      badges={badges}
      renderHeader={renderHeader}
      quiet={quiet}
      issue={hasIssue}
      storageKey={storageKey}
      onOpenChange={setOpen}
      dataProps={{ 'data-testid': 'turn-activity', 'data-run-id': run.id }}
    >
      <SceneInspector
        run={run}
        source={source}
        jobs={currentJobs}
        illustrations={illustrations}
        connected={connected}
        revision={visibleRevision.current}
        refresh={refresh}
        onError={onError}
        onInspect={onInspect}
      />
    </TurnStatus>
  );
}
