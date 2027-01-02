import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import type { WebSearchSummary } from '#contracts';
import type { RunSnapshot, Source, ToolEvent } from '../../core/types.js';
import { WEB_SEARCH_TOOL_NAME, webSearchSummary } from '../../core/web-search.js';
import {
  captureNativeMessageChanges,
  type NativeMessageChangesStore,
} from '../chat/native-message-changes.js';
import { pruneSourceEdits } from '../chat/text-retention.js';
import { HttpError } from '../request-validation.js';
import { settleSnapshot } from './execution-snapshot.js';

export const ENDED_EXECUTION_RETENTION_DAYS = 7;
export const MAX_ENDED_ILLUSTRATION_RESEARCH_BYTES = 4 * 1024 * 1024;
export const MAX_RETAINED_IMPORT_OPERATIONS = 500;

export const NON_RETRYABLE_ILLUSTRATION_ERRORS = [
  'ILLUSTRATION_GENERATOR_UNCONFIGURED',
  'ILLUSTRATION_SOURCE_UNAVAILABLE',
  'ILLUSTRATION_PROMPT_REFUSED',
  'ILLUSTRATION_MODEL_REQUIRED',
  'ILLUSTRATION_PROMPT_MODEL_REQUIRED',
  'ILLUSTRATION_CODEX_CONNECTION_REQUIRED',
  'COMFYUI_UNCONFIGURED',
  'COMFYUI_WORKFLOW_MISSING',
  'COMFYUI_WORKFLOW_INVALID',
  'NOVELAI_UNCONFIGURED',
  'CONNECTION_NOT_AUTHORIZED',
] as const;

const sqlStringList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',');
const NON_RETRYABLE_ILLUSTRATION_SQL = sqlStringList(NON_RETRYABLE_ILLUSTRATION_ERRORS);

const illustrationSupersededPredicate = (alias: string) => `
  json_valid(${alias}.input)
  AND EXISTS (
    SELECT 1 FROM illustration_jobs newer
    WHERE newer.source_revision = ${alias}.source_revision
      AND newer.status = 'completed'
      AND json_valid(newer.input)
      AND (newer.updated_at > ${alias}.updated_at OR (newer.updated_at = ${alias}.updated_at AND newer.rowid > ${alias}.rowid))
      AND (
        (
          COALESCE(json_extract(${alias}.input,'$.task'),'render') = 'plan'
          AND COALESCE(json_extract(newer.input,'$.task'),'render') IN ('plan','render')
        )
        OR (
          COALESCE(json_extract(newer.input,'$.task'),'render') = COALESCE(json_extract(${alias}.input,'$.task'),'render')
          AND (
            (json_type(${alias}.input,'$.target.id') = 'text' AND json_extract(newer.input,'$.target.id') = json_extract(${alias}.input,'$.target.id'))
            OR (json_type(${alias}.input,'$.target.id') IS NULL AND json_type(newer.input,'$.target.id') IS NULL)
          )
        )
      )
  )`;

const ATTEMPT_BODY_PENDING = `(COALESCE(json_extract(request,'$.detailsOmitted'),0)!=1 OR (response IS NOT NULL AND COALESCE(json_extract(response,'$.detailsOmitted'),0)!=1))`;
const UNSETTLED_COMPLETED_SNAPSHOT_PREDICATE = `
  status = 'completed'
  AND json_valid(snapshot)
  AND (
    (NOT (snapshot GLOB '*"settled":true*') AND COALESCE(json_extract(snapshot, '$.settled'), 0) != 1)
    OR (snapshot GLOB '*"nativeRisuExecution"*' AND json_type(snapshot, '$.nativeRisuExecution') IS NOT NULL)
    OR (snapshot GLOB '*"logicalHistory"*' AND json_type(snapshot, '$.logicalHistory') IS NOT NULL)
    OR (snapshot GLOB '*"history"*' AND json_type(snapshot, '$.history') = 'array' AND json_array_length(snapshot, '$.history') > 0)
  )`;
