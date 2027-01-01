import { illustrationEndpoints, narrativeEndpoints, readerEndpoints } from '#contracts';
import { workControlsQuery } from '../story/work-controls-query.js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { formatNumber } from '../../lib/format.js';
import { useState, type ReactNode } from 'react';
import type { ChatTurnFrameState } from '../../../core/narrative-ledger.js';
import type { Job, ReaderRun, Run, Source, ToolEvent } from '../../../core/types.js';
import { WEB_SEARCH_TOOL_NAME } from '../../../core/web-search.js';
import { canContinueTranslation } from '../../../core/translation-recovery.js';
import type { Illustration, IllustrationUsageReport } from '../../../core/illustration.js';
import { callEndpoint } from '../../lib/api.js';
import { runStatusLabels } from '../../lib/run-status-labels.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { endpointRecord, queryKeys, type RecordSource } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { LoreContextDiagnostics } from '../story/LoreContextDiagnostics.js';
import { ProviderRejectionNotice } from '../providers/provider-rejection.js';
import {
  LoreSelectionStatus,
  RunCancelButton,
  RunNotices,
  rawRunRecord,
} from '../story/run-task-widgets.js';
import { activeFlashback } from '../story/flashback.js';
import { SceneNarrativeSection } from './SceneNarrativeSection.js';
import { SceneReceipt } from './SceneUsage.js';
import { AuxiliaryError, JobActions, jobPayloadRecord, jobTitle } from './SceneJobWidgets.js';
import { PartialResponse, StreamingResponse } from './StreamingResponse.js';
import { CopyTextButton, TaskStatusBadge, taskStatusTone } from '../story/TaskHistory.js';
import { statusGlyph, TurnStatusLabel } from '../story/TurnStatus.js';
import {
  IllustrationPhases,
  IllustrationUsageReportView,
} from '../illustration/IllustrationActivity.js';
import { illustrationProgress } from '../illustration/illustration-progress.js';
import { asyncExecutionLabel, sceneCostLabels } from '../providers/pricing-display.js';
import { usageCompact } from '../../lib/usage-display.js';
import './scene-inspector.css';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { CodeIcon, ExternalLinkIcon } from '../../ui/ui-icons.js';

function RunNumbers({ run }: { run: ReaderRun }) {
  const cost = sceneCostLabels(run.estimatedCost);
  const usage = run.sceneUsage;
  const tokens = (label: '입력' | '출력', value?: number | null) =>
    value == null ? null : (
      <span key={label} title={formatNumber(value)}>
        {`${label} ${usageCompact(value)}`}
      </span>
    );
  const items = [
    cost && (
      <span key="cost" data-testid="scene-text-cost" title={cost.full}>
        <span aria-hidden="true">{cost.short}</span>
        <span className="sr-only">{`본문 추정 비용: ${cost.full}`}</span>
      </span>
    ),
    tokens('입력', usage?.inputTokens),
    tokens('출력', usage?.outputTokens),
  ].filter(Boolean);
  return items.length ? <span className="scene-inspector-numbers">{items}</span> : null;
}

type WebSearchSourceItem = { url: string; title: string };

function safeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function extractWebSearchItems(events: readonly ToolEvent[]) {
  return events
    .filter((event) => event.name === WEB_SEARCH_TOOL_NAME && !event.denied)
    .flatMap((event) => {
      const result =
        event.result && typeof event.result === 'object' && !Array.isArray(event.result)
          ? (event.result as Record<string, unknown>)
          : {};
      const query =
        typeof result.query === 'string' && result.query.trim()
          ? result.query.trim()
          : typeof event.args.query === 'string' && event.args.query.trim()
            ? event.args.query.trim()
            : '';
      if (!query) return [];
      const rawSources = Array.isArray(result.sources) ? result.sources : [];
      const seen = new Set<string>();
      const sources: WebSearchSourceItem[] = [];
      for (const item of rawSources) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        const href = safeExternalUrl(entry.url);
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const title =
          typeof entry.title === 'string' && entry.title.trim()
            ? entry.title.trim()
            : new URL(href).hostname;
        sources.push({ url: href, title });
      }
      const error = typeof result.error === 'string' && result.error.trim() ? result.error : null;
      return [{ callId: event.callId, query, sources, error }];
    });
}

