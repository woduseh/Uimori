import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import {
  sumTraceCosts,
  traceCallCost,
  traceCostGroup,
  type ChatTraceCall,
  type TraceCall,
  type TraceCostGroup,
} from '../../../core/task-trace.js';
import type { Attempt } from '../../../core/product.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { AttemptDetail } from '../providers/AttemptInspector.js';
import { formatNumber } from '../../lib/format.js';
import { usageCompact } from '../../lib/usage-display.js';
import { IconButton } from '../../ui/IconButton.js';
import { LazyDiagnostics } from './LazyDiagnostics.js';
import { endpointRecord, queryKeys, type RecordSource } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { formatUsd, formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import { CopyTextButton } from './TaskHistory.js';
import { readTaskList } from './task-list-query.js';
import {
  formatDurationMs,
  formatShare,
  traceCostGroupLabel,
  traceCostSummary,
  traceGroupFallbackLabel,
  traceKindLabel,
  traceStatusLabel,
  traceUnknownReasonSummary,
} from './task-trace.js';
import { CheckIcon, CodeIcon, CopyIcon, DropdownIcon } from '../../ui/ui-icons.js';
import '../providers/model-pricing.css';
import './task-trace.css';

type RecordedAmount = { value: number; reported: number; unknown: number };
const usageFields = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'reasoningTokens',
  'costUsd',
  'internalModelCalls',
] as const;

function traceUsageTotals(calls: readonly TraceCall[]) {
  return Object.fromEntries(
    usageFields.map((field) => {
      const amount: RecordedAmount = { value: 0, reported: 0, unknown: 0 };
      for (const call of calls) {
        const value = call[field];
        if (value === null) amount.unknown++;
        else {
          amount.value += value;
          amount.reported++;
        }
      }
      return [field, amount];
    })
  ) as Record<(typeof usageFields)[number], RecordedAmount>;
}

function CompactAmount({
  amount,
  unknownLabel,
}: {
  amount: RecordedAmount;
  unknownLabel?: string | null;
}) {
  const note =
    unknownLabel === undefined
      ? amount.unknown > 0
        ? `미확인 ${formatNumber(amount.unknown)}회`
        : null
      : unknownLabel;
  if (amount.reported === 0 && amount.unknown > 0) {
    return <span>{'미확인'}</span>;
  }
  return (
    <>
      <span title={formatNumber(amount.value)}>{usageCompact(amount.value)}</span>
      {amount.unknown > 0 && amount.reported > 0 && note && <small>{note}</small>}
    </>
  );
}

const costGroups: TraceCostGroup[] = ['writing', 'translation', 'image', 'title', 'other'];