const JOB_INPUT_DIAGNOSTIC_REMOVED_KEYS = `'$.initial','$.inputs','$.toolEvents','$.toolEventsByRound','$.failureDiagnostic','$.judgmentRecovery','$.partialContinuation'`;
const JOB_INPUT_REMOVED_KEYS = `${JOB_INPUT_DIAGNOSTIC_REMOVED_KEYS},'$.translationPrompt','$.translationModelSnapshot','$.refusalFallbackModelSnapshot'`;
const RECOVERABLE_LATEST_CONTINUATION_JOB_PREDICATE = `
  kind = 'translation'
  AND status IN ('failed','cancelled','interrupted')
  AND EXISTS (
    SELECT 1 FROM sources s
    WHERE s.id = jobs.source_revision
      AND COALESCE(
        (SELECT e.hash FROM source_edits e WHERE e.source_id = s.id ORDER BY e.revision DESC LIMIT 1),
        s.hash
      ) = jobs.source_hash
  )
  AND EXISTS (
    SELECT 1 FROM job_results r
    WHERE r.job_id = jobs.id
      AND json_valid(r.result)
      AND json_extract(r.result,'$.mock') = 0
      AND json_extract(r.result,'$.partial') = 1
      AND length(trim(COALESCE(json_extract(r.result,'$.partialText'),''))) > 0
      AND json_extract(r.result,'$.sourceRevision') = jobs.source_revision
      AND json_extract(r.result,'$.sourceHash') = jobs.source_hash
  )
  AND NOT EXISTS (
    SELECT 1 FROM jobs newer
    WHERE newer.kind = 'translation'
      AND newer.source_revision = jobs.source_revision
      AND newer.source_hash = jobs.source_hash
      AND (
        newer.revision > jobs.revision
        OR (
          newer.revision = jobs.revision
          AND (
            newer.created_at > jobs.created_at
            OR (newer.created_at = jobs.created_at AND newer.id > jobs.id)
          )
        )
      )
  )`;
const ILLUSTRATION_INPUT_REMOVED_KEYS = `'$.research','$.characterProfiles','$.sceneAppearanceNotes'`;

function createRetentionStoreAdapter(db: DatabaseSync): NativeMessageChangesStore {
  const statements = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let cached = statements.get(sql);
    if (!cached) {
      cached = db.prepare(sql);
      statements.set(sql, cached);
    }
    return cached;
  };
  return {
    db,
    stmt,
    sourceOriginal(id: string): Pick<Source, 'runId'> {
      const row = stmt('SELECT run_id AS runId FROM sources WHERE id=?').get(id) as
        | { runId: string | null }
        | undefined;
      if (!row) throw new HttpError(404, 'Source not found');
      return row;
    },
  };
}

function compactCompletedRunSnapshots(db: DatabaseSync, runId?: string): number {
  const rows = (
    runId !== undefined
      ? db
          .prepare(
            `SELECT id, snapshot FROM runs
             WHERE id = ? AND ${UNSETTLED_COMPLETED_SNAPSHOT_PREDICATE}`
          )
          .all(runId)
      : db
          .prepare(
            `SELECT id, snapshot FROM runs
             WHERE ${UNSETTLED_COMPLETED_SNAPSHOT_PREDICATE}
             ORDER BY created_at ASC, rowid ASC`
          )
          .all()
  ) as { id: string; snapshot: string }[];
  if (!rows.length) return 0;

  const adapter = createRetentionStoreAdapter(db);
  const sourceByRunStmt = adapter.stmt(
    'SELECT id, run_id AS runId, text, hash FROM sources WHERE run_id=? LIMIT 1'
  );
  const updateSnapshotStmt = adapter.stmt('UPDATE runs SET snapshot=? WHERE id=?');
  let compactedCount = 0;

  for (const row of rows) {
    let snapshot: RunSnapshot;
    try {
      snapshot = JSON.parse(row.snapshot) as RunSnapshot;
    } catch {
      continue;
    }
    let messageChanges = snapshot.messageChanges;
    if (!messageChanges && snapshot.nativeRisuExecution?.output) {
      const source = sourceByRunStmt.get(row.id) as
        | Pick<Source, 'id' | 'runId' | 'text' | 'hash'>
        | undefined;
      if (source) {
        try {
          messageChanges = captureNativeMessageChanges(adapter, snapshot, source);
        } catch {
          continue;
        }
      }
    }
    const settled = settleSnapshot(snapshot);
    const compacted: RunSnapshot = messageChanges ? { ...settled, messageChanges } : settled;
    updateSnapshotStmt.run(JSON.stringify(compacted), row.id);
    compactedCount += 1;
  }

  return compactedCount;
}

