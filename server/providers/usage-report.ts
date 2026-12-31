import type { FastifyInstance } from 'fastify';
import { personalWorkspaceEndpoints } from '#contracts';
import {
  personalWorkspaceOperations,
  type UsagePeriod,
  type UsageReport,
  type UsageTotals,
  usageExportQuery,
} from '#contracts/operations';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';

const unknownInputSql = '(input_tokens IS NULL OR input_tokens<0)';
const unknownOutputSql = '(output_tokens IS NULL OR output_tokens<0)';
const unknownCostSql =
  "((cost_usd IS NULL OR cost_usd<0) AND NOT COALESCE((estimate_status='estimated' AND estimated_usd>=0) OR (estimate_status='partial' AND estimated_subtotal_usd>=0),0))";
const unreportedUsageSql = `(${unknownInputSql} AND ${unknownOutputSql} AND ${unknownCostSql})`;

export const usageAggregates = `COUNT(*) AS calls,
  COALESCE(SUM(CASE WHEN input_tokens>=0 THEN input_tokens END),0) AS inputTokens,
  COALESCE(SUM(CASE WHEN output_tokens>=0 THEN output_tokens END),0) AS outputTokens,
  COALESCE(SUM(${unknownInputSql}),0) AS unknownInputCalls,
  COALESCE(SUM(${unknownOutputSql}),0) AS unknownOutputCalls,
  COALESCE(SUM(CASE WHEN cost_usd>=0 THEN cost_usd ELSE 0 END),0) AS reportedUsd,
  COALESCE(SUM(CASE WHEN (cost_usd IS NULL OR cost_usd<0) AND estimate_status='estimated' AND estimated_usd>=0 THEN estimated_usd ELSE 0 END),0) AS estimatedUsd,
  COALESCE(SUM(CASE WHEN (cost_usd IS NULL OR cost_usd<0) AND estimate_status='partial' AND estimated_subtotal_usd>=0 THEN estimated_subtotal_usd ELSE 0 END),0) AS partialUsd,
  COALESCE(SUM((cost_usd IS NULL OR cost_usd<0) AND estimate_status='partial' AND estimated_subtotal_usd>=0),0) AS partialCalls,
  COALESCE(SUM(${unknownCostSql}),0) AS unknownCostCalls,
  COALESCE(SUM(status='running'),0) AS runningCalls,
  COALESCE(SUM(${unreportedUsageSql} AND status='refused'),0) AS unreportedRefusedCalls,
  COALESCE(SUM(${unreportedUsageSql} AND status='cancelled'),0) AS unreportedCancelledCalls,
  COALESCE(SUM(${unreportedUsageSql} AND status IN ('error','partial')),0) AS unreportedErrorCalls`;

const USAGE_TIME_ZONE = 'Asia/Seoul';
const USAGE_UTC_OFFSET_HOURS = 9;
const usageOffset = `+${String(USAGE_UTC_OFFSET_HOURS).padStart(2, '0')}:00`;

function calendarFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function formatCalendarDate(ms: number, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(ms);
  const year = parts.find((part) => part.type === 'year')!.value;
  const month = parts.find((part) => part.type === 'month')!.value;
  const day = parts.find((part) => part.type === 'day')!.value;
  return `${year}-${month}-${day}`;
}

function localMidnightUtcIso(calendarDate: string, timeZone: string): string {
  const [year, month, day] = calendarDate.split('-').map(Number);
  const targetUtc = Date.UTC(year!, month! - 1, day!, 0, 0, 0);
  const partsFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const parts = partsFormatter.formatToParts(new Date(guess));
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)!.value);
    const localAsUtc = Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour') === 24 ? 0 : part('hour'),
      part('minute'),
      part('second')
    );
    const diff = localAsUtc - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess).toISOString();
}

function nextCalendarDate(calendarDate: string): string {
  const next = new Date(Date.parse(`${calendarDate}T00:00:00.000Z`) + 86400_000);
  return next.toISOString().slice(0, 10);
}

