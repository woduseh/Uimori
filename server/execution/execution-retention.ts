import type { RunSnapshot } from '../../core/types.js';
import { pruneSourceEdits } from '../chat/text-retention.js';
import { encodeUndoModel } from '../db/undo-codec.js';
import { pruneContextHistory } from '../story/context-retention.js';
import { settleSnapshot } from './execution-snapshot.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export const ENDED_EXECUTION_RETENTION_DAYS = 7;
export const MAX_ENDED_ILLUSTRATION_RESEARCH_BYTES = 4 * 1024 * 1024;

export const NON_RETRYABLE_ILLUSTRATION_ERRORS = [
  'ILLUSTRATION_CODEX_CONTENT_BLOCKED',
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

export const NON_RETRYABLE_HELPER_ERRORS = [
  'SAFETY',
  'REFUSED',
  'CONTENT_FILTERED',
  'PROMPT_UNKNOWN_CONTROL',
  'INVALID_REQUEST',
  'HELPER_REQUEST_EMPTY',
  'ATTACHMENT_INPUT_UNSUPPORTED',
  'CODEX_TOOL_NOT_ALLOWED',
  'CODEX_NATIVE_UNAVAILABLE',
  'CODEX_LOGIN_REQUIRED',
  'CODEX_SUBSCRIPTION_REQUIRED',
  'CODEX_DISABLED',
  'CODEX_NOT_INSTALLED',
  'HTTP_400',
  'HTTP_401',
  'HTTP_403',
  'HTTP_404',
  'HTTP_422',
  'MODEL_REQUIRED',
  'MODEL_UNAVAILABLE',
  'CONNECTION_NOT_AUTHORIZED',
  'HELPER_RESUME_UNAVAILABLE',
  'SCENE_DELETED_RETRY_UNAVAILABLE',
  'TOOL_RESULT_MISMATCH',
] as const;

const sqlStringList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',');
const NON_RETRYABLE_ILLUSTRATION_SQL = sqlStringList(NON_RETRYABLE_ILLUSTRATION_ERRORS);
const NON_RETRYABLE_HELPER_SQL = sqlStringList(NON_RETRYABLE_HELPER_ERRORS);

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
const JOB_INPUT_REMOVED_KEYS = `'$.initial','$.inputs','$.toolEvents','$.failureDiagnostic','$.judgmentRecovery','$.partialContinuation','$.translationPrompt','$.translationModelSnapshot'`;
const ILLUSTRATION_INPUT_REMOVED_KEYS = `'$.research','$.characterProfiles','$.sceneAppearanceNotes'`;
const COMPLETED_SWEEP_MARKER_KEY = 'completed-execution-inputs-pruned:v1';
const RESOURCE_UNDO_COMPRESSED_MARKER_KEY = 'resource-undo-compressed:v1';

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

function releaseAttemptBodies(
  db: DatabaseSync,
  scope: 'run' | 'job' | 'helper',
  id: string
): number {
  const predicate =
    scope === 'helper'
      ? 'id IN (SELECT attempt_id FROM helper_task_attempts WHERE task_id=?)'
      : scope === 'run'
        ? 'run_id=?'
        : 'job_id=?';
  return stripAttemptBodiesWhere(db, predicate, id);
}

export function releaseAttemptById(db: DatabaseSync, attemptId: string): number {
  return stripAttemptBodiesWhere(db, 'id=?', attemptId);
}

