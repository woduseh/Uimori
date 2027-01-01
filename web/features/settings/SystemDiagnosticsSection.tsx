import {
  personalWorkspaceEndpoints,
  type RequestMetricsReport,
  type RouteMetric,
} from '#contracts';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { callEndpoint } from '../../lib/api.js';
import { toUiMessage } from '../../lib/api-errors.js';
import { formatNumber } from '../../lib/format.js';
import { queryKeys } from '../../lib/query-client.js';
import { EmptyState } from '../../ui/EmptyState.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SegmentedControl } from '../../ui/SegmentedControl.js';
import { ExpandIcon, RefreshIcon } from '../../ui/ui-icons.js';
import './system-diagnostics.css';

export type { RouteMetric };

export type DiagnosticsRouteSort = 'count' | 'p95' | 'sqlMs' | 'errors';

export function sortDiagnosticsRoutes(
  routes: readonly RouteMetric[],
  sort: DiagnosticsRouteSort
): RouteMetric[] {
  const rank = (value: number | null) => value ?? -1;
  return [...routes].sort((left, right) => {
    if (sort === 'p95') {
      return (
        rank(right.durationMs.p95) - rank(left.durationMs.p95) ||
        rank(right.durationMs.max) - rank(left.durationMs.max) ||
        right.count - left.count
      );
    }
    if (sort === 'sqlMs') {
      return (
        rank(right.sqlMs.p95) - rank(left.sqlMs.p95) ||
        rank(right.sqlStatements.p95) - rank(left.sqlStatements.p95) ||
        right.count - left.count
      );
    }
    if (sort === 'errors') {
      return (
        right.errors - left.errors ||
        rank(right.durationMs.p95) - rank(left.durationMs.p95) ||
        right.count - left.count
      );
    }
    return right.count - left.count || rank(right.durationMs.p95) - rank(left.durationMs.p95);
  });
}

function formatMs(value: number | null): string {
  if (value === null) return '–';
  if (value < 1000) return `${formatNumber(value, { maximumFractionDigits: 1 })}ms`;
  return `${formatNumber(value / 1000, { maximumFractionDigits: 2 })}초`;
}

function formatBytes(value: number | null): string {
  if (value === null) return '–';
  if (value < 1024) return `${formatNumber(value)}B`;
  if (value < 1024 * 1024) return `${formatNumber(value / 1024, { maximumFractionDigits: 1 })}KB`;
  return `${formatNumber(value / (1024 * 1024), { maximumFractionDigits: 2 })}MB`;
}

