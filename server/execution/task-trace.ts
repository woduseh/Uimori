import {
  diffPrefixFingerprints,
  parsePrefixFingerprint,
  type PrefixFingerprint,
} from '../../core/prefix-fingerprint.js';
import { providerCacheUsage } from '../../core/provider-cache-usage.js';
import {
  sumTraceCosts,
  traceCallKind,
  traceCostGroup,
  type ChatTraceCall,
  type TraceCall,
  type TraceCallOwner,
  type TracePrefixXray,
  type SceneTokens,
  type TraceCostTotal,
  type TraceToolCall,
} from '../../core/task-trace.js';
import type { Store } from '../store.js';

type Row = Record<string, unknown>;

const object = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown) => (typeof value === 'string' ? value : null);

export function attemptUsageDetails(protocol: unknown, raw: unknown) {
  const details = object(raw);
  const native = object(
    object(details.tokenUsage)[details.tokenUsageBasis === 'last' ? 'last' : 'total']
  );
  return {
    cachedInputTokens:
      providerCacheUsage(protocol, raw)?.readTokens ?? tokenCount(native.cachedInputTokens),
    reasoningTokens: tokenCount(
      object(details.output_tokens_details).reasoning_tokens ??
        object(details.output_tokens_details).thinking_tokens ??
        object(details.completion_tokens_details).reasoning_tokens ??
        details.total_thought_tokens ??
        details.thoughtsTokenCount ??
        native.reasoningOutputTokens
    ),
    internalModelCalls: tokenCount(details.modelCalls),
  };
}

const TRACE_KIND_COLUMNS = `a.role,a.usage_kind,
  json_extract(a.request,'$.judgment.kind') AS judgment_kind,
  json_extract(a.response,'$.executionDiagnostic.purpose') AS diagnostic_purpose`;

export const TRACE_ATTEMPT_COLUMNS = `a.id,a.run_id,a.job_id,${TRACE_KIND_COLUMNS},a.connection_id,a.model_id,a.status,
  a.started_at,a.input_tokens,a.output_tokens,a.cost_usd,a.price_revision,a.error,
  COALESCE(a.estimate_status,json_extract(a.response,'$.estimatedCost.status')) AS estimate_status,
  COALESCE(a.estimated_usd,json_extract(a.response,'$.estimatedCost.usd')) AS estimated_usd,
  COALESCE(a.estimated_subtotal_usd,json_extract(a.response,'$.estimatedCost.subtotalUsd'),0) AS estimated_subtotal_usd`;

const TRACE_PREFIX_COLUMNS = `json_extract(a.response,'$.executionDiagnostic.elapsedMs') AS elapsed_ms,
  json_extract(a.response,'$.executionDiagnostic.finishedAt') AS finished_at,
  json_extract(a.request,'$.prefixFingerprint') AS prefix_fingerprint`;

export const TRACE_DETAIL_COLUMNS = `a.raw_usage,json_extract(a.request,'$.protocol') AS protocol,
  ${TRACE_PREFIX_COLUMNS},
  json_extract(a.response,'$.executionDiagnostic.firstByteMs') AS first_byte_ms,
  json_extract(a.response,'$.executionDiagnostic.firstTextMs') AS first_text_ms,
  json_extract(a.response,'$.executionDiagnostic.firstThoughtMs') AS first_thought_ms,
  json_extract(a.response,'$.executionDiagnostic.streamMs') AS stream_ms`;

function rowKind(row: Row) {
  return traceCallKind({
    usageKind: text(row.usage_kind),
    role: String(row.role),
    judgmentKind: text(row.judgment_kind),
    diagnosticPurpose: text(row.diagnostic_purpose),
  });
}

function parseTimeMs(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRowFingerprint(value: unknown): PrefixFingerprint | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return parsePrefixFingerprint(JSON.parse(value));
  } catch {
    return null;
  }
}

