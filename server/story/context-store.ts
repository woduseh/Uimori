import { numberedContextScenes } from '../../core/scene-context.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { pruneContextHistory } from './context-retention.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CONTEXT_JOB_CANCELLED,
  CONTEXT_JOB_INTERRUPTED,
  type ContextCheckpointRef,
  type ContextFailureCode,
  type ContextPlan,
} from '../../core/context-plan.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  contextSourceRefs,
  matchesContextDependencyKey,
  measureMainContext,
  seedContextPlan,
  validateContextPlan,
  withContextProjection,
} from './context-planning.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import { resolveCurrentCompactionVisibility } from './narrative-context.js';
import {
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointContextHeadInTransaction,
} from '../chat/scene-tree.js';

type Row = Record<string, any>;

import type { ContextCheckpoint, ContextJob } from '../../core/context-plan.js';
export type { ContextCheckpoint, ContextJob } from '../../core/context-plan.js';
const parse = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : v);
const projection = (plan: ContextPlan) => ({
  dependencyKey: plan.dependencyKey,
  compacted: plan.compacted,
  summary: plan.summary,
});
export const checkpointHash = (scopeKey: string, revision: number, plan: ContextPlan) =>
  createHash('sha256')
    .update(JSON.stringify([scopeKey, revision, projection(plan)]))
    .digest('hex');
const ref = (checkpoint: ContextCheckpoint): ContextCheckpointRef => ({
  id: checkpoint.id,
  revision: checkpoint.revision,
  hash: checkpoint.hash,
});