export function releaseCompletedRunInputs(db: DatabaseSync, runId: string): void {
  db.prepare('DELETE FROM model_inputs WHERE run_id=?').run(runId);
  db.prepare('DELETE FROM tool_events WHERE run_id=?').run(runId);
  db.prepare('UPDATE provider_batches SET result=NULL WHERE run_id=?').run(runId);
  releaseAttemptBodies(db, 'run', runId);
  pruneContextHistory(db);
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

function stripHelperTaskRecords(
  db: DatabaseSync,
  taskPredicate: string,
  ...params: SQLInputValue[]
): number {
  const updated = Number(
    db
      .prepare(
        `UPDATE helper_tasks SET snapshot=json_set(json_remove(snapshot,
          '$.writing','$.outline','$.editor','$.selection','$.selectionTarget','$.orientation','$.contextModel'),'$.history',json('[]'))
        WHERE ${taskPredicate} AND json_valid(snapshot) AND (
          json_type(snapshot,'$.writing') IS NOT NULL OR json_type(snapshot,'$.outline') IS NOT NULL
          OR json_type(snapshot,'$.editor') IS NOT NULL OR json_type(snapshot,'$.selection') IS NOT NULL
          OR json_type(snapshot,'$.selectionTarget') IS NOT NULL OR json_type(snapshot,'$.orientation') IS NOT NULL
          OR json_type(snapshot,'$.contextModel') IS NOT NULL OR COALESCE(json_array_length(snapshot,'$.history'),0)>0
        )`
      )
      .run(...params).changes
  );
  db.prepare(`UPDATE helper_events SET data=json_object('name',json_extract(data,'$.name'),
    'callId',json_extract(data,'$.callId'),
    'status',json_extract(data,'$.status'),
    'denied',json(CASE WHEN json_extract(data,'$.denied') THEN 'true' ELSE 'false' END),'errorKind',json_extract(data,'$.errorKind'),
    'originalResultChars',json_extract(data,'$.originalResultChars'),
    'elapsedMs',json_extract(data,'$.elapsedMs'),'queueMs',json_extract(data,'$.queueMs'),
    'providedResultChars',json_extract(data,'$.providedResultChars'),'detailsOmitted',json('true'),
    'finishedAt',json_extract(data,'$.finishedAt'),
    'errorCode',json_extract(data,'$.errorCode'),'shell',json_extract(data,'$.shell'))
    WHERE task_id IN (SELECT id FROM helper_tasks WHERE ${taskPredicate})
      AND kind='tool.finished' AND COALESCE(json_extract(data,'$.detailsOmitted'),0)!=1`).run(
    ...params
  );
  db.prepare(`UPDATE helper_operations SET result=json_object('detailsOmitted',json('true'))
    WHERE task_id IN (SELECT id FROM helper_tasks WHERE ${taskPredicate})
      AND COALESCE(json_extract(result,'$.detailsOmitted'),0)!=1`).run(...params);
  return updated;
}

export function releaseCompletedHelperInputs(db: DatabaseSync, taskId: string): void {
  const completed = db
    .prepare(
      `SELECT conversation_id AS conversationId, rowid,
        CASE WHEN json_valid(snapshot) THEN COALESCE(json_extract(snapshot,'$.requestGroupId'), id) ELSE id END AS groupId
       FROM helper_tasks WHERE id=? AND status='completed'`
    )
    .get(taskId) as { conversationId: string; rowid: number; groupId: string } | undefined;
  if (!completed) return;
  const supersededIds = (
    db
      .prepare(
        `SELECT id FROM helper_tasks
         WHERE conversation_id=? AND rowid < ?
           AND status IN ('failed','cancelled','interrupted')
           AND (CASE WHEN json_valid(snapshot) THEN COALESCE(json_extract(snapshot,'$.requestGroupId'), id) ELSE id END) = ?`
      )
      .all(completed.conversationId, completed.rowid, completed.groupId) as { id: string }[]
  ).map((row) => row.id);
  const releaseIds = [taskId, ...supersededIds];
  const jsonIds = JSON.stringify(releaseIds);
  stripHelperTaskRecords(db, 'id IN (SELECT value FROM json_each(?))', jsonIds);
  stripAttemptBodiesWhere(
    db,
    'id IN (SELECT attempt_id FROM helper_task_attempts WHERE task_id IN (SELECT value FROM json_each(?)))',
    jsonIds
  );
  pruneContextHistory(db);
  pruneSourceEdits(db);
}

export type ExecutionRetentionReport = {
  runs: number;
  jobs: number;
  illustrations: number;
  helperTasks: number;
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
    const deletedTools = Number(
      db
        .prepare('DELETE FROM tool_events WHERE run_id IN (SELECT value FROM json_each(?))')
        .run(jsonIds).changes
    );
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

  const includeLegacyCompleted =
    db.prepare('SELECT value FROM app_metadata WHERE key=?').get(COMPLETED_SWEEP_MARKER_KEY)
      ?.value !== '1';

  attempts += stripAttemptBodiesWhere(
    db,
    "run_id IN (SELECT id FROM runs WHERE status='completed')"
  );

  const jobsWhere = includeLegacyCompleted
    ? "(status='completed' OR (status IN ('failed','cancelled','stale','interrupted') AND updated_at <= ?))"
    : "status IN ('failed','cancelled','stale','interrupted') AND updated_at <= ?";
  const jobs = Number(
    db
      .prepare(
        `UPDATE jobs SET input=json_remove(input,${JOB_INPUT_REMOVED_KEYS})
         WHERE json_valid(input)
           AND ${jobsWhere}
           AND (
             json_type(input,'$.initial') IS NOT NULL OR json_type(input,'$.inputs') IS NOT NULL
             OR json_type(input,'$.toolEvents') IS NOT NULL OR json_type(input,'$.failureDiagnostic') IS NOT NULL
             OR json_type(input,'$.judgmentRecovery') IS NOT NULL OR json_type(input,'$.partialContinuation') IS NOT NULL
             OR json_type(input,'$.translationPrompt') IS NOT NULL
             OR json_type(input,'$.translationModelSnapshot') IS NOT NULL
           )`
      )
      .run(cutoffIso).changes
  );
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
         WHERE ${
           includeLegacyCompleted
             ? `(i.status='completed' OR (${prunableEndedIllustrationPredicate}))`
             : prunableEndedIllustrationPredicate
}`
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

  const prunableHelperTaskIds = (
    db
      .prepare(
        `SELECT t.id FROM helper_tasks t
         WHERE t.status IN ('failed','cancelled','interrupted')
           AND (
             t.updated_at <= ?
             OR EXISTS (
               SELECT 1 FROM helper_tasks newer
               WHERE newer.conversation_id = t.conversation_id
                 AND newer.status = 'completed'
                 AND (newer.updated_at > t.updated_at OR (newer.updated_at = t.updated_at AND newer.rowid > t.rowid))
             )
             OR EXISTS (
               SELECT 1 FROM helper_tasks retry
               WHERE retry.conversation_id = t.conversation_id
                 AND retry.rowid > t.rowid
                 AND json_valid(retry.snapshot)
                 AND json_extract(retry.snapshot,'$.retryOf') = t.id
                 AND COALESCE(json_extract(retry.snapshot,'$.resume'), 0) != 1
             )
             OR (
               (
                 (json_valid(t.snapshot) AND json_extract(t.snapshot,'$.invalidatedBySceneDeletion') = 1)
                 OR t.error IN (${NON_RETRYABLE_HELPER_SQL})
               )
               AND NOT EXISTS (
                 SELECT 1 FROM helper_tasks child
                 WHERE child.conversation_id = t.conversation_id
                   AND json_valid(child.snapshot)
                   AND json_extract(child.snapshot,'$.retryOf') = t.id
                   AND json_extract(child.snapshot,'$.resume') = 1
                   AND child.status != 'completed'
               )
             )
           )`
      )
      .all(cutoffIso) as { id: string }[]
  ).map((row) => row.id);
  const jsonHelperTaskIds = JSON.stringify(prunableHelperTaskIds);
  const helperTasks = prunableHelperTaskIds.length
    ? stripHelperTaskRecords(db, 'id IN (SELECT value FROM json_each(?))', jsonHelperTaskIds)
    : 0;
  if (includeLegacyCompleted) {
    attempts += stripAttemptBodiesWhere(
      db,
      `id IN (SELECT h.attempt_id FROM helper_task_attempts h JOIN helper_tasks t ON t.id=h.task_id
        WHERE t.status='completed' OR t.id IN (SELECT value FROM json_each(?)))`,
      jsonHelperTaskIds
    );
  } else if (prunableHelperTaskIds.length) {
    attempts += stripAttemptBodiesWhere(
      db,
      `id IN (SELECT h.attempt_id FROM helper_task_attempts h
        WHERE h.task_id IN (SELECT value FROM json_each(?)))`,
      jsonHelperTaskIds
    );
  }

  attempts += stripAttemptBodiesWhere(
    db,
    `run_id IS NULL AND job_id IS NULL
      AND id NOT IN (SELECT attempt_id FROM helper_task_attempts)
      AND id NOT IN (
        SELECT c.attempt_id FROM context_job_attempts c
        JOIN context_jobs j ON j.id=c.job_id WHERE j.status IN ('queued','running')
      )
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

  if (includeLegacyCompleted) {
    db.prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)').run(
      COMPLETED_SWEEP_MARKER_KEY,
      '1'
    );
  }
  const unsettledCompletedRuns = db
    .prepare(
      `SELECT id, snapshot FROM runs
       WHERE status='completed'
         AND json_valid(snapshot)
         AND COALESCE(json_extract(snapshot, '$.settled'), 0) != 1`
    )
    .all() as { id: string; snapshot: string }[];
  if (unsettledCompletedRuns.length) {
    const updateSnapshot = db.prepare('UPDATE runs SET snapshot=? WHERE id=?');
    for (const row of unsettledCompletedRuns) {
      const parsed = JSON.parse(row.snapshot) as RunSnapshot;
      const settled: RunSnapshot = {
        ...settleSnapshot(parsed),
        ...(parsed.messageChanges ? { messageChanges: parsed.messageChanges } : {}),
        ...(parsed.phaseSpans ? { phaseSpans: parsed.phaseSpans } : {}),
      };
      updateSnapshot.run(JSON.stringify(settled), row.id);
    }
    runs += unsettledCompletedRuns.length;
  }
  if (
    db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get(RESOURCE_UNDO_COMPRESSED_MARKER_KEY)?.value !== '1'
  ) {
    const compressUndo = db.prepare(
      'UPDATE resource_undo_entries SET model=? WHERE kind=? AND id=? AND seq=?'
    );
    for (const row of db
      .prepare(
        "SELECT kind, id, seq, model FROM resource_undo_entries WHERE length(model) >= 2048 AND substr(model, 1, 3) != 'gz:'"
      )
      .iterate() as Iterable<{ kind: string; id: string; seq: number; model: string }>) {
      const encoded = encodeUndoModel(row.model);
      if (encoded !== row.model) compressUndo.run(encoded, row.kind, row.id, row.seq);
    }
    db.prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)').run(
      RESOURCE_UNDO_COMPRESSED_MARKER_KEY,
      '1'
    );
  }
  db.prepare(
    "DELETE FROM provider_connection_tests WHERE status != 'running' AND sent_at IS NOT NULL AND sent_at <= ?"
  ).run(cutoffIso);
  pruneUnreferencedIllustrationResearch(db, {
    ...(options.maxEndedIllustrationResearchBytes !== undefined
      ? { maxEndedBytes: options.maxEndedIllustrationResearchBytes }
      : {}),
  });
  pruneContextHistory(db);
  return { runs, jobs, illustrations, helperTasks, attempts };
}