function attachPrefixXray<T extends TraceCall>(rows: readonly Row[], calls: T[]): T[] {
  type Prior = {
    id: string;
    sceneRunId: string | null;
    startedMs: number | null;
    finishedMs: number | null;
    fingerprint: PrefixFingerprint | null;
  };
  const previousByKind = new Map<string, Prior>();
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    if (call.status === 'mock') continue;
    const fingerprint = parseRowFingerprint(rows[i]?.prefix_fingerprint);
    const startedMs = parseTimeMs(call.startedAt);
    const finishedMs =
      parseTimeMs(call.finishedAt) ??
      (startedMs !== null && call.elapsedMs !== null ? startedMs + call.elapsedMs : null);
    const prev = previousByKind.get(call.kind);
    if (prev) {
      const startGapMs =
        startedMs !== null && prev.startedMs !== null && startedMs >= prev.startedMs
          ? Math.round(startedMs - prev.startedMs)
          : null;
      const idleGapMs =
        startedMs !== null && prev.finishedMs !== null && startedMs >= prev.finishedMs
          ? Math.round(startedMs - prev.finishedMs)
          : null;
      const diff =
        prev.fingerprint && fingerprint
          ? diffPrefixFingerprints(prev.fingerprint, fingerprint)
          : null;
      const xray: TracePrefixXray = {
        previousAttemptId: prev.id,
        previousSameRun: call.sceneRunId !== null && call.sceneRunId === prev.sceneRunId,
        startGapMs,
        idleGapMs,
        diff,
      };
      call.prefixXray = xray;
    }
    previousByKind.set(call.kind, {
      id: call.id,
      sceneRunId: call.sceneRunId,
      startedMs,
      finishedMs,
      fingerprint,
    });
  }
  return calls;
}

export function traceCall(
  row: Row,
  owner: TraceCallOwner,
  sceneRunId: string | null,
  tools: TraceToolCall[] = []
): TraceCall {
  const raw = typeof row.raw_usage === 'string' ? JSON.parse(row.raw_usage) : null;
  const inputTokens = tokenCount(row.input_tokens);
  const outputTokens = tokenCount(row.output_tokens);
  const usage = attemptUsageDetails(row.protocol, raw);
  const estimate = amount(row.estimated_usd);
  return {
    id: String(row.id),
    kind: rowKind(row),
    owner,
    sceneRunId,
    ...(typeof row.purpose === 'string' ? { purpose: row.purpose } : {}),
    modelId: String(row.model_id),
    status: String(row.status),
    startedAt: text(row.started_at),
    finishedAt: text(row.finished_at),
    elapsedMs: amount(row.elapsed_ms),
    firstByteMs: amount(row.first_byte_ms),
    firstTextMs: amount(row.first_text_ms),
    firstThoughtMs: amount(row.first_thought_ms),
    streamMs: amount(row.stream_ms),
    inputTokens,
    outputTokens,
    cachedInputTokens: usage.cachedInputTokens ?? (inputTokens === 0 ? 0 : null),
    reasoningTokens: usage.reasoningTokens ?? (outputTokens === 0 ? 0 : null),
    internalModelCalls: usage.internalModelCalls,
    costUsd: amount(row.cost_usd),
    estimatedUsd: row.estimate_status === 'estimated' ? estimate : null,
    estimatedSubtotalUsd: amount(row.estimated_subtotal_usd) ?? 0,
    tools,
  };
}

function sceneScopeSql(filterRunIds: boolean): string {
  const runFilter = filterRunIds ? ' AND a.run_id IN (SELECT value FROM json_each(?2))' : '';
  const sourceRunFilter = filterRunIds ? ' AND s.run_id IN (SELECT value FROM json_each(?2))' : '';
  return `WITH scope(attempt_id,scene_run_id,owner,rank,illustration_job_id) AS (
    SELECT a.id,a.run_id,'run',0,NULL FROM attempts a WHERE a.chat_id=?1 AND a.run_id IS NOT NULL${runFilter}
    UNION ALL
    SELECT a.id,s.run_id,'job',1,NULL FROM attempts a JOIN jobs j ON j.id=a.job_id
      JOIN sources s ON s.id=j.source_revision WHERE a.chat_id=?1 AND a.run_id IS NULL${sourceRunFilter}
    UNION ALL
    SELECT e.value,s.run_id,'illustration',2,i.id FROM illustration_jobs i JOIN sources s ON s.id=i.source_revision,
      json_each(i.diagnostic,'$.attempts') e
      WHERE i.chat_id=?1${sourceRunFilter} AND json_valid(i.diagnostic) AND json_type(i.diagnostic,'$.attempts')='array'
  ), owned AS (
    SELECT attempt_id,scene_run_id,owner,illustration_job_id,MIN(rank) AS rank FROM scope GROUP BY attempt_id
  )`;
}