export class ContextStore {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get db() {
    return this.store.db;
  }
  scope(chatId: string) {
    const chat = this.store.chat(chatId);
    return { scopeKey: `chat:${chatId}`, chat };
  }
  private head(scopeKey: string) {
    const row = this.db.prepare('SELECT * FROM context_heads WHERE scope_key=?').get(scopeKey) as
      | Row
      | undefined;
    return {
      revision: Number(row?.revision ?? 0),
      checkpointId: row?.checkpoint_id as string | undefined,
    };
  }
  checkpoint(value: ContextCheckpointRef): ContextCheckpoint {
    const row = this.db
      .prepare(
        'SELECT id,scope_key,chat_id,revision,hash,origin,plan,created_at,activated FROM context_checkpoints WHERE id=?'
      )
      .get(value.id) as Row | undefined;
    if (!row || row.revision !== value.revision || row.hash !== value.hash)
      throw new HttpError(400, 'CONTEXT_CHECKPOINT_MISSING');
    const plan = parse(row.plan) as ContextPlan;
    if (row.hash !== checkpointHash(row.scope_key, row.revision, plan))
      throw new HttpError(400, 'CONTEXT_CHECKPOINT_HASH_MISMATCH');
    return {
      id: row.id,
      scopeKey: row.scope_key,
      chatId: row.chat_id,
      revision: row.revision,
      hash: row.hash,
      origin: row.origin,
      plan,
      createdAt: row.created_at,
      activated: row.activated === 1,
    };
  }
  private byId(id: string) {
    const row = this.db
      .prepare('SELECT id,revision,hash FROM context_checkpoints WHERE id=?')
      .get(id) as ContextCheckpointRef | undefined;
    if (!row) throw new HttpError(400, 'CONTEXT_CHECKPOINT_MISSING');
    return this.checkpoint(row);
  }
  prepareRun(snapshot: RunSnapshot, scopeKey = this.scope(snapshot.chatId).scopeKey): RunSnapshot {
    const seeded = seedContextPlan(snapshot);
    const head = this.head(scopeKey);
    return {
      ...seeded,
      contextBase: {
        scopeKey,
        activeRevision: head.revision,
        notesRevision: this.store.story.notes.revision(snapshot.chatId),
        checkpoint: head.checkpointId ? ref(this.byId(head.checkpointId)) : null,
      },
    };
  }
  previous(snapshot: RunSnapshot): ContextPlan | undefined {
    const base = snapshot.contextBase;
    if (!base?.checkpoint) return undefined;
    const checkpoint = this.checkpoint(base.checkpoint);
    if (checkpoint.chatId !== snapshot.chatId || checkpoint.scopeKey !== base.scopeKey)
      throw new HttpError(400, 'CONTEXT_CHECKPOINT_SCOPE_MISMATCH');
    const plan = checkpoint.plan;
    const depMatches =
      plan.compacted.length > 0
        ? matchesContextDependencyKey(snapshot, plan.dependencyKey, plan.compacted.length)
        : plan.dependencyKey === snapshot.contextPlan?.dependencyKey;
    if (
      !depMatches ||
      !isDeepStrictEqual(
        plan.compacted,
        contextSourceRefs(snapshot).slice(0, plan.compacted.length)
      ) ||
      plan.compacted.length > snapshot.history.length
    )
      return undefined;
    return { ...structuredClone(plan), checkpoint: ref(checkpoint) };
  }
  publishPrepared(
    snapshot: RunSnapshot,
    options: { origin: ContextCheckpoint['origin']; activate?: boolean }
  ): RunSnapshot {
    const plan = snapshot.contextPlan,
      base = snapshot.contextBase;
    if (!plan || plan.status !== 'ready' || !base)
      throw new HttpError(400, 'CONTEXT_PREPARED_SNAPSHOT_REQUIRED');
    validateContextPlan(snapshot, options.origin);
    if (!plan.summary) return snapshot;
    return this.store.transaction(() => {
      const previous = this.previous(snapshot);
      if (
        options.origin !== 'edit' &&
        previous?.checkpoint &&
        isDeepStrictEqual(projection(previous), projection(plan))
      )
        return { ...snapshot, contextPlan: { ...plan, checkpoint: previous.checkpoint } };
      const checkpoint: ContextCheckpoint = {
        id: randomUUID(),
        scopeKey: base.scopeKey,
        chatId: snapshot.chatId,
        revision: base.activeRevision + 1,
        hash: checkpointHash(base.scopeKey, base.activeRevision + 1, plan),
        origin: options.origin,
        plan: structuredClone(plan),
        createdAt: new Date().toISOString(),
        activated: false,
      };
      delete checkpoint.plan.checkpoint;
      const head = this.head(base.scopeKey);
      const chat = this.store.chat(snapshot.chatId);
      const currentSources = this.store.history(chat.headRevision);
      const unchanged = isDeepStrictEqual(
        currentSources
          .slice(0, snapshot.history.length)
          .map((s) => [s.revision, s.contentHash, s.sceneContext?.revision ?? 0]),
        snapshot.history.map((s) => [s.revision, s.contentHash, s.sceneContext?.revision ?? 0])
      );
      checkpoint.activated =
        options.activate !== false &&
        snapshot.readScope?.mode !== 'flashback' &&
        head.revision === base.activeRevision &&
        this.store.story.notes.revision(snapshot.chatId) === base.notesRevision &&
        unchanged;
      this.db
        .prepare('INSERT INTO context_checkpoints VALUES(?,?,?,?,?,?,?,?,?)')
        .run(
          checkpoint.id,
          checkpoint.scopeKey,
          checkpoint.chatId,
          checkpoint.revision,
          checkpoint.hash,
          checkpoint.origin,
          JSON.stringify(checkpoint.plan),
          checkpoint.createdAt,
          Number(checkpoint.activated)
        );
      if (checkpoint.activated) {
        this.db
          .prepare(
            'INSERT INTO context_heads VALUES(?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET revision=excluded.revision,checkpoint_id=excluded.checkpoint_id'
          )
          .run(checkpoint.scopeKey, checkpoint.chatId, checkpoint.revision, checkpoint.id);
        writeSceneCheckpointContextHeadInTransaction(
          this.store,
          snapshot.chatId,
          chat.headRevision ?? ROOT_SCENE_CHECKPOINT_ID,
          checkpoint.id
        );
      }
      this.store.event(
        snapshot.chatId,
        checkpoint.activated ? 'context.updated' : 'context.candidate',
        checkpoint.id
      );
      return { ...snapshot, contextPlan: { ...plan, checkpoint: ref(checkpoint) } };
    });
  }
  current(chatId: string) {
    return this.currentState(chatId, this.scope(chatId));
  }
  private currentState(chatId: string, { scopeKey, chat }: ReturnType<ContextStore['scope']>) {
    const head = this.head(scopeKey);
    const checkpoint = head.checkpointId ? this.byId(head.checkpointId) : null;
    let usable = false;
    if (checkpoint) {
      try {
        const profile = this.store.product.snapshot(chatId, 'inspect', chat.headRevision);
        let current: RunSnapshot = {
          chatId,
          parentRevision: chat.headRevision,
          settingsRevision: chat.settingsRevision,
          settings: resolveRunSettings(this.store.db, chat.settings),
          request: '',
          history: this.store.history(chat.headRevision),
          resources: this.store.product.resources(chatId, profile),
          profile,
        };
        current = this.store.story.prepareRunInTransaction(current);
        const compactionVis = resolveCurrentCompactionVisibility(this.store, current);
        if (compactionVis) {
          current = {
            ...current,
            narrative: {
              ...(current.narrative as NonNullable<RunSnapshot['narrative']>),
              visibilityKey: compactionVis.visibilityKey,
              policyKey: compactionVis.policyKey,
              visibleHistory: compactionVis.visibleHistory,
            },
            narrativeReceipt: {
              version: 1,
              ledgerDigest: '',
              ledgerEventCount: 0,
              frameRevision: 0,
              authorizedSecretIds: [],
              visibilityKey: compactionVis.visibilityKey,
              policyKey: compactionVis.policyKey,
            },
          };
        }
        usable =
          matchesContextDependencyKey(
            current,
            checkpoint.plan.dependencyKey,
            checkpoint.plan.compacted.length
          ) &&
          isDeepStrictEqual(
            checkpoint.plan.compacted,
            contextSourceRefs(current).slice(0, checkpoint.plan.compacted.length)
          ) &&
          checkpoint.plan.compacted.length <= current.history.length;
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'PINNED_PROMPT_UNAVAILABLE') throw error;
      }
    }
    return {
      scopeKey,
      activeRevision: head.revision,
      notesRevision: this.store.story.notes.revision(chatId),
      headRevision: chat.headRevision,
      checkpoint,
      usable,
      invalidReason: checkpoint && !usable ? ('CONTEXT_INPUTS_CHANGED' as const) : null,
    };
  }
  detail(chatId: string) {
    const scope = this.scope(chatId);
    return {
      ...this.currentState(chatId, scope),
      jobs: (
        this.db
          .prepare('SELECT id FROM context_jobs WHERE chat_id=? ORDER BY rowid DESC LIMIT 10')
          .all(chatId) as Row[]
      ).map((row) => {
        const { snapshot: _input, ...status } = this.job(row.id, false);
        return status;
      }),
    };
  }
  private expected(chatId: string, body: Row) {
    const { scopeKey, chat } = this.scope(chatId);
    if (
      body.expectedHeadRevision !== chat.headRevision ||
      number(body.expectedRevision, 'context revision', 0) !== this.head(scopeKey).revision
    )
      throw new AppError(409, 'REVISION_CONFLICT');
    return { scopeKey, chat };
  }
  edit(chatId: string, value: unknown, snapshot: RunSnapshot) {
    const body = record(value);
    fields(body, ['expectedRevision', 'expectedHeadRevision', 'idempotencyKey', 'summary']);
    const key = text(body.idempotencyKey, 'request key', 120);
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return this.store.transaction(() => {
      const { scopeKey } = this.scope(chatId);
      const receipt = this.db
        .prepare('SELECT command_hash FROM context_commands WHERE scope_key=? AND request_key=?')
        .get(scopeKey, key);
      if (receipt) {
        if (receipt.command_hash !== digest) throw new HttpError(409, 'Context request key reused');
        return this.detail(chatId);
      }
      this.expected(chatId, body);
      if (!snapshot.profile?.models.main)
        throw new AppError(409, 'MODEL_REQUIRED', { role: 'main' });
      let prepared = this.prepareRun(snapshot, scopeKey);
      const previous = this.previous(prepared);
      const summary = text(body.summary, 'summary', SOURCE_TEXT_MAX_CHARS);
      const compacted =
        previous?.compacted ??
        contextSourceRefs(prepared).slice(
          0,
          numberedContextScenes(prepared.history).at(-3)?.sceneNumber ?? 0
        );
      prepared = withContextProjection(prepared, compacted, summary);
      const measured = measureMainContext(prepared);
      if (measured.estimatedInputTokens > prepared.contextPlan!.budget.inputTokenLimit)
        throw new AppError(400, 'CONTEXT_FIXED_INPUT_TOO_LARGE');
      prepared = {
        ...measured.snapshot,
        contextPlan: {
          ...prepared.contextPlan!,
          estimatedInputTokens: measured.estimatedInputTokens,
        },
      };
      this.publishPrepared(prepared, { origin: 'edit' });
      const revision = this.head(scopeKey).revision;
      this.db
        .prepare('INSERT INTO context_commands VALUES(?,?,?,?,?)')
        .run(scopeKey, chatId, key, digest, revision);
      pruneContextHistory(this.db);
      return this.detail(chatId);
    });
  }
  schedule(chatId: string, value: unknown, snapshot: RunSnapshot): ContextJob {
    const body = record(value);
    fields(body, ['expectedRevision', 'expectedHeadRevision', 'idempotencyKey', 'priorities']);
    if (body.priorities !== undefined) text(body.priorities, 'compaction priorities', 4000, true);
    const key = text(body.idempotencyKey, 'request key', 120),
      command = JSON.stringify(body);
    return this.store.transaction(() => {
      const existing = this.db
        .prepare('SELECT id,command FROM context_jobs WHERE chat_id=? AND request_key=?')
        .get(chatId, key) as Row | undefined;
      if (existing) {
        if (existing.command !== command) throw new HttpError(409, 'Context request key reused');
        return this.job(existing.id);
      }
      const { scopeKey } = this.expected(chatId, body);
      if (!snapshot.profile?.models.main)
        throw new AppError(409, 'MODEL_REQUIRED', { role: 'main' });
      if (
        this.db
          .prepare("SELECT 1 FROM context_jobs WHERE chat_id=? AND status IN ('queued','running')")
          .get(chatId)
      )
        throw new AppError(409, 'CONTEXT_COMPACTION_ACTIVE');
      const id = randomUUID(),
        time = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO context_jobs(id,chat_id,request_key,command,status,snapshot,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?)"
        )
        .run(
          id,
          chatId,
          key,
          command,
          JSON.stringify(this.prepareRun(snapshot, scopeKey)),
          time,
          time
        );
      this.store.event(chatId, 'context.job.queued', id);
      return this.job(id);
    });
  }
  job(id: string, includeInput = true): ContextJob {
    const row = this.db
      .prepare(
        `SELECT id,chat_id,status,checkpoint,error,noop,created_at,updated_at,json_extract(command,'$.priorities') AS priorities,${includeInput ? 'snapshot' : 'NULL'} AS snapshot FROM context_jobs WHERE id=?`
      )
      .get(id) as Row | undefined;
    if (!row) throw new HttpError(404, 'Context job not found');
    return {
      id: row.id,
      chatId: row.chat_id,
      status: row.status,
      snapshot: parse(row.snapshot),
      checkpoint: parse(row.checkpoint),
      error: row.error,
      noop: row.noop === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(typeof row.priorities === 'string' ? { priorities: row.priorities } : {}),
    };
  }
  start(id: string) {
    return (
      Number(
        this.db
          .prepare(
            "UPDATE context_jobs SET status='running',updated_at=? WHERE id=? AND status='queued'"
          )
          .run(new Date().toISOString(), id).changes
      ) === 1
    );
  }
  finish(id: string, snapshot: RunSnapshot) {
    return this.store.transaction(() => {
      const job = this.job(id);
      if (job.status !== 'running') return job;
      const published = this.publishPrepared(snapshot, { origin: 'manual' });
      this.db
        .prepare(
          "UPDATE context_jobs SET status='completed',snapshot=NULL,checkpoint=?,noop=?,updated_at=? WHERE id=? AND status='running'"
        )
        .run(
          JSON.stringify(published.contextPlan?.checkpoint ?? null),
          Number(!published.contextPlan?.summaryCalls),
          new Date().toISOString(),
          id
        );
      this.store.event(job.chatId, 'context.job.completed', id);
      this.releaseJobDetails(id);
      pruneContextHistory(this.db);
      return this.job(id);
    });
  }
  fail(id: string, error: ContextFailureCode) {
    return this.store.transaction(() => {
      const job = this.job(id);
      const changed = this.db
        .prepare(
          "UPDATE context_jobs SET status='failed',snapshot=NULL,error=?,updated_at=? WHERE id=? AND status='running'"
        )
        .run(error, new Date().toISOString(), id);
      if (changed.changes) this.store.event(job.chatId, 'context.job.failed', id);
      return this.job(id);
    });
  }
  interrupt(id: string) {
    return this.store.transaction(() => {
      const job = this.job(id);
      const changed = this.db
        .prepare(
          "UPDATE context_jobs SET status='interrupted',snapshot=NULL,error=?,updated_at=? WHERE id=? AND status='running'"
        )
        .run(CONTEXT_JOB_INTERRUPTED, new Date().toISOString(), id);
      if (changed.changes) {
        this.store.event(job.chatId, 'context.job.interrupted', id);
        this.releaseJobDetails(id);
      }
      return this.job(id);
    });
  }
  cancel(chatId: string, id: string) {
    return this.store.transaction(() => {
      const job = this.job(id);
      if (job.chatId !== chatId) throw new HttpError(404, 'Context job not found');
      const changed = this.db
        .prepare(
          "UPDATE context_jobs SET status='cancelled',snapshot=NULL,error=?,updated_at=? WHERE id=? AND status IN ('queued','running')"
        )
        .run(CONTEXT_JOB_CANCELLED, new Date().toISOString(), id);
      if (changed.changes) this.store.event(chatId, 'context.job.cancelled', id);
      return this.job(id);
    });
  }
  private releaseJobDetails(id: string) {
    this.db
      .prepare(`UPDATE attempts SET request=json_object('role',role,'modelId',model_id),
      response=json_object('status',status,'error',error)
      WHERE id IN (SELECT attempt_id FROM context_job_attempts WHERE job_id=?) AND status!='running'`)
      .run(id);
  }
  recover() {
    this.db
      .prepare(
        "UPDATE context_jobs SET status='interrupted',snapshot=NULL,error=?,updated_at=? WHERE status IN ('queued','running')"
      )
      .run(CONTEXT_JOB_INTERRUPTED, new Date().toISOString());
  }
}