export function usageReportDate(at: string, timeZone = USAGE_TIME_ZONE) {
  if (timeZone === USAGE_TIME_ZONE) {
    return {
      date: new Date(Date.parse(at) + USAGE_UTC_OFFSET_HOURS * 3600_000).toISOString().slice(0, 10),
      timeZone: USAGE_TIME_ZONE,
    };
  }
  return {
    date: formatCalendarDate(Date.parse(at), calendarFormatter(timeZone)),
    timeZone,
  };
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function usageDateBounds(
  range: { from?: string; to?: string },
  timeZone = USAGE_TIME_ZONE
): { after?: string; until?: string } {
  const { from, to } = range;
  if (from !== undefined && !validCalendarDate(from))
    throw new HttpError(400, 'Invalid usage start date');
  if (to !== undefined && !validCalendarDate(to))
    throw new HttpError(400, 'Invalid usage end date');
  if (from !== undefined && to !== undefined && from > to)
    throw new HttpError(400, 'Usage start date must not be after end date');
  if (timeZone === USAGE_TIME_ZONE) {
    return {
      ...(from !== undefined
        ? { after: new Date(`${from}T00:00:00${usageOffset}`).toISOString() }
        : {}),
      ...(to !== undefined
        ? { until: new Date(Date.parse(`${to}T00:00:00${usageOffset}`) + 86400_000).toISOString() }
        : {}),
    };
  }
  return {
    ...(from !== undefined ? { after: localMidnightUtcIso(from, timeZone) } : {}),
    ...(to !== undefined ? { until: localMidnightUtcIso(nextCalendarDate(to), timeZone) } : {}),
  };
}

function period({ from, to, timeZone = USAGE_TIME_ZONE }: UsagePeriod) {
  const { after, until } = usageDateBounds({ from, to }, timeZone);
  return { from, to, timeZone, after: after!, until: until! };
}
export const USAGE_BREAKDOWNS = ['days', 'models', 'kinds'] as const;
type Breakdown = (typeof USAGE_BREAKDOWNS)[number];
type SelectedUsageReport = Omit<UsageReport, Breakdown> & Partial<Pick<UsageReport, Breakdown>>;

function emptyTotals(): UsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    unknownInputCalls: 0,
    unknownOutputCalls: 0,
    reportedUsd: 0,
    estimatedUsd: 0,
    partialUsd: 0,
    partialCalls: 0,
    unknownCostCalls: 0,
    runningCalls: 0,
    unreportedRefusedCalls: 0,
    unreportedCancelledCalls: 0,
    unreportedErrorCalls: 0,
  };
}

function aggregateDaysByTimeZone(
  store: Store,
  predicate: string,
  after: string,
  until: string,
  timeZone: string
): UsageReport['days'] {
  type AttemptRow = {
    started_at: string;
    status: string;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_usd: number | null;
    estimate_status: string | null;
    estimated_usd: number | null;
    estimated_subtotal_usd: number | null;
  };
  const rows = store.db
    .prepare(
      `SELECT started_at,status,input_tokens,output_tokens,cost_usd,estimate_status,estimated_usd,estimated_subtotal_usd FROM attempts WHERE ${predicate}`
    )
    .iterate(after, until) as Iterable<AttemptRow>;
  const byDay = new Map<string, UsageTotals>();
  const formatter = calendarFormatter(timeZone);
  for (const row of rows) {
    const day = formatCalendarDate(Date.parse(row.started_at), formatter);
    const bucket = byDay.get(day) ?? emptyTotals();
    bucket.calls++;
    const inputUnknown = !(row.input_tokens !== null && row.input_tokens >= 0);
    const outputUnknown = !(row.output_tokens !== null && row.output_tokens >= 0);
    if (!inputUnknown) bucket.inputTokens += row.input_tokens!;
    else bucket.unknownInputCalls++;
    if (!outputUnknown) bucket.outputTokens += row.output_tokens!;
    else bucket.unknownOutputCalls++;
    let costUnknown = false;
    if (row.cost_usd !== null && row.cost_usd >= 0) {
      bucket.reportedUsd += row.cost_usd;
    } else if (
      row.estimate_status === 'estimated' &&
      row.estimated_usd !== null &&
      row.estimated_usd >= 0
    ) {
      bucket.estimatedUsd += row.estimated_usd;
    } else if (
      row.estimate_status === 'partial' &&
      row.estimated_subtotal_usd !== null &&
      row.estimated_subtotal_usd >= 0
    ) {
      bucket.partialUsd += row.estimated_subtotal_usd;
      bucket.partialCalls++;
    } else {
      bucket.unknownCostCalls++;
      costUnknown = true;
    }
    if (inputUnknown && outputUnknown && costUnknown) {
      if (row.status === 'refused')
        bucket.unreportedRefusedCalls = (bucket.unreportedRefusedCalls ?? 0) + 1;
      else if (row.status === 'cancelled')
        bucket.unreportedCancelledCalls = (bucket.unreportedCancelledCalls ?? 0) + 1;
      else if (row.status === 'error' || row.status === 'partial')
        bucket.unreportedErrorCalls = (bucket.unreportedErrorCalls ?? 0) + 1;
    }
    if (row.status === 'running') bucket.runningCalls++;
    byDay.set(day, bucket);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, totals]) => ({ day, ...totals }));
}

