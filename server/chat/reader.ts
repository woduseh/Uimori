import { createHash } from 'node:crypto';
import { authoredOpeningSql } from './authored-opening.js';
import { canChangePackageStart } from '../library/package-start.js';
import { resolveChatRisuOnboarding } from '../risu/risu-onboarding.js';
import { fields, HttpError, record } from '../request-validation.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import type { Store } from '../store.js';
import type { ReaderResponse } from '../../core/reader-response.js';
import { illustrationsForSources } from '../illustration/illustrations.js';
import type {
  ReaderActivity,
  ReaderActivitySummary,
  ReaderRun,
  TranslationLayout,
} from '../../core/types.js';
import type { IllustrationDiagnostic } from '../../core/illustration.js';
import { type ChatProfile, PROVIDER_PROTOCOLS, type ProviderProtocol } from '../../core/product.js';
import type { ReaderBlockRange, SourceBlock } from '../../core/source-blocks.js';
import {
  changedReaderSources,
  readerJobIdsBatch,
  readerPresentationRevisions,
} from './reader-data.js';
import { providerRejection } from '../../core/provider-rejection.js';
import { canAcceptPartialRun } from '../../core/partial-run-recovery.js';
import { isReaderPendingRun, readerRequestOrder } from '../../core/reader-conversation.js';
import { runPhase } from '../execution/run-phase.js';
import { readStoredRunSnapshot } from '../execution/run-projections.js';
import type { SceneUsageReceipt } from '../../core/scene-usage.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { toReaderWorkPresentation } from '../../core/native-work.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import { resolveRunSettings } from './chat-generation-defaults.js';
import { sceneTitles } from './scene-titles.js';
import { computeSceneBranchTree } from './scene-tree.js';
import { type SceneContextRow, sceneContextFromRow } from './scene-context.js';
import { sceneCosts } from '../execution/task-trace.js';
import { hasNarrativeGraph } from '../library/narrative-graph-store.js';
import {
  projectNativeWorkVisualCatalog,
  resolveChatNativeWorkState,
} from '../story/story-ui-assets.js';
import {
  buildReaderWorkScriptBundleSync,
  buildWorkOpeningSummaries,
  buildWorkScriptCatalogSnapshots,
} from '../work-scripts/work-script-runtime.js';

export function attemptRejection(store: Store, column: 'run_id' | 'job_id', id: string) {
  const row = store.db
    .prepare(
      `SELECT json_extract(response,'$.error.diagnostic') AS diagnostic FROM attempts WHERE ${column}=? AND json_extract(response,'$.error.diagnostic') IS NOT NULL ORDER BY rowid DESC LIMIT 1`
    )
    .get(id) as { diagnostic: string | null } | undefined;
  if (!row?.diagnostic) return undefined;
  try {
    return providerRejection(JSON.parse(row.diagnostic));
  } catch {
    return undefined;
  }
}

type RawActivityRow = Omit<
  ReaderActivity,
  'startedAt' | 'finishedAt' | 'superseded' | 'executionUncertain' | 'summary'
> & {
  superseded: number;
  executionUncertain: number;
};

// Older judgment-only commands stored the original runId without retryOf. Resolve just those
// commands by primary key, leaving indexed retryOf lookups and stored receipts unchanged.
const READER_RETRY_OF = `COALESCE(json_extract(command,'$.retryOf'),
  CASE WHEN json_type(command,'$.judgmentOnly')='true' AND json_type(command,'$.runId')='text'
    THEN (SELECT original.id FROM runs original
      WHERE original.id=json_extract(runs.command,'$.runId') AND original.chat_id=runs.chat_id
        AND original.rowid < runs.rowid AND original.parent_revision IS runs.parent_revision
        AND original.source_revision IS NULL AND (
          (original.status='failed' AND (substr(original.error,1,4)='JEV_' OR substr(original.error,1,9)='JUDGMENT_'))
          OR (original.status='interrupted' AND json_extract(original.snapshot,'$.mainJudgmentPending')=1)
        ))
  END)`;

type RetryLink = { id: string; retryOf: string | null };

function latestRetries(rows: readonly RetryLink[]) {
  // All readers order by created_at, id ascending, so the last child wins.
  const children = new Map<string, string>();
  for (const row of rows) if (row.retryOf) children.set(row.retryOf, row.id);
  return children;
}

function chatRetries(store: Store, chatId: string) {
  const links = store.db
    .prepare(`SELECT id, ${READER_RETRY_OF} AS retryOf FROM runs
      WHERE chat_id=? AND (json_extract(command,'$.retryOf') IS NOT NULL OR json_type(command,'$.judgmentOnly')='true')
      ORDER BY created_at,id`)
    .all(chatId) as RetryLink[];
  return latestRetries(links);
}