export function TraceSummary({
  calls,
  toolExecutions,
  groups = false,
}: {
  calls: readonly TraceCall[];
  toolExecutions?: number;
  groups?: boolean;
}) {
  const totals = traceUsageTotals(calls);
  const tools = toolExecutions ?? calls.reduce((count, call) => count + call.tools.length, 0);
  const repeatedInput =
    calls.length > 1 || totals.internalModelCalls.value > 1 || totals.cachedInputTokens.value > 0;
  const cost = sumTraceCosts(calls);
  const costLabel = traceCostSummary(cost);
  const parts = groups
    ? costGroups.flatMap((group) => {
        const selected = calls.filter((call) => traceCostGroup(call) === group);
        const total = sumTraceCosts(selected);
        return selected.length
          ? [{ group, label: traceCostSummary(total) ?? traceGroupFallbackLabel(selected) }]
          : [];
      })
    : [];
  const showCostCard = Boolean(costLabel || (groups && parts.length > 1));
  const unknownInputCalls = calls.filter((call) => call.inputTokens === null);
  const unknownOutputCalls = calls.filter((call) => call.outputTokens === null);
  const unknownCostCalls = calls.filter((call) => traceCallCost(call).usd === null);
  const sameCalls = (a: readonly TraceCall[], b: readonly TraceCall[]) =>
    a.length === b.length && a.every((call, index) => call.id === b[index]?.id);
  const inputUnknownLabel =
    showCostCard && unknownInputCalls.length > 0 && sameCalls(unknownInputCalls, unknownCostCalls)
      ? null
      : traceUnknownReasonSummary(unknownInputCalls);
  const outputUnknownLabel =
    showCostCard && unknownOutputCalls.length > 0 && sameCalls(unknownOutputCalls, unknownCostCalls)
      ? null
      : traceUnknownReasonSummary(unknownOutputCalls);
  const costUnknownLabel = traceUnknownReasonSummary(unknownCostCalls);
  const cacheShare =
    totals.cachedInputTokens.reported > 0 &&
    totals.cachedInputTokens.value > 0 &&
    totals.inputTokens.value > 0
      ? formatShare(totals.cachedInputTokens.value, totals.inputTokens.value)
      : null;
  const reasoningShare =
    totals.reasoningTokens.reported > 0 &&
    totals.reasoningTokens.value > 0 &&
    totals.outputTokens.value > 0
      ? formatShare(totals.reasoningTokens.value, totals.outputTokens.value)
      : null;
  return (
    <dl className="trace-summary" aria-label={'실행 요약'}>
      {showCostCard && (
        <div className="trace-summary-card" data-row="cost">
          <dt>{totals.costUsd.reported ? '비용' : '추정 비용'}</dt>
          <dd>
            <strong
              className="trace-summary-primary"
              title={costLabel ? formatUsd(cost.usd ?? cost.subtotalUsd) : undefined}
            >
              {costLabel ?? '미확인'}
            </strong>
            {costUnknownLabel && <small className="trace-summary-note">{costUnknownLabel}</small>}
            {parts.length > 1 && (
              <small className="trace-meta trace-summary-parts">
                {parts.map((part) => (
                  <span key={part.group}>{`${traceCostGroupLabel(part.group)} ${part.label}`}</span>
                ))}
              </small>
            )}
          </dd>
        </div>
      )}
      <div className="trace-summary-card" data-row="tokens">
        <dt>
          <span>{'누적 토큰'}</span>
          {repeatedInput && (
            <IconButton
              className="trace-summary-help"
              icon={Info}
              size={14}
              label={'누적 입력 설명'}
              title={'누적 입력은 각 요청에 다시 보낸 컨텍스트와 캐시 입력을 포함해요.'}
            />
          )}
        </dt>
        <dd className="trace-summary-lines">
          <span className="trace-summary-line">
            <span className="trace-quiet">{'입력'}</span>
            <CompactAmount amount={totals.inputTokens} unknownLabel={inputUnknownLabel} />
            {cacheShare && (
              <small title={`캐시 ${formatNumber(totals.cachedInputTokens.value)}`}>
                {`캐시 ${cacheShare}`}
              </small>
            )}
          </span>
          <span className="trace-summary-line">
            <span className="trace-quiet">{'출력'}</span>
            <CompactAmount amount={totals.outputTokens} unknownLabel={outputUnknownLabel} />
            {reasoningShare && (
              <small title={`추론 ${formatNumber(totals.reasoningTokens.value)}`}>
                {`추론 ${reasoningShare}`}
              </small>
            )}
          </span>
        </dd>
      </div>
      <div className="trace-summary-card" data-row="calls">
        <dt>{'실행'}</dt>
        <dd>
          <strong className="trace-summary-primary">{`모델 ${formatNumber(calls.length)}회`}</strong>
          {(tools > 0 || totals.internalModelCalls.reported > 0) && (
            <small className="trace-meta">
              {tools > 0 && <span>{`도구 ${formatNumber(tools)}회`}</span>}
              {totals.internalModelCalls.reported > 0 && (
                <span>{`내부 호출 ${formatNumber(totals.internalModelCalls.value)}회`}</span>
              )}
            </small>
          )}
        </dd>
      </div>
    </dl>
  );
}

export function TraceFold({
  title,
  count,
  summary,
  defaultOpen = false,
  testId,
  children,
}: {
  title: string;
  count?: string;
  summary?: ReactNode;
  defaultOpen?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className="trace-fold"
      open={defaultOpen}
      data-testid={testId}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary className="trace-fold-summary">
        <span className="trace-fold-title">
          <strong>{title}</strong>
          {count && <span className="trace-fold-count">{count}</span>}
        </span>
        {summary && <span className="trace-fold-meta">{summary}</span>}
      </summary>
      {open && <div className="trace-fold-body">{children}</div>}
    </details>
  );
}

function Absent() {
  return (
    <>
      <span className="trace-absent" aria-hidden="true">
        –
      </span>
      <span className="sr-only">{'미확인'}</span>
    </>
  );
}

function CallCost({ call, whole }: { call: TraceCall; whole: number }) {
  const cost = { usd: call.estimatedUsd, known: call.estimatedUsd ?? call.estimatedSubtotalUsd };
  const share = whole > 0 ? cost.known / whole : 0;
  return (
    <>
      {cost.usd !== null ? (
        <span title={formatUsd(cost.usd)}>{formatUsdSummary(cost.usd)}</span>
      ) : cost.known > 0 ? (
        <span title={formatUsd(cost.known)}>{`${formatUsdSummary(cost.known)}+`}</span>
      ) : (
        <Absent />
      )}
      {cost.known > 0 && whole > 0 && (
        <>
          <span
            className="trace-cost-bar"
            aria-hidden="true"
            style={{ '--trace-share': Math.min(1, share) } as CSSProperties}
          />
          <span className="sr-only">{`비용 비중 ${formatShare(cost.known, whole)}`}</span>
        </>
      )}
    </>
  );
}