function stripAttemptBodiesWhere(
  db: DatabaseSync,
  whereSql: string,
  ...params: SQLInputValue[]
): number {
  return Number(
    db
      .prepare(`UPDATE attempts SET
    request=json_object('protocol',json_extract(request,'$.protocol'),
      'role',role,'modelId',model_id,'pricingSnapshot',json_extract(request,'$.pricingSnapshot'),
      'requestContext',json_extract(request,'$.requestContext'),'requestReceipt',json_extract(request,'$.requestReceipt'),'requestLore',json_extract(request,'$.requestLore'),
      'prefixFingerprint',json_extract(request,'$.prefixFingerprint'),
      'pricingStartedAt',json_extract(request,'$.pricingStartedAt'),'executionMode',json_extract(request,'$.executionMode'),
      'judgment',CASE WHEN json_type(request,'$.judgment.kind')='text' THEN json_object('kind',json_extract(request,'$.judgment.kind')) END,
      'detailsOmitted',json('true')),
    response=CASE WHEN response IS NULL THEN NULL ELSE json_object(
      'status',status,'error',json_extract(response,'$.error'),
      'refusal',CASE
        WHEN json_type(response,'$.refusal')='text'
         AND length(json_extract(response,'$.refusal')) BETWEEN 2 AND 64
         AND json_extract(response,'$.refusal') GLOB '[A-Z]*'
         AND json_extract(response,'$.refusal') NOT GLOB '*[^A-Z0-9_]*'
        THEN json_extract(response,'$.refusal') END,
      'usage',json_extract(response,'$.usage'),'estimatedCost',json_extract(response,'$.estimatedCost'),
      'executionDiagnostic',json_extract(response,'$.executionDiagnostic'),
      'detailsOmitted',json('true')) END
    WHERE ${whereSql} AND status!='running' AND ${ATTEMPT_BODY_PENDING}`)
      .run(...params).changes
  );
}

function releaseAttemptBodies(db: DatabaseSync, scope: 'run' | 'job', id: string): number {
  const predicate = scope === 'run' ? 'run_id=?' : 'job_id=?';
  return stripAttemptBodiesWhere(db, predicate, id);
}

export function releaseAttemptById(db: DatabaseSync, attemptId: string): number {
  return stripAttemptBodiesWhere(db, 'id=?', attemptId);
}

function releaseRunToolEvents(db: DatabaseSync, jsonIds: string): number {
  // Normal completion has already settled the snapshot. Preserve only the reader's
  // search metadata before discarding the replay events, including on later cleanup.
  const searches = new Map<string, WebSearchSummary[]>();
  const events = db.prepare(
    `SELECT run_id, event FROM tool_events
     WHERE run_id IN (SELECT value FROM json_each(?))
       AND json_valid(event) AND json_extract(event,'$.name')=?
     ORDER BY run_id, seq`
  );
  for (const row of events.iterate(jsonIds, WEB_SEARCH_TOOL_NAME)) {
    const summary = webSearchSummary(JSON.parse(String(row.event)) as ToolEvent);
    if (!summary) continue;
    const id = String(row.run_id);
    const items = searches.get(id) ?? [];
    items.push(summary);
    searches.set(id, items);
  }
  if (searches.size) {
    const save = db.prepare(
      "UPDATE runs SET snapshot=json_set(snapshot,'$.webSearches',json(?)) WHERE id=? AND json_valid(snapshot)"
    );
    for (const [id, items] of searches) save.run(JSON.stringify(items), id);
  }
  return Number(
    db
      .prepare('DELETE FROM tool_events WHERE run_id IN (SELECT value FROM json_each(?))')
      .run(jsonIds).changes
  );
}

