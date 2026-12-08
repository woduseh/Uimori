import type { IllustrationDiagnostic, IllustrationJobInput } from '../../core/illustration.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { HelperToolError } from '../app-errors.js';
import { attemptUsageDetails } from '../execution/task-trace.js';
import { HttpError, choice, fields, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

type Kind = 'run' | 'job' | 'illustration';
type Row = Record<string, any>;
type DiagnosticPage = {
  total: number;
  offset: number;
  items: Record<string, unknown>[];
  nextOffset: number | null;
};
type TaskView = {
  kind: Kind;
  id: string;
  chatId?: string;
  request?: { text: string; totalChars: number; truncated: boolean };
  model?: {
    title: string | null;
    providerModelId: string | null;
    protocol: string | null;
    executionMode: string | null;
  } | null;
  jobKind?: string;
  status: string;
  error: string | null;
  usage: {
    modelCalls: number;
    inputTokens: number | null;
    outputTokens: number | null;
    costUsd: number | null;
  } | null;
  illustration?: {
    task: string;
    sourceId: string;
    targetId: string | null;
    stage: string | null;
    hasPreparedPrompt: boolean;
    contentCheckStatus: string | null;
    unavailableReason: string | null;
    preparedPrompt?: { prompt: string; caption: string; negativePrompt: string } | null;
  };
  diagnostics?: {
    attempts?: DiagnosticPage;
    tools?: DiagnosticPage;
  };
  canCancel: boolean;
  canRetry: boolean;
  retryBlock?: string;
  createdAt: string;
  updatedAt: string;
};

export type TaskControlCancelActions = {
  cancelRun: (id: string) => void;
  cancelJob: (id: string) => void;
  cancelIllustration: (id: string) => void;
};

export type TaskControlRetryActions = {
  retryRun: (id: string, key: string) => { id: string };
  retryJob: (id: string) => { id: string };
  retryIllustration: (id: string) => void;
};

function row(store: Store, query: string, id: string): Row {
  const found = store.db.prepare(query).get(id) as Row | undefined;
  if (!found) throw new HelperToolError(404, 'TASK_NOT_FOUND');
  return found;
}

const ATTEMPT_TOTALS = `COUNT(*) AS calls,
  COALESCE(SUM(CASE WHEN input_tokens>=0 THEN input_tokens ELSE 0 END),0) AS known_input,
  COALESCE(SUM(CASE WHEN output_tokens>=0 THEN output_tokens ELSE 0 END),0) AS known_output,
  COALESCE(SUM(CASE WHEN cost_usd>=0 THEN cost_usd ELSE 0 END),0) AS known_cost,
  COALESCE(SUM(input_tokens IS NULL OR input_tokens<0),0) AS unknown_input,
  COALESCE(SUM(output_tokens IS NULL OR output_tokens<0),0) AS unknown_output,
  COALESCE(SUM(cost_usd IS NULL OR cost_usd<0),0) AS unknown_cost`;

function projectedUsage(aggregate: Row): NonNullable<TaskView['usage']> {
  const calls = Number(aggregate.calls);
  return {
    modelCalls: calls,
    inputTokens: calls && !aggregate.unknown_input ? Number(aggregate.known_input) : null,
    outputTokens: calls && !aggregate.unknown_output ? Number(aggregate.known_output) : null,
    costUsd: calls && !aggregate.unknown_cost ? Number(aggregate.known_cost) : null,
  };
}

function attemptUsage(store: Store, column: 'run_id' | 'job_id', id: string) {
  const aggregate = store.db
    .prepare(`SELECT ${ATTEMPT_TOTALS} FROM attempts WHERE ${column}=? AND role!='title'`)
    .get(id) as Row;
  return projectedUsage(aggregate);
}

const object = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function nativeActivitySummary(raw: Record<string, any>) {
  if (
    !raw.nativeActivity ||
    typeof raw.nativeActivity !== 'object' ||
    Array.isArray(raw.nativeActivity)
  )
    return null;
  const activity = object(raw.nativeActivity);
  const groups = new Map<string, Record<string, number>>();
  for (const item of [
    ...(Array.isArray(activity.items) ? activity.items : []),
    ...(Array.isArray(activity.contextCompactions) ? activity.contextCompactions : []),
  ]) {
    const value = object(item);
    if (
      ![
        'webSearch',
        'functionCallOutput',
        'imageGeneration',
        'plan',
        'sleep',
        'contextCompaction',
      ].includes(value.type)
    )
      continue;
    const status = ['running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(
      value.status
    )
      ? value.status
      : 'unknown';
    const group = groups.get(value.type) ?? {};
    group[status] = (group[status] ?? 0) + 1;
    groups.set(value.type, group);
  }
  return {
    byType: [...groups.entries()].map(([type, statuses]) => ({ type, statuses })),
    omittedItems: tokenCount(activity.omittedItems),
    omittedContextCompactions: tokenCount(activity.omittedContextCompactions),
  };
}

function recordedDiagnostics(
  store: Store,
  kind: Kind,
  id: string,
  attemptsOffset: number,
  toolsOffset: number
) {
  const attemptWhere = {
    run: 'a.run_id=?',
    job: 'a.job_id=?',
    illustration:
      "a.id IN (SELECT value FROM json_each((SELECT diagnostic FROM illustration_jobs WHERE id=?),'$.attempts'))",
  }[kind];
  const attemptTotal = Number(
    store.db.prepare(`SELECT COUNT(*) AS n FROM attempts a WHERE ${attemptWhere}`).get(id)?.n ?? 0
  );
  const attemptRows = store.db
    .prepare(`SELECT a.id,a.role,a.usage_kind AS purpose,a.model_id AS modelId,
    a.status,a.started_at AS startedAt,a.input_tokens AS inputTokens,a.output_tokens AS outputTokens,
    a.cost_usd AS costUsd,a.error AS errorCode,a.raw_usage AS rawUsage,
    json_extract(a.request,'$.protocol') AS protocol,
    json_extract(a.response,'$.executionDiagnostic.purpose') AS detailPurpose,
    json_extract(a.response,'$.executionDiagnostic.finishedAt') AS finishedAt,
    json_extract(a.response,'$.executionDiagnostic.elapsedMs') AS elapsedMs
    FROM attempts a WHERE ${attemptWhere} ORDER BY a.rowid LIMIT 20 OFFSET ?`)
    .all(id, attemptsOffset) as Row[];
  const attemptItems = attemptRows.map((item) => {
    const { rawUsage, protocol, ...projection } = item;
    const raw = rawUsage ? object(JSON.parse(String(rawUsage))) : {};
    const { cachedInputTokens, reasoningTokens } = attemptUsageDetails(protocol, raw);
    return {
      ...projection,
      errorCode:
        typeof item.errorCode === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(item.errorCode)
          ? item.errorCode
          : null,
      cachedInputTokens,
      reasoningTokens,
      nativeActivity: nativeActivitySummary(raw),
    };
  });
  const attemptPage: DiagnosticPage = {
    total: attemptTotal,
    offset: attemptsOffset,
    items: attemptItems,
    nextOffset:
      attemptsOffset + attemptItems.length < attemptTotal
        ? attemptsOffset + attemptItems.length
        : null,
  };
  const column = { run: 'run_id', job: 'job_id', illustration: 'illustration_job_id' }[kind];
  const toolTotal = Number(
    store.db
      .prepare(`SELECT COUNT(*) AS n FROM execution_tool_diagnostics WHERE ${column}=?`)
      .get(id)?.n ?? 0
  );
  const rows = store.db
    .prepare(
      `SELECT seq,generation,origin,data FROM execution_tool_diagnostics WHERE ${column}=? ORDER BY seq LIMIT 20 OFFSET ?`
    )
    .all(id, toolsOffset) as Row[];
  const toolItems = rows.map((item) => ({
    seq: item.seq,
    generation: item.generation,
    origin: item.origin,
    ...JSON.parse(String(item.data)),
  }));
  const tools: DiagnosticPage = {
    total: toolTotal,
    offset: toolsOffset,
    items: toolItems,
    nextOffset: toolsOffset + toolItems.length < toolTotal ? toolsOffset + toolItems.length : null,
  };
  return { attempts: attemptPage, tools };
}

export type TaskViewer = { chatId: string | null };
const RUN_REQUEST_TOKENS = 4_000;
const TASK_LIST_ERROR_CHARS = 300;

function listTasks(store: Store, viewer: TaskViewer, args: Record<string, unknown>) {
  fields(record(args), ['chatId', 'kind', 'status', 'limit']);
  const status =
    args.status === undefined
      ? 'active'
      : choice(args.status, ['active', 'failed', 'all'], 'task status');
  const selectedKind =
    args.kind === undefined ? null : choice(args.kind, ['run', 'job', 'illustration'], 'task kind');
  const limit = args.limit === undefined ? 10 : number(args.limit, 'task limit', 1, 20);
  const chatId = args.chatId === undefined ? viewer.chatId : text(args.chatId, 'chat ID', 100);
  if (chatId) store.chat(chatId);
  const tasks = store.db
    .prepare(
      `SELECT kind,id,chatId,status,jobKind,sourceId,error,updatedAt FROM (
      SELECT 'run' AS kind,r.id,r.chat_id AS chatId,r.status,NULL AS jobKind,
        (SELECT s.id FROM sources s WHERE s.run_id=r.id) AS sourceId,r.error,r.updated_at AS updatedAt FROM runs r
      UNION ALL SELECT 'job',id,chat_id,status,kind,source_revision,error,updated_at FROM jobs WHERE kind!='status'
      UNION ALL SELECT 'illustration',id,chat_id,status,NULL,source_revision,error,updated_at FROM illustration_jobs
    ) WHERE (? IS NULL OR chatId=?)
      AND (? IS NULL OR kind=?)
      AND (?='all' OR (?='active' AND status IN ('queued','running'))
        OR (?='failed' AND status IN ('failed','interrupted','partial','cancelled','refused','stale')))
    ORDER BY updatedAt DESC,id DESC LIMIT ?`
    )
    .all(chatId, chatId, selectedKind, selectedKind, status, status, status, limit) as Row[];
  return {
    status,
    ...(selectedKind ? { kind: selectedKind } : {}),
    ...(chatId ? { chatId } : {}),
    tasks: tasks.map(({ sourceId, error, ...task }): Row => {
      const view = inspect(store, task.kind as Kind, String(task.id));
      return {
        ...task,
        ...(sourceId ? { sourceId } : {}),
        ...(error ? { error: String(error).slice(0, TASK_LIST_ERROR_CHARS) } : {}),
        canCancel: view.canCancel,
        canRetry: view.canRetry,
        ...(view.retryBlock ? { retryBlock: view.retryBlock } : {}),
      };
    }),
  };
}

function inspect(
  store: Store,
  target: Kind,
  id: string,
  includePrompt = false,
  includeDiagnostics = false,
  attemptsOffset = 0,
  toolsOffset = 0
): TaskView {
  if (target === 'run') {
    const run = row(
      store,
      `SELECT id,chat_id,status,error,request,created_at,updated_at,usage,
        json_extract(snapshot,'$.packageStart.mode') AS start_mode,
        json_extract(snapshot,'$.nativeRisuAuthored') AS native_authored,
        json_extract(snapshot,'$.transcriptImport') AS transcript_import,
        COALESCE(json_extract(snapshot,'$.profile.models.main.title'),json_extract(snapshot,'$.displayModelTitle')) AS model_title
       FROM runs WHERE id=?`,
      id
    );
    const active = ['queued', 'running'].includes(run.status);
    const authored = run.start_mode === 'authored' || !!run.native_authored;
    const attempt = store.db
      .prepare(
        `SELECT model_id AS providerModelId,json_extract(request,'$.protocol') AS protocol,
          json_extract(request,'$.executionMode') AS executionMode
         FROM attempts WHERE run_id=? AND job_id IS NULL AND usage_kind='writing' ORDER BY rowid DESC LIMIT 1`
      )
      .get(id) as Row | undefined;
    const usage = run.usage ? JSON.parse(String(run.usage)) : attemptUsage(store, 'run_id', id);
    const request = String(run.request);
    const excerpt = textTokenExcerpt(request, RUN_REQUEST_TOKENS);
    return {
      kind: target,
      id,
      chatId: run.chat_id,
      status: run.status,
      error: run.error,
      request: { text: excerpt.text, totalChars: request.length, truncated: excerpt.truncated },
      model:
        authored || run.transcript_import !== null || (!attempt && run.model_title === null)
          ? null
          : {
              title: run.model_title,
              providerModelId: attempt?.providerModelId ?? null,
              protocol: attempt?.protocol ?? null,
              executionMode: attempt ? (attempt.executionMode ?? 'realtime') : null,
            },
      usage,
      ...(includeDiagnostics
        ? { diagnostics: recordedDiagnostics(store, target, id, attemptsOffset, toolsOffset) }
        : {}),
      canCancel: active,
      canRetry: !active && !authored,
      ...(authored ? { retryBlock: 'AUTHORED_START' } : {}),
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    };
  }
  if (target === 'job') {
    const job = row(
      store,
      'SELECT id,chat_id,kind,status,error,created_at,updated_at FROM jobs WHERE id=?',
      id
    );
    const active = ['queued', 'running'].includes(job.status);
    const eligible = ['failed', 'partial', 'interrupted', 'cancelled'].includes(job.status);
    return {
      kind: target,
      id,
      chatId: job.chat_id,
      jobKind: job.kind,
      status: job.status,
      error: job.error,
      usage: attemptUsage(store, 'job_id', id),
      ...(includeDiagnostics
        ? { diagnostics: recordedDiagnostics(store, target, id, attemptsOffset, toolsOffset) }
        : {}),
      canCancel: active,
      canRetry: eligible && job.kind !== 'status',
      ...(job.kind === 'status' ? { retryBlock: 'SCENE_COMMENTARY_RETIRED' } : {}),
      createdAt: job.created_at,
      updatedAt: job.updated_at,
    };
  }
  const illustration = row(
    store,
    'SELECT id,chat_id,source_revision,status,error,input,diagnostic,created_at,updated_at FROM illustration_jobs WHERE id=?',
    id
  );
  const active = ['queued', 'running'].includes(illustration.status);
  const eligible = ['failed', 'cancelled', 'interrupted'].includes(illustration.status);
  const input = JSON.parse(String(illustration.input)) as IllustrationJobInput;
  const diagnostic = illustration.diagnostic
    ? (JSON.parse(String(illustration.diagnostic)) as IllustrationDiagnostic)
    : null;
  const preparedPrompt = diagnostic?.prompt ?? input.target?.prompt ?? null;
  return {
    kind: target,
    id,
    chatId: illustration.chat_id,
    status: illustration.status,
    error: illustration.error,
    illustration: {
      task: input.task,
      sourceId: illustration.source_revision,
      targetId: input.target?.id ?? null,
      stage: diagnostic?.stage ?? null,
      hasPreparedPrompt: !!preparedPrompt,
      contentCheckStatus: diagnostic?.contentCheck?.status ?? null,
      unavailableReason: diagnostic?.codex?.unavailableReason ?? null,
      ...(includePrompt ? { preparedPrompt } : {}),
    },
    usage: projectedUsage(
      store.db
        .prepare(
          `SELECT ${ATTEMPT_TOTALS} FROM attempts
       WHERE id IN (SELECT value FROM json_each((SELECT diagnostic FROM illustration_jobs WHERE id=?),'$.attempts'))`
        )
        .get(id) as Row
    ),
    ...(includeDiagnostics
      ? { diagnostics: recordedDiagnostics(store, target, id, attemptsOffset, toolsOffset) }
      : {}),
    canCancel: active,
    canRetry: eligible,
    createdAt: illustration.created_at,
    updatedAt: illustration.updated_at,
  };
}

const taskTarget = (args: Record<string, unknown>) => ({
  target: choice(args.kind, ['run', 'job', 'illustration'], 'task kind'),
  targetId: text(args.id, 'task ID', 100),
});

export function listHelperTasks(
  store: Store,
  args: Record<string, unknown>,
  viewer: TaskViewer = { chatId: null }
) {
  return listTasks(store, viewer, args);
}

export function inspectHelperTask(store: Store, args: Record<string, unknown>) {
  fields(record(args), [
    'kind',
    'id',
    'includePrompt',
    'includeDiagnostics',
    'attemptsOffset',
    'toolsOffset',
  ]);
  const { target, targetId } = taskTarget(args);
  for (const key of ['includePrompt', 'includeDiagnostics'])
    if (args[key] !== undefined && typeof args[key] !== 'boolean')
      throw new HttpError(400, `Invalid ${key}`);
  return inspect(
    store,
    target,
    targetId,
    args.includePrompt === true,
    args.includeDiagnostics === true,
    number(args.attemptsOffset ?? 0, 'attempts offset', 0),
    number(args.toolsOffset ?? 0, 'tools offset', 0)
  );
}

export function cancelHelperTask(
  store: Store,
  args: Record<string, unknown>,
  actions: TaskControlCancelActions
) {
  fields(record(args), ['kind', 'id']);
  const { target, targetId } = taskTarget(args);
  const before = inspect(store, target, targetId);
  if (!before.canCancel) throw new HelperToolError(409, 'TASK_NOT_CANCELLABLE');
  if (target === 'run') actions.cancelRun(targetId);
  else if (target === 'job') actions.cancelJob(targetId);
  else actions.cancelIllustration(targetId);
  return inspect(store, target, targetId);
}

export function retryHelperTask(
  store: Store,
  args: Record<string, unknown>,
  operationId: string,
  actions: TaskControlRetryActions
) {
  fields(record(args), ['kind', 'id']);
  const { target, targetId } = taskTarget(args);
  const before = inspect(store, target, targetId);
  if (!before.canRetry) throw new HttpError(409, before.retryBlock ?? 'TASK_NOT_RETRYABLE');
  let newId = targetId;
  if (target === 'run') newId = actions.retryRun(targetId, `acp:${operationId}`).id;
  else if (target === 'job') newId = actions.retryJob(targetId).id;
  else actions.retryIllustration(targetId);
  return { previousTaskId: targetId, task: inspect(store, target, newId) };
}
