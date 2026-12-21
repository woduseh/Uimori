import { createHash } from 'node:crypto';
import { authoredOpeningSql } from './authored-opening.js';
import { canChangePackageStart } from '../library/package-start.js';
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
import { readerPresentationRevisions } from './reader-data.js';
import { PROMPT_WORKSPACE_UPDATED } from '../library/prompt-workspace-events.js';
import { providerRejection } from '../../core/provider-rejection.js';
import { canAcceptPartialRun } from '../../core/partial-run-recovery.js';
import { isReaderPendingRun, readerRequestOrder } from '../../core/reader-conversation.js';
import { runPhase } from '../execution/run-phase.js';
import { readStoredRunSnapshot } from '../execution/run-projections.js';
import { botAssetsEnabled } from '../../core/chat-settings.js';
import { toReaderWorkPresentation } from '../../core/native-work.js';
import { filterReadingImageAliases } from '../../core/reading-markdown.js';
import {
  parseChatGenerationDefaults,
  resolveRunSettings,
  resolveRunSettingsFromDefaults,
} from './chat-generation-defaults.js';
import { computeSceneBranchTree } from './scene-tree.js';
import { type SceneContextRow, sceneContextFromRow } from './scene-context.js';
import { sceneCostsAndUsage } from '../execution/task-trace.js';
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