export function releaseCompletedRunInputs(db: DatabaseSync, runId: string): void {
  compactCompletedRunSnapshots(db, runId);
  db.prepare('DELETE FROM model_inputs WHERE run_id=?').run(runId);
  releaseRunToolEvents(db, JSON.stringify([runId]));
  db.prepare('UPDATE provider_batches SET result=NULL WHERE run_id=?').run(runId);
  releaseAttemptBodies(db, 'run', runId);
  const run = db.prepare('SELECT chat_id AS chatId FROM runs WHERE id=?').get(runId);
  if (run) pruneSourceEdits(db, { chatId: String(run.chatId) });
}

export function releaseCompletedJobInputs(db: DatabaseSync, jobId: string): void {
  db.prepare(
    `UPDATE jobs SET input=json_remove(input,${JOB_INPUT_REMOVED_KEYS}) WHERE id=? AND status='completed' AND json_valid(input)`
  ).run(jobId);
  db.prepare('UPDATE provider_batches SET result=NULL WHERE job_id=?').run(jobId);
  releaseAttemptBodies(db, 'job', jobId);
}

export function pruneUnreferencedIllustrationResearch(
  db: DatabaseSync,
  options: { maxEndedBytes?: number } = {}
): number {
  const hasResearch = db
    .prepare(
      "SELECT 1 FROM app_metadata WHERE key >= 'illustration-research:' AND key < 'illustration-research;' LIMIT 1"
    )
    .get();
  if (!hasResearch) return 0;
  let removed = Number(
    db
      .prepare(
        `DELETE FROM app_metadata
         WHERE key >= 'illustration-research:' AND key < 'illustration-research;'
           AND substr(key, 23) NOT IN (
             SELECT json_extract(input, '$.research.packagesHash')
             FROM illustration_jobs
             WHERE status != 'completed'
               AND json_valid(input)
               AND json_type(input, '$.research.packagesHash') = 'text'
           )`
      )
      .run().changes
  );
  const maxEndedBytes = options.maxEndedBytes ?? MAX_ENDED_ILLUSTRATION_RESEARCH_BYTES;
  if (maxEndedBytes >= 0) {
    const endedBlobs = db
      .prepare(
        `SELECT
           m.key AS key,
           length(CAST(m.value AS BLOB)) AS bytes,
           MAX(j.updated_at) AS latest_updated_at
         FROM app_metadata m
         JOIN illustration_jobs j
           ON j.status IN ('failed','cancelled','interrupted')
          AND json_valid(j.input)
          AND json_type(j.input, '$.research.packagesHash') = 'text'
          AND m.key = 'illustration-research:' || json_extract(j.input, '$.research.packagesHash')
         WHERE m.key >= 'illustration-research:' AND m.key < 'illustration-research;'
           AND substr(m.key, 23) NOT IN (
             SELECT json_extract(active.input, '$.research.packagesHash')
             FROM illustration_jobs active
             WHERE active.status IN ('queued','running')
               AND json_valid(active.input)
               AND json_type(active.input, '$.research.packagesHash') = 'text'
           )
         GROUP BY m.key
         ORDER BY latest_updated_at DESC, m.key DESC`
      )
      .all() as { key: string; bytes: number; latest_updated_at: string }[];
    let keptBytes = 0;
    const evictKeys: string[] = [];
    for (const blob of endedBlobs) {
      const size = Number(blob.bytes ?? 0);
      if (keptBytes + size > maxEndedBytes) {
        evictKeys.push(blob.key);
      } else {
        keptBytes += size;
      }
    }
    if (evictKeys.length) {
      removed += Number(
        db
          .prepare('DELETE FROM app_metadata WHERE key IN (SELECT value FROM json_each(?))')
          .run(JSON.stringify(evictKeys)).changes
      );
    }
  }
  return removed;
}

