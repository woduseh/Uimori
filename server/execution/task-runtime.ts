import type { RunSnapshot } from '../../core/types.js';
import { storedModelRequired } from '../app-errors.js';
import { contextFailureCode } from '../story/context-failure.js';
import type { ContextJob } from '../story/context-store.js';
import { admissionOpen } from '../db/maintenance.js';
import type { Store } from '../store.js';

export type TaskQueuePort = {
  startRun(runId: string, options?: { resume?: boolean }): void;
  pumpJobs(): void;
  pumpIllustrations(): void;
  pumpHelper(): void;
  startContextJob(jobId: string): void;
  abortRun(runId: string, reason?: string): void;
  abortJob(jobId: string, reason?: string): void;
  abortIllustration(jobId: string, reason?: string): void;
  abortContextJob(jobId: string, reason?: string): void;
  abortStaleSceneJobs(sourceId: string): void;
  onSceneUpdated(sourceId: string): void;
};

export type TaskRuntimeOptions = {
  instanceId: string;
  forcedClosed?: boolean;
  requeueBackoffMs?: (attempt: number) => number;
  publish?: (chatId: string) => void;
  runMain: (
    runId: string,
    execution: { resume: boolean; signal: AbortSignal; stoppingSignal: AbortSignal }
  ) => Promise<{ refusalRetryId?: string } | undefined>;
  runAuxiliary: (
    jobId: string,
    execution: { owner: string; signal: AbortSignal; stoppingSignal: AbortSignal }
  ) => Promise<{ status: string } | null | undefined>;
  runIllustration: (
    jobId: string,
    execution: {
      owner: string;
      signal: AbortSignal;
      controllerSignal: AbortSignal;
      stoppingSignal: AbortSignal;
      sessionKey?: string;
    }
  ) => Promise<{ status: string } | null | undefined>;
  runContext: (job: ContextJob, signal: AbortSignal) => Promise<RunSnapshot>;
  helper?: { pump: () => void; interrupt: () => void };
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
  if (input.generator === 'novelai') return { key: 'render:novelai', limit: 2 };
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

function readIllustrationMeta(store: Store, id: string) {
  const row = store.db
    .prepare(
      'SELECT id, chat_id AS chatId, source_revision AS sourceRevision, source_hash AS sourceHash, status, attempt, input FROM illustration_jobs WHERE id=?'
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
      }
    | undefined;
  if (!row) return undefined;
  const input = JSON.parse(row.input) as {
    task?: string;
    generator?: string;
    redraw?: unknown;
    target?: { planId?: string };
    codex?: { model?: { connection?: { id?: string } } };
    comfyui?: { baseUrl?: string };
  };
  const connectionId = input.codex?.model?.connection?.id;
  const bucket = illustrationBucketFor(input);
  return {
    id: row.id,
    chatId: row.chatId,
    sourceRevision: row.sourceRevision,
    status: row.status,
    attempt: Number(row.attempt),
    lane: (input.task === 'render' ? 'render' : 'text') as 'render' | 'text',
    bucket,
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
    void promise.then(settled, () => {
      settled();
      process.stderr.write('BACKGROUND_TASK_FAILED\n');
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
              stoppingSignal: this.stopping.signal,
            });
            if (queued.kind === 'translation' && outcome?.status === 'completed')
              this.options.onPrecomputePresentation?.(queued.sourceRevision);
          } catch (error) {
            if (!this.stopping.signal.aborted) {
              const current = this.store.job(id);
              const message =
                storedModelRequired(error) ??
                (error instanceof Error && error.message.startsWith('Injected failure:')
                  ? error.message
                  : 'Auxiliary job failed');
              if (current.status === 'queued')
                this.store.failQueuedJob(id, current.generation, message);
              else if (current.status === 'running')
                this.store.failJob(id, current.generation, this.options.instanceId, message);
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

  pumpIllustrations(): void {
    if (this.stopping.signal.aborted || !this.admitted()) return;
    for (const id of queuedIllustrationIds(this.store)) {
      if (this.illustrationControllers.has(id)) continue;
      const meta = readIllustrationMeta(this.store, id);
      if (!meta) continue;
      const { lane, bucket, sessionKey } = meta;
      const activeInBucket = [...this.illustrationControllers.values()].filter(
        (active) => active.bucketKey === bucket.key
      );
      if (activeInBucket.length >= bucket.limit) continue;
      if (sessionKey && activeInBucket.some((active) => active.sessionKey === sessionKey)) continue;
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
          let requeued = false;
          try {
            const current = readIllustrationMeta(this.store, id);
            if (current) ({ chatId, attempt } = current);
            const outcome = await this.options.runIllustration(id, {
              owner: this.options.instanceId,
              signal,
              controllerSignal: controller.signal,
              stoppingSignal: this.stopping.signal,
              sessionKey: current?.sessionKey,
            });
            requeued = outcome?.status === 'requeued';
          } catch {
            if (!this.stopping.signal.aborted)
              this.store.transaction(() => {
                const changed = this.store.db
                  .prepare(
                    "UPDATE illustration_jobs SET status='failed',owner=NULL,error='ILLUSTRATION_FAILED',updated_at=? WHERE id=? AND status='running' AND owner=?"
                  )
                  .run(new Date().toISOString(), id, this.options.instanceId);
                if (changed.changes && chatId) this.store.event(chatId, 'illustration.failed', id);
              });
          } finally {
            this.illustrationControllers.delete(id);
            const sessionKey =
              lane === 'render' ? this.options.currentIllustrationSessionKey?.() : undefined;
            if (
              sessionKey &&
              !queuedIllustrationIds(this.store).some(
                (nextId) => readIllustrationMeta(this.store, nextId)?.sessionKey === sessionKey
              )
            )
              await this.options.closeIllustrationSession?.();
            if (chatId && !this.stopping.signal.aborted) {
              this.options.publish?.(chatId);
              if (queuedIllustrationIds(this.store).length) {
                const delay =
                  requeued && this.options.requeueBackoffMs
                    ? this.options.requeueBackoffMs(attempt)
                    : 0;
                if (delay > 0) {
                  const timer = setTimeout(() => {
                    this.timers.delete(timer);
                    this.pumpIllustrations();
                  }, delay);
                  timer.unref();
                  this.timers.add(timer);
                } else queueMicrotask(() => this.pumpIllustrations());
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

  pumpHelper(): void {
    if (!this.stopping.signal.aborted && this.admitted()) this.options.helper?.pump();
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
    for (const [jobId, controller] of this.jobControllers) {
      try {
        const job = this.store.job(jobId);
        if (
          job.sourceRevision === sourceId &&
          (job.sourceHash !== source.hash || ['stale', 'cancelled'].includes(job.status))
        )
          controller.abort(
            new Error(job.status === 'cancelled' ? 'Job cancelled' : 'Scene edited')
          );
      } catch {}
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
    this.store.context.recover();
    this.recoveredRuns = this.store.recover();
    this.options.helper?.interrupt();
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
    this.options.helper?.pump();
    this.pumpJobs();
    this.pumpIllustrations();
    this.options.titles?.resumeDeferred();
  }

  async close(): Promise<void> {
    this.stopping.abort(new Error('Server stopping'));
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.options.beforeExternalClose?.();
    await this.options.closeIllustrationSession?.();
    await this.options.closeExternal?.();
    await Promise.allSettled([...this.work]);
    await this.options.imageCleanup?.close();
  }
}
