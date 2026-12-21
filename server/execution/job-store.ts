import { createHash } from 'node:crypto';
import { splitSource } from '../../core/source-blocks.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { PROVIDER_PROTOCOLS, type ProviderProtocol } from '../../core/product.js';
import { editTranslation, requestTranslation } from '../chat/source-editing.js';
import { pruneSourceEdits, pruneTranslationHistory } from '../chat/text-retention.js';
import type { Controls } from '../controls.js';
import { scheduleIllustrationPlacement } from '../illustration/illustrations.js';
import { HttpError } from '../request-validation.js';
import type { Job, Source, Store } from '../store.js';
import { releaseCompletedJobInputs } from './execution-retention.js';
import { readSourceRunSnapshot } from './run-projections.js';
import { validateTranslationArtifact } from './translation-artifacts.js';
import { recoverableBatchJob } from '../providers/provider-batch.js';
import type { ToolEvent } from '../../core/types.js';

type Row = Record<string, any>;
type JobMapContext = {
  sourcesById: Map<string, Source>;
  completedTranslationsBySourceHash: Map<string, Row[]>;
};
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: any) => (value === null ? null : JSON.parse(String(value)));
const now = () => new Date().toISOString();

const JOB_SELECT_EXECUTION = `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
  j.error,j.created_at,j.updated_at,j.revision,j.input,
  CASE WHEN j.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL THEN json_extract(j.input,'$.translationModelSnapshot.executionMode') END AS execution_mode,
  CASE WHEN j.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL AND json_extract(j.input,'$.translationModelSnapshot.executionMode')='batch' THEN json_extract(j.input,'$.translationModelSnapshot.connection.protocol') END AS execution_protocol,
  r.result,r.job_id IS NOT NULL AS has_result
  FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id`;
const JOB_SELECT_READER = `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
  j.error,j.created_at,j.updated_at,j.revision,
  NULL AS input,
  CASE WHEN j.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL THEN json_extract(j.input,'$.translationModelSnapshot.executionMode') END AS execution_mode,
  CASE WHEN j.kind='translation' AND json_valid(j.input) AND json_type(j.input,'$.judgmentRecovery') IS NULL AND json_extract(j.input,'$.translationModelSnapshot.executionMode')='batch' THEN json_extract(j.input,'$.translationModelSnapshot.connection.protocol') END AS execution_protocol,
  r.result,r.job_id IS NOT NULL AS has_result
  FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id`;

function isNewerTranslationRow(candidate: Row, current: Row): boolean {
  const candidateRevision = Number(candidate.revision);
  const currentRevision = Number(current.revision);
  if (candidateRevision !== currentRevision) return candidateRevision > currentRevision;
  const candidateCreated = String(candidate.created_at);
  const currentCreated = String(current.created_at);
  if (candidateCreated !== currentCreated) return candidateCreated > currentCreated;
  return String(candidate.id) > String(current.id);
}