export function releaseCompletedIllustrationInputs(db: DatabaseSync, jobId: string): void {
  db.prepare(
    `UPDATE illustration_jobs SET input=json_remove(input,${ILLUSTRATION_INPUT_REMOVED_KEYS})
     WHERE id=? AND status='completed' AND json_valid(input)
       AND (
         json_type(input,'$.research') IS NOT NULL
         OR json_type(input,'$.characterProfiles') IS NOT NULL
         OR json_type(input,'$.sceneAppearanceNotes') IS NOT NULL
       )`
  ).run(jobId);
  pruneUnreferencedIllustrationResearch(db);
  stripAttemptBodiesWhere(
    db,
    `id IN (SELECT e.value FROM illustration_jobs i, json_each(i.diagnostic,'$.attempts') e
      WHERE i.id=? AND json_valid(i.diagnostic) AND json_type(i.diagnostic,'$.attempts')='array')`,
    jobId
  );
}

export type ExecutionRetentionReport = {
  runs: number;
  jobs: number;
  illustrations: number;
  attempts: number;
};

export function pruneExpiredExecutionInputs(
  db: DatabaseSync,
  options: {
    retentionDays?: number;
    nowMs?: number;
    maxEndedIllustrationResearchBytes?: number;
  } = {}
): ExecutionRetentionReport {
  const retentionDays = options.retentionDays ?? ENDED_EXECUTION_RETENTION_DAYS;
  const cutoffIso = new Date(
    (options.nowMs ?? Date.now()) - retentionDays * 86_400_000
  ).toISOString();

  const endedRunIds = (
    db
      .prepare(
        `SELECT r.id FROM runs r
         WHERE r.status IN ('refused','failed','cancelled','partial','interrupted')
           AND (
             r.updated_at <= ?
             OR EXISTS(
               SELECT 1 FROM runs newer
               WHERE newer.chat_id = r.chat_id
                 AND json_extract(newer.command,'$.retryOf') = r.id
             )
           )`
      )
      .all(cutoffIso) as { id: string }[]
  ).map((row) => row.id);

  let attempts = 0;
  let runs = 0;
  if (endedRunIds.length) {
    const jsonIds = JSON.stringify(endedRunIds);
    const deletedInputs = Number(
      db
        .prepare('DELETE FROM model_inputs WHERE run_id IN (SELECT value FROM json_each(?))')
        .run(jsonIds).changes
    );
    const deletedTools = releaseRunToolEvents(db, jsonIds);
    const clearedBatches = Number(
      db
        .prepare(
          'UPDATE provider_batches SET result=NULL WHERE result IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))'
        )
        .run(jsonIds).changes
    );
    const strippedRunAttempts = stripAttemptBodiesWhere(
      db,
      'run_id IN (SELECT value FROM json_each(?))',
      jsonIds
    );
    attempts += strippedRunAttempts;
    if (deletedInputs || deletedTools || clearedBatches || strippedRunAttempts)
      runs = endedRunIds.length;
  }

  runs += compactCompletedRunSnapshots(db);
  attempts += stripAttemptBodiesWhere(
    db,
    "run_id IN (SELECT id FROM runs WHERE status='completed')"
  );

  const jobsWhere = "status IN ('failed','cancelled','stale','interrupted') AND updated_at <= ?";
  const recoverableContinuationJobs = Number(
    db
      .prepare(
        `UPDATE jobs SET input=json_remove(input,${JOB_INPUT_DIAGNOSTIC_REMOVED_KEYS})
         WHERE json_valid(input)
           AND ${jobsWhere}
           AND (${RECOVERABLE_LATEST_CONTINUATION_JOB_PREDICATE})
           AND (
             json_type(input,'$.initial') IS NOT NULL OR json_type(input,'$.inputs') IS NOT NULL
             OR json_type(input,'$.toolEvents') IS NOT NULL OR json_type(input,'$.toolEventsByRound') IS NOT NULL
             OR json_type(input,'$.failureDiagnostic') IS NOT NULL
             OR json_type(input,'$.judgmentRecovery') IS NOT NULL OR json_type(input,'$.partialContinuation') IS NOT NULL
           )`
      )
      .run(cutoffIso).changes
  );
  const fullPrunedJobs = Number(
    db
      .prepare(
        `UPDATE jobs SET input=json_remove(input,${JOB_INPUT_REMOVED_KEYS})
         WHERE json_valid(input)
           AND ${jobsWhere}
           AND NOT (${RECOVERABLE_LATEST_CONTINUATION_JOB_PREDICATE})
           AND (
             json_type(input,'$.initial') IS NOT NULL OR json_type(input,'$.inputs') IS NOT NULL
             OR json_type(input,'$.toolEvents') IS NOT NULL OR json_type(input,'$.toolEventsByRound') IS NOT NULL
             OR json_type(input,'$.failureDiagnostic') IS NOT NULL
             OR json_type(input,'$.judgmentRecovery') IS NOT NULL OR json_type(input,'$.partialContinuation') IS NOT NULL
             OR json_type(input,'$.translationPrompt') IS NOT NULL
             OR json_type(input,'$.translationModelSnapshot') IS NOT NULL
             OR json_type(input,'$.refusalFallbackModelSnapshot') IS NOT NULL
           )`
      )
      .run(cutoffIso).changes
  );
  const jobs = recoverableContinuationJobs + fullPrunedJobs;
  db.prepare(
    `UPDATE provider_batches SET result=NULL
     WHERE result IS NOT NULL AND job_id IN (SELECT id FROM jobs WHERE ${jobsWhere})`
  ).run(cutoffIso);
  attempts += stripAttemptBodiesWhere(
    db,
    `job_id IN (SELECT id FROM jobs WHERE ${jobsWhere})`,
    cutoffIso
  );

  const prunableEndedIllustrationPredicate = `
    i.status IN ('failed','cancelled','interrupted')
    AND (
      i.updated_at <= ?
      OR i.error IN (${NON_RETRYABLE_ILLUSTRATION_SQL})
      OR (${illustrationSupersededPredicate('i')})
    )`;
  const prunableIllustrationIds = (
    db
      .prepare(
        `SELECT i.id FROM illustration_jobs i
         WHERE ${prunableEndedIllustrationPredicate}`
      )
      .all(cutoffIso) as { id: string }[]
  ).map((row) => row.id);
  const jsonIllustrationIds = JSON.stringify(prunableIllustrationIds);
  let illustrations = 0;
  if (prunableIllustrationIds.length) {
    illustrations = Number(
      db
        .prepare(
          `UPDATE illustration_jobs SET input=json_remove(input,${ILLUSTRATION_INPUT_REMOVED_KEYS})
           WHERE id IN (SELECT value FROM json_each(?))
             AND json_valid(input)
             AND (
               json_type(input,'$.research') IS NOT NULL
               OR json_type(input,'$.characterProfiles') IS NOT NULL
               OR json_type(input,'$.sceneAppearanceNotes') IS NOT NULL
             )`
        )
        .run(jsonIllustrationIds).changes
    );
  }
  db.prepare(
    `DELETE FROM events
     WHERE at <= ?
       AND kind NOT LIKE 'chat.title.%'
       AND kind != 'chat.forked'`
  ).run(cutoffIso);
  if (prunableIllustrationIds.length) {
    attempts += stripAttemptBodiesWhere(
      db,
      `id IN (
        SELECT e.value FROM illustration_jobs i, json_each(i.diagnostic,'$.attempts') e
        WHERE i.id IN (SELECT value FROM json_each(?))
          AND json_valid(i.diagnostic) AND json_type(i.diagnostic,'$.attempts')='array'
      )`,
      jsonIllustrationIds
    );
  }

  attempts += stripAttemptBodiesWhere(
    db,
    `run_id IS NULL AND job_id IS NULL
      AND id NOT IN (
        SELECT e.value FROM illustration_jobs i, json_each(i.diagnostic,'$.attempts') e
        WHERE json_valid(i.diagnostic) AND json_type(i.diagnostic,'$.attempts')='array'
          AND (
            i.status IN ('queued','running')
            OR (i.status IN ('failed','cancelled','interrupted') AND i.id NOT IN (SELECT value FROM json_each(?)))
          )
      )`,
    jsonIllustrationIds
  );

  db.prepare(
    "DELETE FROM provider_connection_tests WHERE status != 'running' AND sent_at IS NOT NULL AND sent_at <= ?"
  ).run(cutoffIso);
  pruneImportOperations(db, cutoffIso);
  pruneUnreferencedIllustrationResearch(db, {
    ...(options.maxEndedIllustrationResearchBytes !== undefined
      ? { maxEndedBytes: options.maxEndedIllustrationResearchBytes }
      : {}),
  });
  return { runs, jobs, illustrations, attempts };
}

