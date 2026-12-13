import type { RunSnapshot } from '../../core/types.js';
import { IllustrationError } from '../../core/illustration-errors.js';
import { storedModelRequired } from '../app-errors.js';
import { contextFailureCode } from '../story/context-failure.js';
import type { ContextJob } from '../story/context-store.js';
import { admissionOpen } from '../db/maintenance.js';
import type { Store } from '../store.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';

export type TaskQueuePort = {
  startRun(runId: string, options?: { resume?: boolean }): void;
  pumpJobs(): void;
  pumpIllustrations(): void;
  startContextJob(jobId: string): void;
  abortRun(runId: string, reason?: string): void;
  abortJob(jobId: string, reason?: string): void;
  abortIllustration(jobId: string, reason?: string): void;
  abortContextJob(jobId: string, reason?: string): void;
  abortStaleSceneJobs(sourceId: string): void;
  onSceneUpdated(sourceId: string): void;
};

export type IllustrationRequeueContext = {
  code?: string | null;
  bucketKey?: string;
  retryAfterMs?: number;
};

const NOVELAI_BUSY_BACKOFF_MS = [2500, 5000, 8000, 12000, 15000] as const;
const NOVELAI_RENDER_PACING_MS = 1200;

export function defaultIllustrationRequeueBackoffMs(
  attempt: number,
  context?: IllustrationRequeueContext
): number {
  if (context?.code === 'NOVELAI_BUSY') {
    const index = Math.min(Math.max(0, attempt - 1), NOVELAI_BUSY_BACKOFF_MS.length - 1);
    return Math.max(NOVELAI_BUSY_BACKOFF_MS[index]!, context.retryAfterMs ?? 0);
  }
  return Math.max(Math.min(5000, attempt * 1000), context?.retryAfterMs ?? 0);
}

export function defaultIllustrationBucketPacingMs(bucketKey: string): number {
  return bucketKey === 'render:novelai' ? NOVELAI_RENDER_PACING_MS : 0;
}

export type TaskRuntimeOptions = {
  instanceId: string;
  forcedClosed?: boolean;
  requeueBackoffMs?: (attempt: number, context?: IllustrationRequeueContext) => number;
  illustrationBucketPacingMs?: (bucketKey: string) => number;
  publish?: (chatId: string) => void;
  runMain: (
    runId: string,
    execution: { resume: boolean; signal: AbortSignal; stoppingSignal: AbortSignal }
  ) => Promise<{ refusalRetryId?: string } | undefined>;
  runAuxiliary: (
    jobId: string,
    execution: {
      owner: string;
      signal: AbortSignal;
      controllerSignal: AbortSignal;
      stoppingSignal: AbortSignal;
    }
  ) => Promise<{ status: string } | null | undefined>;
  runIllustration: (
    jobId: string,
    execution: {
      owner: string;
      signal: AbortSignal;
      controllerSignal: AbortSignal;
      stoppingSignal: AbortSignal;
      sessionKey?: string;
      withGeneratorSlot: <T>(fn: () => Promise<T>) => Promise<T>;
    }
  ) => Promise<{ status: string; code?: string | null; retryAfterMs?: number } | null | undefined>;
  runContext: (job: ContextJob, signal: AbortSignal) => Promise<RunSnapshot>;
  titles?: {
    afterSource: (runId: string, defer?: boolean) => void;
    resumeDeferred: () => void;
    cancel: (chatId: string) => void;
  };
  connectionTests?: { recover: () => void };
  onPrecomputePresentation?: (sourceId: string) => void;
  currentIllustrationSessionKey?: () => string | undefined;
  closeIllustrationSession?: () => Promise<void>;
  imageCleanup?: { flush: () => unknown; close: () => Promise<void> };
  onBeforeRecover?: () => void;
  onAfterRecover?: () => void;
  beforeExternalClose?: () => Promise<void>;
  closeExternal?: () => Promise<void>;
};

type IllustrationBucket = {
  key: string;
  limit: number;
};

function illustrationBucketFor(input: {
  task?: string;
  generator?: string;
  comfyui?: { baseUrl?: string };
}): IllustrationBucket {
  if (input.task !== 'render') return { key: 'text', limit: 4 };
  // NovelAI rejects overlapping image generations on the same account with HTTP 429.
  if (input.generator === 'novelai') return { key: 'render:novelai', limit: 1 };
  if (input.generator === 'comfyui') {
    let host = 'default';
    if (input.comfyui?.baseUrl) {
      try {
        host = new URL(input.comfyui.baseUrl).host.toLowerCase();
      } catch {
        host = input.comfyui.baseUrl.trim().toLowerCase();
      }
    }
    return { key: `render:comfyui:${host}`, limit: 1 };
  }
  if (input.generator === 'codex') return { key: 'render:codex', limit: 1 };
  return { key: 'render:fixture', limit: 2 };
}