export function SystemDiagnosticsSection({ active = true }: { active?: boolean }) {
  const [sortBy, setSortBy] = useState<DiagnosticsRouteSort>('count');
  const [routesOpen, setRoutesOpen] = useState(false);
  const query = useQuery<RequestMetricsReport>({
    queryKey: queryKeys.diagnosticsMetrics,
    queryFn: ({ signal }) =>
      callEndpoint(personalWorkspaceEndpoints.readDiagnosticsMetrics, undefined, signal),
    enabled: active,
    staleTime: 0,
  });

  const data = query.data ?? null;
  const error = query.error ? toUiMessage(query.error) : null;
  const busy = query.isFetching;
  const sortedRoutes = useMemo(
    () => sortDiagnosticsRoutes(data?.routes ?? [], sortBy),
    [data?.routes, sortBy]
  );
  const totalErrors = (data?.routes ?? []).reduce((sum, route) => sum + route.errors, 0);
  const slowestP95 = (data?.routes ?? []).reduce<number | null>((slowest, route) => {
    const candidate = route.durationMs.p95;
    if (candidate === null) return slowest;
    return slowest === null ? candidate : Math.max(slowest, candidate);
  }, null);

  return (
    <section
      className="diagnostics-panel"
      data-testid="system-diagnostics-metrics"
      aria-label={'서버 및 SQL 진단'}
    >
      <header className="diagnostics-toolbar">
        <p className="diagnostics-note">
          {'최근 API 요청의 응답 지연과 SQLite 쿼리 통계를 라우트별로 집계해요.'}
        </p>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void query.refetch()}
        >
          <RefreshIcon size={14} aria-hidden="true" />
          <span>{busy ? '불러오는 중…' : '새로고침'}</span>
        </button>
      </header>

      {!data && (
        <LoadingState
          presentation="inline"
          loading={busy}
          error={error}
          label={'서버 및 SQL 지표를 불러오는 중이에요…'}
          errorLabel={'서버 및 SQL 지표를 불러오지 못했어요.'}
          onRetry={() => void query.refetch()}
        />
      )}

      {data && error && (
        <NoticeBanner tone="error">
          <p>{error}</p>
        </NoticeBanner>
      )}

      {data && (
        <>
          <div className="diagnostics-cards">
            <section aria-label={'수집 표본'}>
              <h4>{'수집 표본'}</h4>
              <strong>{formatNumber(data.samples)}</strong>
              <small>{`최근 최대 ${formatNumber(data.capacity)}건 기준`}</small>
            </section>
            <section aria-label={'최대 p95 지연'}>
              <h4>{'최대 p95 지연'}</h4>
              <strong>{formatMs(slowestP95)}</strong>
              <small>{`${formatNumber(data.routes.length)}개 라우트`}</small>
            </section>
            <section aria-label={'오류 응답'}>
              <h4>{'오류 응답 (4xx/5xx)'}</h4>
              <strong className={totalErrors > 0 ? 'is-warning' : undefined}>
                {formatNumber(totalErrors)}
              </strong>
              <small>{'최근 수집 범위 기준'}</small>
            </section>
          </div>

          <details
            className="settings-disclosure-panel diagnostics-disclosure"
            data-testid="diagnostics-routes-disclosure"
            open={routesOpen}
            onToggle={(event) => setRoutesOpen(event.currentTarget.open)}
          >
            <summary>
              <ExpandIcon size={16} className="settings-disclosure-chevron" aria-hidden="true" />
              <span>{'라우트별 응답 지연과 SQL 통계'}</span>
              <span className="settings-disclosure-summary-meta">
                <span>{`${formatNumber(data.routes.length)}개 라우트`}</span>
                {totalErrors > 0 && (
                  <span className="is-warning">{`오류 ${formatNumber(totalErrors)}건`}</span>
                )}
              </span>
            </summary>
            <div className="settings-disclosure-body">
              {data.routes.length > 0 && (
                <div className="diagnostics-controls">
                  <SegmentedControl
                    label={'라우트 정렬 기준'}
                    size="compact"
                    scroll
                    testId="diagnostics-route-sort"
                    value={sortBy}
                    options={[
                      { value: 'count', label: '호출순' },
                      { value: 'p95', label: 'p95 지연순' },
                      { value: 'sqlMs', label: 'SQL 시간순' },
                      { value: 'errors', label: '오류순' },
                    ]}
                    onChange={setSortBy}
                  />
                </div>
              )}

              <div className="diagnostics-table-wrap">
                {data.routes.length > 0 ? (
                  <table aria-label={'라우트별 지연과 SQL 통계'}>
                    <thead>
                      <tr>
                        <th scope="col">{'라우트'}</th>
                        <th scope="col">{'호출'}</th>
                        <th scope="col">{'지연 (p50 / p95 / max)'}</th>
                        <th scope="col">{'SQL (쿼리 / 시간 p95)'}</th>
                        <th scope="col">{'응답 크기'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRoutes.map((route) => (
                        <tr key={`${route.method}:${route.route}`}>
                          <th scope="row">
                            <span className="diagnostics-route-cell">
                              <code className="diagnostics-route-method">{route.method}</code>
                              <code className="diagnostics-route-path">{route.route}</code>
                            </span>
                            {(route.notModified > 0 || route.errors > 0) && (
                              <small className={route.errors > 0 ? 'is-warning' : undefined}>
                                {[
                                  route.notModified > 0
                                    ? `304 ${formatNumber(route.notModified)}회`
                                    : '',
                                  route.errors > 0 ? `오류 ${formatNumber(route.errors)}회` : '',
                                ]
                                  .filter(Boolean)
                                  .join(', ')}
                              </small>
                            )}
                          </th>
                          <td data-label={'호출'}>{formatNumber(route.count)}</td>
                          <td data-label={'지연 (p50 / p95)'}>
                            {`${formatMs(route.durationMs.p50)} / ${formatMs(route.durationMs.p95)}`}
                            <small>{`최대 ${formatMs(route.durationMs.max)}`}</small>
                          </td>
                          <td data-label={'SQL (쿼리 / 시간 p95)'}>
                            {`${route.sqlStatements.p95 === null ? '–' : `${formatNumber(route.sqlStatements.p95)}회`} / ${formatMs(route.sqlMs.p95)}`}
                            <small>{`p50 ${route.sqlStatements.p50 === null ? '–' : `${formatNumber(route.sqlStatements.p50)}회`}, ${formatMs(route.sqlMs.p50)}`}</small>
                          </td>
                          <td data-label={'응답 크기'}>
                            {formatBytes(route.responseBytes.total)}
                            <small>{`p95 ${formatBytes(route.responseBytes.p95)}`}</small>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <div className="diagnostics-empty">
                    <EmptyState title={'아직 수집된 API 지표가 없어요.'} />
                  </div>
                )}
              </div>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
