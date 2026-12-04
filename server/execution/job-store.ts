import { createHash } from 'node:crypto';
import { splitSource } from '../../core/auxiliary.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { editTranslation, latestTranslation, requestTranslation } from '../chat/source-editing.js';
import { pruneSourceEdits, pruneTranslationHistory } from '../chat/text-retention.js';
import type { Controls } from '../controls.js';
import { scheduleIllustrationPlacement } from '../illustration/illustrations.js';
import {
  imageTargetSource,
  latestImageJob,
  scheduleTranslationImages,
} from '../illustration/package-images.js';
import { HttpError } from '../request-validation.js';
import type { Job, Store } from '../store.js';
import { releaseCompletedJobInputs } from './execution-retention.js';
import { readRunSnapshot } from './run-projections.js';
import { validateTranslationArtifact } from './translation-artifacts.js';

type Row = Record<string, any>;
const json = (value: unknown) => JSON.stringify(value);
const parse = (value: any) => (value === null ? null : JSON.parse(String(value)));
const now = () => new Date().toISOString();

export class JobStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  private mapRow(row: Row, view: 'execution' | 'reader'): Job {
    const input = parse(row.input),
      result = parse(row.result ?? null);
    return {
      id: row.id,
      chatId: row.chat_id,
      sourceRevision: row.source_revision,
      sourceHash: row.source_hash,
      kind: row.kind,
      status: row.status,
      attempt: row.generation,
      generation: row.generation,
      input: input,
      ...(row.kind === 'image' && input?.imageTarget ? { imageTarget: input.imageTarget } : {}),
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
      ...(row.kind === 'translation' && row.status !== 'completed'
        ? (() => {
            const previous = this.db
              .prepare(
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
          })()
        : {}),
    };
  }
  get(id: string, view: 'execution' | 'reader' = 'execution'): Job {
    const row = this.db
      .prepare(
        `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
          j.error,j.created_at,j.updated_at,j.revision,
          ${view === 'reader' ? "CASE WHEN j.kind='image' THEN json_object('imageTarget',json_extract(j.input,'$.imageTarget')) ELSE NULL END" : 'j.input'} AS input,
          r.result FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id WHERE j.id=?`
      )
      .get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Job not found');
    return this.mapRow(row, view);
  }
  batch(ids: string[], view: 'execution' | 'reader' = 'execution'): Map<string, Job> {
    const map = new Map<string, Job>();
    if (!ids.length) return map;
    const rows = this.db
      .prepare(
        `SELECT j.id,j.chat_id,j.source_revision,j.source_hash,j.kind,j.status,j.generation,
          j.error,j.created_at,j.updated_at,j.revision,
          ${view === 'reader' ? "CASE WHEN j.kind='image' THEN json_object('imageTarget',json_extract(j.input,'$.imageTarget')) ELSE NULL END" : 'j.input'} AS input,
          r.result FROM jobs j LEFT JOIN job_results r ON r.job_id=j.id
          WHERE j.id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(ids)) as Row[];
    for (const row of rows) map.set(String(row.id), this.mapRow(row, view));
    return map;
  }
  queued(): string[] {
    return (
      this.db
        .prepare(
          "SELECT id FROM jobs WHERE status='queued' AND kind!='status' ORDER BY created_at,id"
        )
        .all() as Row[]
    ).map((row) => row.id);
  }
  claim(id: string, owner: string, input: unknown): Job | null {
    if (this.get(id).kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
    return this.store.transaction(() => {
      const pending = this.get(id);
      if (pending.kind === 'image') imageTargetSource(this.store, pending, true);
      const prior = pending.input;
      const claimedInput =
        input && typeof input === 'object' && !Array.isArray(input)
          ? {
              ...(prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {}),
              ...input,
            }
          : input;
      const changed = this.db
        .prepare(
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
      const changed = this.db
        .prepare(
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
      const changed = this.db
        .prepare(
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
    this.db
      .prepare(
        "UPDATE jobs SET input=json_set(input,'$.failureDiagnostic',json(?)) WHERE id=? AND json_type(input)='object'"
      )
      .run(json(diagnostic), id);
  }
  retry(id: string, validate?: (id: string) => void): Job {
    const job = this.get(id);
    if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
    if (job.kind === 'translation')
      return requestTranslation(this.store, job.sourceRevision, true, validate);
    return this.store.transaction(() => {
      const current = this.get(id);
      if (current.kind === 'image') {
        imageTargetSource(this.store, current, true);
        const mode = current.imageTarget?.mode ?? 'original';
        if (latestImageJob(this.store, current.sourceRevision, mode)?.id !== id)
          throw new HttpError(409, 'Image job replaced');
      }
      validate?.(id);
      if (['failed', 'partial', 'interrupted', 'cancelled'].includes(current.status)) {
        this.db
          .prepare("UPDATE jobs SET status='queued',error=NULL,updated_at=? WHERE id=?")
          .run(now(), id);
        this.store.event(current.chatId, 'job.queued', id);
      }
      return this.get(id);
    });
  }
  cancel(id: string): Job {
    return this.store.transaction(() => {
      const job = this.get(id);
      if (['queued', 'running'].includes(job.status)) {
        this.db
          .prepare(
            "UPDATE jobs SET status='cancelled',error='Job cancelled',updated_at=? WHERE id=?"
          )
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
      expectedRevision: number;
      expectedSourceHash: string;
      expectedTextHash?: string;
    },
    options: { schedulePlacement?: boolean } = {}
  ): Job {
    const job = editTranslation(this.store, id, value);
    if (options.schedulePlacement !== false) scheduleIllustrationPlacement(this.store, id);
    return job;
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
      const row = this.db
        .prepare("SELECT * FROM jobs WHERE id=? AND generation=? AND owner=? AND status='running'")
        .get(id, generation, owner) as Row | undefined;
      if (!row) return false;
      const source = this.store.source(row.source_revision);
      if (source.hash !== row.source_hash || source.chatId !== row.chat_id)
        throw new Error('Job source dependency changed');
      if (row.kind === 'image') imageTargetSource(this.store, this.get(id), true);
      if (value.diagnostic) {
        const input = parse(row.input) ?? {};
        this.db
          .prepare('UPDATE jobs SET input=? WHERE id=?')
          .run(json({ ...input, failureDiagnostic: value.diagnostic }), id);
      }
      if (value.result) {
        this.db
          .prepare(
            'INSERT INTO job_results VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET generation=excluded.generation,result=excluded.result,created_at=excluded.created_at'
          )
          .run(id, generation, json(value.result), now());
        controls?.fail('job-transaction', row.chat_id);
      }
      this.db
        .prepare('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?')
        .run(value.status, value.error, now(), id);
      if (row.kind === 'translation' && value.status === 'completed') {
        scheduleTranslationImages(this.store, this.get(id));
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
  recoverInTransaction(): void {
    if (!this.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
    this.db
      .prepare(
        "UPDATE jobs SET status='interrupted',generation=generation+1,owner=NULL,error='SCENE_COMMENTARY_RETIRED',updated_at=? WHERE kind='status' AND status IN ('queued','running')"
      )
      .run(now());
    for (const row of this.db
      .prepare("SELECT id,source_revision,kind FROM jobs WHERE status='running'")
      .all() as Row[]) {
      const current = this.get(row.id);
      const source = this.store.sourceAtHash(row.source_revision, current.sourceHash);
      const snapshot = this.store.product.resolveJobPrompt(
        readRunSnapshot(this.store, source.runId),
        current.input
      );
      const live =
        row.kind === 'image'
          ? !!this.db
              .prepare('SELECT 1 FROM attempts WHERE job_id=? AND is_synthetic=0')
              .get(row.id)
          : !!snapshot.profile?.models.translation;
      this.db
        .prepare('UPDATE jobs SET status=?,owner=NULL,error=?,updated_at=? WHERE id=?')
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
    return (
      this.db
        .prepare('SELECT id FROM jobs WHERE chat_id=? ORDER BY created_at,id')
        .all(chatId) as Row[]
    )
      .map((row) => this.get(row.id))
      .filter((job) => {
        const source = this.store.source(job.sourceRevision);
        if (job.sourceHash !== source.hash) return false;
        if (job.kind !== 'translation') return true;
        if (latestTranslation(this.store, source.id)?.id !== job.id) return false;
        if (job.status === 'completed') {
          try {
            validateTranslationArtifact(job, source);
          } catch {
            return false;
          }
        }
        return true;
      });
  }
}