const diagnosticKinds: Record<string, string> = {
  illustration: 'image',
  writer: 'writing',
  advisor: 'advisor',
  'story-guide': 'story-guide',
  translation: 'translation',
};

function toolCall(data: Row): TraceToolCall {
  const shell = object(data.shell);
  return {
    name: typeof data.name === 'string' ? data.name : 'unknown',
    resultChars: tokenCount(data.providedResultChars),
    elapsedMs: amount(data.elapsedMs),
    failed:
      data.status === 'failed' ||
      (typeof shell.exitCode === 'number' && shell.exitCode !== 0) ||
      shell.timedOut === true ||
      typeof shell.signal === 'string' ||
      data.denied === true ||
      typeof data.errorKind === 'string',
  };
}

function executionTools(store: Store, chatId: string, rows: Row[], scoped: boolean) {
  const attemptsByOwner = new Map<unknown, Row[]>();
  for (const row of rows) {
    const owner = row.run_id ?? row.job_id ?? row.illustration_job_id;
    if (!owner) continue;
    const owned = attemptsByOwner.get(owner) ?? [];
    owned.push(row);
    attemptsByOwner.set(owner, owned);
  }
  const assigned = new Map<string, TraceToolCall[]>();
  if (!attemptsByOwner.size) return assigned;
  const scope = scoped ? ' AND id IN (SELECT value FROM json_each(?2))' : '';
  const diagnostics = store.db
    .prepare(`SELECT d.run_id,d.job_id,d.illustration_job_id,d.origin,d.data FROM execution_tool_diagnostics d
      WHERE d.run_id IN (SELECT id FROM runs WHERE chat_id=?1${scope})
        OR d.job_id IN (SELECT id FROM jobs WHERE chat_id=?1${scope})
        OR d.illustration_job_id IN (SELECT id FROM illustration_jobs WHERE chat_id=?1${scope})
      ORDER BY d.seq`)
    .all(chatId, ...(scoped ? [JSON.stringify([...attemptsByOwner.keys()])] : [])) as Row[];
  for (const diagnostic of diagnostics) {
    const data = object(JSON.parse(String(diagnostic.data)));
    const at = text(data.startedAt) ?? text(data.finishedAt);
    const usageKind = diagnosticKinds[String(diagnostic.origin)];
    if (!at || !usageKind) continue;
    const column = diagnostic.run_id
      ? 'run_id'
      : diagnostic.job_id
        ? 'job_id'
        : 'illustration_job_id';
    const owner = diagnostic[column];
    const candidates = (attemptsByOwner.get(owner) ?? []).filter(
      (row) =>
        row[column] === owner &&
        row.usage_kind === usageKind &&
        typeof row.started_at === 'string' &&
        row.started_at <= at
    );
    const attempt =
      typeof data.attemptId === 'string'
        ? candidates.find((row) => row.id === data.attemptId)
        : diagnostic.origin === 'advisor' && candidates.length > 1
          ? undefined
          : candidates.at(-1);
    if (!attempt) continue;
    const list = assigned.get(String(attempt.id)) ?? [];
    list.push(toolCall(data));
    assigned.set(String(attempt.id), list);
  }
  return assigned;
}

// The preceding non-mock attempt of each kind can belong to a different scene,
// even between retries. Walk back through kind metadata, then fetch only the
// timings and fingerprints needed to reproduce the full chat's comparisons.
function withPreviousAttempts(store: Store, chatId: string, selected: Row[]) {
  const targets = new Set(selected.filter((row) => row.status !== 'mock').map((row) => row.id));
  if (!targets.size) return selected;
  const pending = new Set<string>();
  const previous: string[] = [];
  // Collect rowids from the covering chat index before reading JSON. Sorting
  // the kind projection directly evaluates every prior request and response.
  const candidates = store.db
    .prepare(`SELECT a.id,${TRACE_KIND_COLUMNS} FROM attempts a
      WHERE a.rowid IN (SELECT rowid FROM attempts WHERE chat_id=? AND rowid<=?)
        AND a.status!='mock' ORDER BY a.rowid DESC`)
    .iterate(chatId, Number(selected.at(-1)!.position));
  for (const row of candidates) {
    const kind = rowKind(row);
    const target = targets.delete(row.id);
    if (pending.delete(kind) && !target) previous.push(String(row.id));
    if (target) pending.add(kind);
    if (!targets.size && !pending.size) break;
  }
  if (!previous.length) return selected;
  const comparisons = store.db
    .prepare(`SELECT a.rowid AS position,a.id,a.started_at,${TRACE_KIND_COLUMNS},${TRACE_PREFIX_COLUMNS}
      FROM attempts a WHERE a.chat_id=? AND a.id IN (SELECT value FROM json_each(?))`)
    .all(chatId, JSON.stringify(previous));
  return [...selected, ...comparisons].sort((a, b) => Number(a.position) - Number(b.position));
}