/**
 * Bounds `import_operations` growth without a schema bump:
 * 1. Removes `retry:*` receipts whose retried run no longer exists, or whose retried run ended
 *    before `cutoffIso` AND whose original run (`retry:<originalRunId>:<key>` / `command.retryOf`)
 *    no longer exists (so replaying the same retry key can never trigger a duplicate paid run).
 * 2. Caps non-protected rows to the newest `maxRows` by SQLite `rowid DESC`, while never evicting
 *    live `retry:*` receipts whose retried run is active or whose original run still exists.
 */
const LIVE_RETRY_RECEIPT_SQL = `(
  key LIKE 'retry:%'
  AND json_valid(result)
  AND json_type(result, '$.runId') = 'text'
  AND EXISTS (
    SELECT 1 FROM runs r
    WHERE r.id = json_extract(import_operations.result, '$.runId')
      AND (
        r.status IN ('queued', 'running')
        OR EXISTS (
          SELECT 1 FROM runs orig
          WHERE orig.id = COALESCE(
            CASE
              WHEN instr(substr(import_operations.key, 7), ':') > 1
              THEN substr(import_operations.key, 7, instr(substr(import_operations.key, 7), ':') - 1)
              ELSE NULL
            END,
            CASE
              WHEN json_valid(r.command) AND json_type(r.command, '$.retryOf') = 'text'
              THEN json_extract(r.command, '$.retryOf')
              ELSE NULL
            END
          )
        )
      )
  )
)`;