const ILLUSTRATION_ACTIVITY = `SELECT j.id, 'illustration' AS kind, j.status,
    j.created_at AS createdAt, j.updated_at AS updatedAt, j.source_revision AS sourceRevision,
    j.generation, j.source_hash AS sourceHash, 0 AS superseded,
    (j.status='interrupted') AS executionUncertain, j.error FROM illustration_jobs j
    WHERE j.chat_id=?`;

const ACTIVITY_CTE = `WITH activity AS (
    SELECT id,'main' AS kind,status,created_at AS createdAt,updated_at AS updatedAt,source_revision AS sourceRevision,0 AS generation,NULL AS sourceHash,CASE WHEN source_revision IS NULL THEN EXISTS(SELECT 1 FROM runs newer WHERE newer.chat_id=runs.chat_id AND json_extract(newer.command,'$.retryOf')=runs.id) ELSE 0 END AS superseded,(status='interrupted' OR COALESCE(error,'') LIKE '%PROVIDER_UNCERTAIN%') AS executionUncertain,error FROM runs WHERE chat_id=?
    UNION ALL
    SELECT j.id,j.kind,j.status,j.created_at,j.updated_at,j.source_revision,j.generation,j.source_hash,CASE WHEN j.kind='translation' AND j.status IN ('failed','partial','stale') AND COALESCE(j.error,'') NOT LIKE '%PROVIDER_UNCERTAIN%' THEN EXISTS(SELECT 1 FROM jobs newer WHERE newer.chat_id=j.chat_id AND newer.source_revision=j.source_revision AND newer.source_hash=j.source_hash AND newer.kind='translation' AND newer.status='completed' AND (newer.revision,newer.created_at,newer.id) > (j.revision,j.created_at,j.id)) ELSE 0 END,(j.status='interrupted' OR COALESCE(j.error,'') LIKE '%PROVIDER_UNCERTAIN%'),j.error FROM jobs j JOIN sources s ON s.id=j.source_revision
      WHERE j.chat_id=? AND j.kind!='status' AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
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

function readerActivityDual(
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

type CachedReaderWorkPresentation = {
  workPresentation: ReturnType<typeof toReaderWorkPresentation>;
  imageAliases: Record<string, string>;
  workPresentationHash: string;
};

const READER_WORK_PRESENTATION_CACHE_LIMIT = 32;
const readerWorkPresentationCacheByStore = new WeakMap<
  Store,
  Map<string, CachedReaderWorkPresentation>
>();

function readerWorkPresentationCache(store: Store): Map<string, CachedReaderWorkPresentation> {
  let map = readerWorkPresentationCacheByStore.get(store);
  if (!map) {
    map = new Map();
    readerWorkPresentationCacheByStore.set(store, map);
  }
  return map;
}

function chatHasPresentationCapability(
  store: Store,
  chatId: string,
  chat: ReturnType<Store['chat']>,
  profile: ChatProfile,
  hints?: { hasNativeWork?: boolean; hasNarrativeGraph?: boolean }
): boolean {
  if (hints?.hasNativeWork || hints?.hasNarrativeGraph) return true;
  if (chat.botId && hasNarrativeGraph(store.db, chat.botId)) return true;
  if (store.profiles.hasNativeRisuAttachments(chatId, profile)) return true;
  const attachmentIds = (profile.packageAttachments ?? []).map((item) => item.id);
  if (!attachmentIds.length) return false;
  return Boolean(
    store.db
      .prepare(
        `SELECT 1 FROM versions
         WHERE kind='content' AND id IN (SELECT value FROM json_each(?))
           AND (json_extract(body,'$.format')='native-work-v1' OR json_type(body,'$.package') IS NOT NULL)
         LIMIT 1`
      )
      .get(JSON.stringify(attachmentIds))
  );
}

export function readerRuns(
  store: Store,
  id: string,
  scope?: string[],
  chat?: ReturnType<Store['chat']>,
  options?: {
    profile?: ChatProfile;
    chatHasPackages?: boolean;
    retries?: ReadonlyMap<string, string>;
  }
) {
  const resolvedChat = chat ?? store.chat(id);
  const allowBotAssets = botAssetsEnabled(resolveRunSettings(store.db, resolvedChat.settings));
  let resolvedChatHasPackages = options?.chatHasPackages;
  const chatNeedsPresentation = () => {
    if (resolvedChatHasPackages === undefined) {
      const profile = options?.profile ?? store.profiles.get(id, resolvedChat);
      resolvedChatHasPackages = chatHasPresentationCapability(store, id, resolvedChat, profile);
    }
    return resolvedChatHasPackages;
  };
  const sceneUsage = new Map(
    (
      store.db
        .prepare(`SELECT id AS attemptId,run_id AS runId,input_tokens AS inputTokens,output_tokens AS outputTokens,
        json_extract(request,'$.requestContext') AS context,
        json_extract(request,'$.requestReceipt') AS receipt,
        json_extract(request,'$.protocol') AS protocol
        FROM attempts WHERE rowid IN (SELECT MAX(rowid) FROM attempts
        WHERE chat_id=? AND run_id IS NOT NULL AND job_id IS NULL AND usage_kind='writing'
        ${scope ? 'AND run_id IN (SELECT value FROM json_each(?))' : ''} GROUP BY run_id)`)
        .all(id, ...(scope ? [JSON.stringify(scope)] : [])) as {
        runId: string;
        attemptId: string;
        inputTokens: number | null;
        outputTokens: number | null;
        context: string | null;
        receipt: string | null;
        protocol: string | null;
      }[]
    ).map(({ runId, context, receipt, protocol, ...tokens }) => [
      runId,
      {
        ...tokens,
        inputScope: protocol === 'codex-app-server-v1' ? 'turn' : 'request',
        context: context ? JSON.parse(context) : null,
        receipt: receipt ? JSON.parse(receipt) : null,
      } as SceneUsageReceipt,
    ])
  );
  const costs = sceneCosts(store, id, scope);
  // Probe a single checkpoint by its composite key, only if this page contains the head.
  const head = resolvedChat.headRevision;
  const rows = store.db
    .prepare(`SELECT id,chat_id AS chatId,parent_revision AS parentRevision,status,request,source_revision AS sourceRevision,error,usage,created_at AS createdAt,updated_at AS updatedAt,
    CASE WHEN status IN ('queued','running') THEN '' ELSE partial_text END AS partialText,
    CASE WHEN source_revision=? THEN EXISTS(
      SELECT 1 FROM scene_checkpoints c
      WHERE c.chat_id=runs.chat_id AND c.checkpoint_id=runs.source_revision
        AND CASE WHEN instr(c.body,'"writerWriteback"')>0 AND json_valid(c.body)
          THEN json_type(c.body,'$.writerWriteback')='object'
            AND json_extract(c.body,'$.writerWriteback.undoneAt') IS NULL END
    ) END AS hasWriterWriteback,
    COALESCE(json_extract(snapshot,'$.invalidatedBySceneDeletion'),0) AS invalidatedBySceneDeletion,
    (((status='failed' AND (substr(error,1,4)='JEV_' OR substr(error,1,9)='JUDGMENT_'))
      OR (status='interrupted' AND json_extract(snapshot,'$.mainJudgmentPending')=1)) AND source_revision IS NULL
      AND json_type(snapshot,'$.settled') IS NULL
      AND COALESCE(json_extract(snapshot,'$.mainJudgmentEnabled'),0)!=0
      AND json_type(snapshot,'$.mainJudgment')='object'
      AND partial_text=json_extract(snapshot,'$.mainJudgment.response')
      AND json_type(snapshot,'$.nativeRisuExecution.output') IS NULL) AS canRejudge,
    ${READER_RETRY_OF} AS retryOf,
    EXISTS(SELECT 1 FROM dismissed_reader_runs d WHERE d.run_id=runs.id) AS readerDismissed,
    json_extract(snapshot,'$.settingsRevision') AS settingsRevision,${authoredOpeningSql('snapshot')} AS opening,CASE WHEN ${authoredOpeningSql('snapshot')} THEN NULL ELSE COALESCE(json_extract(snapshot,'$.displayModelTitle'),json_extract(snapshot,'$.profile.models.main.title')) END AS modelTitle,json_extract(snapshot,'$.profile.models.main.executionMode') AS executionMode,CASE WHEN json_extract(snapshot,'$.profile.models.main.executionMode')='batch' THEN json_extract(snapshot,'$.profile.models.main.connection.protocol') END AS executionProtocol,(COALESCE(json_array_length(snapshot,'$.profile.packageAttachments'),0)>0) AS hasAttachments,(instr(snapshot,'"nativeRisuPreset"')>0 OR instr(snapshot,'"nativeRisu"')>0 OR instr(snapshot,'"nativeWork"')>0 OR instr(snapshot,'"visualReceipt"')>0) AS snapshotHasPackages,
    CASE WHEN json_type(snapshot,'$.packageStart') IS NOT NULL THEN json_object('mode',json_extract(snapshot,'$.packageStart.mode'),'title',json_extract(snapshot,'$.packageStart.title'),'startId',json_extract(snapshot,'$.packageStart.startId'),'packageId',json_extract(snapshot,'$.packageStart.packageId'),'packageRevision',json_extract(snapshot,'$.packageStart.packageRevision')) END AS packageStart,
    CASE WHEN json_type(snapshot,'$.contextPlan')='object' THEN json_object('status',json_extract(snapshot,'$.contextPlan.status'),'inputTokenLimit',json_extract(snapshot,'$.contextPlan.budget.inputTokenLimit'),'estimatedInputTokens',json_extract(snapshot,'$.contextPlan.estimatedInputTokens'),'compactedSources',json_array_length(snapshot,'$.contextPlan.compacted'),'summaryCalls',json_extract(snapshot,'$.contextPlan.summaryCalls'),'error',json_extract(snapshot,'$.contextPlan.error')) END AS contextSummary,
    CASE WHEN source_revision IS NULL AND json_extract(snapshot,'$.narrative.isNativeWork')=1 THEN json_extract(snapshot,'$.narrative.storyUiAssetUrls') END AS streamingImageAliases,
    json_extract(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations') AS revealAuthorizations,
    CASE WHEN json_array_length(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations')>0 THEN json_extract(snapshot,'$.narrativeReceipt.cast') END AS revealCast,
    json_object('loreContextReset',json_extract(snapshot,'$.loreContextReset'),'requestImages',json_extract(snapshot,'$.requestImages'),'replacement',json_extract(snapshot,'$.replacement'),'readScope',json_extract(snapshot,'$.readScope')) AS snapshot
    FROM runs
    WHERE runs.chat_id=? ${scope ? 'AND runs.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY runs.created_at,runs.id`)
    .all(head, id, ...(scope ? [JSON.stringify(scope)] : [])) as (Record<string, any> & {
    id: string;
    chatId: string;
    request: string;
    parentRevision: string | null;
    settingsRevision: number;
    createdAt: string;
    updatedAt: string;
    status: ReaderRun['status'];
    error: string | null;
    retryOf: string | null;
    sourceRevision: string | null;
  })[];
  const retries = options?.retries ?? (scope ? chatRetries(store, id) : latestRetries(rows));
  const runs = rows.map(
    ({
      hasWriterWriteback,
      invalidatedBySceneDeletion,
      streamingImageAliases,
      revealAuthorizations,
      revealCast,
      hasAttachments,
      snapshotHasPackages,
      ...row
    }) => {
      const { readScope: rawReadScope, ...parsedSnapshot } = JSON.parse(row.snapshot);
      let parsedRevealAuthorizations:
        | import('../../core/narrative-ledger.js').RevealAuthorization[]
        | undefined;
      if (typeof revealAuthorizations === 'string') {
        try {
          const parsed = JSON.parse(revealAuthorizations);
          if (Array.isArray(parsed) && parsed.length > 0) {
            parsedRevealAuthorizations = parsed;
          }
        } catch {}
      }
      let parsedRevealCast:
        | {
            entityId: string;
            role: import('../../core/narrative-ledger.js').NarrativeCastReceiptEntry['role'];
          }[]
        | undefined;
      if (parsedRevealAuthorizations && typeof revealCast === 'string') {
        try {
          const parsed = JSON.parse(revealCast);
          if (Array.isArray(parsed)) {
            parsedRevealCast = parsed
              .filter(
                (
                  entry
                ): entry is {
                  entityId: string;
                  role: import('../../core/narrative-ledger.js').NarrativeCastReceiptEntry['role'];
                } =>
                  Boolean(
                    entry && typeof entry.entityId === 'string' && typeof entry.role === 'string'
                  )
              )
              .map(({ entityId, role }) => ({ entityId, role }));
          }
        } catch {}
      }
      let runImageAliases: Record<string, string> | undefined;
      if (typeof streamingImageAliases === 'string') {
        if (!allowBotAssets) {
          runImageAliases = {};
        } else {
          try {
            const parsedAliases = JSON.parse(streamingImageAliases);
            if (
              parsedAliases &&
              typeof parsedAliases === 'object' &&
              !Array.isArray(parsedAliases)
            ) {
              runImageAliases = filterReadingImageAliases(
                parsedAliases as Record<string, string | null>
              );
            }
          } catch {}
        }
      }
      return {
        ...row,
        ...(hasWriterWriteback !== null ? { hasWriterWriteback: !!hasWriterWriteback } : {}),
        supersededBy: row.sourceRevision === null ? (retries.get(row.id) ?? null) : null,
        hasPackages: Boolean(snapshotHasPackages || (hasAttachments && chatNeedsPresentation())),
        ...(row.status === 'running' && { phase: runPhase(readStoredRunSnapshot(store, row.id)) }),
        ...(runImageAliases !== undefined ? { imageAliases: runImageAliases } : {}),
        canRejudge: !!row.canRejudge,
        canAcceptPartial: canAcceptPartialRun({
          status: row.status,
          sourceRevision: row.sourceRevision,
          error: row.error,
          partialText: typeof row.partialText === 'string' ? row.partialText : undefined,
          snapshot: invalidatedBySceneDeletion ? { invalidatedBySceneDeletion: true } : undefined,
        }),
        readerDismissed: !!row.readerDismissed,
        opening: row.opening ? (true as const) : undefined,
        executionMode: row.executionMode ?? undefined,
        ...(row.executionMode === 'batch' &&
        typeof row.executionProtocol === 'string' &&
        PROVIDER_PROTOCOLS.includes(row.executionProtocol as ProviderProtocol)
          ? { executionProtocol: row.executionProtocol as ProviderProtocol }
          : {}),
        ...costs.get(row.id),
        sceneUsage: sceneUsage.get(row.id),
        snapshot: {
          ...parsedSnapshot,
          loreContextReset: !!parsedSnapshot.loreContextReset,
          ...(rawReadScope ? { readScope: rawReadScope } : {}),
          ...(parsedRevealAuthorizations
            ? {
                narrativeReceipt: {
                  consumedDirection: { revealAuthorizations: parsedRevealAuthorizations },
                  ...(parsedRevealCast ? { cast: parsedRevealCast } : {}),
                },
              }
            : {}),
        },
        contextSummary: row.contextSummary ? JSON.parse(row.contextSummary) : undefined,
        packageStart: row.packageStart ? JSON.parse(row.packageStart) : undefined,
        usage: row.usage
          ? JSON.parse(row.usage)
          : {
              modelCalls: costs.get(row.id)?.estimatedCost.attemptCount ?? 0,
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
            },
        ...(/^(?:HTTP_4\d\d|GEMINI_BATCH_ERRORED|ANTHROPIC_BATCH_ERRORED|VERTEX_DEFERRED_FAILED|VERTEX_DEFERRED_ERRORED)$/u.test(
          String(row.error ?? '')
        )
          ? { rejection: attemptRejection(store, 'run_id', row.id) }
          : {}),
      };
    }
  );
  return runs;
}

function blockRanges(blocks: SourceBlock[]): ReaderBlockRange[] {
  return blocks.map(({ anchor, index, start, end }) => ({ anchor, index, start, end }));
}
function layoutRanges(layout: TranslationLayout) {
  return { ...layout, blocks: blockRanges(layout.blocks) };
}

export function readerDetail(store: Store, id: string, query: Record<string, string | undefined>) {
  fields(record(query), [
    'source',
    'since',
    'known',
    'navigationCursor',
    'illustrationDelta',
    'workPresentationHash',
    'limit',
  ]);
  const chat = store.chat(id);
  const rows = store.db
    .prepare(
      `SELECT s.id,s.parent_revision AS parentRevision,s.run_id AS runId,s.created_at AS createdAt,
        s.request_text AS source_request_text,s.is_opening AS is_opening,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash,
        c.revision,c.request_text,c.request_enabled,c.scene_enabled
       FROM sources s LEFT JOIN scene_context c ON c.source_id=s.id WHERE s.chat_id=?`
    )
    .all(id) as ({
    id: string;
    parentRevision: string | null;
    runId: string | null;
    source_request_text: string | null;
    is_opening: number | null;
    createdAt: string;
    hash: string;
  } & SceneContextRow)[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let head = chat.headRevision;
  while (head && !seen.has(head)) {
    seen.add(head);
    const row = byId.get(head);
    if (!row) break;
    chain.push(head);
    head = row.parentRevision;
  }
  chain.reverse();
  const parsedLimit = query.limit === undefined ? 5 : Number(query.limit);
  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50)
    throw new HttpError(400, 'Invalid reader page limit');
  const limit = Math.max(5, Math.min(50, parsedLimit));
  let start = query.source ? chain.indexOf(query.source) : 0;
  if (start < 0) {
    const targetRow = query.source ? byId.get(query.source) : undefined;
    if (!targetRow) throw new HttpError(404, 'Source is not in this chat');
    let parent = targetRow.parentRevision;
    while (parent) {
      const ancestorIdx = chain.indexOf(parent);
      if (ancestorIdx >= 0) {
        start = ancestorIdx;
        break;
      }
      parent = byId.get(parent)?.parentRevision ?? null;
    }
    if (start < 0) start = 0;
  }
  start = Math.floor(start / limit) * limit;
  const order = chain.slice(start, start + limit);
  const cursor = store.latestEventSequence(id);
  const since = query.since === undefined ? null : Number(query.since);
  if (since !== null && (!Number.isSafeInteger(since) || since < 0 || since > cursor))
    throw new HttpError(400, 'Invalid reader cursor');
  const events = since === null ? null : store.events(id, since);
  const navigationUnchanged =
    events !== null &&
    query.navigationCursor === String(since) &&
    events.every(
      ({ kind }) =>
        kind.startsWith('job.') ||
        kind.startsWith('illustration.') ||
        kind === 'illustration-layout.updated' ||
        [
          'run.delta',
          'run.running',
          'run.usage',
          'run.context.updated',
          'run.output.staged',
        ].includes(kind)
    );
  const changed = changedReaderSources(store, id, events ?? []);
  const known = new Set((query.known ?? '').split(','));
  const needsSource = (sourceId: string) =>
    !events || !known.has(sourceId) || changed.sources.has(sourceId);
  const illustrationSourceIds = order.filter(
    (sourceId) => needsSource(sourceId) || changed.illustrations.has(sourceId)
  );
  // Older readers replace illustrations only for scenes included in `sources`.
  const neededSourceIds =
    query.illustrationDelta === '1'
      ? illustrationSourceIds.filter(needsSource)
      : illustrationSourceIds;
  const sources = store.sourcesBatch(neededSourceIds).map((source) => ({
    ...source,
    sceneContext: sceneContextFromRow(byId.get(source.id)!),
  }));
  const sourcesById = new Map(sources.map((source) => [source.id, source]));
  const jobIdsBySource = readerJobIdsBatch(store, sources);
  const allJobIds = sources.flatMap((source) => jobIdsBySource.get(source.id) ?? []);
  const jobsById = store.jobsBatch(allJobIds, 'reader', sourcesById);
  const jobs = sources.flatMap((source) => {
    const ids = jobIdsBySource.get(source.id) ?? [];
    return ids
      .flatMap((jobId) => {
        const job = jobsById.get(jobId);
        return job ? [job] : [];
      })
      .filter((job) => {
        if (job.sourceHash !== source.hash) return false;
        if (job.kind !== 'translation') return true;
        if (job.status === 'completed') {
          try {
            validateTranslationArtifact(job, source);
          } catch {
            return false;
          }
        }
        return true;
      })
      .map(({ input: _input, ...job }) => {
        const rejection =
          /AUXILIARY_PROVIDER_(?:HTTP_4\d\d|GEMINI_BATCH_ERRORED|ANTHROPIC_BATCH_ERRORED|VERTEX_DEFERRED_FAILED|VERTEX_DEFERRED_ERRORED)$/u.test(
            job.error ?? ''
          )
            ? attemptRejection(store, 'job_id', job.id)
            : undefined;
        return rejection ? { ...job, rejection } : job;
      });
  });
  const indexRows = store.db
    .prepare(`SELECT id,rowid AS admissionOrder,parent_revision AS parentRevision,${READER_RETRY_OF} AS retryOf,source_revision AS sourceRevision,status,
    ${
      navigationUnchanged
        ? 'NULL AS request,NULL AS opening'
        : `CASE WHEN id IN (SELECT value FROM json_each(?)) THEN request END AS request,
    ${authoredOpeningSql('snapshot')} AS opening`
    }
    FROM runs WHERE chat_id=? ORDER BY created_at,id`)
    .all(
      ...(navigationUnchanged
        ? []
        : [
            JSON.stringify(
              chain
                .map((sourceId) => byId.get(sourceId)!.runId)
                .filter((runId): runId is string => runId !== null)
            ),
          ]),
      id
    ) as {
    id: string;
    parentRevision: string | null;
    sourceRevision: string | null;
    status: string;
    admissionOrder: number;
    retryOf: string | null;
    request: string | null;
    opening: number | null;
  }[];
  const requestRows = new Map(indexRows.map((run) => [run.id, run]));
  const orderCache = new Map<string, number>();
  const requestOrder = (id: string) => readerRequestOrder(requestRows, id, orderCache);
  const superseded = latestRetries(indexRows);
  const sourceOrderAt = (chainIndex: number, fallback: number): number => {
    for (let i = chainIndex; i >= 0; i--) {
      const rId = byId.get(chain[i]!)?.runId;
      if (rId) return requestOrder(rId);
    }
    return fallback;
  };
  const nextSourceOrderAt = (chainIndex: number, fallback: number): number => {
    for (let i = chainIndex; i < chain.length; i++) {
      const rId = byId.get(chain[i]!)?.runId;
      if (rId) return requestOrder(rId);
    }
    return fallback;
  };
  const previousOrder = start > 0 ? sourceOrderAt(start - 1, -Infinity) : -Infinity;
  const finalOrder =
    start + order.length < chain.length
      ? nextSourceOrderAt(start + order.length - 1, Infinity)
      : Infinity;
  const chainSet = new Set(chain);
  const pageIds = new Set(order);
  const profile = store.profiles.get(id, chat);
  const nativeWorkState = resolveChatNativeWorkState(store, id, chat, profile);
  const hasNarrativeGraphFlag =
    Boolean(nativeWorkState.nativeWork) ||
    Boolean(chat.botId && hasNarrativeGraph(store.db, chat.botId));
  const chatHasPackages = chatHasPresentationCapability(store, id, chat, profile, {
    hasNativeWork: Boolean(nativeWorkState.nativeWork),
    hasNarrativeGraph: hasNarrativeGraphFlag,
  });
  const runs = readerRuns(
    store,
    id,
    indexRows
      .filter(
        (run) =>
          (run.sourceRevision === null &&
            !superseded.has(run.id) &&
            (run.parentRevision === null || chainSet.has(run.parentRevision)) &&
            requestOrder(run.id) > previousOrder &&
            requestOrder(run.id) <= finalOrder) ||
          (run.sourceRevision !== null && pageIds.has(run.sourceRevision)) ||
          ['queued', 'running'].includes(run.status)
      )
      .map((run) => run.id),
    chat,
    { profile, chatHasPackages, retries: superseded }
  );
  for (const run of runs) Object.assign(run, { requestOrder: requestOrder(run.id) });
  const pendingRunIds = runs
    .filter((run) => {
      if (!isReaderPendingRun(run)) return false;
      return (
        ['queued', 'running'].includes(requestRows.get(run.id)?.status ?? '') ||
        (requestOrder(run.id) > previousOrder && requestOrder(run.id) <= finalOrder)
      );
    })
    .map((run) => run.id);
  function buildNavigation() {
    let sceneNumber = 0;
    const titles = sceneTitles(store, id);
    return chain.map((sourceId) => {
      const source = byId.get(sourceId)!;
      const run = source.runId ? requestRows.get(source.runId) : undefined;
      const request = String(
        source.request_text ?? run?.request ?? source.source_request_text ?? ''
      )
        .replace(/\s+/gu, ' ')
        .trim();
      const characters = Array.from(request.slice(0, 202));
      const opening = Boolean(source.is_opening || run?.opening);
      if (!opening) sceneNumber++;
      const label = opening
        ? '첫 메시지'
        : characters.length > 100
          ? `${characters.slice(0, 99).join('')}…`
          : request || `장면 ${sceneNumber}`;
      const row = byId.get(sourceId);
      return {
        id: sourceId,
        number: sceneNumber,
        label: titles.get(sourceId) || label,
        ...(titles.has(sourceId) ? { title: titles.get(sourceId)! } : {}),
        ...(!opening && titles.has(sourceId) ? { requestLabel: label } : {}),
        ...(opening ? { opening: true as const } : {}),
        ...(row?.hash ? { sourceHash: row.hash } : {}),
      };
    });
  }
  const activeJobs = Number(
    (
      store.db
        .prepare(
          `SELECT COUNT(*) AS count FROM jobs j JOIN sources s ON s.id=j.source_revision WHERE j.chat_id=? AND j.status IN ('queued','running') AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)`
        )
        .get(id) as { count: number }
    ).count
  );
  const assetsChanged =
    !events ||
    events.some(
      (event) =>
        event.kind.startsWith('asset.') ||
        event.kind.startsWith('job.') ||
        event.kind.startsWith('source.')
    );
  const { activity, responseActivity } = readerActivityDual(store, id, order, superseded);
  const allowReaderBotAssets = botAssetsEnabled(resolveRunSettings(store.db, chat.settings));
  let workPresentation: ReturnType<typeof toReaderWorkPresentation> | undefined;
  let imageAliases: Record<string, string> = {};
  let workPresentationHash: string | undefined;
  if (nativeWorkState.nativeWork) {
    const workContent = nativeWorkState.nativeWork;
    const snapEpoch = store.snapshotEpoch();
    const graphEpoch = store.narrativeGraphEpoch();
    const ledgerEpoch = store.narrativeLedgerEpoch();
    const wpCacheKey =
      !store.db.isTransaction && snapEpoch >= 0 && graphEpoch >= 0 && ledgerEpoch >= 0
        ? `${id}\0${workContent.id}@${workContent.revision}\0${snapEpoch}\0${graphEpoch}\0${ledgerEpoch}\0${allowReaderBotAssets ? 1 : 0}\0${chat.settings.workScriptAuxEnabled ?? ''}\0${chat.headRevision ?? ''}`
        : null;
    const wpCache = wpCacheKey ? readerWorkPresentationCache(store) : null;
    const wpCached = wpCache && wpCacheKey ? wpCache.get(wpCacheKey) : undefined;
    if (wpCached && wpCache && wpCacheKey) {
      wpCache.delete(wpCacheKey);
      wpCache.set(wpCacheKey, wpCached);
      workPresentation = wpCached.workPresentation;
      imageAliases = wpCached.imageAliases;
      workPresentationHash = wpCached.workPresentationHash;
    } else {
      const scriptBundle = buildReaderWorkScriptBundleSync(workContent.work.scripts, chat.settings);
      const scriptCatalog = scriptBundle?.modules.length
        ? buildWorkScriptCatalogSnapshots(store, workContent, {
            chatId: id,
            sourceId: chat.headRevision,
            allowBotAssets: allowReaderBotAssets,
            audience: 'reader',
          })
        : undefined;
      workPresentation = toReaderWorkPresentation(
        workContent.work.presentation,
        workContent.work.visuals,
        {
          fonts: workContent.work.fonts,
          audio: workContent.work.audio,
          views: workContent.work.views,
          scripts: scriptBundle,
          ...(scriptCatalog
            ? {
                scriptImages: scriptCatalog.images,
                scriptEntities: scriptCatalog.entities,
              }
            : {}),
          ...(workContent.work.openings.length > 0 &&
          (workContent.work.views?.length || workContent.work.scripts?.modules.length)
            ? {
                openings: buildWorkOpeningSummaries(workContent.work, allowReaderBotAssets),
              }
            : {}),
        }
      );
      // Hash the reader-visible projection together. A branch switch or inherited asset
      // setting can change the allowed images without changing the work revision.
      imageAliases =
        scriptCatalog?.imageAliases ??
        (allowReaderBotAssets && workContent.work.images.length
          ? filterReadingImageAliases(
              Object.fromEntries(
                projectNativeWorkVisualCatalog(store, workContent, true, {
                  chatId: id,
                  throughSourceId: chat.headRevision,
                  audience: 'reader',
                }).urlMap
              )
            )
          : {});
      workPresentationHash = createHash('sha256')
        .update(JSON.stringify([workPresentation, imageAliases]))
        .digest('hex');
      if (wpCache && wpCacheKey) {
        wpCache.set(wpCacheKey, { workPresentation, imageAliases, workPresentationHash });
        if (wpCache.size > READER_WORK_PRESENTATION_CACHE_LIMIT) {
          const oldest = wpCache.keys().next().value;
          if (oldest !== undefined) wpCache.delete(oldest);
        }
      }
    }
  }
  const reusePresentation = since !== null && workPresentationHash === query.workPresentationHash;
  const risuOnboarding = nativeWorkState.nativeWork
    ? null
    : (resolveChatRisuOnboarding(store, id, { chat, profile })?.reader ?? null);
  return {
    chat,
    runs,
    sources: sources.map((source) =>
      source.blocks ? { ...source, blocks: blockRanges(source.blocks) } : source
    ),
    jobs: jobs.map(({ translationLayout, previousResult, ...job }) => ({
      ...job,
      ...(translationLayout ? { translationLayout: layoutRanges(translationLayout) } : {}),
      ...(previousResult
        ? {
            previousResult: {
              ...previousResult,
              ...(previousResult.translationLayout
                ? { translationLayout: layoutRanges(previousResult.translationLayout) }
                : {}),
            },
          }
        : {}),
    })),
    illustrations: illustrationsForSources(store, illustrationSourceIds),
    profile,
    ...(assetsChanged ? { assets: store.assets.list(id, true) } : {}),
    reader: {
      canChangePackageStart: canChangePackageStart(store, id, { chat, profile, chain }),
      ...(risuOnboarding ? { risuOnboarding } : {}),
      ...(nativeWorkState.isNativeWorkOnly ? { isNativeWork: true } : {}),
      ...(hasNarrativeGraphFlag ? { hasNarrativeGraph: true } : {}),
      ...(workPresentationHash ? { workPresentationHash } : {}),
      ...(!reusePresentation && workPresentation ? { workPresentation } : {}),
      ...(!reusePresentation && nativeWorkState.nativeWork ? { imageAliases } : {}),
      navigation: navigationUnchanged ? [] : buildNavigation(),
      navigationUnchanged,
      illustrationSourceIds,
      presentationRevisions: readerPresentationRevisions(
        store,
        id,
        order,
        profile,
        chat.settings,
        chain
      ),
      branchTree: computeSceneBranchTree(rows, chain),
      pendingRunIds,
      activity,
      responseActivity,
      headSourceHash: chat.headRevision
        ? ((
            store.db
              .prepare(
                'SELECT COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash FROM sources s WHERE s.id=?'
              )
              .get(chat.headRevision) as { hash: string } | undefined
          )?.hash ?? null)
        : null,
      activeJobs,
      cursor,
      order,
      start,
      total: chain.length,
      previous: start > 0 ? chain[Math.max(0, start - limit)] : null,
      next: chain[start + limit] ?? null,
      latest: chain[Math.max(0, Math.floor((chain.length - 1) / limit) * limit)] ?? null,
      projection: true as const,
    },
  } satisfies ReaderResponse;
}
