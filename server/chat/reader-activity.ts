import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import type { ReaderActivity, ReaderActivitySummary } from '../../core/types.js';
import type { IllustrationDiagnostic } from '../../core/illustration.js';
import { PROVIDER_PROTOCOLS, type ProviderProtocol } from '../../core/product.js';
import { chatRetries } from './reader-runs.js';

type RawActivityRow = Omit<
  ReaderActivity,
  'startedAt' | 'finishedAt' | 'superseded' | 'executionUncertain' | 'summary'
> & {
  superseded: number;
  executionUncertain: number;
};

const ILLUSTRATION_ACTIVITY = `SELECT j.id, 'illustration' AS kind, j.status,
    j.created_at AS createdAt, j.updated_at AS updatedAt, j.source_revision AS sourceRevision,
    j.generation, j.source_hash AS sourceHash, 0 AS superseded,
    (j.status='interrupted') AS executionUncertain, j.error FROM illustration_jobs j
    WHERE j.chat_id=?`;

const ACTIVITY_CTE = `WITH activity AS (
    SELECT id,'main' AS kind,status,created_at AS createdAt,updated_at AS updatedAt,source_revision AS sourceRevision,0 AS generation,NULL AS sourceHash,CASE WHEN source_revision IS NULL THEN EXISTS(SELECT 1 FROM runs newer WHERE newer.chat_id=runs.chat_id AND json_extract(newer.command,'$.retryOf')=runs.id) ELSE 0 END AS superseded,(status='interrupted' OR COALESCE(error,'') LIKE '%PROVIDER_UNCERTAIN%') AS executionUncertain,error FROM runs WHERE chat_id=?
    UNION ALL
    SELECT j.id,j.kind,j.status,j.created_at,j.updated_at,j.source_revision,j.generation,j.source_hash,CASE WHEN j.status IN ('failed','partial','stale') AND COALESCE(j.error,'') NOT LIKE '%PROVIDER_UNCERTAIN%' THEN EXISTS(SELECT 1 FROM jobs newer WHERE newer.chat_id=j.chat_id AND newer.source_revision=j.source_revision AND newer.source_hash=j.source_hash AND newer.kind='translation' AND newer.status='completed' AND (newer.revision,newer.created_at,newer.id) > (j.revision,j.created_at,j.id)) ELSE 0 END,(j.status='interrupted' OR COALESCE(j.error,'') LIKE '%PROVIDER_UNCERTAIN%'),j.error FROM jobs j JOIN sources s ON s.id=j.source_revision
      WHERE j.chat_id=? AND j.kind='translation' AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
    UNION ALL
    ${ILLUSTRATION_ACTIVITY}
  )`;

function compactSnippet(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/gu, ' ').trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : cleaned;
}

function illustrationDiagnosticSnippet(raw: string | null): {
  stage?: string;
  errorDetail?: string;
} {
  if (!raw) return {};
  try {
    const diagnostic = JSON.parse(raw) as Partial<IllustrationDiagnostic>;
    const stage = typeof diagnostic.stage === 'string' ? diagnostic.stage : undefined;
    let errorDetail: string | undefined;
    if (diagnostic.novelai?.message) {
      const prefix = diagnostic.novelai.httpStatus ? `HTTP ${diagnostic.novelai.httpStatus}: ` : '';
      errorDetail = compactSnippet(`${prefix}${diagnostic.novelai.message}`, 220);
    } else if (diagnostic.codex?.unavailableReason) {
      errorDetail = compactSnippet(diagnostic.codex.unavailableReason, 220);
    } else if (diagnostic.comfyui?.nodeErrors?.length) {
      const first = diagnostic.comfyui.nodeErrors[0];
      const msg = first.messages.filter(Boolean).join(', ');
      errorDetail = compactSnippet(
        `${first.classType} (#${first.nodeId})${msg ? `: ${msg}` : ''}`,
        220
      );
    } else if (diagnostic.comfyui?.statusMessages?.length) {
      errorDetail = compactSnippet(diagnostic.comfyui.statusMessages.join(' / '), 220);
    } else if (diagnostic.refusalReason) {
      errorDetail = `거절 사유: ${diagnostic.refusalReason}`;
    }
    return { ...(stage ? { stage } : {}), ...(errorDetail ? { errorDetail } : {}) };
  } catch {
    return {};
  }
}