export function pruneImportOperations(
  db: DatabaseSync,
  cutoffIso: string,
  maxRows = MAX_RETAINED_IMPORT_OPERATIONS
): number {
  const staleRetries = Number(
    db
      .prepare(
        `DELETE FROM import_operations
         WHERE key LIKE 'retry:%'
           AND NOT ${LIVE_RETRY_RECEIPT_SQL}
           AND (
             NOT json_valid(result)
             OR json_type(result, '$.runId') != 'text'
             OR NOT EXISTS (
               SELECT 1 FROM runs r WHERE r.id = json_extract(import_operations.result, '$.runId')
             )
             OR EXISTS (
               SELECT 1 FROM runs r
               WHERE r.id = json_extract(import_operations.result, '$.runId')
                 AND r.status NOT IN ('queued', 'running')
                 AND r.updated_at <= ?
             )
           )`
      )
      .run(cutoffIso).changes
  );
  const keepCount = Math.max(0, Math.floor(maxRows));
  const capped = Number(
    db
      .prepare(
        `DELETE FROM import_operations
         WHERE NOT ${LIVE_RETRY_RECEIPT_SQL}
           AND rowid NOT IN (
             SELECT rowid FROM import_operations
             WHERE NOT ${LIVE_RETRY_RECEIPT_SQL}
             ORDER BY rowid DESC LIMIT ?
           )`
      )
      .run(keepCount).changes
  );
  return staleRetries + capped;
}
