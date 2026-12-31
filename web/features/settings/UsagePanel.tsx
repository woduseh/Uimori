import { formatNumber, formatDate } from '../../lib/format.js';

import { toUiMessage } from '../../lib/api-errors.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { useEffect, useState } from 'react';
import { CalendarDays, Download } from 'lucide-react';
import type { InputSuggestionStats, UsageReport, UsageTotals } from '#contracts';
import { usageKindLabel } from '../../lib/builtin-labels.js';
import { personalWorkspaceEndpoints } from '#contracts';
import { callEndpoint } from '../../lib/api.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { UsageChart } from './UsageChart.js';
import {
  exactCost,
  knownCost,
  usageCompact,
  usageCost,
  usageNumber,
  usagePeriod,
  validUsageRange,
} from '../../lib/usage-display.js';
import './usage-report.css';
import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '../../lib/query-client.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { EmptyState } from '../../ui/EmptyState.js';

type Row = UsageTotals & { id: string; label: string; detail?: string };
function TotalsTable({ rows, label }: { rows: Row[]; label: string }) {
  return (
    <div className="usage-table-wrap">
      <table aria-label={label}>
        <thead>
          <tr>
            <th scope="col">{label}</th>
            <th scope="col">{'호출'}</th>
            <th scope="col">{'토큰'}</th>
            <th scope="col">{'비용'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => (
            <tr key={item.id}>
              <th scope="row">
                {item.label}
                {item.detail && <small>{item.detail}</small>}
              </th>
              <td>{usageNumber(item.calls)}</td>
              <td
                title={`입력 ${usageNumber(item.inputTokens)}, 출력 ${usageNumber(item.outputTokens)}`}
              >
                {item.calls === item.unknownInputCalls && item.calls === item.unknownOutputCalls
                  ? '미확인'
                  : usageCompact(item.inputTokens + item.outputTokens)}
                <small>
                  {`입력 ${
                    item.calls === item.unknownInputCalls
                      ? '미확인'
                      : usageCompact(item.inputTokens)
                  }, 출력 ${
                    item.calls === item.unknownOutputCalls
                      ? '미확인'
                      : usageCompact(item.outputTokens)
                  }`}
                </small>
                {(item.unknownInputCalls > 0 || item.unknownOutputCalls > 0) && (
                  <small>
                    {`미확인: ${Number(item.unknownInputCalls) === 0 ? '' : `입력 ${formatNumber(Number(item.unknownInputCalls))}회`}${Number(item.unknownInputCalls) === 0 ? '' : `${Number(item.unknownOutputCalls) === 0 ? '' : ', '}`}${Number(item.unknownOutputCalls) === 0 ? '' : `출력 ${formatNumber(Number(item.unknownOutputCalls))}회`}`}
                  </small>
                )}
              </td>
              <td title={exactCost(item)}>
                {usageCost(item)}
                {item.unknownCostCalls > 0 && (
                  <small>{`미확인 ${formatNumber(Number(item.unknownCostCalls))}회`}</small>
                )}
                {item.partialCalls > 0 && (
                  <small>{`부분 추정 ${formatNumber(Number(item.partialCalls))}회`}</small>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <EmptyState title={'선택한 기간에 기록이 없어요.'} />}
    </div>
  );
}
export function UsagePanel({
  connections = [],
  active = true,
}: {
  connections?: { id: string; title: string }[];
  active?: boolean;
}) {
  const [range, setRange] = useState(() => usagePeriod('calendar'));
  const [draft, setDraft] = useState(range);
  const [period, setPeriod] = useState<'today' | 'week' | 'month' | 'calendar' | 'custom'>(
    'calendar'
  );
  useEffect(() => {
    if (
      period !== 'custom' ||
      !validUsageRange(draft) ||
      (draft.from === range.from && draft.to === range.to)
    )
      return;
    const timer = setTimeout(() => setRange(draft), 300);
    return () => clearTimeout(timer);
  }, [period, draft, range.from, range.to]);
  const usageQuery = useQuery<UsageReport>({
    queryKey: queryKeys.usage(range.from, range.to),
    queryFn: ({ signal }) =>
      callEndpoint(
        personalWorkspaceEndpoints.readUsage,
        { from: range.from, to: range.to },
        signal
      ),
    enabled: active,
    staleTime: 0,
  });
  const suggestionStatsQuery = useQuery<InputSuggestionStats>({
    queryKey: queryKeys.inputSuggestionStats,
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.readInputSuggestionStats, {}, signal),
    enabled: active,
    staleTime: 0,
  });
  const suggestionStats = suggestionStatsQuery.data;
  const suggestionTotalEvents = suggestionStats
    ? suggestionStats.shown +
      suggestionStats.sent +
      suggestionStats.edited +
      suggestionStats.dismissed +
      suggestionStats.discarded
    : 0;
  const suggestionAccepted = suggestionStats ? suggestionStats.sent + suggestionStats.edited : 0;
  const suggestionAcceptRate =
    suggestionStats && suggestionStats.shown > 0
      ? formatNumber(Math.min(1, suggestionAccepted / suggestionStats.shown), {
          style: 'percent',
          maximumFractionDigits: 0,
        })
      : null;
  const busy = usageQuery.isFetching;
  const retry = () => {
    void usageQuery.refetch();
  };
  function choose(kind: Exclude<typeof period, 'custom'>) {
    const next = usagePeriod(kind);
    setPeriod(kind);
    setRange(next);
    setDraft(next);
  }
  const current = usageQuery.data ?? null;
  const error = usageQuery.error ? toUiMessage(usageQuery.error) : null;
  const invalid = period === 'custom' && !validUsageRange(draft);
  const exports = (group: string) =>
    `/api/usage/export?${new URLSearchParams({ ...range, group })}`;
  const rows: Row[] = (current?.models ?? []).map((item) => ({
    ...item,
    id: JSON.stringify([item.connectionId, item.modelId]),
    label: item.modelId,
    detail:
      connections.find((connection) => connection.id === item.connectionId)?.title ??
      '연결 정보 없음',
  }));
  const totalCost = current ? knownCost(current.totals) : 0;
  return (
    <section className="usage-panel" aria-label={'작업실 사용량'}>
      <div className="usage-toolbar">
        <SegmentedControl
          label={'사용량 조회 기간'}
          scroll
          value={period}
          options={[
            { value: 'today', label: '오늘' },
            { value: 'week', label: '7일' },
            { value: 'month', label: '30일' },
            { value: 'calendar', label: '이번 달' },
            { value: 'custom', label: '직접 선택', icon: CalendarDays },
          ]}
          onChange={(next) => {
            if (next === 'custom') {
              setPeriod('custom');
              setDraft(range);
            } else choose(next);
          }}
        />
        <div className="usage-toolbar-actions">
          {current && !busy && !error && (
            <ActionMenu label={'CSV 내보내기'} icon={Download}>
              {(
                [
                  ['model', '모델별'],
                  ['day', '일별'],
                  ['kind', '용도별'],
                ] as const
              ).map(([group, label]) => (
                <a key={group} href={exports(group)} download>
                  <Download size={16} aria-hidden="true" /> {label} CSV
                </a>
              ))}
            </ActionMenu>
          )}
        </div>
      </div>
      {period === 'custom' && (
        <form
          className="usage-range"
          onSubmit={(event) => {
            event.preventDefault();
            if (!invalid) setRange(draft);
          }}
        >
          <label>
            {'시작일'}{' '}
            <input
              type="date"
              value={draft.from}
              required
              aria-invalid={invalid}
              onChange={(event) => setDraft({ ...draft, from: event.target.value })}
              onBlur={() => {
                if (validUsageRange(draft)) setRange(draft);
              }}
            />
          </label>
          <label>
            {'종료일'}{' '}
            <input
              type="date"
              value={draft.to}
              required
              aria-invalid={invalid}
              onChange={(event) => setDraft({ ...draft, to: event.target.value })}
              onBlur={() => {
                if (validUsageRange(draft)) setRange(draft);
              }}
            />
          </label>
        </form>
      )}
      {invalid && (
        <p role="alert" className="error">
          {'시작일과 종료일을 확인해 주세요.'}
        </p>
      )}
      <p className="usage-period-label">
        {`${formatDate(new Date(range.from + 'T00:00:00+09:00'), { timeZone: 'Asia/Seoul' })} — ${formatDate(new Date(range.to + 'T00:00:00+09:00'), { timeZone: 'Asia/Seoul' })} (한국 시간)`}
      </p>
      {!current && (
        <LoadingState
          loading={busy}
          error={error}
          label={'사용량을 불러오는 중이에요…'}
          errorLabel={'사용량을 불러오지 못했어요.'}
          onRetry={retry}
        />
      )}
      {current && busy && (
        <LoadingState presentation="inline" label={'사용량을 새로 불러오는 중이에요…'} />
      )}
      {current && error && (
        <NoticeBanner
          tone="error"
          actions={
            <button type="button" className="secondary" disabled={busy} onClick={retry}>
              {'다시 불러오기'}
            </button>
          }
        >
          <p>{'새로고침하지 못했어요. 이전 결과를 표시해요.'}</p>
          <p>{error}</p>
        </NoticeBanner>
      )}
      {current && (
        <div className="usage-results" aria-busy={busy}>
          <div className="usage-cards">
            <section aria-label={'사용 비용'}>
              <h4>{'사용 비용'}</h4>
              <strong title={exactCost(current.totals)}>{usageCost(current.totals)}</strong>
              {(current.totals.unknownCostCalls > 0 || current.totals.partialCalls > 0) && (
                <small className="usage-incomplete">
                  {`${Number(current.totals.unknownCostCalls) === 0 ? '' : `미확인 ${formatNumber(Number(current.totals.unknownCostCalls))}회`}${Number(current.totals.unknownCostCalls) === 0 ? '' : `${Number(current.totals.partialCalls) === 0 ? '' : ', '}`}${Number(current.totals.partialCalls) === 0 ? '' : `부분 추정 ${formatNumber(Number(current.totals.partialCalls))}회`}`}
                </small>
              )}
            </section>
            <section aria-label={'호출'}>
              <h4>{'호출'}</h4>
              <strong>{usageNumber(current.totals.calls)}</strong>
              {current.totals.runningCalls > 0 && (
                <small>
                  {`진행 중 ${formatNumber(Number(current.totals.runningCalls))}회 포함`}
                </small>
              )}
            </section>
            <section aria-label={'확인된 토큰'}>
              <h4>{'확인된 토큰'}</h4>
              <strong
                title={`입력 ${usageNumber(current.totals.inputTokens)}, 출력 ${usageNumber(current.totals.outputTokens)}`}
              >
                {current.totals.calls > 0 &&
                current.totals.calls === current.totals.unknownInputCalls &&
                current.totals.calls === current.totals.unknownOutputCalls
                  ? '미확인'
                  : usageCompact(current.totals.inputTokens + current.totals.outputTokens)}
              </strong>
              <small>
                {`입력 ${
                  current.totals.calls > 0 &&
                  current.totals.calls === current.totals.unknownInputCalls
                    ? '미확인'
                    : usageCompact(current.totals.inputTokens)
                }, 출력 ${
                  current.totals.calls > 0 &&
                  current.totals.calls === current.totals.unknownOutputCalls
                    ? '미확인'
                    : usageCompact(current.totals.outputTokens)
                }`}
              </small>
              {(current.totals.unknownInputCalls > 0 || current.totals.unknownOutputCalls > 0) && (
                <small>
                  {`미확인: ${Number(current.totals.unknownInputCalls) === 0 ? '' : `입력 ${formatNumber(Number(current.totals.unknownInputCalls))}회`}${Number(current.totals.unknownInputCalls) === 0 ? '' : `${Number(current.totals.unknownOutputCalls) === 0 ? '' : ', '}`}${Number(current.totals.unknownOutputCalls) === 0 ? '' : `출력 ${formatNumber(Number(current.totals.unknownOutputCalls))}회`}`}
                </small>
              )}
            </section>
          </div>
          {current.totals.calls === 0 ? (
            <EmptyState role="status" title={'선택한 기간에 기록이 없어요.'} />
          ) : (
            <>
              <UsageChart key={`${current.from}:${current.to}`} report={current} />
              <section className="usage-models" aria-label={'모델별 비용'}>
                <header className="usage-section-heading">
                  <h3>{'모델별 비용'}</h3>
                </header>
                {rows.slice(0, 5).map((item) => (
                  <div className="usage-model-row" key={item.id}>
                    <div className="usage-model-name">
                      <strong title={item.label}>{item.label}</strong>
                      <small>{`${item.detail ?? ''}, ${formatNumber(Number(item.calls))}회`}</small>
                    </div>
                    <div className="usage-model-meter" aria-hidden="true">
                      <span
                        style={{
                          width: `${totalCost > 0 ? (knownCost(item) / totalCost) * 100 : 0}%`,
                        }}
                      />
                    </div>
                    <div className="usage-model-cost" title={exactCost(item)}>
                      <strong>{usageCost(item)}</strong>
                      <small>
                        {totalCost > 0 && knownCost(item) > 0
                          ? formatNumber(knownCost(item) / totalCost, {
                              style: 'percent',
                              minimumFractionDigits: 1,
                              maximumFractionDigits: 1,
                            })
                          : '—'}
                        {item.unknownCostCalls || item.partialCalls ? ', 일부 미확인' : ''}
                      </small>
                    </div>
                  </div>
                ))}
                {!rows.length && <EmptyState title={'선택한 기간에 기록이 없어요.'} />}
              </section>
              <details className="usage-section">
                <summary>
                  {'모델별 상세'} <span>{`${formatNumber(Number(rows.length))}개`}</span>
                </summary>
                <TotalsTable label={'모델'} rows={rows} />
              </details>
              <details className="usage-section">
                <summary>{'일별 및 용도별 상세'}</summary>
                <h4>{'일별'}</h4>
                <TotalsTable
                  label={'날짜'}
                  rows={current.days.map((item) => ({
                    ...item,
                    id: item.day,
                    label: formatDate(new Date(item.day + 'T00:00:00+09:00'), {
                      timeZone: 'Asia/Seoul',
                    }),
                  }))}
                />
                <h4>{'용도별'}</h4>
                <TotalsTable
                  label={'용도'}
                  rows={current.kinds.map((item) => ({
                    ...item,
                    id: item.kind,
                    label: usageKindLabel(item.kind),
                  }))}
                />
              </details>
            </>
          )}
          {new Date(`${current.from}T00:00:00+09:00`) < new Date(current.coverageSince) && (
            <p className="usage-note">
              {`상세 집계 시작: ${formatDate(new Date(current.coverageSince), { timeZone: 'Asia/Seoul' })}`}
            </p>
          )}
          {current.undated.calls > 0 && (
            <p className="usage-note">
              {`시각 미확인 ${formatNumber(Number(current.undated.calls))}회, ${usageCost(current.undated)}는 기간 합계에서 제외했어요.`}
            </p>
          )}
        </div>
      )}
      {suggestionStats && suggestionTotalEvents > 0 && (
        <section
          className="usage-section usage-suggestion-stats"
          aria-label={'다음 입력 제안 누적 기록'}
        >
          <div className="usage-suggestion-stats-header">
            <h4>{'다음 입력 제안 누적 기록'}</h4>
            {suggestionAcceptRate && (
              <span>{`채택 ${formatNumber(suggestionAccepted)} / ${formatNumber(suggestionStats.shown)} (${suggestionAcceptRate})`}</span>
            )}
          </div>
          <p className="usage-note">
            {`표시 ${formatNumber(suggestionStats.shown)}회, 그대로 전송 ${formatNumber(suggestionStats.sent)}회, 수정 후 전송 ${formatNumber(suggestionStats.edited)}회, 닫거나 지움 ${formatNumber(suggestionStats.dismissed)}회, 표시 전 폐기 ${formatNumber(suggestionStats.discarded)}회`}
          </p>
        </section>
      )}
    </section>
  );
}