function SceneWebSearchActivity({ events }: { events: readonly ToolEvent[] }) {
  const items = extractWebSearchItems(events);
  if (!items.length) return null;
  return (
    <div className="scene-web-search" data-testid="scene-web-search">
      <p className="scene-web-search-heading">{`웹 검색 ${formatNumber(items.length)}회`}</p>
      <ul className="scene-web-search-list" aria-label={'웹 검색 내역'}>
        {items.map((item) => (
          <li key={item.callId} className="scene-web-search-item">
            <span className="scene-web-search-query">{item.query}</span>
            {item.error && <span className="scene-web-search-note">{'검색 건너뜀'}</span>}
            {item.sources.length > 0 && (
              <span className="scene-web-search-sources">
                {item.sources.map((source) => (
                  <a
                    key={source.url}
                    href={source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    className="scene-web-search-source"
                    title={source.url}
                  >
                    {source.title}
                  </a>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function LinkedJob({
  job,
  refresh,
  onError,
}: {
  job: Job;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const tone = taskStatusTone(job.status);
  const Glyph = statusGlyph[tone];
  const expanded = job.status !== 'completed' || !!job.error || !!job.rejection;
  return (
    <li
      className="scene-job"
      data-testid={`job-${job.kind}`}
      data-source-id={job.sourceRevision}
      data-job-id={job.id}
      data-tone={tone}
      data-expanded={expanded || undefined}
    >
      <span className="scene-job-line">
        <Glyph
          size={14}
          aria-hidden="true"
          className={tone === 'running' ? 'activity-spinner' : undefined}
        />
        <span>{`${String(!!job.result?.mock) === 'true' ? `모의 ${jobTitle(job)}` : `${jobTitle(job)}`}`}</span>
        <TurnStatusLabel quiet={job.status === 'completed'} className="scene-job-state">
          {job.kind === 'translation' && job.status === 'running' && job.executionMode === 'batch'
            ? `${asyncExecutionLabel(job.executionProtocol)} 처리 중`
            : (runStatusLabels[job.status] ?? job.status)}
        </TurnStatusLabel>
      </span>
      {expanded && (
        <div className="scene-job-detail">
          {job.error && <AuxiliaryError error={job.error} />}
          {canContinueTranslation(job) && (
            <p className="muted">
              {`중단된 지점까지 ${formatNumber(job.result?.partialText?.length ?? 0)}자가 보관돼 있어 이어서 번역할 수 있어요.`}
            </p>
          )}
          {job.rejection && <ProviderRejectionNotice rejection={job.rejection} />}
          <div className="scene-job-actions">
            <JobActions job={job} refresh={refresh} onError={onError} />
          </div>
        </div>
      )}
    </li>
  );
}

function LinkedIllustrations({
  items,
  source,
  refresh,
  onError,
}: {
  items: Illustration[];
  source: Source;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
}) {
  const progress = illustrationProgress(items);
  const tone = taskStatusTone(progress.status);
  const Glyph = statusGlyph[tone];
  const expanded = progress.status !== 'completed';
  return (
    <li
      className="scene-job"
      data-testid="job-illustration"
      data-tone={tone}
      data-expanded={expanded || undefined}
    >
      <span className="scene-job-line">
        <Glyph
          size={14}
          aria-hidden="true"
          className={tone === 'running' ? 'activity-spinner' : undefined}
        />
        <span>
          {progress.total
            ? `삽화 ${formatNumber(Number(progress.completed))}/${formatNumber(Number(progress.total))}`
            : '삽화'}
        </span>
        <TurnStatusLabel quiet={!expanded} className="scene-job-state">
          {progress.status === 'partial'
            ? '위치 확인 필요'
            : (runStatusLabels[progress.status] ?? progress.status)}
        </TurnStatusLabel>
      </span>
      {expanded && (
        <div className="scene-job-detail">
          <IllustrationPhases
            items={items}
            sourceId={source.id}
            sourceHash={source.hash}
            refresh={refresh}
            onError={onError}
          />
        </div>
      )}
    </li>
  );
}

type RawTab = {
  key: string;
  label: string;
  source: RecordSource<unknown>;
  revision: string | number;
};
type ApiRecord<T> = { value: T | null; error: string | null; retry: () => void };

function RawRecords({
  tabs,
  selected,
  onSelect,
  record,
  illustrations,
  onError,
}: {
  tabs: RawTab[];
  selected: RawTab;
  onSelect: (key: string) => void;
  record: ApiRecord<unknown>;
  illustrations: Illustration[];
  onError: (error: string | null) => void;
}) {
  const json = (value: unknown) =>
    selected.key === 'main'
      ? rawRunRecord(value as Run)
      : selected.key === 'illustration'
        ? JSON.stringify(value, null, 2)
        : jobPayloadRecord(value as Job);
  return (
    <div className="scene-raw" data-testid="scene-raw-record">
      {(tabs.length > 1 || record.value !== null) && (
        <div className="scene-raw-head">
          {tabs.length > 1 && (
            <SegmentedControl
              label={'기록 종류'}
              size="compact"
              value={selected.key}
              options={tabs.map((item) => ({ value: item.key, label: item.label }))}
              onChange={onSelect}
            />
          )}
          {record.value !== null && (
            <CopyTextButton
              text={() => json(record.value)}
              label={'JSON 복사'}
              copiedLabel={'복사됨'}
              onFailure={() => onError('복사하지 못했어요.')}
            />
          )}
        </div>
      )}
      {record.value === null ? (
        <LoadingState
          presentation="inline"
          loading={!record.error}
          error={record.error}
          label={'상세를 불러오는 중이에요…'}
          onRetry={record.retry}
        />
      ) : selected.key === 'illustration' ? (
        <div className="scene-raw-usage">
          <IllustrationUsageReportView
            report={record.value as IllustrationUsageReport}
            items={illustrations}
          />
        </div>
      ) : (
        <pre>{json(record.value)}</pre>
      )}
    </div>
  );
}

export function SceneInspector({
  run,
  source,
  jobs,
  illustrations,
  connected,
  revision,
  refresh,
  onError,
  onInspect,
}: {
  run: ReaderRun;
  source?: Source;
  jobs: Job[];
  illustrations: Illustration[];
  connected: boolean;
  revision: number | string;
  refresh: () => Promise<void>;
  onError: (error: string | null) => void;
  onInspect?: (runId: string) => void;
}) {
  const [loreOpen, setLoreOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [rawTab, setRawTab] = useState('main');
  const authored = !!run.opening;
  const settled = !['queued', 'running'].includes(run.status);
  const usage = run.sceneUsage;
  const noRecord = !authored && settled && !!run.sourceRevision && !usage;
  const modelTitle = usage?.receipt?.model.title || run.modelTitle;
  const modelId = usage?.receipt?.model.modelId;
  const illustrationRevision = illustrations
    .map((item) => `${item.id}:${item.status}:${item.updatedAt}`)
    .join('|');
  const tabs: RawTab[] = [
    {
      key: 'main',
      label: '본문',
      source: endpointRecord(readerEndpoints.readRun, { runId: run.id }) as RecordSource<unknown>,
      revision,
    },
    ...jobs.map((job) => ({
      key: job.id,
      label: jobTitle(job),
      source: endpointRecord(readerEndpoints.readJob, { jobId: job.id }) as RecordSource<unknown>,
      revision: `${job.status}:${job.attempt}:${job.revision}`,
    })),
    ...(source && illustrations.length
      ? [
          {
            key: 'illustration',
            label: '삽화',
            source: endpointRecord(illustrationEndpoints.readSourceUsage, {
              id: source.id,
            }) as RecordSource<unknown>,
            revision: illustrationRevision,
          },
        ]
      : []),
  ];
  const selectedTab = tabs.find((item) => item.key === rawTab) ?? tabs[0];
  const mainSelected = selectedTab.key === 'main';
  const runPath = `/runs/${run.id}`;
  const runRevision = `${run.status}:${run.phase ?? ''}:${source?.editRevision ?? 0}`;
  const runQuery = useQuery<Run>({
    queryKey: queryKeys.record(runPath, runRevision),
    queryFn: ({ signal }) =>
      callEndpoint(readerEndpoints.readRun, { runId: run.id }, signal) as unknown as Promise<Run>,
    enabled: !authored || loreOpen || (rawOpen && mainSelected),
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === runPath ? keepPreviousData(previousData) : undefined,
  });
  const sourceEventsQuery = useQuery({
    queryKey: queryKeys.narrativeSourceEvents(run.chatId, source?.id ?? ''),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.listSourceEvents,
        { chatId: run.chatId, sourceId: source!.id },
        signal
      ),
    enabled: Boolean(source?.id),
  });
  const turnFrameQuery = useQuery<ChatTurnFrameState>({
    queryKey: queryKeys.narrativeFrame(run.chatId),
    queryFn: ({ signal }) =>
      callEndpoint(
        narrativeEndpoints.readTurnFrame,
        { chatId: run.chatId },
        signal
      ) as Promise<ChatTurnFrameState>,
    enabled: Boolean(source?.id),
  });
  const sourceEvents = sourceEventsQuery.data?.events ?? [];
  const narrativeReceipt = runQuery.data?.snapshot.narrativeReceipt;
  const runReadScope = runQuery.data?.snapshot.readScope;
  const runWorkDirection = runQuery.data?.snapshot.workDirection;
  const controls = useQuery({
    ...workControlsQuery(run.chatId),
    enabled: Boolean(runWorkDirection),
    staleTime: 60_000,
  });
  const isSceneExcluded = Boolean(source && source.sceneContext?.sceneEnabled === false);
  const showNarrativeSection =
    sourceEvents.length > 0 ||
    Boolean(narrativeReceipt) ||
    Boolean(runWorkDirection) ||
    runReadScope?.mode === 'flashback' ||
    isSceneExcluded ||
    Boolean(source && activeFlashback(turnFrameQuery.data)?.sourceId === source.id);
  const record: ApiRecord<Run> = {
    value: runQuery.data ?? null,
    error: runQuery.error ? toUiMessage(runQuery.error) : null,
    retry: () => {
      void runQuery.refetch();
    },
  };
  const tabSource = selectedTab.source;
  const tabQuery = useQuery<unknown>({
    queryKey: queryKeys.record(tabSource.key, selectedTab.revision),
    queryFn: ({ signal }) => tabSource.load(signal),
    enabled: rawOpen && !mainSelected,
  });
  const tabRecord: ApiRecord<unknown> = {
    value: tabQuery.data ?? null,
    error: tabQuery.error ? toUiMessage(tabQuery.error) : null,
    retry: () => {
      void tabQuery.refetch();
    },
  };
  const loreDetails: ReactNode = record.value ? (
    <>
      {record.value.snapshot.loreContext && (
        <LoreContextDiagnostics
          snapshot={record.value.snapshot.loreContext}
          reset={record.value.snapshot.loreContextReset}
        />
      )}
      <LoreSelectionStatus snapshot={record.value.snapshot} />
    </>
  ) : (
    <LoadingState
      presentation="inline"
      loading={!record.error}
      error={record.error}
      label={'상세를 불러오는 중이에요…'}
      onRetry={record.retry}
    />
  );
  const linked = jobs.length > 0 || (!!source && illustrations.length > 0);
  return (
    <div className="scene-inspector" data-testid="scene-inspector">
      {!connected && (
        <p className="connection-notice" role="status">
          {'연결을 다시 확인하고 있어요.'}
        </p>
      )}
      {!authored && (
        <section className="scene-inspector-region" aria-label={'이번 생성'}>
          <div className="scene-inspector-head">
            <span className="scene-inspector-title">
              <TaskStatusBadge
                tone={taskStatusTone(run.status)}
                label={runStatusLabels[run.status] ?? run.status}
              />
              {modelTitle && <strong>{modelTitle}</strong>}
              {modelId && modelId.trim() !== modelTitle?.trim() && <small>{modelId}</small>}
            </span>
            <RunNumbers run={run} />
            <RunCancelButton run={run} refresh={refresh} onError={onError} />
          </div>
          <RunNotices run={run} readyContext={false} />
          {settled && run.partialText && (
            <div className="scene-inspector-partial">
              <div className="scene-inspector-partial-head">
                <p>{'보관된 응답 (본문에 미반영)'}</p>
                <CopyTextButton
                  text={() => run.partialText!}
                  label={'출력 복사'}
                  copiedLabel={'출력 복사됨'}
                  onFailure={() => onError('출력을 복사하지 못했어요.')}
                />
              </div>
              <pre>{run.partialText}</pre>
            </div>
          )}
          {run.status === 'cancelled' && !run.partialText && !run.sourceRevision && (
            <PartialResponse>
              <StreamingResponse taskKind="main" taskId={run.id} taskStatus={run.status} settled />
            </PartialResponse>
          )}
          {noRecord && <p className="scene-inspector-empty">{'이 장면의 호출 기록이 없어요.'}</p>}
          {(usage ||
            (run.contextSummary?.status === 'ready' &&
              run.contextSummary.compactedSources > 0)) && (
            <SceneReceipt
              usage={usage}
              contextSummary={run.contextSummary}
              loreDetails={loreDetails}
              onLoreToggle={setLoreOpen}
            />
          )}
          {record.value?.toolEvents && record.value.toolEvents.length > 0 && (
            <SceneWebSearchActivity events={record.value.toolEvents} />
          )}
        </section>
      )}
      {showNarrativeSection && (
        <SceneNarrativeSection
          key={source?.id ?? 'no-source'}
          chatId={run.chatId}
          source={source}
          sourceEvents={sourceEvents}
          receipt={narrativeReceipt}
          readScope={runReadScope}
          workDirection={runWorkDirection}
          workSession={controls.data?.workSession ?? undefined}
          frame={turnFrameQuery.data}
          frameLoaded={turnFrameQuery.isSuccess && Boolean(turnFrameQuery.data)}
          onRefresh={refresh}
        />
      )}
      {(linked || !authored) && (
        <div className="scene-inspector-footer">
          {linked && (
            <ul className="scene-jobs" aria-label={'후속 작업'}>
              {jobs.map((job) => (
                <LinkedJob key={job.id} job={job} refresh={refresh} onError={onError} />
              ))}
              {source && illustrations.length > 0 && (
                <LinkedIllustrations
                  items={illustrations}
                  source={source}
                  refresh={refresh}
                  onError={onError}
                />
              )}
            </ul>
          )}
          {!authored && (
            <div className="scene-inspector-tools">
              {onInspect && (
                <button
                  type="button"
                  className="scene-inspector-tool"
                  onClick={() => onInspect(run.id)}
                >
                  <ExternalLinkIcon size={14} aria-hidden="true" />
                  {'작업 현황에서 보기'}
                </button>
              )}
              <button
                type="button"
                className="scene-inspector-tool scene-inspector-raw-toggle"
                aria-pressed={rawOpen}
                onClick={() => setRawOpen((old) => !old)}
              >
                <CodeIcon size={14} aria-hidden="true" />
                {'원본 기록'}
              </button>
            </div>
          )}
        </div>
      )}
      {rawOpen && (
        <RawRecords
          tabs={tabs}
          selected={selectedTab}
          onSelect={setRawTab}
          record={mainSelected ? record : tabRecord}
          illustrations={illustrations}
          onError={onError}
        />
      )}
    </div>
  );
}