export function chatTraceCalls(store: Store, chatId: string, runId?: string): ChatTraceCall[] {
  store.chat(chatId);
  // Resolve ownership before filtering, so illustration diagnostics cannot
  // reclaim an attempt already associated with a higher-priority run or job.
  const selected = store.db
    .prepare(`${sceneScopeSql(false)}
      SELECT a.rowid AS position,${TRACE_ATTEMPT_COLUMNS},${TRACE_DETAIL_COLUMNS},o.scene_run_id,o.owner,o.illustration_job_id
      FROM attempts a LEFT JOIN owned o ON o.attempt_id=a.id WHERE a.chat_id=?1
      ${runId ? 'AND o.scene_run_id=?2' : ''} ORDER BY a.rowid`)
    .all(chatId, ...(runId ? [runId] : [])) as Row[];
  const tools = executionTools(store, chatId, selected, !!runId);
  const rows = runId ? withPreviousAttempts(store, chatId, selected) : selected;
  const calls: ChatTraceCall[] = rows.map((row) => ({
    ...traceCall(
      row,
      (row.owner as TraceCallOwner | null) ?? 'chat',
      text(row.scene_run_id),
      tools.get(String(row.id))
    ),
    runId: text(row.run_id),
    jobId: text(row.job_id),
    role: String(row.role),
    connectionId: String(row.connection_id),
    priceRevision: text(row.price_revision),
    error: text(row.error),
  }));
  const traced = attachPrefixXray(rows, calls);
  return runId ? traced.filter((call) => call.sceneRunId === runId) : traced;
}

export type SceneCosts = {
  estimatedCost: TraceCostTotal;
  sceneCost: TraceCostTotal;
  sceneTokens: SceneTokens;
};

function sumReportedTokens(calls: TraceCall[], field: 'inputTokens' | 'outputTokens') {
  return calls.reduce<number | null>(
    (total, call) => (call[field] === null ? total : (total ?? 0) + call[field]),
    null
  );
}

export function sceneCosts(store: Store, chatId: string, runIds?: string[]) {
  if (runIds && !runIds.length) return new Map<string, SceneCosts>();
  const rows = store.db
    .prepare(`${sceneScopeSql(Boolean(runIds))}
      SELECT ${TRACE_ATTEMPT_COLUMNS},o.scene_run_id,o.owner FROM owned o JOIN attempts a ON a.id=o.attempt_id
      ORDER BY a.rowid`)
    .all(chatId, ...(runIds ? [JSON.stringify(runIds)] : [])) as Row[];
  const grouped = new Map<string, TraceCall[]>();
  for (const row of rows) {
    if (typeof row.scene_run_id !== 'string' || !row.scene_run_id) continue;
    const runId = row.scene_run_id;
    const list = grouped.get(runId) ?? [];
    list.push(traceCall(row, row.owner as TraceCallOwner, runId));
    grouped.set(runId, list);
  }
  return new Map(
    [...grouped].map(([runId, calls]): [string, SceneCosts] => [
      runId,
      {
        estimatedCost: sumTraceCosts(calls.filter((call) => traceCostGroup(call) === 'writing')),
        sceneCost: sumTraceCosts(calls),
        sceneTokens: {
          inputTokens: sumReportedTokens(calls, 'inputTokens'),
          outputTokens: sumReportedTokens(calls, 'outputTokens'),
          inputPartial: calls.some((call) => call.inputTokens === null),
          outputPartial: calls.some((call) => call.outputTokens === null),
        },
      },
    ])
  );
}