export function usageReport(store: Store, range: UsagePeriod): UsageReport;
export function usageReport(
  store: Store,
  range: UsagePeriod,
  breakdowns: readonly Breakdown[]
): SelectedUsageReport;
export function usageReport(
  store: Store,
  range: UsagePeriod,
  breakdowns: readonly Breakdown[] = USAGE_BREAKDOWNS
): SelectedUsageReport {
  const { from, to, timeZone, after, until } = period(range);
  const predicate = 'is_synthetic=0 AND started_at>=? AND started_at<?';
  const db = store.db;
  return {
    from,
    to,
    timeZone,
    totals: db
      .prepare(`SELECT ${usageAggregates} FROM attempts WHERE ${predicate}`)
      .get(after, until) as UsageTotals,
    ...(breakdowns.includes('days')
      ? {
          days:
            timeZone === USAGE_TIME_ZONE
              ? (db
                  .prepare(
                    `SELECT date(started_at,'+${USAGE_UTC_OFFSET_HOURS} hours') AS day,${usageAggregates} FROM attempts WHERE ${predicate} GROUP BY day ORDER BY day`
                  )
                  .all(after, until) as UsageReport['days'])
              : aggregateDaysByTimeZone(store, predicate, after, until, timeZone),
        }
      : {}),
    ...(breakdowns.includes('models')
      ? {
          models: db
            .prepare(
              `SELECT model_id AS modelId,connection_id AS connectionId,${usageAggregates} FROM attempts WHERE ${predicate} GROUP BY connection_id,model_id ORDER BY reportedUsd+estimatedUsd+partialUsd DESC,calls DESC,connection_id,model_id`
            )
            .all(after, until) as UsageReport['models'],
        }
      : {}),
    ...(breakdowns.includes('kinds')
      ? {
          kinds: db
            .prepare(
              `SELECT usage_kind AS kind,${usageAggregates} FROM attempts WHERE ${predicate} GROUP BY usage_kind ORDER BY calls DESC,usage_kind`
            )
            .all(after, until) as UsageReport['kinds'],
        }
      : {}),
    undated: db
      .prepare(
        `SELECT ${usageAggregates} FROM attempts WHERE is_synthetic=0 AND started_at IS NULL`
      )
      .get() as UsageTotals,
    coverageSince: String(
      db.prepare("SELECT value FROM app_metadata WHERE key='usage-coverage-since'").get()!.value
    ),
  };
}
const USAGE_CSV_HEADERS: readonly string[] = [
  '구분',
  '프로바이더 ID',
  '호출',
  '확인된 입력 토큰',
  '입력 미확인 호출',
  '확인된 출력 토큰',
  '출력 미확인 호출',
  '프로바이더 보고 USD',
  '완전 추정 USD',
  '부분 추정 USD',
  '부분 추정 호출',
  '비용 미확인 호출',
  '진행 중 호출',
];
export function usageCsv(report: UsageReport, group: 'day' | 'model' | 'kind' = 'day'): string {
  const csvCell = (value: unknown) => {
    let text = String(value ?? '');
    if (/^[\s]*[=+\-@]/u.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  const header = USAGE_CSV_HEADERS;
  const row = (label: string, provider: string, item: UsageTotals) =>
    [
      label,
      provider,
      item.calls,
      item.inputTokens,
      item.unknownInputCalls,
      item.outputTokens,
      item.unknownOutputCalls,
      item.reportedUsd,
      item.estimatedUsd,
      item.partialUsd,
      item.partialCalls,
      item.unknownCostCalls,
      item.runningCalls,
    ]
      .map(csvCell)
      .join(',');
  const rows =
    group === 'model'
      ? report.models.map((item) => row(item.modelId, item.connectionId, item))
      : group === 'kind'
        ? report.kinds.map((item) => row(item.kind, '', item))
        : report.days.map((item) => row(item.day, '', item));
  return `\uFEFF${header.map(csvCell).join(',')}\r\n${rows.join('\r\n')}\r\n`;
}
export function usageRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.readUsage,
    personalWorkspaceOperations.readUsage,
    (range) => usageReport(store, range)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/usage/export',
      cache: 'no-store',
      input: usageExportQuery,
    },
    ({ group, ...range }, _request, reply) =>
      reply
        .type('text/csv; charset=utf-8')
        .header(
          'Content-Disposition',
          `attachment; filename="uimori-usage-${range.from}-${range.to}.csv"`
        )
        .send(usageCsv(usageReport(store, range), group))
  );
}