type GeneratorGateState = {
  activeCount: number;
  limit: number;
  waiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }>;
};

const RENDER_PROMPT_BUCKET: IllustrationBucket = { key: 'render-prompt', limit: 4 };

function readIllustrationMeta(store: Store, id: string) {
  const row = store.db
    .prepare(
      'SELECT id, chat_id AS chatId, source_revision AS sourceRevision, source_hash AS sourceHash, status, attempt, input, diagnostic FROM illustration_jobs WHERE id=?'
    )
    .get(id) as
    | {
        id: string;
        chatId: string;
        sourceRevision: string;
        sourceHash: string;
        status: string;
        attempt: number;
        input: string;
        diagnostic: string | null;
      }
    | undefined;
  if (!row) return undefined;
  const input = JSON.parse(row.input) as {
    task?: string;
    generator?: string;
    redraw?: unknown;
    target?: { planId?: string; prompt?: unknown };
    novelai?: { promptModel?: unknown };
    codex?: { model?: { connection?: { id?: string } }; promptModel?: unknown };
    comfyui?: { baseUrl?: string; promptModel?: unknown };
  };
  const diagnostic = row.diagnostic
    ? (JSON.parse(row.diagnostic) as { prompt?: unknown } | null)
    : null;
  const connectionId = input.codex?.model?.connection?.id;
  const generatorBucket = illustrationBucketFor(input);
  const hasPromptModel = Boolean(
    input.novelai?.promptModel ?? input.comfyui?.promptModel ?? input.codex?.promptModel
  );
  const hasPreparedPrompt = Boolean(input.target?.prompt || diagnostic?.prompt);
  const needsPrompt =
    input.task === 'render' && Boolean(input.target) && !hasPreparedPrompt && hasPromptModel;
  const bucket = needsPrompt ? RENDER_PROMPT_BUCKET : generatorBucket;
  return {
    id: row.id,
    chatId: row.chatId,
    sourceRevision: row.sourceRevision,
    status: row.status,
    attempt: Number(row.attempt),
    lane: (input.task === 'render' ? 'render' : 'text') as 'render' | 'text',
    bucket,
    generatorBucket,
    needsPrompt,
    sessionKey:
      input.target?.planId && !input.redraw && connectionId
        ? JSON.stringify([row.chatId, row.sourceHash, input.target.planId, connectionId])
        : undefined,
  };
}

const queuedIllustrationIds = (store: Store): string[] =>
  (
    store.db
      .prepare(
        "SELECT id FROM illustration_jobs WHERE status='queued' ORDER BY created_at,COALESCE(json_extract(input,'$.target.order'),0),id"
      )
      .all() as { id: string }[]
  ).map((row) => row.id);

