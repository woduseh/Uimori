import { readerEndpoints } from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { Info } from 'lucide-react';
import {
  sumTraceCosts,
  TRACE_CALL_KINDS,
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
import { IconButton } from '../../ui/IconButton.js';
import { LazyDiagnostics } from './LazyDiagnostics.js';
import { endpointRecord, queryKeys, type RecordSource } from '../../lib/query-client.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { formatUsd, formatUsdSubtotal, formatUsdSummary } from '../providers/pricing-display.js';
import { CopyTextButton } from './TaskHistory.js';
import { readTaskList } from './task-list-query.js';
import {
  formatDurationMs,
  formatPrefixBlockLabel,
  formatPrefixDiffBadge,
  formatShare,
  prefixDiffReasonLabel,
  traceCostGroupLabel,
  traceCostSummary,
  traceGroupFallbackLabel,
  traceKindLabel,
  traceStatusLabel,
  traceUnknownReasonSummary,
} from './task-trace.js';
import { DropdownIcon } from '../../ui/ui-icons.js';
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

function UsageAmount({
  amount,
  format = formatNumber,
  unknownLabel,
}: {
  amount: RecordedAmount;
  format?: (value: number) => string;
  unknownLabel?: string | null;
}) {
  const note =
    unknownLabel === undefined
      ? amount.unknown > 0
        ? `미확인 ${formatNumber(amount.unknown)}회`
        : null
      : unknownLabel;
  return (
    <>
      <span>{amount.reported === 0 && amount.unknown > 0 ? '미확인' : format(amount.value)}</span>
      {amount.unknown > 0 && amount.reported > 0 && note && <small>{note}</small>}
    </>
  );
}

function UsageShare({
  label,
  part,
  whole,
}: {
  label: '캐시' | '추론';
  part: RecordedAmount;
  whole: RecordedAmount;
}) {
  if (part.reported === 0 || part.value === 0 || whole.value === 0) return null;
  return (
    <small>{`(${label} ${formatNumber(part.value)}, ${formatShare(part.value, whole.value)})`}</small>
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
  const kinds = TRACE_CALL_KINDS.flatMap((kind) => {
    const count = calls.filter((call) => call.kind === kind).length;
    return count ? [{ kind, count }] : [];
  });
  const parts = groups
    ? costGroups.flatMap((group) => {
        const selected = calls.filter((call) => traceCostGroup(call) === group);
        const total = sumTraceCosts(selected);
        return selected.length
          ? [{ group, label: traceCostSummary(total) ?? traceGroupFallbackLabel(selected) }]
          : [];
      })
    : [];
  const showCostRow = Boolean(costLabel || (groups && parts.length > 1));
  const unknownInputCalls = calls.filter((call) => call.inputTokens === null);
  const unknownOutputCalls = calls.filter((call) => call.outputTokens === null);
  const unknownCostCalls = calls.filter((call) => traceCallCost(call).usd === null);
  const sameCalls = (a: readonly TraceCall[], b: readonly TraceCall[]) =>
    a.length === b.length && a.every((call, index) => call.id === b[index]?.id);
  const inputUnknownLabel =
    showCostRow && unknownInputCalls.length > 0 && sameCalls(unknownInputCalls, unknownCostCalls)
      ? null
      : traceUnknownReasonSummary(unknownInputCalls);
  const outputUnknownLabel =
    showCostRow && unknownOutputCalls.length > 0 && sameCalls(unknownOutputCalls, unknownCostCalls)
      ? null
      : traceUnknownReasonSummary(unknownOutputCalls);
  const costUnknownLabel = traceUnknownReasonSummary(unknownCostCalls);
  return (
    <dl className="trace-summary" aria-label={'실행 요약'}>
      <div data-row="calls">
        <dt>{'실행'}</dt>
        <dd>
          <span className="trace-meta">
            <span>{`모델 ${formatNumber(calls.length)}회`}</span>
            {tools > 0 && <span>{`도구 ${formatNumber(tools)}회`}</span>}
            {totals.internalModelCalls.reported > 0 && (
              <span>{`내부 호출 ${formatNumber(totals.internalModelCalls.value)}회`}</span>
            )}
          </span>
          {kinds.length > 1 && (
            <small className="trace-meta trace-summary-kinds">
              {kinds.map((item) => (
                <span key={item.kind}>
                  {`${traceKindLabel(item.kind)} ${formatNumber(Number(item.count))}`}
                </span>
              ))}
            </small>
          )}
        </dd>
      </div>
      <div data-row="input">
        <dt>
          <span>{'누적 입력'}</span>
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
        <dd>
          <UsageAmount amount={totals.inputTokens} unknownLabel={inputUnknownLabel} />
          <UsageShare label="캐시" part={totals.cachedInputTokens} whole={totals.inputTokens} />
        </dd>
      </div>
      <div data-row="output">
        <dt>{'누적 출력'}</dt>
        <dd>
          <UsageAmount amount={totals.outputTokens} unknownLabel={outputUnknownLabel} />
          <UsageShare label="추론" part={totals.reasoningTokens} whole={totals.outputTokens} />
        </dd>
      </div>
      {showCostRow && (
        <div data-row="cost">
          <dt>{totals.costUsd.reported ? '비용' : '추정 비용'}</dt>
          <dd>
            <span title={costLabel ? formatUsd(cost.usd ?? cost.subtotalUsd) : undefined}>
              {costLabel ?? '미확인'}
            </span>
            {costUnknownLabel && <small>{costUnknownLabel}</small>}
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
    </dl>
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
        <span>{formatUsd(cost.usd)}</span>
      ) : cost.known > 0 ? (
        <span>
          {`${cost.known < 0.00000001 ? formatUsdSubtotal(cost.known) : formatUsd(cost.known)}+`}
        </span>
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
      <span>{formatNumber(value)}</span>
      {part !== null && (part > 0 || label === '캐시') && value > 0 && (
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
                    {call.prefixXray?.diff && (
                      <small
                        className="trace-quiet trace-xray-badge"
                        data-reason={call.prefixXray.diff.reason}
                      >
                        {formatPrefixDiffBadge(call.prefixXray.diff)}
                      </small>
                    )}
                    {call.prefixXray?.startGapMs != null && (
                      <small className="trace-quiet">
                        {`시작 간격 ${formatDurationMs(call.prefixXray.startGapMs)}`}
                        {call.prefixXray.idleGapMs != null
                          ? `, 유휴 ${formatDurationMs(call.prefixXray.idleGapMs)}`
                          : ''}
                      </small>
                    )}
                  </th>
                  <td data-label={'상태'}>
                    <span className="trace-status" data-status={call.status}>
                      {traceStatusLabel(call.status)}
                    </span>
                    {call.tools.length > 0 && (
                      <ul className="trace-tools">
                        {call.tools.map((tool, toolIndex) => (
                          <li
                            key={`${tool.name}:${toolIndex}`}
                            className="trace-meta trace-quiet"
                            data-failed={tool.failed || undefined}
                          >
                            <code>{tool.name}</code>
                            {tool.failed && <span>{traceStatusLabel('error')}</span>}
                            {tool.resultChars !== null && (
                              <span>{`결과 ${formatNumber(Number(tool.resultChars))}자`}</span>
                            )}
                            {tool.elapsedMs !== null && (
                              <span>{formatDurationMs(tool.elapsedMs)}</span>
                            )}
                          </li>
                        ))}
                      </ul>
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
                      {call.firstTextMs !== null ? (
                        <small className="trace-quiet">
                          {`TTFT ${formatDurationMs(call.firstTextMs)}`}
                        </small>
                      ) : (
                        call.firstByteMs !== null && (
                          <small className="trace-quiet">
                            {`첫 응답 ${formatDurationMs(call.firstByteMs)}`}
                          </small>
                        )
                      )}
                      {call.firstThoughtMs !== null && (
                        <small className="trace-quiet">
                          {`첫 생각 ${formatDurationMs(call.firstThoughtMs)}`}
                        </small>
                      )}
                      {call.streamMs !== null && (
                        <small className="trace-quiet">
                          {`스트림 ${formatDurationMs(call.streamMs)}`}
                        </small>
                      )}
                    </td>
                  )}
                  <td data-label={'추정 비용'} className="trace-number trace-cost">
                    <CallCost call={call} whole={whole} />
                  </td>
                  {reported && (
                    <td data-label={'보고 비용'} className="trace-number">
                      {call.costUsd === null ? <Absent /> : <span>{formatUsd(call.costUsd)}</span>}
                    </td>
                  )}
                  <td className="trace-action">
                    <button
                      type="button"
                      className="secondary"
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
                        {(attempt) => (
                          <AttemptDetail
                            attempt={attempt}
                            label={kindLabel}
                            xray={call.prefixXray}
                            cachedInputTokens={call.cachedInputTokens}
                            timing={{
                              elapsedMs: call.elapsedMs,
                              firstByteMs: call.firstByteMs,
                              firstTextMs: call.firstTextMs,
                              firstThoughtMs: call.firstThoughtMs,
                              streamMs: call.streamMs,
                            }}
                          />
                        )}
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
  return (
    <div className="trace-footer">
      <div className="trace-footer-row">
        <span className="trace-footer-id">
          <span>{'ID'}</span>
          <code>{id}</code>
        </span>
        {raw && (
          <span className="trace-footer-actions">
            <button
              type="button"
              className="secondary"
              aria-expanded={open}
              onClick={() => setOpen((old) => !old)}
            >
              {open ? '원본 JSON 숨기기' : '원본 JSON 보기'}
            </button>
            <CopyTextButton
              text={raw}
              label={'복사'}
              copiedLabel={'복사됨'}
              onFailure={onCopyFailed}
            />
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

function ChatUsageTotals({
  calls,
  revision,
}: {
  calls: readonly ChatTraceCall[];
  revision: number | string;
}) {
  const outside = calls.filter((call) => call.sceneRunId === null);
  const xrayCalls = calls.filter(
    (call) =>
      call.status !== 'mock' &&
      (call.prefixXray !== undefined ||
        call.firstTextMs !== null ||
        call.cachedInputTokens !== null)
  );
  const kinds = TRACE_CALL_KINDS.flatMap((kind) => {
    const selected = calls.filter((call) => call.kind === kind);
    return selected.length ? [{ kind, selected }] : [];
  });
  const reported = calls.some((call) => call.costUsd !== null);
  if (!calls.length) return <TraceSummary calls={calls} />;
  return (
    <div className="trace-chat-usage">
      <TraceSummary calls={calls} />
      <section className="trace-chat-section">
        <h4>{'역할별 합계'}</h4>
        <div className="trace-calls trace-totals">
          <table aria-label={'역할별 합계'}>
            <thead>
              <tr>
                <th scope="col">{'호출'}</th>
                <th scope="col" className="trace-number">
                  {'전송 시도'}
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
              {kinds.map(({ kind, selected }) => {
                const totals = traceUsageTotals(selected);
                const cost = traceCostSummary(
                  sumTraceCosts(selected.map((call) => ({ ...call, costUsd: null })))
                );
                return (
                  <tr key={kind} data-kind={kind}>
                    <th scope="row">{traceKindLabel(kind)}</th>
                    <td data-label={'전송 시도'} className="trace-number">
                      {formatNumber(selected.length)}
                    </td>
                    <td data-label={'입력'} className="trace-number">
                      <UsageAmount
                        amount={totals.inputTokens}
                        unknownLabel={traceUnknownReasonSummary(
                          selected.filter((call) => call.inputTokens === null)
                        )}
                      />
                    </td>
                    <td data-label={'출력'} className="trace-number">
                      <UsageAmount
                        amount={totals.outputTokens}
                        unknownLabel={traceUnknownReasonSummary(
                          selected.filter((call) => call.outputTokens === null)
                        )}
                      />
                    </td>
                    <td data-label={'추정 비용'} className="trace-number">
                      {cost ?? <Absent />}
                    </td>
                    {reported && (
                      <td data-label={'보고 비용'} className="trace-number">
                        <UsageAmount
                          amount={totals.costUsd}
                          format={totals.costUsd.unknown ? formatUsdSubtotal : formatUsdSummary}
                        />
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      {xrayCalls.length > 0 && (
        <details className="trace-chat-section trace-xray-section" data-testid="chat-cache-xray">
          <summary>{`프롬프트 캐시 및 지연 X-Ray (${formatNumber(xrayCalls.length)}회)`}</summary>
          <div className="trace-calls trace-totals">
            <table aria-label={'프롬프트 캐시 및 지연 X-Ray'}>
              <thead>
                <tr>
                  <th scope="col">{'호출'}</th>
                  <th scope="col" className="trace-number">
                    {'캐시율'}
                  </th>
                  <th scope="col" className="trace-number">
                    {'TTFT / 소요'}
                  </th>
                  <th scope="col" className="trace-number">
                    {'시작 / 유휴 간격'}
                  </th>
                  <th scope="col">{'직전 대비 프리픽스'}</th>
                </tr>
              </thead>
              <tbody>
                {xrayCalls.map((call) => {
                  const diff = call.prefixXray?.diff ?? null;
                  return (
                    <tr key={`xray:${call.id}`} data-attempt-id={call.id}>
                      <th scope="row">
                        <span className="trace-call-name">{traceKindLabel(call.kind)}</span>
                        <small className="trace-quiet trace-call-model">{call.modelId}</small>
                      </th>
                      <td data-label={'캐시율'} className="trace-number">
                        {call.inputTokens !== null &&
                        call.inputTokens > 0 &&
                        call.cachedInputTokens !== null ? (
                          <>
                            <span>{formatShare(call.cachedInputTokens, call.inputTokens)}</span>
                            <small className="trace-quiet">
                              {`${formatNumber(call.cachedInputTokens)} / ${formatNumber(call.inputTokens)}`}
                            </small>
                          </>
                        ) : (
                          <Absent />
                        )}
                      </td>
                      <td data-label={'TTFT / 소요'} className="trace-number">
                        {call.firstTextMs !== null ? (
                          <span>{formatDurationMs(call.firstTextMs)}</span>
                        ) : call.firstByteMs !== null ? (
                          <span>{formatDurationMs(call.firstByteMs)}</span>
                        ) : (
                          <Absent />
                        )}
                        {call.elapsedMs !== null && (
                          <small className="trace-quiet">
                            {`전체 ${formatDurationMs(call.elapsedMs)}`}
                          </small>
                        )}
                      </td>
                      <td data-label={'시작 / 유휴 간격'} className="trace-number">
                        {call.prefixXray?.startGapMs != null ? (
                          <span>{formatDurationMs(call.prefixXray.startGapMs)}</span>
                        ) : (
                          <Absent />
                        )}
                        {call.prefixXray?.idleGapMs != null && (
                          <small className="trace-quiet">
                            {`유휴 ${formatDurationMs(call.prefixXray.idleGapMs)}`}
                          </small>
                        )}
                      </td>
                      <td data-label={'직전 대비 프리픽스'}>
                        {diff ? (
                          <>
                            <span className="trace-xray-badge" data-reason={diff.reason}>
                              {`${formatShare(diff.matchedBytes, diff.currentBytes)} (${prefixDiffReasonLabel(diff.reason)})`}
                            </span>
                            {diff.divergedAtIndex !== null && (
                              <small className="trace-quiet">
                                {`#${formatNumber(diff.divergedAtIndex + 1)} ${formatPrefixBlockLabel(diff.divergedBlockId ?? diff.previousBlockId, diff.divergedKey ?? diff.previousKey)}`}
                              </small>
                            )}
                          </>
                        ) : call.prefixXray ? (
                          <span className="trace-quiet">{'해시 미기록'}</span>
                        ) : (
                          <span className="trace-quiet">{'첫 호출'}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {outside.length > 0 && (
        <section className="trace-chat-section">
          <h4>{`장면에 속하지 않은 호출 (${formatNumber(Number(outside.length))}회)`}</h4>
          <TraceCallTable
            calls={outside}
            revision={revision}
            label={`장면에 속하지 않은 호출 (${formatNumber(Number(outside.length))}회)`}
          />
        </section>
      )}
    </div>
  );
}