function TokenCell({
  value,
  part,
  label,
}: {
  value: number | null;
  part: number | null;
  label: '캐시' | '추론';
}) {
  if (value === null) return <Absent />;
  return (
    <>
      <span title={formatNumber(value)}>{usageCompact(value)}</span>
      {part !== null && part > 0 && value > 0 && (
        <small className="trace-quiet">{`${label} ${formatShare(part, value)}`}</small>
      )}
    </>
  );
}

export function TraceCallTable({
  calls,
  revision,
  label,
}: {
  calls: readonly TraceCall[];
  revision: number | string;
  label: string;
}) {
  const id = useId();
  const [open, setOpen] = useState<string | null>(null);
  const reported = calls.some((call) => call.costUsd !== null);
  const timed = calls.some((call) => call.elapsedMs !== null);
  const whole = calls.reduce(
    (sum, call) => sum + (call.estimatedUsd ?? call.estimatedSubtotalUsd),
    0
  );
  const columns = 6 + Number(reported) + Number(timed);
  return (
    <div className="trace-calls">
      <table aria-label={label}>
        <thead>
          <tr>
            <th scope="col">{'호출'}</th>
            <th scope="col">{'상태'}</th>
            <th scope="col" className="trace-number">
              {'입력'}
            </th>
            <th scope="col" className="trace-number">
              {'출력'}
            </th>
            {timed && (
              <th scope="col" className="trace-number">
                {'소요'}
              </th>
            )}
            <th scope="col" className="trace-number">
              {'추정 비용'}
            </th>
            {reported && (
              <th scope="col" className="trace-number">
                {'보고 비용'}
              </th>
            )}
            <th scope="col">
              <span className="sr-only">{'호출 상세'}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call, index) => {
            const expanded = open === call.id;
            const detailId = `${id}-${index}`;
            const kindLabel = traceKindLabel(call.kind);
            return (
              <Fragment key={call.id}>
                <tr
                  className="trace-call-row"
                  data-attempt-id={call.id}
                  data-kind={call.kind}
                  data-expanded={expanded || undefined}
                >
                  <th scope="row">
                    <span className="trace-call-name">{kindLabel}</span>
                    <small className="trace-quiet trace-call-model">{call.modelId}</small>
                  </th>
                  <td data-label={'상태'}>
                    <span className="trace-status" data-status={call.status}>
                      {traceStatusLabel(call.status)}
                    </span>
                    {call.tools.length > 0 && (
                      <div className="trace-tools">
                        {call.tools.map((tool, toolIndex) => (
                          <code
                            key={`${tool.name}:${toolIndex}`}
                            className="trace-tool-tag"
                            data-failed={tool.failed || undefined}
                          >
                            {tool.name}
                          </code>
                        ))}
                      </div>
                    )}
                  </td>
                  <td data-label={'입력'} className="trace-number">
                    <TokenCell
                      value={call.inputTokens}
                      part={call.cachedInputTokens}
                      label="캐시"
                    />
                  </td>
                  <td data-label={'출력'} className="trace-number">
                    <TokenCell value={call.outputTokens} part={call.reasoningTokens} label="추론" />
                  </td>
                  {timed && (
                    <td data-label={'소요'} className="trace-number">
                      {call.elapsedMs === null ? (
                        <Absent />
                      ) : (
                        <span>{formatDurationMs(call.elapsedMs)}</span>
                      )}
                    </td>
                  )}
                  <td data-label={'추정 비용'} className="trace-number trace-cost">
                    <CallCost call={call} whole={whole} />
                  </td>
                  {reported && (
                    <td data-label={'보고 비용'} className="trace-number">
                      {call.costUsd === null ? (
                        <Absent />
                      ) : (
                        <span title={formatUsd(call.costUsd)}>
                          {formatUsdSummary(call.costUsd)}
                        </span>
                      )}
                    </td>
                  )}
                  <td className="trace-action">
                    <button
                      type="button"
                      className="trace-ghost-button"
                      aria-expanded={expanded}
                      aria-controls={detailId}
                      aria-label={`${kindLabel} ${call.modelId} 호출 상세`}
                      onClick={() => setOpen(expanded ? null : call.id)}
                    >
                      <DropdownIcon size={14} aria-hidden="true" />
                      <span aria-hidden="true">{expanded ? '접기' : '자세히'}</span>
                    </button>
                  </td>
                </tr>
                <tr id={detailId} className="trace-detail-row" hidden={!expanded}>
                  <td colSpan={columns}>
                    {expanded && (
                      <LazyDiagnostics<Attempt>
                        source={
                          endpointRecord(readerEndpoints.readAttempt, {
                            attemptId: call.id,
                          }) as RecordSource<Attempt>
                        }
                        revision={revision}
                        disclosure={false}
                        title={'호출 상세'}
                      >
                        {(attempt) => <AttemptDetail attempt={attempt} label={kindLabel} />}
                      </LazyDiagnostics>
                    )}
                  </td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TraceFooter({
  id,
  raw,
  onCopyFailed,
}: {
  id: string;
  raw?: () => string;
  onCopyFailed: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [idCopied, setIdCopied] = useState(false);
  const shortId = id.length > 12 ? `${id.slice(0, 8)}…` : id;
  async function copyId() {
    try {
      await navigator.clipboard.writeText(id);
      setIdCopied(true);
      setTimeout(() => setIdCopied(false), 1800);
    } catch {
      onCopyFailed();
    }
  }
  return (
    <div className="trace-footer">
      <div className="trace-footer-row">
        <button
          type="button"
          className="trace-ghost-button trace-footer-id"
          title={`작업 ID 복사: ${id}`}
          onClick={() => void copyId()}
        >
          {idCopied ? (
            <CheckIcon size={14} aria-hidden="true" />
          ) : (
            <CopyIcon size={14} aria-hidden="true" />
          )}
          <span>{'ID'}</span>
          <code>{shortId}</code>
          {idCopied && <span className="trace-footer-copied">{'복사됨'}</span>}
        </button>
        {raw && (
          <span className="trace-footer-actions">
            <button
              type="button"
              className="trace-ghost-button"
              aria-expanded={open}
              onClick={() => setOpen((old) => !old)}
            >
              <CodeIcon size={14} aria-hidden="true" />
              {open ? '원본 JSON 숨기기' : '원본 JSON 보기'}
            </button>
            {open && (
              <CopyTextButton
                text={raw}
                label={'복사'}
                copiedLabel={'복사됨'}
                onFailure={onCopyFailed}
              />
            )}
          </span>
        )}
      </div>
      {raw && open && <pre className="task-history-raw">{raw()}</pre>}
    </div>
  );
}

function TraceDisclosure({
  title,
  children,
  testId,
}: {
  title: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="trace-disclosure"
      data-testid={testId}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>
        <span>{title}</span>
      </summary>
      {open && <div className="trace-disclosure-body">{children}</div>}
    </details>
  );
}

export function useChatTrace(
  chatId: string,
  revision: number | string,
  enabled = true,
  runId?: string
) {
  const source = (id?: string) =>
    endpointRecord(readerEndpoints.listChatAttempts, { chatId, runId: id }) as RecordSource<
      ChatTraceCall[]
    >;
  const query = useQuery<ChatTraceCall[]>({
    queryKey: queryKeys.record(source(runId).key, revision),
    queryFn: ({ signal }) => readTaskList(runId, (id) => source(id).load(signal)),
    enabled,
  });
  return {
    value: query.data ?? null,
    error: query.error ? toUiMessage(query.error) : null,
    retry: () => {
      void query.refetch();
    },
  };
}

export function TraceLoading({ error, retry }: { error: string | null; retry: () => void }) {
  return (
    <LoadingState
      presentation="inline"
      loading={!error}
      error={error}
      label={'상세를 불러오는 중이에요…'}
      onRetry={retry}
    />
  );
}

function ChatUsageBody({ chatId, revision }: { chatId: string; revision: number }) {
  const trace = useChatTrace(chatId, revision);
  return (
    <>
      {(!trace.value || trace.error) && <TraceLoading error={trace.error} retry={trace.retry} />}
      {trace.value && <ChatUsageTotals calls={trace.value} revision={revision} />}
    </>
  );
}

export function ChatUsage({ chatId, revision }: { chatId: string; revision: number }) {
  return (
    <TraceDisclosure title={'이 채팅 전체 누적 사용량'} testId="usage-inspector">
      <ChatUsageBody chatId={chatId} revision={revision} />
    </TraceDisclosure>
  );
}

type ChatUsageBucket = 'writing' | 'web-search' | 'translation' | 'image' | 'other';

const CHAT_USAGE_BUCKETS: readonly { key: ChatUsageBucket; label: string }[] = [
  { key: 'writing', label: '본문' },
  { key: 'web-search', label: '웹 검색' },
  { key: 'translation', label: '번역' },
  { key: 'image', label: '삽화' },
  { key: 'other', label: '기타 보조' },
];

export function classifyChatUsageBucket(call: Pick<TraceCall, 'kind' | 'owner'>): ChatUsageBucket {
  if (call.kind === 'web-search') return 'web-search';
  if (
    call.kind === 'scene-translation' ||
    call.kind === 'translation-judgment' ||
    call.kind === 'input-translation'
  ) {
    return 'translation';
  }
  if (call.kind === 'illustration' || call.kind === 'illustration-judgment') return 'image';
  if (
    call.kind === 'writing' ||
    call.kind === 'refusal-judgment' ||
    call.kind === 'lore-selection' ||
    call.kind === 'content-precheck' ||
    call.kind === 'story-guide' ||
    call.kind === 'advisor' ||
    call.kind === 'summary' ||
    call.kind === 'script'
  ) {
    return 'writing';
  }
  return 'other';
}

export function summarizeCallBuckets(calls: readonly TraceCall[]): string {
  const counts = new Map<ChatUsageBucket, number>();
  for (const call of calls) {
    const bucket = classifyChatUsageBucket(call);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return CHAT_USAGE_BUCKETS.flatMap(({ key, label }) => {
    const count = counts.get(key) ?? 0;
    return count > 0 ? [`${label} ${formatNumber(count)}`] : [];
  }).join(', ');
}

function ChatUsageTotals({
  calls,
  revision,
}: {
  calls: readonly ChatTraceCall[];
  revision: number | string;
}) {
  const outside = calls.filter((call) => call.sceneRunId === null);
  const buckets = CHAT_USAGE_BUCKETS.flatMap((bucket) => {
    const selected = calls.filter((call) => classifyChatUsageBucket(call) === bucket.key);
    return selected.length ? [{ ...bucket, selected }] : [];
  });
  const reported = calls.some((call) => call.costUsd !== null);
  if (!calls.length) return <TraceSummary calls={calls} />;
  return (
    <div className="trace-chat-usage">
      <TraceSummary calls={calls} />
      <section className="trace-chat-section">
        <h4>{'항목별 합계'}</h4>
        <div className="trace-calls trace-totals">
          <table aria-label={'항목별 합계'}>
            <thead>
              <tr>
                <th scope="col">{'항목'}</th>
                <th scope="col" className="trace-number">
                  {'호출'}
                </th>
                <th scope="col" className="trace-number">
                  {'입력'}
                </th>
                <th scope="col" className="trace-number">
                  {'출력'}
                </th>
                <th scope="col" className="trace-number">
                  {'추정 비용'}
                </th>
                {reported && (
                  <th scope="col" className="trace-number">
                    {'보고 비용'}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {buckets.map(({ key, label, selected }) => {
                const totals = traceUsageTotals(selected);
                const cost = traceCostSummary(
                  sumTraceCosts(selected.map((call) => ({ ...call, costUsd: null })))
                );
                return (
                  <tr key={key} data-bucket={key}>
                    <th scope="row">{label}</th>
                    <td data-label={'호출'} className="trace-number">
                      {`${formatNumber(selected.length)}회`}
                    </td>
                    <td data-label={'입력'} className="trace-number">
                      <CompactAmount amount={totals.inputTokens} unknownLabel={null} />
                    </td>
                    <td data-label={'출력'} className="trace-number">
                      <CompactAmount amount={totals.outputTokens} unknownLabel={null} />
                    </td>
                    <td data-label={'추정 비용'} className="trace-number">
                      {cost ?? <Absent />}
                    </td>
                    {reported && (
                      <td data-label={'보고 비용'} className="trace-number">
                        {totals.costUsd.reported === 0 ? (
                          <Absent />
                        ) : (
                          <span>
                            {totals.costUsd.unknown
                              ? `${formatUsdSubtotal(totals.costUsd.value)}+`
                              : formatUsdSummary(totals.costUsd.value)}
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      {outside.length > 0 && (
        <TraceFold
          title={'장면에 속하지 않은 호출'}
          count={`${formatNumber(outside.length)}회`}
          summary={summarizeCallBuckets(outside)}
        >
          <TraceCallTable
            calls={outside}
            revision={revision}
            label={`장면에 속하지 않은 호출 (${formatNumber(Number(outside.length))}회)`}
          />
        </TraceFold>
      )}
    </div>
  );
}