function hydrateActivitySummaries(
  store: Store,
  rows: RawActivityRow[]
): Map<string, ReaderActivitySummary> {
  const summaries = new Map<string, ReaderActivitySummary>();
  const mainIds = [...new Set(rows.filter((row) => row.kind === 'main').map((row) => row.id))];
  const jobIds = [
    ...new Set(rows.filter((row) => row.kind === 'translation').map((row) => row.id)),
  ];
  const illustrationIds = [
    ...new Set(rows.filter((row) => row.kind === 'illustration').map((row) => row.id)),
  ];

  if (mainIds.length) {
    const runRows = store.db
      .prepare(
        `SELECT id, request, COALESCE(json_extract(snapshot,'$.displayModelTitle'),json_extract(snapshot,'$.profile.models.main.title')) AS modelTitle,
        json_extract(snapshot,'$.profile.models.main.executionMode') AS executionMode,
        CASE WHEN json_extract(snapshot,'$.profile.models.main.executionMode')='batch' THEN json_extract(snapshot,'$.profile.models.main.connection.protocol') END AS executionProtocol
        FROM runs WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(mainIds)) as {
      id: string;
      request: string | null;
      modelTitle: string | null;
      executionMode: string | null;
      executionProtocol: string | null;
    }[];
    for (const row of runRows) {
      const subject = compactSnippet(row.request, 120);
      const modelTitle = compactSnippet(row.modelTitle, 80);
      const executionMode = row.executionMode === 'batch' ? ('batch' as const) : undefined;
      const executionProtocol =
        executionMode === 'batch' &&
        typeof row.executionProtocol === 'string' &&
        PROVIDER_PROTOCOLS.includes(row.executionProtocol as ProviderProtocol)
          ? (row.executionProtocol as ProviderProtocol)
          : undefined;
      if (subject || modelTitle || executionMode) {
        summaries.set(`main:${row.id}`, {
          ...(subject ? { subject } : {}),
          ...(modelTitle ? { modelTitle } : {}),
          ...(executionMode ? { executionMode } : {}),
          ...(executionProtocol ? { executionProtocol } : {}),
        });
      }
    }
  }

  if (jobIds.length) {
    const jobRows = store.db
      .prepare(
        `SELECT id, kind, generation AS attempt,
        json_extract(input,'$.translationModelSnapshot.title') AS modelTitle,
        CASE WHEN kind='translation' AND json_valid(input) AND json_type(input,'$.judgmentRecovery') IS NULL THEN json_extract(input,'$.translationModelSnapshot.executionMode') END AS executionMode,
        CASE WHEN kind='translation' AND json_valid(input) AND json_type(input,'$.judgmentRecovery') IS NULL AND json_extract(input,'$.translationModelSnapshot.executionMode')='batch' THEN json_extract(input,'$.translationModelSnapshot.connection.protocol') END AS executionProtocol
        FROM jobs WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(jobIds)) as {
      id: string;
      kind: string;
      attempt: number;
      modelTitle: string | null;
      executionMode: string | null;
      executionProtocol: string | null;
    }[];
    for (const row of jobRows) {
      const modelTitle = compactSnippet(row.modelTitle, 80);
      const executionMode = row.executionMode === 'batch' ? ('batch' as const) : undefined;
      const executionProtocol =
        executionMode === 'batch' &&
        typeof row.executionProtocol === 'string' &&
        PROVIDER_PROTOCOLS.includes(row.executionProtocol as ProviderProtocol)
          ? (row.executionProtocol as ProviderProtocol)
          : undefined;
      const summary: ReaderActivitySummary = {
        ...(modelTitle ? { modelTitle } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(executionProtocol ? { executionProtocol } : {}),
        ...(row.attempt > 1 ? { attempt: row.attempt } : {}),
      };
      if (Object.keys(summary).length) summaries.set(`${row.kind}:${row.id}`, summary);
    }
  }

  if (illustrationIds.length) {
    const illRows = store.db
      .prepare(
        `SELECT id, attempt,
        json_extract(input,'$.task') AS task,
        json_extract(input,'$.generator') AS generator,
        json_extract(input,'$.target.focus') AS focus,
        json_extract(input,'$.preset.title') AS presetTitle,
        COALESCE(
          CASE WHEN json_extract(input,'$.task')='plan' THEN json_extract(input,'$.codex.promptModel.title') END,
          json_extract(input,'$.codex.model.title'),
          json_extract(input,'$.comfyui.promptModel.title'),
          json_extract(input,'$.novelai.promptModel.title')
        ) AS modelTitle,
        diagnostic
        FROM illustration_jobs WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(illustrationIds)) as {
      id: string;
      attempt: number;
      task: string | null;
      generator: string | null;
      focus: string | null;
      presetTitle: string | null;
      modelTitle: string | null;
      diagnostic: string | null;
    }[];
    for (const row of illRows) {
      const subject = compactSnippet(row.focus, 120);
      const presetTitle = compactSnippet(row.presetTitle, 80);
      const modelTitle = compactSnippet(row.modelTitle, 80);
      const illustrationTask =
        row.task === 'plan' || row.task === 'render' || row.task === 'placement'
          ? row.task
          : undefined;
      const generator =
        row.generator === 'codex' ||
        row.generator === 'comfyui' ||
        row.generator === 'novelai' ||
        row.generator === 'fixture'
          ? row.generator
          : undefined;
      const diag = illustrationDiagnosticSnippet(row.diagnostic);
      const summary: ReaderActivitySummary = {
        ...(subject ? { subject } : {}),
        ...(modelTitle ? { modelTitle } : {}),
        ...(illustrationTask ? { illustrationTask } : {}),
        ...(generator ? { generator } : {}),
        ...(presetTitle ? { presetTitle } : {}),
        ...(row.attempt > 0 ? { attempt: row.attempt } : {}),
        ...diag,
      };
      if (Object.keys(summary).length) summaries.set(`illustration:${row.id}`, summary);
    }
  }

  return summaries;
}

function hydrateActivityRows(
  store: Store,
  chatId: string,
  rows: RawActivityRow[],
  retries?: ReadonlyMap<string, string>
): ReaderActivity[] {
  if (!rows.length) return [];
  // Standalone activity pages lack the reader index. Only unresolved judgments need a fallback.
  if (
    !retries &&
    rows.some(
      (row) =>
        row.kind === 'main' &&
        !row.superseded &&
        !row.sourceRevision &&
        (row.status === 'interrupted' ||
          (row.status === 'failed' && /^(JEV_|JUDGMENT_)/u.test(row.error ?? '')))
    )
  )
    retries = chatRetries(store, chatId);
  const eventTimes = new Map<string, string>();
  const uniqueIds = [...new Set(rows.map((row) => row.id))];
  const timeline = store.db
    .prepare(`SELECT entity_id,kind,at FROM events WHERE chat_id=? AND entity_id IN (SELECT value FROM json_each(?))
    AND kind NOT IN ('run.usage','run.delta','run.running','job.running','story.job.running') ORDER BY seq`)
    .all(chatId, JSON.stringify(uniqueIds)) as {
    entity_id: string;
    kind: string;
    at: string;
  }[];
  for (const event of timeline) eventTimes.set(`${event.entity_id}:${event.kind}`, event.at);
  const summaries = hydrateActivitySummaries(store, rows);
  return rows.map((row) => {
    const prefix =
      row.kind === 'main' ? 'run' : row.kind === 'illustration' ? 'illustration' : 'job';
    const time = (status: string) => eventTimes.get(`${row.id}:${prefix}.${status}`);
    const startedAt = row.kind === 'main' ? row.createdAt : (time('queued') ?? row.createdAt);
    const finishedAt = ['queued', 'running'].includes(row.status)
      ? null
      : (time(row.status) ?? row.updatedAt);
    const summary = summaries.get(`${row.kind}:${row.id}`);
    return {
      ...row,
      superseded:
        !!row.superseded || (row.kind === 'main' && !row.sourceRevision && !!retries?.has(row.id)),
      executionUncertain: !!row.executionUncertain,
      ...(row.error ? { error: row.error } : { error: null }),
      ...(summary ? { summary } : {}),
      startedAt,
      finishedAt,
    };
  });
}

const ILLUSTRATION_FILTERS = {
  all: '1',
  running: "status IN ('queued','running')",
  issue: "status NOT IN ('queued','running','completed','cancelled')",
};

export function readerActivityDual(
  store: Store,
  chatId: string,
  order: string[],
  retries: ReadonlyMap<string, string>
): { activity: ReaderActivity[]; responseActivity: ReaderActivity[] } {
  const rows = store.db
    .prepare(
      `${ACTIVITY_CTE},
  recent AS (SELECT * FROM activity WHERE status NOT IN ('queued','running') ORDER BY updatedAt DESC,id DESC LIMIT 30),
  combined AS (
    SELECT 'global' AS bucket, * FROM activity WHERE status IN ('queued','running')
    UNION ALL
    SELECT 'global' AS bucket, * FROM recent
    UNION ALL
    SELECT 'page' AS bucket, * FROM activity WHERE sourceRevision IN (SELECT value FROM json_each(?))
  )
  SELECT * FROM combined ORDER BY createdAt, id`
    )
    .all(chatId, chatId, chatId, JSON.stringify(order)) as (RawActivityRow & {
    bucket: 'global' | 'page';
  })[];
  const hydrated = hydrateActivityRows(store, chatId, rows, retries);
  const activity: ReaderActivity[] = [];
  const responseActivity: ReaderActivity[] = [];
  for (let i = 0; i < rows.length; i++) {
    const { bucket: _bucket, ...item } = hydrated[i] as ReaderActivity & { bucket?: string };
    if (rows[i].bucket === 'global') activity.push(item);
    else responseActivity.push(item);
  }
  return { activity, responseActivity };
}

export function readerActivities(
  store: Store,
  id: string,
  query: Record<string, string | undefined>
) {
  store.chat(id);
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError(400, 'Invalid activity limit');
  const filter = query.illustrationFilter;
  if (filter !== undefined && filter !== 'all' && filter !== 'running' && filter !== 'issue')
    throw new HttpError(400, 'Invalid illustration filter');
  let before: [string, string] | null = null;
  if (query.before !== undefined) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(query.before, 'base64url').toString('utf8'));
      if (
        !Array.isArray(parsed) ||
        parsed.length !== (filter ? 4 : 3) ||
        parsed[3] !== filter ||
        parsed[0] !== id ||
        typeof parsed[1] !== 'string' ||
        !parsed[1] ||
        typeof parsed[2] !== 'string' ||
        !parsed[2]
      )
        throw new Error('Invalid cursor');
      before = [parsed[1], parsed[2]];
    } catch {
      throw new HttpError(400, 'Invalid activity cursor');
    }
  }
  // Task history already has runs and translations. Page illustrations separately
  // so newer writing runs cannot displace old failures from the issue filter.
  const cte = filter ? `WITH activity AS (${ILLUSTRATION_ACTIVITY})` : ACTIVITY_CTE;
  const rows = store.db
    .prepare(`${cte} SELECT * FROM activity
      WHERE ${filter ? ILLUSTRATION_FILTERS[filter] : '1'}
      ${before ? 'AND (updatedAt,id) < (?,?)' : ''}
      ORDER BY updatedAt DESC,id DESC LIMIT ?`)
    .all(...(filter ? [id] : [id, id, id]), ...(before ?? []), limit + 1) as RawActivityRow[];
  const illustrationCounts = filter
    ? (store.db
        .prepare(`SELECT COUNT(*) AS "all",
        COUNT(*) FILTER (WHERE ${ILLUSTRATION_FILTERS.running}) AS running,
        COUNT(*) FILTER (WHERE ${ILLUSTRATION_FILTERS.issue}) AS issue
        FROM illustration_jobs WHERE chat_id=?`)
        .get(id) as Record<keyof typeof ILLUSTRATION_FILTERS, number>)
    : undefined;
  const items = hydrateActivityRows(store, id, rows.slice(0, limit));
  const last = items.at(-1);
  return {
    items,
    ...(illustrationCounts ? { illustrationCounts } : {}),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify([id, last.updatedAt, last.id, ...(filter ? [filter] : [])])
          ).toString('base64url')
        : null,
  };
}