export class JobStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  private previousTranslationResult(
    row: Row,
    view: 'execution' | 'reader',
    context?: JobMapContext
  ): Pick<Job, 'previousResult'> | Record<string, never> {
    if (row.kind !== 'translation' || row.status === 'completed') return {};
    if (context) {
      const candidates = context.completedTranslationsBySourceHash.get(
        `${String(row.source_revision)}\0${String(row.source_hash)}`
      );
      const previous = candidates?.find(
        (candidate) => Number(candidate.revision) < Number(row.revision)
      );
      if (!previous) return {};
      const saved = this.mapRow(previous, view, context);
      const source =
        context.sourcesById.get(String(row.source_revision)) ??
        this.store.source(row.source_revision);
      try {
        validateTranslationArtifact(saved, source);
      } catch {
        return {};
      }
      if (!saved.result) return {};
      return {
        previousResult: {
          jobId: previous.id,
          revision: previous.revision,
          result: saved.result,
          translationLayout: saved.translationLayout,
        },
      };
    }
    const previous = this.store
      .stmt(
        "SELECT j.id,j.revision,r.result FROM jobs j JOIN job_results r ON r.job_id=j.id WHERE j.source_revision=? AND j.source_hash=? AND j.kind='translation' AND j.status='completed' AND j.revision<? ORDER BY j.revision DESC LIMIT 1"
      )
      .get(row.source_revision, row.source_hash, row.revision) as Row | undefined;
    if (!previous) return {};
    const saved = this.get(previous.id, view);
    try {
      validateTranslationArtifact(saved, this.store.source(row.source_revision));
    } catch {
      return {};
    }
    return {
      previousResult: {
        jobId: previous.id,
        revision: previous.revision,
        result: parse(previous.result),
        translationLayout: saved.translationLayout,
      },
    };
  }
  private mapRow(row: Row, view: 'execution' | 'reader', context?: JobMapContext): Job {
    const input = parse(row.input),
      result = parse(row.result ?? null);
    return {
      id: row.id,
      chatId: row.chat_id,
      sourceRevision: row.source_revision,
      sourceHash: row.source_hash,
      kind: row.kind,
      ...(row.execution_mode === 'batch' || row.execution_mode === 'realtime'
        ? { executionMode: row.execution_mode }
        : {}),
      ...(row.execution_mode === 'batch' &&
      typeof row.execution_protocol === 'string' &&
      PROVIDER_PROTOCOLS.includes(row.execution_protocol as ProviderProtocol)
        ? { executionProtocol: row.execution_protocol as ProviderProtocol }
        : {}),
      status: row.status,
      attempt: row.generation,
      generation: row.generation,
      input: input,
      ...(row.kind === 'translation' &&
      row.status === 'completed' &&
      typeof result?.text === 'string'
        ? (() => {
            const body = result.text;
            const textHash = createHash('sha256').update(body).digest('hex');
            return {
              translationLayout: {
                textHash,
                blocks: splitSource({
                  id: row.source_revision,
                  chatId: row.chat_id,
                  text: body,
                  hash: textHash,
                }),
              },
            };
          })()
        : {}),
      result,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      ...this.previousTranslationResult(row, view, context),
    };
  }
  get(id: string, view: 'execution' | 'reader' = 'execution'): Job {
    const sql =
      view === 'reader'
        ? `${JOB_SELECT_READER} WHERE j.id=?`
        : `${JOB_SELECT_EXECUTION} WHERE j.id=?`;
    const row = this.store.stmt(sql).get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Job not found');
    return this.mapRow(row, view);
  }
  private buildBatchContext(
    rows: Row[],
    baseSelect: string,
    sourcesById?: Map<string, Source>
  ): JobMapContext | undefined {
    const incompleteTranslationRows = rows.filter(
      (row) => row.kind === 'translation' && row.status !== 'completed'
    );
    if (incompleteTranslationRows.length === 0) return undefined;
    const pairKeys = new Set<string>();
    const pairs: [string, string][] = [];
    const neededSourceIds = new Set<string>();
    for (const row of incompleteTranslationRows) {
      const sourceId = String(row.source_revision);
      const sourceHash = String(row.source_hash);
      const key = `${sourceId}\0${sourceHash}`;
      if (!pairKeys.has(key)) {
        pairKeys.add(key);
        pairs.push([sourceId, sourceHash]);
      }
      neededSourceIds.add(sourceId);
    }
    const completedRows = this.store
      .stmt(
        `${baseSelect}
        JOIN json_each(?) p ON j.source_revision=json_extract(p.value,'$[0]') AND j.source_hash=json_extract(p.value,'$[1]')
        WHERE j.kind='translation' AND j.status='completed' AND r.job_id IS NOT NULL
        ORDER BY j.revision DESC`
      )
      .all(JSON.stringify(pairs)) as Row[];
    const completedTranslationsBySourceHash = new Map<string, Row[]>();
    for (const row of completedRows) {
      const key = `${String(row.source_revision)}\0${String(row.source_hash)}`;
      const list = completedTranslationsBySourceHash.get(key);
      if (list) list.push(row);
      else completedTranslationsBySourceHash.set(key, [row]);
    }
    let resolvedSourcesById = sourcesById;
    if (completedRows.length > 0) {
      const missingSourceIds = [...neededSourceIds].filter((id) => !sourcesById?.has(id));
      if (missingSourceIds.length > 0) {
        resolvedSourcesById = new Map(sourcesById);
        for (const source of this.store.sources.batch(missingSourceIds)) {
          resolvedSourcesById.set(source.id, source);
        }
      }
    }
    return {
      sourcesById: resolvedSourcesById ?? new Map(),
      completedTranslationsBySourceHash,
    };
  }
  batch(
    ids: string[],
    view: 'execution' | 'reader' = 'execution',
    sourcesById?: Map<string, Source>
  ): Map<string, Job> {
    const map = new Map<string, Job>();
    if (!ids.length) return map;
    const baseSelect = view === 'reader' ? JOB_SELECT_READER : JOB_SELECT_EXECUTION;
    const sql = `${baseSelect} WHERE j.id IN (SELECT value FROM json_each(?))`;
    const rows = this.store.stmt(sql).all(JSON.stringify(ids)) as Row[];
    const context = this.buildBatchContext(rows, baseSelect, sourcesById);
    for (const row of rows) map.set(String(row.id), this.mapRow(row, view, context));
    return map;
  }
  readerForSources(sources: readonly Source[]): Map<string, Job[]> {
    const bySource = new Map<string, Job[]>();
    if (!sources.length) return bySource;
    const sourcesById = new Map(sources.map((source) => [source.id, source]));
    const pairs = sources.map((source) => [source.id, source.hash]);
    const rows = this.store
      .stmt(
        `${JOB_SELECT_READER}
        JOIN json_each(?) s ON j.source_revision=json_extract(s.value,'$[0]') AND j.source_hash=json_extract(s.value,'$[1]')
        WHERE j.kind!='status'
          AND (j.kind!='translation' OR j.id=(
            SELECT id FROM jobs WHERE source_revision=j.source_revision AND source_hash=j.source_hash AND kind='translation'
            ORDER BY revision DESC,created_at DESC,id DESC LIMIT 1
          ))
        ORDER BY j.created_at,j.id`
      )
      .all(JSON.stringify(pairs)) as Row[];
    const context = this.buildBatchContext(rows, JOB_SELECT_READER, sourcesById);
    for (const row of rows) {
      const job = this.mapRow(row, 'reader', context);
      const list = bySource.get(job.sourceRevision);
      if (list) list.push(job);
      else bySource.set(job.sourceRevision, [job]);
    }
    return bySource;
  }
  queued(): string[] {
    return (
      this.store
        .stmt("SELECT id FROM jobs WHERE status='queued' AND kind!='status' ORDER BY created_at,id")
        .all() as Row[]
    ).map((row) => row.id);
  }
  claim(id: string, owner: string, input: unknown): Job | null {
    return this.store.transaction(() => {
      const pending = this.get(id);
      if (pending.kind === 'status') return null;
      const prior = pending.input;
      const claimedInput =
        input && typeof input === 'object' && !Array.isArray(input)
          ? {
              ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}),
              ...input,
            }
          : input;
      const changed = this.store
        .stmt(
          "UPDATE jobs SET status='running',generation=generation+1,owner=?,input=?,error=NULL,updated_at=? WHERE id=? AND status='queued'"
        )
        .run(owner, json(claimedInput), now(), id);
      if (!changed.changes) return null;
      const job = this.get(id);
      this.store.event(job.chatId, 'job.running', id);
      return job;
    });
  }
  fail(id: string, generation: number, owner: string, error: string, failureLabel?: string) {
    this.store.transaction(() => {
      const changed = this.store
        .stmt(
          "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status='running' AND generation=? AND owner=?"
        )
        .run(error, now(), id, generation, owner);
      if (!changed.changes) return;
      if (failureLabel) this.recordFailureLabel(id, error, failureLabel);
      this.store.event(this.get(id).chatId, 'job.failed', id);
    });
  }
  failQueued(id: string, expectedGeneration: number, error: string, failureLabel?: string) {
    this.store.transaction(() => {
      const changed = this.store
        .stmt(
          "UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status='queued' AND generation=?"
        )
        .run(error, now(), id, expectedGeneration);
      if (!changed.changes) return;
      if (failureLabel) this.recordFailureLabel(id, error, failureLabel);
      this.store.event(this.get(id).chatId, 'job.failed', id);
    });
  }
  private recordFailureLabel(id: string, code: string, failureLabel: string) {
    const diagnostic: AuxiliaryFailureDiagnostic = { stage: 'preparation', code, failureLabel };
    this.store
      .stmt(
        "UPDATE jobs SET input=json_set(input,'$.failureDiagnostic',json(?)) WHERE id=? AND json_type(input)='object'"
      )
      .run(json(diagnostic), id);
  }
  retry(id: string, validate?: (id: string) => void): Job {
    const job = this.get(id);
    if (job.kind !== 'translation') throw new HttpError(409, 'TASK_NOT_RETRYABLE');
    return requestTranslation(this.store, job.sourceRevision, true, validate);
  }
  cancel(id: string): Job {
    return this.store.transaction(() => {
      const job = this.get(id);
      if (['queued', 'running'].includes(job.status)) {
        this.store
          .stmt("UPDATE jobs SET status='cancelled',error='Job cancelled',updated_at=? WHERE id=?")
          .run(now(), id);
        this.store.event(job.chatId, 'job.cancelled', id);
      }
      return this.get(id);
    });
  }
  requestTranslation(id: string, validate?: (id: string) => void): Job {
    return requestTranslation(this.store, id, false, validate);
  }
  retranslate(id: string, validate?: (id: string) => void): Job {
    return requestTranslation(this.store, id, true, validate);
  }
  editTranslation(
    id: string,
    value: {
      text: string;
      expectedRevision?: number;
      expectedSourceHash?: string;
      expectedTextHash?: string;
    },
    options: { schedulePlacement?: boolean } = {}
  ): Job {
    const job = editTranslation(this.store, id, value);
    if (options.schedulePlacement !== false) scheduleIllustrationPlacement(this.store, id);
    return job;
  }
  recordToolEvent(id: string, generation: number, owner: string, event: ToolEvent) {
    this.store.transaction(() => {
      const row = this.store
        .stmt("SELECT input FROM jobs WHERE id=? AND generation=? AND owner=? AND status='running'")
        .get(id, generation, owner) as { input: string | null } | undefined;
      if (!row) return;
      const input = parse(row.input);
      if (!input || typeof input !== 'object' || Array.isArray(input)) return;
      const prior = Array.isArray(input.toolEvents) ? input.toolEvents : [];
      this.store
        .stmt('UPDATE jobs SET input=?,updated_at=? WHERE id=?')
        .run(json({ ...input, toolEvents: [...prior, event] }), now(), id);
    });
  }
  finishAuxiliary(
    id: string,
    generation: number,
    owner: string,
    value: {
      status: Exclude<Job['status'], 'queued' | 'running' | 'stale'>;
      result: unknown;
      error: string | null;
      diagnostic?: AuxiliaryFailureDiagnostic;
    },
    controls?: Controls
  ) {
    return this.store.transaction(() => {
      const row = this.store
        .stmt("SELECT * FROM jobs WHERE id=? AND generation=? AND owner=? AND status='running'")
        .get(id, generation, owner) as Row | undefined;
      if (!row) return false;
      const source = this.store.source(row.source_revision);
      if (source.hash !== row.source_hash || source.chatId !== row.chat_id)
        throw new Error('Job source dependency changed');
      if (value.diagnostic) {
        const input = parse(row.input) ?? {};
        this.store
          .stmt('UPDATE jobs SET input=? WHERE id=?')
          .run(json({ ...input, failureDiagnostic: value.diagnostic }), id);
      }
      if (value.result) {
        this.store
          .stmt(
            'INSERT INTO job_results VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET generation=excluded.generation,result=excluded.result,created_at=excluded.created_at'
          )
          .run(id, generation, json(value.result), now());
        controls?.fail('job-transaction', row.chat_id);
      }
      this.store
        .stmt('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?')
        .run(value.status, value.error, now(), id);
      if (row.kind === 'translation' && value.status === 'completed') {
        scheduleIllustrationPlacement(this.store, row.source_revision);
      }
      if (value.status === 'completed') {
        releaseCompletedJobInputs(this.db, id);
        if (row.kind === 'translation') pruneTranslationHistory(this.db, row.source_revision);
        pruneSourceEdits(this.db, { sourceId: row.source_revision });
      }
      this.store.event(row.chat_id, `job.${value.status}`, id);
      return true;
    });
  }
  recoverInTransaction(restoring: boolean): void {
    this.store.assertInTransaction();
    if (restoring) {
      const interrupted = this.store
        .stmt(`UPDATE jobs SET status='interrupted',generation=generation+1,owner=NULL,
          error='Backup restored; explicit retry required',updated_at=?
          WHERE status IN ('queued','running') RETURNING id,chat_id`)
        .all(now()) as { id: string; chat_id: string }[];
      for (const row of interrupted)
        this.store.event(row.chat_id, 'job.interrupted', row.id, { notify: false });
      return;
    }
    for (const row of this.store
      .stmt("SELECT id,source_revision,kind,status FROM jobs WHERE status IN ('queued','running')")
      .all() as Row[]) {
      const hasUnsafeAttempt = !!this.store
        .stmt(
          `SELECT 1 FROM attempts a
           WHERE a.job_id=? AND a.is_synthetic=0
             AND NOT EXISTS(
               SELECT 1 FROM provider_batches b
               WHERE b.attempt_id=a.id AND b.owner_kind='job' AND b.job_id=a.job_id
             )
           LIMIT 1`
        )
        .get(row.id);
      if (row.status === 'queued') {
        if (!hasUnsafeAttempt) continue;
        const current = this.get(row.id);
        this.store
          .stmt("UPDATE jobs SET status='interrupted',owner=NULL,error=?,updated_at=? WHERE id=?")
          .run('Provider outcome uncertain; explicit retry required', now(), row.id);
        this.store.event(current.chatId, 'job.interrupted', row.id);
        continue;
      }
      const current = this.get(row.id);
      const source = this.store.sourceAtHash(row.source_revision, current.sourceHash);
      if (row.kind === 'translation' && recoverableBatchJob(this.store, row.id)) {
        this.store
          .stmt("UPDATE jobs SET status='queued',owner=NULL,error=NULL,updated_at=? WHERE id=?")
          .run(now(), row.id);
        this.store.event(current.chatId, 'job.queued', row.id);
        continue;
      }
      const snapshot = this.store.product.resolveJobPrompt(
        readSourceRunSnapshot(this.store, source),
        current.input
      );
      const hasJudgmentRecovery =
        !!current.input && typeof current.input === 'object' && 'judgmentRecovery' in current.input;
      const live =
        !!snapshot.profile?.models.translation || hasJudgmentRecovery || hasUnsafeAttempt;
      this.store
        .stmt('UPDATE jobs SET status=?,owner=NULL,error=?,updated_at=? WHERE id=?')
        .run(
          live ? 'interrupted' : 'queued',
          live ? 'Provider outcome uncertain; explicit retry required' : null,
          now(),
          row.id
        );
      if (
        live &&
        row.kind === 'translation' &&
        current.input &&
        typeof current.input === 'object' &&
        'autoTranslateRunId' in current.input
      )
        this.store.event(current.chatId, 'job.interrupted', row.id);
    }
  }
  listForChat(chatId: string): Job[] {
    const rows = this.store
      .stmt(`${JOB_SELECT_EXECUTION} WHERE j.chat_id=? ORDER BY j.created_at,j.id`)
      .all(chatId) as Row[];
    if (!rows.length) return [];
    const uniqueSourceIds = [...new Set(rows.map((row) => String(row.source_revision)))];
    const sourcesById = new Map(
      this.store.sources.batch(uniqueSourceIds).map((source) => [source.id, source])
    );
    const latestTranslationBySourceHash = new Map<string, Row>();
    const completedTranslationsBySourceHash = new Map<string, Row[]>();
    for (const row of rows) {
      if (row.kind !== 'translation') continue;
      const sourceId = String(row.source_revision);
      const hashKey = `${sourceId}\0${String(row.source_hash)}`;
      const current = latestTranslationBySourceHash.get(hashKey);
      if (!current || isNewerTranslationRow(row, current)) {
        latestTranslationBySourceHash.set(hashKey, row);
      }
      if (row.status === 'completed' && row.has_result) {
        const list = completedTranslationsBySourceHash.get(hashKey);
        if (list) list.push(row);
        else completedTranslationsBySourceHash.set(hashKey, [row]);
      }
    }
    for (const list of completedTranslationsBySourceHash.values()) {
      list.sort((a, b) => Number(b.revision) - Number(a.revision));
    }
    const context: JobMapContext = { sourcesById, completedTranslationsBySourceHash };
    const jobs: Job[] = [];
    for (const row of rows) {
      const source = sourcesById.get(String(row.source_revision))!;
      if (row.source_hash !== source.hash) continue;
      if (
        row.kind === 'translation' &&
        latestTranslationBySourceHash.get(`${source.id}\0${source.hash}`)?.id !== row.id
      )
        continue;
      const job = this.mapRow(row, 'execution', context);
      if (job.kind === 'translation' && job.status === 'completed') {
        try {
          validateTranslationArtifact(job, source);
        } catch {
          continue;
        }
      }
      jobs.push(job);
    }
    return jobs;
  }
}
