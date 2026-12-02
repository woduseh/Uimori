import { pruneSourceEdits } from '../chat/text-retention.js';
import { pruneContextHistory } from '../story/context-retention.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export const ENDED_EXECUTION_RETENTION_DAYS = 7;

const ATTEMPT_BODY_PENDING = `(COALESCE(json_extract(request,'$.detailsOmitted'),0)!=1 OR (response IS NOT NULL AND COALESCE(json_extract(response,'$.detailsOmitted'),0)!=1))`;
const JOB_INPUT_REMOVED_KEYS = `'$.initial','$.inputs','$.toolEvents','$.failureDiagnostic','$.judgmentRecovery','$.translationPrompt','$.translationModelSnapshot'`;
const ILLUSTRATION_INPUT_REMOVED_KEYS = `'$.research','$.characterProfiles','$.sceneAppearanceNotes'`;
const COMPLETED_SWEEP_MARKER_KEY = 'completed-execution-inputs-pruned:v1';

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
      'pricingStartedAt',json_extract(request,'$.pricingStartedAt'),'executionMode',json_extract(request,'$.executionMode'),
      'judgment',CASE WHEN json_type(request,'$.judgment.kind')='text' THEN json_object('kind',json_extract(request,'$.judgment.kind')) END,
      'detailsOmitted',json('true')),
    response=CASE WHEN response IS NULL THEN NULL ELSE json_object(
      'status',status,'error',json_extract(response,'$.error'),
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
  db.prepare('UPDATE anthropic_batches SET result=NULL WHERE run_id=?').run(runId);
  releaseAttemptBodies(db, 'run', runId);
  pruneContextHistory(db);
  const run = db.prepare('SELECT chat_id AS chatId FROM runs WHERE id=?').get(runId);
  if (run) pruneSourceEdits(db, { chatId: String(run.chatId) });
}

export function releaseCompletedJobInputs(db: DatabaseSync, jobId: string): void {
  db.prepare(
    `UPDATE jobs SET input=json_remove(input,${JOB_INPUT_REMOVED_KEYS}) WHERE id=? AND status='completed' AND json_valid(input)`
  ).run(jobId);
  releaseAttemptBodies(db, 'job', jobId);
}

export function pruneUnreferencedIllustrationResearch(db: DatabaseSync): number {
  const hasResearch = db
    .prepare(
      "SELECT 1 FROM app_metadata WHERE key >= 'illustration-research:' AND key < 'illustration-research;' LIMIT 1"
    )
    .get();
  if (!hasResearch) return 0;
  return Number(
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
  stripHelperTaskRecords(db, "id=? AND status='completed'", taskId);
  releaseAttemptBodies(db, 'helper', taskId);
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
  options: { retentionDays?: number; nowMs?: number } = {}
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
          'UPDATE anthropic_batches SET result=NULL WHERE result IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))'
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
             OR json_type(input,'$.judgmentRecovery') IS NOT NULL OR json_type(input,'$.translationPrompt') IS NOT NULL
             OR json_type(input,'$.translationModelSnapshot') IS NOT NULL
           )`
      )
      .run(cutoffIso).changes
  );
  attempts += stripAttemptBodiesWhere(
    db,
    `job_id IN (SELECT id FROM jobs WHERE ${jobsWhere})`,
    cutoffIso
  );

  const illustrationsWhere = includeLegacyCompleted
    ? "(status='completed' OR (status IN ('failed','cancelled','interrupted') AND updated_at <= ?))"
    : "status IN ('failed','cancelled','interrupted') AND updated_at <= ?";
  const illustrations = Number(
    db
      .prepare(
        `UPDATE illustration_jobs SET input=json_remove(input,${ILLUSTRATION_INPUT_REMOVED_KEYS})
         WHERE json_valid(input)
           AND (
             json_type(input,'$.research') IS NOT NULL
             OR json_type(input,'$.characterProfiles') IS NOT NULL
             OR json_type(input,'$.sceneAppearanceNotes') IS NOT NULL
           )
           AND ${illustrationsWhere}`
      )
      .run(cutoffIso).changes
  );
  db.prepare(
    `DELETE FROM events
     WHERE at <= ?
       AND kind NOT LIKE 'chat.title.%'
       AND kind != 'chat.forked'`
  ).run(cutoffIso);
  const illustrationAttemptWhere = includeLegacyCompleted
    ? "(i.status='completed' OR (i.status IN ('failed','cancelled','interrupted') AND i.updated_at <= ?))"
    : "i.status IN ('failed','cancelled','interrupted') AND i.updated_at <= ?";
  attempts += stripAttemptBodiesWhere(
    db,
    `id IN (
      SELECT e.value FROM illustration_jobs i, json_each(i.diagnostic,'$.attempts') e
      WHERE json_valid(i.diagnostic) AND json_type(i.diagnostic,'$.attempts')='array'
        AND ${illustrationAttemptWhere}
    )`,
    cutoffIso
  );

  const expiredHelperWhere = "status IN ('failed','cancelled','interrupted') AND updated_at <= ?";
  const helperTasks = stripHelperTaskRecords(db, expiredHelperWhere, cutoffIso);
  const helperAttemptWhere = includeLegacyCompleted
    ? "t.status='completed' OR (t.status IN ('failed','cancelled','interrupted') AND t.updated_at <= ?)"
    : "t.status IN ('failed','cancelled','interrupted') AND t.updated_at <= ?";
  attempts += stripAttemptBodiesWhere(
    db,
    `id IN (SELECT h.attempt_id FROM helper_task_attempts h JOIN helper_tasks t ON t.id=h.task_id
      WHERE ${helperAttemptWhere})`,
    cutoffIso
  );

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
          AND (i.status IN ('queued','running') OR (i.status IN ('failed','cancelled','interrupted') AND i.updated_at > ?))
      )`,
    cutoffIso
  );

  if (includeLegacyCompleted) {
    db.prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)').run(
      COMPLETED_SWEEP_MARKER_KEY,
      '1'
    );
  }
  pruneUnreferencedIllustrationResearch(db);
  pruneContextHistory(db);
  return { runs, jobs, illustrations, helperTasks, attempts };
}