const ACTIVITY_CTE = `WITH activity AS (
    SELECT id,'main' AS kind,status,created_at AS createdAt,updated_at AS updatedAt,source_revision AS sourceRevision,0 AS generation,NULL AS sourceHash,CASE WHEN source_revision IS NULL THEN EXISTS(SELECT 1 FROM runs newer WHERE newer.chat_id=runs.chat_id AND json_extract(newer.command,'$.retryOf')=runs.id) ELSE 0 END AS superseded,(status='interrupted' OR COALESCE(error,'') LIKE '%PROVIDER_UNCERTAIN%') AS executionUncertain,error FROM runs WHERE chat_id=?
    UNION ALL
    SELECT j.id,j.kind,j.status,j.created_at,j.updated_at,j.source_revision,j.generation,j.source_hash,CASE WHEN j.kind='translation' AND j.status IN ('failed','partial','stale') AND COALESCE(j.error,'') NOT LIKE '%PROVIDER_UNCERTAIN%' THEN EXISTS(SELECT 1 FROM jobs newer WHERE newer.chat_id=j.chat_id AND newer.source_revision=j.source_revision AND newer.source_hash=j.source_hash AND newer.kind='translation' AND newer.status='completed' AND (newer.revision,newer.created_at,newer.id) > (j.revision,j.created_at,j.id)) ELSE 0 END,(j.status='interrupted' OR COALESCE(j.error,'') LIKE '%PROVIDER_UNCERTAIN%'),j.error FROM jobs j JOIN sources s ON s.id=j.source_revision
      WHERE j.chat_id=? AND j.kind!='status' AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
    UNION ALL
    SELECT j.id,'illustration',j.status,j.created_at,j.updated_at,j.source_revision,j.generation,j.source_hash,0,(j.status='interrupted'),j.error FROM illustration_jobs j
      WHERE j.chat_id=?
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
  rows: RawActivityRow[]
): ReaderActivity[] {
  if (!rows.length) return [];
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
      superseded: !!row.superseded,
      executionUncertain: !!row.executionUncertain,
      ...(row.error ? { error: row.error } : { error: null }),
      ...(summary ? { summary } : {}),
      startedAt,
      finishedAt,
    };
  });
}

function readerActivity(
  store: Store,
  chatId: string,
  sourceIds?: string[],
  page?: { before: [string, string] | null; limit: number }
): ReaderActivity[] {
  const selection = page
    ? `SELECT * FROM activity ${page.before ? 'WHERE (updatedAt,id) < (?,?)' : ''} ORDER BY updatedAt DESC,id DESC LIMIT ?`
    : sourceIds
      ? 'SELECT * FROM activity WHERE sourceRevision IN (SELECT value FROM json_each(?)) ORDER BY createdAt,id'
      : "SELECT * FROM activity WHERE status IN ('queued','running') UNION ALL SELECT * FROM recent ORDER BY createdAt,id";
  const rows = store.db
    .prepare(
      `${ACTIVITY_CTE}, recent AS (SELECT * FROM activity WHERE status NOT IN ('queued','running') ORDER BY updatedAt DESC,id DESC LIMIT 30)
  ${selection}`
    )
    .all(
      chatId,
      chatId,
      chatId,
      ...(page
        ? [...(page.before ?? []), page.limit]
        : sourceIds
          ? [JSON.stringify(sourceIds)]
          : [])
    ) as RawActivityRow[];
  return hydrateActivityRows(store, chatId, rows);
}

type BoundedActivityRow = RawActivityRow & {
  bucket: 'global' | 'page' | 'own';
  startedAt: string;
  finishedAt: string | null;
  ownSeq: number | null;
  sRequest: string | null;
  sModelTitle: string | null;
  sExecutionMode: string | null;
  sExecutionProtocol: string | null;
  sAttempt: number | null;
  sTask: string | null;
  sGenerator: string | null;
  sFocus: string | null;
  sPresetTitle: string | null;
  sDiagnostic: string | null;
};

function buildBoundedActivitySummary(row: BoundedActivityRow): ReaderActivitySummary | undefined {
  if (row.kind === 'main') {
    const subject = compactSnippet(row.sRequest, 120);
    const modelTitle = compactSnippet(row.sModelTitle, 80);
    const executionMode = row.sExecutionMode === 'batch' ? ('batch' as const) : undefined;
    const executionProtocol =
      executionMode === 'batch' &&
      typeof row.sExecutionProtocol === 'string' &&
      PROVIDER_PROTOCOLS.includes(row.sExecutionProtocol as ProviderProtocol)
        ? (row.sExecutionProtocol as ProviderProtocol)
        : undefined;
    if (subject || modelTitle || executionMode) {
      return {
        ...(subject ? { subject } : {}),
        ...(modelTitle ? { modelTitle } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(executionProtocol ? { executionProtocol } : {}),
      };
    }
    return undefined;
  }
  if (row.kind === 'translation') {
    const modelTitle = compactSnippet(row.sModelTitle, 80);
    const executionMode = row.sExecutionMode === 'batch' ? ('batch' as const) : undefined;
    const executionProtocol =
      executionMode === 'batch' &&
      typeof row.sExecutionProtocol === 'string' &&
      PROVIDER_PROTOCOLS.includes(row.sExecutionProtocol as ProviderProtocol)
        ? (row.sExecutionProtocol as ProviderProtocol)
        : undefined;
    const attempt = Number(row.sAttempt ?? 0);
    const summary: ReaderActivitySummary = {
      ...(modelTitle ? { modelTitle } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(executionProtocol ? { executionProtocol } : {}),
      ...(attempt > 1 ? { attempt } : {}),
    };
    return Object.keys(summary).length ? summary : undefined;
  }
  if (row.kind === 'illustration') {
    const subject = compactSnippet(row.sFocus, 120);
    const presetTitle = compactSnippet(row.sPresetTitle, 80);
    const modelTitle = compactSnippet(row.sModelTitle, 80);
    const illustrationTask =
      row.sTask === 'plan' || row.sTask === 'render' || row.sTask === 'placement'
        ? row.sTask
        : undefined;
    const generator =
      row.sGenerator === 'codex' ||
      row.sGenerator === 'comfyui' ||
      row.sGenerator === 'novelai' ||
      row.sGenerator === 'fixture'
        ? row.sGenerator
        : undefined;
    const diag = illustrationDiagnosticSnippet(row.sDiagnostic);
    const attempt = Number(row.sAttempt ?? 0);
    const summary: ReaderActivitySummary = {
      ...(subject ? { subject } : {}),
      ...(modelTitle ? { modelTitle } : {}),
      ...(illustrationTask ? { illustrationTask } : {}),
      ...(generator ? { generator } : {}),
      ...(presetTitle ? { presetTitle } : {}),
      ...(attempt > 0 ? { attempt } : {}),
      ...diag,
    };
    return Object.keys(summary).length ? summary : undefined;
  }
  return undefined;
}

function readerActivityDual(
  store: Store,
  chatId: string,
  order: string[]
): {
  activity: ReaderActivity[];
  responseActivity: ReaderActivity[];
  activeJobs: number;
  ownBySource: Map<string, number>;
} {
  const rows = store
    .stmt(
      `WITH
        runs_active AS (
          SELECT id,'main' AS kind,created_at AS createdAt,updated_at AS updatedAt
          FROM runs WHERE chat_id=?1 AND status IN ('queued','running')
        ),
        runs_recent AS (
          SELECT id,'main' AS kind,created_at AS createdAt,updated_at AS updatedAt
          FROM runs WHERE chat_id=?1 AND status NOT IN ('queued','running')
          ORDER BY updated_at DESC,id DESC LIMIT 30
        ),
        runs_page AS (
          SELECT r.id,'main' AS kind,r.created_at AS createdAt,r.updated_at AS updatedAt
          FROM json_each(?2) ps
          CROSS JOIN runs r ON r.chat_id=?1 AND r.source_revision=ps.value
        ),
        jobs_active AS (
          SELECT j.id,j.kind,j.created_at AS createdAt,j.updated_at AS updatedAt
          FROM jobs j JOIN sources s ON s.id=j.source_revision
          WHERE j.chat_id=?1 AND j.kind!='status' AND j.status IN ('queued','running')
            AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
        ),
        jobs_recent AS (
          SELECT j.id,j.kind,j.created_at AS createdAt,j.updated_at AS updatedAt
          FROM jobs j JOIN sources s ON s.id=j.source_revision
          WHERE j.chat_id=?1 AND j.kind!='status' AND j.status NOT IN ('queued','running')
            AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
          ORDER BY j.updated_at DESC,j.id DESC LIMIT 30
        ),
        jobs_page AS (
          SELECT j.id,j.kind,j.created_at AS createdAt,j.updated_at AS updatedAt
          FROM json_each(?2) ps
          CROSS JOIN jobs j ON j.source_revision=ps.value
          JOIN sources s ON s.id=j.source_revision
          WHERE j.chat_id=?1 AND j.kind!='status'
            AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
        ),
        ill_active AS (
          SELECT id,'illustration' AS kind,created_at AS createdAt,updated_at AS updatedAt
          FROM illustration_jobs WHERE chat_id=?1 AND status IN ('queued','running')
        ),
        ill_recent AS (
          SELECT id,'illustration' AS kind,created_at AS createdAt,updated_at AS updatedAt
          FROM illustration_jobs WHERE chat_id=?1 AND status NOT IN ('queued','running')
          ORDER BY updated_at DESC,id DESC LIMIT 30
        ),
        ill_page AS (
          SELECT j.id,'illustration' AS kind,j.created_at AS createdAt,j.updated_at AS updatedAt
          FROM json_each(?2) ps
          CROSS JOIN illustration_jobs j ON j.source_revision=ps.value
          WHERE j.chat_id=?1
        ),
        recent AS (
          SELECT * FROM (
            SELECT * FROM runs_recent
            UNION ALL SELECT * FROM jobs_recent
            UNION ALL SELECT * FROM ill_recent
          ) ORDER BY updatedAt DESC,id DESC LIMIT 30
        ),
        combined AS (
          SELECT 'global' AS bucket,id,kind,createdAt,updatedAt,NULL AS ownSeq FROM runs_active
          UNION ALL SELECT 'global',id,kind,createdAt,updatedAt,NULL FROM jobs_active
          UNION ALL SELECT 'global',id,kind,createdAt,updatedAt,NULL FROM ill_active
          UNION ALL SELECT 'global',id,kind,createdAt,updatedAt,NULL FROM recent
          UNION ALL SELECT 'page',id,kind,createdAt,updatedAt,NULL FROM runs_page
          UNION ALL SELECT 'page',id,kind,createdAt,updatedAt,NULL FROM jobs_page
          UNION ALL SELECT 'page',id,kind,createdAt,updatedAt,NULL FROM ill_page
          UNION ALL
          SELECT 'own',e.entity_id,'own','','',MAX(e.seq)
          FROM json_each(?2) ps
          CROSS JOIN events e ON e.chat_id=?1 AND e.entity_id=ps.value AND e.kind GLOB 'source.*'
          GROUP BY e.entity_id
        )
      SELECT
        c.bucket,
        c.id,
        c.kind,
        c.ownSeq,
        CASE
          WHEN c.kind='main' THEN r.status
          WHEN c.kind='illustration' THEN ij.status
          WHEN c.kind='own' THEN ''
          ELSE j.status
        END AS status,
        c.createdAt,
        c.updatedAt,
        CASE
          WHEN c.kind='main' THEN r.source_revision
          WHEN c.kind='illustration' THEN ij.source_revision
          WHEN c.kind='own' THEN NULL
          ELSE j.source_revision
        END AS sourceRevision,
        CASE
          WHEN c.kind='main' THEN 0
          WHEN c.kind='illustration' THEN ij.generation
          WHEN c.kind='own' THEN 0
          ELSE j.generation
        END AS generation,
        CASE
          WHEN c.kind='main' THEN NULL
          WHEN c.kind='illustration' THEN ij.source_hash
          WHEN c.kind='own' THEN NULL
          ELSE j.source_hash
        END AS sourceHash,
        CASE
          WHEN c.kind='main' THEN
            CASE WHEN r.source_revision IS NULL THEN EXISTS(SELECT 1 FROM runs newer WHERE newer.chat_id=r.chat_id AND json_extract(newer.command,'$.retryOf')=r.id) ELSE 0 END
          WHEN c.kind='illustration' THEN 0
          WHEN c.kind='own' THEN 0
          ELSE
            CASE WHEN j.kind='translation' AND j.status IN ('failed','partial','stale') AND COALESCE(j.error,'') NOT LIKE '%PROVIDER_UNCERTAIN%' THEN EXISTS(SELECT 1 FROM jobs newer WHERE newer.chat_id=j.chat_id AND newer.source_revision=j.source_revision AND newer.source_hash=j.source_hash AND newer.kind='translation' AND newer.status='completed' AND (newer.revision,newer.created_at,newer.id) > (j.revision,j.created_at,j.id)) ELSE 0 END
        END AS superseded,
        CASE
          WHEN c.kind='main' THEN (r.status='interrupted' OR COALESCE(r.error,'') LIKE '%PROVIDER_UNCERTAIN%')
          WHEN c.kind='illustration' THEN (ij.status='interrupted')
          WHEN c.kind='own' THEN 0
          ELSE (j.status='interrupted' OR COALESCE(j.error,'') LIKE '%PROVIDER_UNCERTAIN%')
        END AS executionUncertain,
        CASE
          WHEN c.kind='main' THEN r.error
          WHEN c.kind='illustration' THEN ij.error
          WHEN c.kind='own' THEN NULL
          ELSE j.error
        END AS error,
        CASE
          WHEN c.kind='main' OR c.kind='own' THEN c.createdAt
          WHEN c.kind='illustration' THEN COALESCE((SELECT at FROM events WHERE chat_id=?1 AND entity_id=c.id AND kind='illustration.queued' ORDER BY seq DESC LIMIT 1),c.createdAt)
          ELSE COALESCE((SELECT at FROM events WHERE chat_id=?1 AND entity_id=c.id AND kind='job.queued' ORDER BY seq DESC LIMIT 1),c.createdAt)
        END AS startedAt,
        CASE
          WHEN c.kind='own' THEN NULL
          WHEN (CASE WHEN c.kind='main' THEN r.status WHEN c.kind='illustration' THEN ij.status ELSE j.status END) IN ('queued','running') THEN NULL
          ELSE COALESCE(
            (SELECT at FROM events WHERE chat_id=?1 AND entity_id=c.id AND kind=(
              CASE WHEN c.kind='main' THEN 'run.' WHEN c.kind='illustration' THEN 'illustration.' ELSE 'job.' END
            ) || (CASE WHEN c.kind='main' THEN r.status WHEN c.kind='illustration' THEN ij.status ELSE j.status END) ORDER BY seq DESC LIMIT 1),
            c.updatedAt
          )
        END AS finishedAt,
        CASE WHEN c.kind='main' THEN r.request END AS sRequest,
        CASE
          WHEN c.kind='main' THEN COALESCE(json_extract(r.snapshot,'$.displayModelTitle'),json_extract(r.snapshot,'$.profile.models.main.title'))
          WHEN c.kind='translation' THEN json_extract(j.input,'$.translationModelSnapshot.title')
          WHEN c.kind='illustration' THEN COALESCE(
            CASE WHEN json_extract(ij.input,'$.task')='plan' THEN json_extract(ij.input,'$.codex.promptModel.title') END,
            json_extract(ij.input,'$.codex.model.title'),
            json_extract(ij.input,'$.comfyui.promptModel.title'),
            json_extract(ij.input,'$.novelai.promptModel.title')
          )
        END AS sModelTitle,
        CASE
          WHEN c.kind='main' THEN json_extract(r.snapshot,'$.profile.models.main.executionMode')
          WHEN c.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL THEN json_extract(j.input,'$.translationModelSnapshot.executionMode')
        END AS sExecutionMode,
        CASE
          WHEN c.kind='main' AND json_extract(r.snapshot,'$.profile.models.main.executionMode')='batch' THEN json_extract(r.snapshot,'$.profile.models.main.connection.protocol')
          WHEN c.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL AND json_extract(j.input,'$.translationModelSnapshot.executionMode')='batch' THEN json_extract(j.input,'$.translationModelSnapshot.connection.protocol')
        END AS sExecutionProtocol,
        CASE
          WHEN c.kind='translation' THEN j.generation
          WHEN c.kind='illustration' THEN ij.attempt
        END AS sAttempt,
        CASE WHEN c.kind='illustration' THEN json_extract(ij.input,'$.task') END AS sTask,
        CASE WHEN c.kind='illustration' THEN json_extract(ij.input,'$.generator') END AS sGenerator,
        CASE WHEN c.kind='illustration' THEN json_extract(ij.input,'$.target.focus') END AS sFocus,
        CASE WHEN c.kind='illustration' THEN json_extract(ij.input,'$.preset.title') END AS sPresetTitle,
        CASE WHEN c.kind='illustration' THEN ij.diagnostic END AS sDiagnostic
      FROM combined c
      LEFT JOIN runs r ON c.kind='main' AND r.id=c.id
      LEFT JOIN jobs j ON c.kind NOT IN ('main','illustration','own') AND j.id=c.id
      LEFT JOIN illustration_jobs ij ON c.kind='illustration' AND ij.id=c.id
      ORDER BY c.createdAt, c.id`
    )
    .all(chatId, JSON.stringify(order)) as BoundedActivityRow[];

  const activity: ReaderActivity[] = [];
  const responseActivity: ReaderActivity[] = [];
  const ownBySource = new Map<string, number>();
  let activeJobs = 0;

  for (const row of rows) {
    if (row.bucket === 'own') {
      if (row.ownSeq !== null) ownBySource.set(row.id, Number(row.ownSeq));
      continue;
    }
    const summary = buildBoundedActivitySummary(row);
    const item: ReaderActivity = {
      id: row.id,
      kind: row.kind,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      sourceRevision: row.sourceRevision,
      generation: row.generation,
      sourceHash: row.sourceHash,
      superseded: !!row.superseded,
      executionUncertain: !!row.executionUncertain,
      error: row.error ? row.error : null,
      ...(summary ? { summary } : {}),
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    };
    if (row.bucket === 'global') {
      activity.push(item);
      if (
        row.kind !== 'main' &&
        row.kind !== 'illustration' &&
        (row.status === 'queued' || row.status === 'running')
      ) {
        activeJobs++;
      }
    } else {
      responseActivity.push(item);
    }
  }
  return { activity, responseActivity, activeJobs, ownBySource };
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
  let before: [string, string] | null = null;
  if (query.before !== undefined) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(query.before, 'base64url').toString('utf8'));
      if (
        !Array.isArray(parsed) ||
        parsed.length !== 3 ||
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
  const rows = readerActivity(store, id, undefined, { before, limit: limit + 1 });
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify([id, last.updatedAt, last.id])).toString('base64url')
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
  if (store.product.hasNativeRisuAttachments(chatId, profile)) return true;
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
    allowBotAssets?: boolean;
    metaOut?: { hasNativeRisu: boolean; pageRunIds?: ReadonlySet<string> };
  }
) {
  const resolvedChat = chat ?? store.chat(id);
  const allowBotAssets =
    options?.allowBotAssets ??
    botAssetsEnabled(resolveRunSettings(store.db, resolvedChat.settings));
  let resolvedChatHasPackages = options?.chatHasPackages;
  const chatNeedsPresentation = () => {
    if (resolvedChatHasPackages === undefined) {
      const profile = options?.profile ?? store.product.profile(id, resolvedChat);
      resolvedChatHasPackages = chatHasPresentationCapability(store, id, resolvedChat, profile);
    }
    return resolvedChatHasPackages;
  };
  const { costs, usage: sceneUsage } = sceneCostsAndUsage(store, id, scope);
  const runs = (
    store.db
      .prepare(`SELECT id,chat_id AS chatId,parent_revision AS parentRevision,status,request,source_revision AS sourceRevision,error,usage,created_at AS createdAt,updated_at AS updatedAt,
    CASE WHEN status IN ('queued','running') THEN '' ELSE partial_text END AS partialText,
    COALESCE(json_extract(snapshot,'$.invalidatedBySceneDeletion'),0) AS invalidatedBySceneDeletion,
    (((status='failed' AND (substr(error,1,4)='JEV_' OR substr(error,1,9)='JUDGMENT_'))
      OR (status='interrupted' AND json_extract(snapshot,'$.mainJudgmentPending')=1)) AND source_revision IS NULL
      AND json_type(snapshot,'$.settled') IS NULL
      AND COALESCE(json_extract(snapshot,'$.mainJudgmentEnabled'),0)!=0
      AND json_type(snapshot,'$.mainJudgment')='object'
      AND partial_text=json_extract(snapshot,'$.mainJudgment.response')
      AND json_type(snapshot,'$.nativeRisuExecution.output') IS NULL) AS canRejudge,
    json_extract(command,'$.retryOf') AS retryOf,
    EXISTS(SELECT 1 FROM dismissed_reader_runs d WHERE d.run_id=runs.id) AS readerDismissed,
    CASE WHEN source_revision IS NULL THEN (SELECT newer.id FROM runs newer WHERE newer.chat_id=runs.chat_id AND json_extract(newer.command,'$.retryOf')=runs.id ORDER BY newer.created_at DESC,newer.id DESC LIMIT 1) END AS supersededBy,
    json_extract(snapshot,'$.settingsRevision') AS settingsRevision,${authoredOpeningSql('snapshot')} AS opening,CASE WHEN ${authoredOpeningSql('snapshot')} THEN NULL ELSE COALESCE(json_extract(snapshot,'$.displayModelTitle'),json_extract(snapshot,'$.profile.models.main.title')) END AS modelTitle,json_extract(snapshot,'$.profile.models.main.executionMode') AS executionMode,CASE WHEN json_extract(snapshot,'$.profile.models.main.executionMode')='batch' THEN json_extract(snapshot,'$.profile.models.main.connection.protocol') END AS executionProtocol,(COALESCE(json_array_length(snapshot,'$.profile.packageAttachments'),0)>0) AS hasAttachments,(instr(snapshot,'"nativeRisuPreset"')>0 OR instr(snapshot,'"nativeRisu"')>0 OR instr(snapshot,'"nativeWork"')>0 OR instr(snapshot,'"visualReceipt"')>0) AS snapshotHasPackages,(instr(snapshot,'"nativeRisu')>0) AS hasNativeRisu,
    CASE WHEN json_type(snapshot,'$.packageStart') IS NOT NULL THEN json_object('mode',json_extract(snapshot,'$.packageStart.mode'),'title',json_extract(snapshot,'$.packageStart.title'),'startId',json_extract(snapshot,'$.packageStart.startId'),'packageId',json_extract(snapshot,'$.packageStart.packageId'),'packageRevision',json_extract(snapshot,'$.packageStart.packageRevision')) END AS packageStart,
    CASE WHEN json_type(snapshot,'$.contextPlan')='object' THEN json_object('status',json_extract(snapshot,'$.contextPlan.status'),'inputTokenLimit',json_extract(snapshot,'$.contextPlan.budget.inputTokenLimit'),'estimatedInputTokens',json_extract(snapshot,'$.contextPlan.estimatedInputTokens'),'compactedSources',json_array_length(snapshot,'$.contextPlan.compacted'),'summaryCalls',json_extract(snapshot,'$.contextPlan.summaryCalls'),'error',json_extract(snapshot,'$.contextPlan.error')) END AS contextSummary,
    CASE WHEN source_revision IS NULL AND json_extract(snapshot,'$.narrative.isNativeWork')=1 THEN json_extract(snapshot,'$.narrative.storyUiAssetUrls') END AS streamingImageAliases,
    json_extract(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations') AS revealAuthorizations,
    CASE WHEN json_array_length(snapshot,'$.narrativeReceipt.consumedDirection.revealAuthorizations')>0 THEN json_extract(snapshot,'$.narrativeReceipt.cast') END AS revealCast,
    json_object('loreContextReset',json_extract(snapshot,'$.loreContextReset'),'requestImages',json_extract(snapshot,'$.requestImages'),'replacement',json_extract(snapshot,'$.replacement'),'readScope',json_extract(snapshot,'$.readScope')) AS snapshot
    FROM runs
    WHERE runs.chat_id=? ${scope ? 'AND runs.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY runs.created_at,runs.id`)
      .all(id, ...(scope ? [JSON.stringify(scope)] : [])) as (Record<string, any> & {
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
      supersededBy: string | null;
      sourceRevision: string | null;
    })[]
  ).map(
    ({
      invalidatedBySceneDeletion,
      streamingImageAliases,
      revealAuthorizations,
      revealCast,
      hasAttachments,
      snapshotHasPackages,
      hasNativeRisu,
      ...row
    }) => {
      if (
        options?.metaOut &&
        hasNativeRisu &&
        (!options.metaOut.pageRunIds || options.metaOut.pageRunIds.has(row.id))
      ) {
        options.metaOut.hasNativeRisu = true;
      }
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
        hasPackages: Boolean(snapshotHasPackages || (hasAttachments && chatNeedsPresentation())),
        ...(row.status === 'running' && { phase: runPhase(readStoredRunSnapshot(store, row.id)) }),
        ...(runImageAliases !== undefined ? { imageAliases: runImageAliases } : {}),
        canRejudge: !!row.canRejudge,
        canAcceptPartial: canAcceptPartialRun({
          status: row.status,
          sourceRevision: row.sourceRevision,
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
    'workPresentationHash',
    'limit',
  ]);
  const header = store.readerHeader(id);
  const { chat, cursor, workspaceUpdate } = header;
  const allowReaderBotAssets = botAssetsEnabled(
    resolveRunSettingsFromDefaults(
      chat.settings,
      parseChatGenerationDefaults(header.genDefaultsJson)
    )
  );
  const rows = store
    .stmt(
      `SELECT s.id,s.parent_revision AS parentRevision,s.run_id AS runId,s.created_at AS createdAt,
        s.request_text AS source_request_text,s.is_opening AS is_opening,
        COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash) AS hash,
        t.title AS sceneTitle,
        c.revision,c.request_text,c.request_enabled,c.scene_enabled
       FROM sources s
       LEFT JOIN scene_context c ON c.source_id=s.id
       LEFT JOIN scene_titles t ON t.source_id=s.id
       WHERE s.chat_id=?`
    )
    .all(id) as ({
    id: string;
    parentRevision: string | null;
    runId: string | null;
    source_request_text: string | null;
    is_opening: number | null;
    createdAt: string;
    hash: string;
    sceneTitle: string | null;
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
  const since = query.since === undefined ? null : Number(query.since);
  if (since !== null && (!Number.isSafeInteger(since) || since < 0 || since > cursor))
    throw new HttpError(400, 'Invalid reader cursor');
  const events =
    since === null
      ? null
      : since === cursor
        ? []
        : (() => {
            const eventRows = store
              .stmt(
                `SELECT seq,kind,entity_id AS entityId,
                  CASE
                    WHEN kind LIKE 'job.%' THEN (SELECT source_revision FROM jobs WHERE id=events.entity_id AND chat_id=events.chat_id)
                    WHEN kind LIKE 'illustration.%' THEN (SELECT source_revision FROM illustration_jobs WHERE id=events.entity_id AND chat_id=events.chat_id)
                  END AS changedSourceId
                 FROM events WHERE chat_id=? AND seq>? ORDER BY seq`
              )
              .all(id, since) as {
              seq: number;
              kind: string;
              entityId: string;
              changedSourceId: string | null;
            }[];
            if (workspaceUpdate && workspaceUpdate.seq > since) {
              eventRows.push({
                seq: workspaceUpdate.seq,
                kind: PROMPT_WORKSPACE_UPDATED,
                entityId: id,
                changedSourceId: null,
              });
            }
            return eventRows;
          })();
  const navigationUnchanged =
    events !== null &&
    query.navigationCursor === String(since) &&
    events.every(
      ({ kind }) =>
        kind.startsWith('job.') ||
        kind.startsWith('illustration.') ||
        [
          'run.delta',
          'run.running',
          'run.usage',
          'run.context.updated',
          'run.output.staged',
        ].includes(kind)
    );
  const changed = new Set<string>();
  for (const event of events ?? []) {
    if (event.kind === 'illustration-layout.updated' || event.kind.startsWith('source.')) {
      changed.add(event.entityId);
    } else if (event.changedSourceId) {
      changed.add(event.changedSourceId);
    }
  }
  const known = new Set((query.known ?? '').split(','));
  const neededSourceIds = order.filter(
    (sourceId) => !events || !known.has(sourceId) || changed.has(sourceId)
  );
  const sources = store.sourcesBatch(neededSourceIds).map((source) => ({
    ...source,
    sceneContext: sceneContextFromRow(byId.get(source.id)!),
  }));
  const jobsBySource = store.jobs.readerForSources(sources);
  const jobs = sources.flatMap((source) => {
    const sourceJobs = jobsBySource.get(source.id) ?? [];
    return sourceJobs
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
  const indexRows = store
    .stmt(
      navigationUnchanged
        ? `SELECT id,rowid AS admissionOrder,parent_revision AS parentRevision,json_extract(command,'$.retryOf') AS retryOf,source_revision AS sourceRevision,status,
           NULL AS request,NULL AS opening
           FROM runs WHERE chat_id=?1 ORDER BY created_at,id`
        : `SELECT id,rowid AS admissionOrder,parent_revision AS parentRevision,json_extract(command,'$.retryOf') AS retryOf,source_revision AS sourceRevision,status,
           CASE WHEN source_revision IS NOT NULL THEN request END AS request,
           CASE WHEN source_revision IS NOT NULL
             AND (instr(snapshot,'"packageStart"')>0 OR instr(snapshot,'"nativeRisuAuthored"')>0)
             THEN ${authoredOpeningSql('snapshot')} ELSE 0 END AS opening
           FROM runs WHERE chat_id=?1 ORDER BY created_at,id`
    )
    .all(id) as {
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
  const superseded = new Set(indexRows.flatMap((run) => (run.retryOf ? [run.retryOf] : [])));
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
  const pageRunIds = new Set(
    order
      .map((sourceId) => byId.get(sourceId)?.runId)
      .filter((runId): runId is string => Boolean(runId))
  );
  const profileMeta = store.product.profileWithMeta(id, chat, header);
  const { profile } = profileMeta;
  const nativeWorkState = resolveChatNativeWorkState(
    store,
    id,
    chat,
    profile,
    profileMeta.nativeWork
  );
  const hasNarrativeGraphFlag = Boolean(nativeWorkState.nativeWork) || header.hasNarrativeGraph;
  const chatHasPackages =
    Boolean(nativeWorkState.nativeWork) ||
    hasNarrativeGraphFlag ||
    profileMeta.hasNativeRisu ||
    profileMeta.hasPackageOrNativeWork;
  const runsMeta = { hasNativeRisu: false, pageRunIds };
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
    { profile, chatHasPackages, allowBotAssets: allowReaderBotAssets, metaOut: runsMeta }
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
      const title = source.sceneTitle;
      return {
        id: sourceId,
        number: sceneNumber,
        label: title || label,
        ...(title ? { title } : {}),
        ...(!opening && title ? { requestLabel: label } : {}),
        ...(opening ? { opening: true as const } : {}),
        ...(source.hash ? { sourceHash: source.hash } : {}),
      };
    });
  }
  const assetsChanged =
    !events ||
    events.some(
      (event) =>
        event.kind.startsWith('asset.') ||
        event.kind.startsWith('job.') ||
        event.kind.startsWith('source.')
    );
  const { activity, responseActivity, activeJobs, ownBySource } = readerActivityDual(
    store,
    id,
    order
  );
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
    illustrations:
      header.hasIllustrations && sources.length > 0
        ? illustrationsForSources(
            store,
            sources.map((source) => source.id)
          )
        : [],
    profile,
    ...(assetsChanged
      ? {
          assets: (JSON.parse(header.assetsBodiesJson) as string[]).map((body) => JSON.parse(body)),
        }
      : {}),
    reader: {
      canChangePackageStart: canChangePackageStart(store, id, { chat, profile, chain }),
      ...(nativeWorkState.isNativeWorkOnly ? { isNativeWork: true } : {}),
      ...(hasNarrativeGraphFlag ? { hasNarrativeGraph: true } : {}),
      ...(workPresentationHash ? { workPresentationHash } : {}),
      ...(!reusePresentation && workPresentation ? { workPresentation } : {}),
      ...(!reusePresentation && nativeWorkState.nativeWork ? { imageAliases } : {}),
      navigation: navigationUnchanged ? [] : buildNavigation(),
      navigationUnchanged,
      presentationRevisions: readerPresentationRevisions(
        store,
        id,
        order,
        profile,
        chat.settings,
        chain,
        {
          workspaceSeq: workspaceUpdate?.seq ?? 0,
          assetEventSeq: header.assetEventSeq,
          sharedEventSeq: header.sharedEventSeq,
          sourceEventSeq: header.sourceEventSeq,
          frameDefaultsJson: header.frameDefaultsJson,
          hasNarrativeLedger: header.hasNarrativeLedger,
          hasNativeRisu: profileMeta.hasNativeRisu || runsMeta.hasNativeRisu,
          allowBotAssets: allowReaderBotAssets,
          ownBySource,
        }
      ),
      branchTree: computeSceneBranchTree(rows, chain),
      pendingRunIds,
      activity,
      responseActivity,
      headSourceHash: chat.headRevision ? (byId.get(chat.headRevision)?.hash ?? null) : null,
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