export class TaskRuntime implements TaskQueuePort {
  private readonly store: Store;
  private readonly options: TaskRuntimeOptions;
  private readonly stopping = new AbortController();
  private readonly forcedClosed: boolean;
  private readonly work = new Set<Promise<void>>();
  private readonly runs = new Map<string, AbortController>();
  private readonly jobControllers = new Map<string, AbortController>();
  private readonly illustrationControllers = new Map<
    string,
    { controller: AbortController; lane: 'render' | 'text'; bucketKey: string; sessionKey?: string }
  >();
  private readonly contextControllers = new Map<string, AbortController>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly bucketCooldownUntil = new Map<string, number>();
  private readonly bucketTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; until: number }
  >();
  private readonly generatorGates = new Map<string, GeneratorGateState>();
  private readonly deferredRuns = new Map<string, boolean>();
  private readonly deferredContextJobs = new Set<string>();
  private recoveredRuns: string[] = [];

  constructor(store: Store, options: TaskRuntimeOptions) {
    this.store = store;
    this.options = options;
    this.forcedClosed = options.forcedClosed === true;
  }

  get signal(): AbortSignal {
    return this.stopping.signal;
  }
  admitted(): boolean {
    return admissionOpen(this.store, this.forcedClosed);
  }
  activeWorkCount(): number {
    return this.work.size;
  }
  pendingTimerCount(): number {
    return this.timers.size;
  }

  track(promise: Promise<void>): void {
    this.work.add(promise);
    const settled = () => {
      this.work.delete(promise);
      if (!this.work.size) void this.options.imageCleanup?.flush();
    };
    void promise.then(settled, (error) => {
      settled();
      reportUnexpectedFailure('background-task', error);
    });
  }

  attachRunController(runId: string, controller: AbortController): () => void {
    this.runs.set(runId, controller);
    const onStop = () => controller.abort(new Error('Server stopping'));
    if (this.stopping.signal.aborted) onStop();
    else this.stopping.signal.addEventListener('abort', onStop, { once: true });
    return () => {
      if (this.runs.get(runId) === controller) this.runs.delete(runId);
      this.stopping.signal.removeEventListener('abort', onStop);
    };
  }

  startRun(runId: string, options: { resume?: boolean } = {}): void {
    const resume = options.resume === true;
    if (this.stopping.signal.aborted) return;
    if (!this.admitted()) {
      this.deferredRuns.set(runId, resume);
      return;
    }
    if (this.runs.has(runId)) return;
    const controller = new AbortController();
    const detach = this.attachRunController(runId, controller);
    this.track(
      (async () => {
        let refusalRetryId: string | undefined;
        try {
          const outcome = await this.options.runMain(runId, {
            resume,
            signal: controller.signal,
            stoppingSignal: this.stopping.signal,
          });
          refusalRetryId = outcome?.refusalRetryId;
        } finally {
          detach();
          if (refusalRetryId && !this.stopping.signal.aborted) this.startRun(refusalRetryId);
        }
      })()
    );
  }

  abortRun(runId: string, reason = 'Run cancelled'): void {
    this.deferredRuns.delete(runId);
    const index = this.recoveredRuns.indexOf(runId);
    if (index >= 0) this.recoveredRuns.splice(index, 1);
    this.runs.get(runId)?.abort(new Error(reason));
  }

  pumpJobs(): void {
    if (this.stopping.signal.aborted || !this.admitted()) return;
    for (const id of this.store.queuedJobs()) {
      if (this.jobControllers.has(id)) continue;
      const controller = new AbortController();
      this.jobControllers.set(id, controller);
      const signal = AbortSignal.any([controller.signal, this.stopping.signal]);
      this.track(
        (async () => {
          let chatId = '';
          try {
            const queued = this.store.job(id);
            chatId = queued.chatId;
            const outcome = await this.options.runAuxiliary(id, {
              owner: this.options.instanceId,
              signal,
              controllerSignal: controller.signal,
              stoppingSignal: this.stopping.signal,
            });
            if (queued.kind === 'translation' && outcome?.status === 'completed')
              this.options.onPrecomputePresentation?.(queued.sourceRevision);
          } catch (error) {
            if (!this.stopping.signal.aborted) {
              const current = this.store.job(id);
              const expected =
                storedModelRequired(error) ??
                (error instanceof Error && error.message.startsWith('Injected failure:')
                  ? error.message
                  : undefined);
              const message = expected ?? 'Auxiliary job failed';
              const label = expected ? undefined : reportUnexpectedFailure('auxiliary.job', error);
              if (current.status === 'queued')
                this.store.failQueuedJob(id, current.generation, message, label);
              else if (current.status === 'running')
                this.store.failJob(id, current.generation, this.options.instanceId, message, label);
            }
          } finally {
            this.jobControllers.delete(id);
            if (chatId && !this.stopping.signal.aborted) {
              this.options.publish?.(chatId);
              if (this.store.queuedJobs().length) queueMicrotask(() => this.pumpJobs());
              queueMicrotask(() => this.pumpIllustrations());
            }
          }
        })()
      );
    }
  }

  abortJob(jobId: string, reason = 'Job cancelled'): void {
    this.jobControllers.get(jobId)?.abort(new Error(reason));
  }

  private recordBucketCooldown(bucketKey: string, delayMs: number): number {
    const until = Date.now() + delayMs;
    const prev = this.bucketCooldownUntil.get(bucketKey) ?? 0;
    const effective = Math.max(prev, until);
    this.bucketCooldownUntil.set(bucketKey, effective);
    return effective;
  }

  private ensureBucketCooldownTimer(bucketKey: string, until: number): void {
    const existing = this.bucketTimers.get(bucketKey);
    if (existing && existing.until >= until) return;
    if (existing) {
      clearTimeout(existing.timer);
      this.timers.delete(existing.timer);
      this.bucketTimers.delete(bucketKey);
    }
    const remaining = Math.max(0, until - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.bucketTimers.get(bucketKey)?.timer === timer) this.bucketTimers.delete(bucketKey);
      if (this.bucketCooldownUntil.get(bucketKey) === until)
        this.bucketCooldownUntil.delete(bucketKey);
      this.drainGeneratorGate(bucketKey);
      this.pumpIllustrations();
    }, remaining);
    timer.unref();
    this.timers.add(timer);
    this.bucketTimers.set(bucketKey, { timer, until });
  }

  private drainGeneratorGate(bucketKey: string): void {
    const gate = this.generatorGates.get(bucketKey);
    if (!gate) return;
    if (gate.activeCount >= gate.limit) return;
    const cooldownUntil = this.bucketCooldownUntil.get(bucketKey);
    if (cooldownUntil !== undefined) {
      if (Date.now() < cooldownUntil) {
        if (gate.waiters.length) this.ensureBucketCooldownTimer(bucketKey, cooldownUntil);
        return;
      }
      this.bucketCooldownUntil.delete(bucketKey);
    }
    while (gate.activeCount < gate.limit && gate.waiters.length > 0) {
      const next = gate.waiters.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) {
        next.reject(next.signal.reason ?? new Error('Illustration cancelled'));
        continue;
      }
      gate.activeCount++;
      next.resolve();
    }
    if (gate.activeCount === 0 && gate.waiters.length === 0) {
      this.generatorGates.delete(bucketKey);
    }
  }

  private acquireGeneratorSlot(bucket: IllustrationBucket, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Illustration cancelled'));
    let gate = this.generatorGates.get(bucket.key);
    if (!gate) {
      gate = { activeCount: 0, limit: bucket.limit, waiters: [] };
      this.generatorGates.set(bucket.key, gate);
    }
    const cooldownUntil = this.bucketCooldownUntil.get(bucket.key);
    const cooling = cooldownUntil !== undefined && Date.now() < cooldownUntil;
    if (!cooling && gate.activeCount < gate.limit && gate.waiters.length === 0) {
      gate.activeCount++;
      return Promise.resolve();
    }
    if (cooling) this.ensureBucketCooldownTimer(bucket.key, cooldownUntil);
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = gate!.waiters.indexOf(entry);
        if (index >= 0) gate!.waiters.splice(index, 1);
        if (gate!.activeCount === 0 && gate!.waiters.length === 0) {
          this.generatorGates.delete(bucket.key);
        }
        reject(signal.reason ?? new Error('Illustration cancelled'));
      };
      const entry = { resolve, reject, signal, onAbort };
      gate!.waiters.push(entry);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseGeneratorSlot(bucketKey: string, cooldownDelayMs: number): void {
    const gate = this.generatorGates.get(bucketKey);
    if (gate) {
      gate.activeCount = Math.max(0, gate.activeCount - 1);
    }
    if (cooldownDelayMs > 0) {
      this.recordBucketCooldown(bucketKey, cooldownDelayMs);
    }
    this.drainGeneratorGate(bucketKey);
    if (!this.stopping.signal.aborted) {
      queueMicrotask(() => this.pumpIllustrations());
    }
  }

  private async runInGeneratorSlot<T>(
    bucket: IllustrationBucket,
    attempt: number,
    signal: AbortSignal,
    fn: () => Promise<T>
  ): Promise<T> {
    await this.acquireGeneratorSlot(bucket, signal);
    let delayMs = 0;
    try {
      const value = await fn();
      delayMs = this.options.illustrationBucketPacingMs?.(bucket.key) ?? 0;
      return value;
    } catch (error) {
      if (
        error instanceof IllustrationError &&
        (error.code === 'NOVELAI_BUSY' || error.code === 'CODEX_BUSY') &&
        this.options.requeueBackoffMs
      ) {
        delayMs = this.options.requeueBackoffMs(attempt, {
          code: error.code,
          bucketKey: bucket.key,
          retryAfterMs: error.diagnostic.novelai?.retryAfterMs,
        });
      }
      throw error;
    } finally {
      this.releaseGeneratorSlot(bucket.key, delayMs);
    }
  }

  pumpIllustrations(): void {
    if (this.stopping.signal.aborted || !this.admitted()) return;
    for (const id of queuedIllustrationIds(this.store)) {
      if (this.illustrationControllers.has(id)) continue;
      const meta = readIllustrationMeta(this.store, id);
      if (!meta) continue;
      const { lane, bucket, generatorBucket, needsPrompt, sessionKey } = meta;
      const cooldownUntil = this.bucketCooldownUntil.get(bucket.key);
      if (cooldownUntil !== undefined) {
        if (Date.now() < cooldownUntil) {
          this.ensureBucketCooldownTimer(bucket.key, cooldownUntil);
          continue;
        }
        this.bucketCooldownUntil.delete(bucket.key);
      }
      if (
        !needsPrompt &&
        (this.generatorGates.get(generatorBucket.key)?.activeCount ?? 0) >= generatorBucket.limit
      )
        continue;
      const activeInBucket = [...this.illustrationControllers.values()].filter(
        (active) => active.bucketKey === bucket.key
      );
      if (activeInBucket.length >= bucket.limit) continue;
      if (
        !needsPrompt &&
        sessionKey &&
        activeInBucket.some((active) => active.sessionKey === sessionKey)
      )
        continue;
      const controller = new AbortController();
      this.illustrationControllers.set(id, {
        controller,
        lane,
        bucketKey: bucket.key,
        sessionKey,
      });
      const signal = AbortSignal.any([controller.signal, this.stopping.signal]);
      this.track(
        (async () => {
          let { chatId, attempt } = meta;
          let outcome:
            | { status: string; code?: string | null; retryAfterMs?: number }
            | null
            | undefined;
          try {
            const current = readIllustrationMeta(this.store, id);
            if (current) ({ chatId, attempt } = current);
            outcome = await this.options.runIllustration(id, {
              owner: this.options.instanceId,
              signal,
              controllerSignal: controller.signal,
              stoppingSignal: this.stopping.signal,
              sessionKey: current?.sessionKey,
              withGeneratorSlot: (fn) =>
                this.runInGeneratorSlot(generatorBucket, attempt, signal, fn),
            });
          } catch (error) {
            if (!this.stopping.signal.aborted) {
              const label = reportUnexpectedFailure('illustration.job', error);
              this.store.transaction(() => {
                const changed = this.store.db
                  .prepare(
                    "UPDATE illustration_jobs SET status='failed',owner=NULL,error='ILLUSTRATION_FAILED',diagnostic=CASE WHEN json_type(diagnostic)='object' THEN json_set(diagnostic,'$.failureLabel',?1) ELSE diagnostic END,updated_at=?2 WHERE id=?3 AND status='running' AND owner=?4"
                  )
                  .run(label, new Date().toISOString(), id, this.options.instanceId);
                if (changed.changes && chatId) this.store.event(chatId, 'illustration.failed', id);
              });
            }
          } finally {
            this.illustrationControllers.delete(id);
            const sessionKey =
              lane === 'render' ? this.options.currentIllustrationSessionKey?.() : undefined;
            if (
              sessionKey &&
              ![...this.illustrationControllers.values()].some(
                (active) => active.sessionKey === sessionKey
              ) &&
              !queuedIllustrationIds(this.store).some(
                (nextId) => readIllustrationMeta(this.store, nextId)?.sessionKey === sessionKey
              )
            )
              await this.options.closeIllustrationSession?.();
            if (chatId && !this.stopping.signal.aborted) {
              this.options.publish?.(chatId);
              const requeued = outcome?.status === 'requeued';
              const busyFailure = outcome?.status === 'failed' && outcome.code === 'NOVELAI_BUSY';
              const cooldownBucketKey = requeued || busyFailure ? generatorBucket.key : bucket.key;
              let delay = 0;
              if ((requeued || busyFailure) && this.options.requeueBackoffMs) {
                delay = this.options.requeueBackoffMs(attempt, {
                  code: outcome?.code,
                  bucketKey: cooldownBucketKey,
                  retryAfterMs: outcome?.retryAfterMs,
                });
              } else if (
                outcome?.status === 'completed' &&
                this.options.illustrationBucketPacingMs
              ) {
                delay = this.options.illustrationBucketPacingMs(bucket.key);
              }
              const nextUntil =
                delay > 0 ? this.recordBucketCooldown(cooldownBucketKey, delay) : undefined;
              const queued = queuedIllustrationIds(this.store);
              if (queued.length) {
                if (nextUntil !== undefined) {
                  const hasSameBucket = queued.some(
                    (nextId) =>
                      readIllustrationMeta(this.store, nextId)?.bucket.key === cooldownBucketKey
                  );
                  if (hasSameBucket) this.ensureBucketCooldownTimer(cooldownBucketKey, nextUntil);
                  if (!hasSameBucket || queued.length > 1)
                    queueMicrotask(() => this.pumpIllustrations());
                } else {
                  queueMicrotask(() => this.pumpIllustrations());
                }
              }
            }
          }
        })()
      );
    }
  }

  abortIllustration(jobId: string, reason = 'Illustration cancelled'): void {
    this.illustrationControllers.get(jobId)?.controller.abort(new Error(reason));
  }

  startContextJob(jobId: string): void {
    if (this.stopping.signal.aborted) return;
    if (!this.admitted()) {
      this.deferredContextJobs.add(jobId);
      return;
    }
    if (this.contextControllers.has(jobId)) return;
    const controller = new AbortController();
    this.contextControllers.set(jobId, controller);
    this.track(
      (async () => {
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.stopping.signal.aborted || controller.signal.aborted) return;
          if (!this.admitted()) {
            this.deferredContextJobs.add(jobId);
            return;
          }
          if (!this.store.context.start(jobId)) return;
          const job = this.store.context.job(jobId);
          const signal = AbortSignal.any([controller.signal, this.stopping.signal]);
          try {
            const snapshot = await this.options.runContext(job, signal);
            if (this.stopping.signal.aborted) this.store.context.interrupt(jobId);
            else if (!controller.signal.aborted) this.store.context.finish(jobId, snapshot);
          } catch (error) {
            if (this.stopping.signal.aborted) this.store.context.interrupt(jobId);
            else if (!controller.signal.aborted)
              this.store.context.fail(jobId, contextFailureCode(error));
          }
        } finally {
          if (this.contextControllers.get(jobId) === controller)
            this.contextControllers.delete(jobId);
        }
      })()
    );
  }

  abortContextJob(jobId: string, reason = 'Context job cancelled'): void {
    this.deferredContextJobs.delete(jobId);
    this.contextControllers.get(jobId)?.abort(new Error(reason));
  }

  abortStaleSceneJobs(sourceId: string): void {
    const source = this.store.source(sourceId);
    const exists = this.store.db.prepare('SELECT 1 FROM jobs WHERE id=?');
    for (const [jobId, controller] of this.jobControllers) {
      if (!exists.get(jobId)) continue;
      try {
        const job = this.store.job(jobId);
        if (
          job.sourceRevision === sourceId &&
          (job.sourceHash !== source.hash || ['stale', 'cancelled'].includes(job.status))
        )
          controller.abort(
            new Error(job.status === 'cancelled' ? 'Job cancelled' : 'Scene edited')
          );
      } catch (error) {
        reportUnexpectedFailure('task-runtime.abort-stale-job', error);
      }
    }
    for (const [illustrationId, active] of this.illustrationControllers) {
      const meta = readIllustrationMeta(this.store, illustrationId);
      if (meta && meta.sourceRevision === sourceId && meta.status === 'cancelled')
        active.controller.abort(new Error('Illustration cancelled'));
    }
    this.options.publish?.(source.chatId);
  }

  onSceneUpdated(sourceId: string): void {
    this.abortStaleSceneJobs(sourceId);
    this.pumpIllustrations();
  }

  recoverOnStartup(): void {
    if (this.forcedClosed) return;
    this.options.onBeforeRecover?.();
    this.recoveredRuns = this.store.recover();
    this.options.connectionTests?.recover();
    this.options.onAfterRecover?.();
  }

  resume(): void {
    if (this.stopping.signal.aborted || !this.admitted()) return;
    for (const runId of this.recoveredRuns.splice(0)) this.startRun(runId, { resume: true });
    for (const [runId, resume] of [...this.deferredRuns]) {
      this.deferredRuns.delete(runId);
      this.startRun(runId, { resume });
    }
    for (const jobId of [...this.deferredContextJobs]) {
      this.deferredContextJobs.delete(jobId);
      this.startContextJob(jobId);
    }
    for (const row of this.store.db
      .prepare("SELECT id FROM context_jobs WHERE status='queued' ORDER BY rowid")
      .all() as { id: string }[]) {
      this.startContextJob(row.id);
    }
    this.pumpJobs();
    this.pumpIllustrations();
    this.options.titles?.resumeDeferred();
  }

  async close(): Promise<void> {
    this.stopping.abort(new Error('Server stopping'));
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.bucketTimers.clear();
    this.bucketCooldownUntil.clear();
    this.generatorGates.clear();
    await this.options.beforeExternalClose?.();
    await this.options.closeIllustrationSession?.();
    await this.options.closeExternal?.();
    await Promise.allSettled([...this.work]);
    await this.options.imageCleanup?.close();
  }
}
