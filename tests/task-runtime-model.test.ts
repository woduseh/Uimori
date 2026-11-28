import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import { CONTEXT_JOB_INTERRUPTED } from '../core/context-plan.js';
import type { IllustrationDiagnostic } from '../core/illustration.js';
import type { Connection, Content, ModelPreset } from '../core/product.js';
import type { WireRecord } from '../core/transport.js';
import type { Usage } from '../core/types.js';
import type { ContextJob } from '../server/context-store.js';
import { createApp } from '../server/app.js';
import { asAppError, errorWire } from '../server/app-errors.js';
import { composerRunSnapshot } from '../server/composer-run.js';
import {
  contextSourceRefs,
  measureMainContext,
  withContextProjection,
} from '../server/context-planning.js';
import { contextRoutes } from '../server/context-routes.js';
import { executionRoutes } from '../server/execution-routes.js';
import { helperWritingSnapshot } from '../server/helper-runtime.js';
import {
  claimIllustration,
  completeIllustration,
  completeIllustrationPlacement,
  completeIllustrationStoryboard,
  failIllustration,
  illustrationJob,
  illustrationRoutes,
  illustrationSettings,
  requeueIllustration,
  reserveSelectedIllustrations,
  updateIllustrationSettings,
} from '../server/illustrations.js';
import { maintenanceRoutes, maintenanceState, setMaintenance } from '../server/maintenance.js';
import {
  clearPackagePresentationCaches,
  createPackagePresentationRuntime,
} from '../server/package-presentation-routes.js';
import { createPackageStart } from '../server/package-start.js';
import { modelWorkspace, updateModelWorkspace } from '../server/prompt-workspace.js';
import {
  createConnectionTestRunner,
  ProviderConnectionTestStore,
} from '../server/provider-connection-test.js';
import { createProviderRuntime } from '../server/provider-runtime.js';
import { HttpError } from '../server/request-validation.js';
import { prepareNativeRisuReadOnly } from '../server/risu-native-readonly.js';
import { finishRefusalWithAutomaticRetry } from '../server/run-retry.js';
import { latestTranslation } from '../server/source-editing.js';
import { Store } from '../server/store.js';
import { TaskRuntime } from '../server/task-runtime.js';
import { createFixtureChat } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';

function readyContextSnapshot(job: ContextJob) {
  const input = job.snapshot!;
  const refs = contextSourceRefs(input);
  const compacted = refs.slice(0, Math.max(0, refs.length - 1));
  const projected = withContextProjection(input, compacted, `Summary for ${job.id.slice(0, 8)}`);
  const measured = measureMainContext(projected);
  return {
    ...measured.snapshot,
    contextPlan: {
      ...projected.contextPlan!,
      estimatedInputTokens: measured.estimatedInputTokens,
    },
  };
}

function configureFixtureIllustrations(
  store: Store,
  overrides: Record<string, unknown> = {}
): void {
  const { revision, ...rest } = illustrationSettings(store);
  updateIllustrationSettings(
    store,
    {
      ...rest,
      expectedRevision: revision,
      generator: 'fixture',
      ...overrides,
    },
    true
  );
}

const FIXTURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

const ZERO_USAGE: Usage = {
  modelCalls: 1,
  inputTokens: 10,
  outputTokens: 12,
  costUsd: 0.001,
};

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'uimori-task-runtime-model-'));
}

function removeTempDir(path: string): void {
  const target = resolve(path);
  const within = relative(resolve(tmpdir()), target);
  if (
    isAbsolute(within) ||
    within.startsWith('..') ||
    !basename(target).startsWith('uimori-task-runtime-model-')
  )
    throw new Error('Unsafe cleanup path');
  rmSync(target, { recursive: true, force: true });
}

async function flushAsync(turns = 5): Promise<void> {
  for (let index = 0; index < turns; index++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function wireFor(role: WireRecord['role'], connectionId: string, modelId: string): WireRecord {
  return {
    connectionId,
    protocol: 'openai-responses-v1',
    role,
    modelId,
    method: 'POST',
    url: 'https://api.example.test/v1/responses',
    headers: {},
    body: {},
    bodySha256: randomUUID(),
    stablePrefixSha256: 'stable',
  };
}

type HandleKind = 'run' | 'job' | 'illustration' | 'context';
type HandleDecision = 'complete' | 'fail' | 'late-complete' | 'aborted';

type InFlightHandle = {
  uid: string;
  kind: HandleKind;
  id: string;
  chatId: string;
  lane?: 'render' | 'text';
  illustrationTask?: 'plan' | 'render' | 'placement';
  owner: string;
  generation: number;
  signal: AbortSignal;
  stoppingSignal: AbortSignal;
  reachedProvider: boolean;
  holdOnAbort: boolean;
  resolve: (decision: HandleDecision) => void;
};

type IdempotentRecord = {
  kind: 'run' | 'context' | 'illustration-plan';
  scopeKey: string;
  idempotencyKey: string;
  taskId: string;
  payloadSignature: string;
  validReplayPayload: Record<string, unknown>;
  conflictingPayload: Record<string, unknown>;
  url: string;
};

type ModelState = {
  maintenanceOpen: boolean;
  forcedClosed: boolean;
  seq: number;
};

type OracleCoverage = {
  jobDispatches: number;
  illustrationTextDispatches: number;
  illustrationRenderDispatches: number;
  sameLaneQueuedWhileActive: number;
};

class RuntimeOracleHarness {
  readonly dir: string;
  store: Store;
  readonly chatIds: string[] = [];
  readonly connectionId: string;
  readonly mainModelId: string;
  readonly botId: string;
  readonly botRevision: number;
  readonly coverage: OracleCoverage;

  app!: FastifyInstance;
  runtime!: TaskRuntime;
  forcedClosed = false;
  private instanceSeq = 0;
  readonly inFlight = new Map<string, InFlightHandle>();
  readonly paidCallsByTask = new Map<string, number>();
  readonly paidCallsByRequestKey = new Map<string, number>();
  readonly taskToRequestKey = new Map<string, string>();
  readonly rejectedKeys = new Set<string>();
  readonly idempotentAdmissions = new Map<string, IdempotentRecord>();
  readonly cancelledRunIds = new Set<string>();
  readonly interruptedAfterRestart = new Map<string, { table: HandleKind; paidCalls: number }>();
  readonly expectedSourceText = new Map<string, string>();
  readonly expectedManualTranslation = new Map<string, { jobId: string; text: string }>();
  readonly runnerStartedWhileClosed: string[] = [];
  readonly unhandledRejections: string[] = [];
  private readonly onUnhandled = (error: unknown) => {
    this.unhandledRejections.push(String(error));
  };

  constructor(coverage?: OracleCoverage) {
    this.coverage = coverage ?? {
      jobDispatches: 0,
      illustrationTextDispatches: 0,
      illustrationRenderDispatches: 0,
      sameLaneQueuedWhileActive: 0,
    };
    this.dir = makeTempDir();
    process.on('unhandledRejection', this.onUnhandled);
    this.store = new Store(join(this.dir, 'story.sqlite'));
    const connection = this.store.product.connection({
      title: 'Synthetic OpenAI',
      protocol: 'openai-responses-v1',
      endpoint: 'https://api.example.test/v1',
      enabled: true,
      apiKey: 'synthetic-openai-key',
    }) as Connection;
    this.connectionId = connection.id;
    const mainModel = this.store.product.model({
      title: 'Main model',
      connectionId: connection.id,
      modelId: 'gpt-5.4',
      maxOutputTokens: 2048,
      temperature: null,
    }) as ModelPreset;
    const translationModel = this.store.product.model({
      title: 'Translation model',
      connectionId: connection.id,
      modelId: 'gpt-5.4',
      maxOutputTokens: 2048,
      temperature: null,
    }) as ModelPreset;
    this.mainModelId = mainModel.id;
    const ws = modelWorkspace(this.store);
    updateModelWorkspace(this.store, {
      expectedRevision: ws.revision,
      routes: { main: { id: mainModel.id }, translation: { id: translationModel.id } },
      contextModel: { id: mainModel.id },
      translationPolicy: ws.translationPolicy,
    });
    configureFixtureIllustrations(this.store, {
      automatic: false,
      maxPerSource: 4,
      automaticMaxTargets: 2,
      automaticCountMode: 'fixed',
      automaticMinTargets: 1,
      maxAutoRetries: 0,
    });
    const pkg = nativeContent({
      name: 'Oracle Bot',
      first_mes: 'Opening paragraph zero.',
      alternate_greetings: ['Opening paragraph one.'],
    });
    const bot = this.store.product.content({
      kind: 'bot',
      title: pkg.title,
      description: '',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    }) as Content;
    this.botId = bot.id;
    this.botRevision = bot.revision;
    for (const label of ['Chat A', 'Chat B']) {
      const chat = createFixtureChat(this.store, label, { botId: bot.id });
      const updated = this.store.settings(chat.id, chat.settingsRevision, {
        ...chat.settings,
        autoTranslate: false,
        autoRefusalRetryEnabled: false,
        autoRefusalMaxRetries: 0,
      });
      const seedRun = this.store.createRun(
        chat.id,
        {
          request: `Seed scene for ${label}`,
          expectedRevision: null,
          expectedSettingsRevision: updated.settingsRevision,
          idempotencyKey: `seed-${chat.id}`,
        },
        (current) => composerRunSnapshot(this.store, current, `Seed scene for ${label}`, [])
      ).run;
      this.store.startRun(seedRun.id);
      const seedSource = this.store.completeRun(
        seedRun.id,
        `Opening paragraph one for ${label}.\n\nOpening paragraph two for ${label}.`,
        ZERO_USAGE
      );
      this.expectedSourceText.set(seedSource.id, seedSource.text);
      this.chatIds.push(chat.id);
    }
  }

  async boot(forcedClosed = false): Promise<void> {
    this.forcedClosed = forcedClosed;
    const instanceId = `oracle-instance-${++this.instanceSeq}`;
    const providers = createProviderRuntime(this.store, {
      dbPath: this.store.path,
      testMode: true,
    });
    const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
    app.setErrorHandler((error, _request, reply) => {
      const appError = asAppError(error);
      const statusCode =
        appError && typeof appError === 'object' && 'statusCode' in appError
          ? appError.statusCode
          : undefined;
      const code =
        appError instanceof HttpError
          ? appError.statusCode
          : typeof statusCode === 'number' && statusCode < 500
            ? statusCode
            : 500;
      void reply
        .code(code)
        .send(
          errorWire(
            appError,
            error instanceof HttpError
              ? error.message
              : code === 400
                ? 'Invalid request'
                : 'Request failed'
          )
        );
    });

    const waitHandle = (
      meta: Omit<InFlightHandle, 'uid' | 'reachedProvider' | 'holdOnAbort' | 'resolve'>
    ): Promise<HandleDecision> =>
      new Promise<HandleDecision>((resolveDecision) => {
        const uid = `${meta.kind}:${meta.id}:${randomUUID()}`;
        let settled = false;
        const finish = (decision: HandleDecision) => {
          if (settled) return;
          settled = true;
          meta.signal.removeEventListener('abort', onAbort);
          this.inFlight.delete(uid);
          resolveDecision(decision);
        };
        const handle: InFlightHandle = {
          ...meta,
          uid,
          reachedProvider: false,
          holdOnAbort: false,
          resolve: finish,
        };
        const onAbort = () => {
          if (handle.holdOnAbort && !meta.stoppingSignal.aborted) return;
          finish('aborted');
        };
        this.inFlight.set(uid, handle);
        if (meta.signal.aborted) onAbort();
        else meta.signal.addEventListener('abort', onAbort, { once: true });
      });

    const runtime = new TaskRuntime(this.store, {
      instanceId,
      forcedClosed,
      publish: () => {},
      runMain: async (runId, { signal, stoppingSignal }) => {
        if (!runtime.admitted()) this.runnerStartedWhileClosed.push(`run:${runId}`);
        if (!this.store.startRun(runId)) return {};
        const run = this.store.run(runId);
        const decision = await waitHandle({
          kind: 'run',
          id: runId,
          chatId: run.chatId,
          owner: instanceId,
          generation: 0,
          signal,
          stoppingSignal,
        });
        if (stoppingSignal.aborted) return {};
        if (decision === 'aborted') return {};
        if (decision === 'fail') {
          if (!signal.aborted)
            this.store.finishRun(runId, 'failed', 'SYNTHETIC_MAIN_FAILED', '', ZERO_USAGE);
          return {};
        }
        if (decision === 'complete') {
          if (signal.aborted) return {};
          const text = `Scene from ${runId.slice(0, 8)} paragraph one.\n\nParagraph two for ${runId.slice(0, 8)}.`;
          const source = this.store.completeRun(runId, text, ZERO_USAGE);
          this.expectedSourceText.set(source.id, source.text);
          runtime.pumpJobs();
          runtime.pumpIllustrations();
          return {};
        }
        if (decision === 'late-complete') {
          try {
            const text = `FORBIDDEN_LATE_SCENE_${runId}`;
            this.store.completeRun(runId, text, ZERO_USAGE);
          } catch {}
          return {};
        }
        return {};
      },
      runAuxiliary: async (jobId, { owner, signal, stoppingSignal }) => {
        if (!runtime.admitted()) this.runnerStartedWhileClosed.push(`job:${jobId}`);
        this.coverage.jobDispatches += 1;
        const claimed = this.store.claimJob(jobId, owner, this.store.job(jobId).input ?? {});
        if (!claimed) return null;
        const decision = await waitHandle({
          kind: 'job',
          id: jobId,
          chatId: claimed.chatId,
          owner,
          generation: claimed.generation,
          signal,
          stoppingSignal,
        });
        if (stoppingSignal.aborted || decision === 'aborted') return { status: 'cancelled' };
        if (decision === 'fail') {
          this.store.finishAuxiliary(jobId, claimed.generation, owner, {
            status: 'failed',
            result: null,
            error: 'AUXILIARY_EXECUTION_FAILED',
          });
          return { status: 'failed' };
        }
        const translatedText = `번역본 ${jobId.slice(0, 8)} 첫 문단.\n\n둘째 문단.`;
        try {
          const ok = this.store.finishAuxiliary(jobId, claimed.generation, owner, {
            status: 'completed',
            result:
              claimed.kind === 'translation'
                ? {
                    mock: false,
                    sourceRevision: claimed.sourceRevision,
                    sourceHash: claimed.sourceHash,
                    text: translatedText,
                  }
                : {
                    mock: false,
                    sourceRevision: claimed.sourceRevision,
                    sourceHash: claimed.sourceHash,
                    imageTarget: claimed.imageTarget,
                    annotations: [],
                  },
            error: null,
          });
          return { status: ok ? 'completed' : 'cancelled' };
        } catch {
          return { status: 'cancelled' };
        }
      },
      runIllustration: async (jobId, { owner, signal, stoppingSignal }) => {
        if (!runtime.admitted()) this.runnerStartedWhileClosed.push(`illustration:${jobId}`);
        let claimed: ReturnType<typeof claimIllustration>;
        try {
          claimed = claimIllustration(this.store, jobId, owner);
        } catch {
          return null;
        }
        if (!claimed) return null;
        const { job, source } = claimed;
        const taskKind = job.input.task;
        const lane = taskKind === 'render' ? 'render' : 'text';
        if (lane === 'render') this.coverage.illustrationRenderDispatches += 1;
        else this.coverage.illustrationTextDispatches += 1;
        const diagnostic: IllustrationDiagnostic = {
          stage: 'generate',
          attempts: [...(job.diagnostic?.attempts ?? [])],
          retries: [...(job.diagnostic?.retries ?? [])],
        };
        const decision = await waitHandle({
          kind: 'illustration',
          id: jobId,
          chatId: job.chatId,
          lane,
          illustrationTask: taskKind,
          owner,
          generation: job.generation,
          signal,
          stoppingSignal,
        });
        if (stoppingSignal.aborted) {
          failIllustration(
            this.store,
            jobId,
            job.generation,
            owner,
            'interrupted',
            'ILLUSTRATION_CANCELLED',
            diagnostic
          );
          return { status: 'interrupted' };
        }
        if (decision === 'aborted') {
          failIllustration(
            this.store,
            jobId,
            job.generation,
            owner,
            'interrupted',
            'ILLUSTRATION_CANCELLED',
            diagnostic
          );
          return { status: 'cancelled' };
        }
        if (decision === 'fail') {
          failIllustration(
            this.store,
            jobId,
            job.generation,
            owner,
            'failed',
            'ILLUSTRATION_FAILED',
            diagnostic
          );
          return { status: 'failed' };
        }
        if (decision === 'complete' && signal.aborted) return { status: 'cancelled' };
        try {
          if (taskKind === 'plan') {
            const blocks = splitSource(source);
            const targetBlock = blocks[0];
            const ok = completeIllustrationStoryboard(
              this.store,
              job,
              owner,
              {
                heroIndex: targetBlock ? 0 : null,
                targets: targetBlock
                  ? [
                      {
                        startAnchor: targetBlock.anchor,
                        endAnchor: targetBlock.anchor,
                        focus: 'Key moment',
                        visualBrief: 'Visual moment',
                      },
                    ]
                  : [],
                ...(!targetBlock ? { skipReason: 'Empty' } : {}),
              },
              diagnostic
            );
            return { status: ok ? 'completed' : 'cancelled' };
          }
          if (taskKind === 'placement') {
            const targets = job.input.placement?.targets ?? [];
            const afterByTarget = Object.fromEntries(targets.map((item) => [item.id, null]));
            const ok = completeIllustrationPlacement(
              this.store,
              job,
              owner,
              afterByTarget,
              diagnostic
            );
            return { status: ok ? 'completed' : 'cancelled' };
          }
          const ok = completeIllustration(
            this.store,
            jobId,
            job.generation,
            owner,
            [
              {
                mime: 'image/png',
                bytes: FIXTURE_PNG,
                width: 1,
                height: 1,
                caption: 'Oracle render',
                prompt: 'oracle prompt',
              },
            ],
            diagnostic
          );
          return { status: ok ? 'completed' : 'cancelled' };
        } catch {
          return { status: 'cancelled' };
        }
      },
      runContext: async (job, signal) => {
        if (!runtime.admitted()) this.runnerStartedWhileClosed.push(`context:${job.id}`);
        const decision = await waitHandle({
          kind: 'context',
          id: job.id,
          chatId: job.chatId,
          owner: instanceId,
          generation: 0,
          signal,
          stoppingSignal: runtime.signal,
        });
        if (decision === 'aborted' || decision === 'fail') {
          throw new Error(decision === 'fail' ? 'CONTEXT_SUMMARY_FAILED' : 'CONTEXT_CANCELLED');
        }
        return readyContextSnapshot(job);
      },
    });

    this.runtime = runtime;
    this.app = app;
    app.addHook('preClose', async () => {
      await runtime.close();
    });

    contextRoutes(app, this.store, {
      queue: runtime,
      snapshot: (chatId) =>
        prepareNativeRisuReadOnly(helperWritingSnapshot(this.store, chatId), 'context'),
    });
    illustrationRoutes(app, this.store, {
      publish: () => {},
      pump: () => runtime.pumpIllustrations(),
      abort: (id) => runtime.abortIllustration(id, 'Illustration cancelled'),
      testMode: true,
      reconcile: async (id) => {
        throw new Error(`Unexpected reconcile ${id}`);
      },
    });
    executionRoutes(app, this.store, {
      queue: runtime,
      titles: { enroll: () => {}, cancel: () => {} },
      publish: () => {},
      requireRequestModel: providers.requireRequestModel,
      requireJobModel: providers.requireJobModel,
      resolveCredential: providers.resolveCredential,
      executeCodex: providers.executeCodex,
    });
    maintenanceRoutes(app, this.store, {
      forcedClosed,
      activeWork: () => runtime.activeWorkCount(),
      onOpen: () =>
        queueMicrotask(() => {
          runtime.resume();
        }),
    });

    if (!forcedClosed) runtime.recoverOnStartup();
    await app.ready();
    runtime.resume();
    await flushAsync();
  }

  recordProviderReach(handle: InFlightHandle): void {
    if (handle.reachedProvider || handle.signal.aborted || handle.stoppingSignal.aborted) return;
    const isActiveInDb = (() => {
      if (handle.kind === 'run') return this.store.run(handle.id).status === 'running';
      if (handle.kind === 'job') {
        const row = this.store.db
          .prepare('SELECT status, generation, owner FROM jobs WHERE id=?')
          .get(handle.id) as
          | { status: string; generation: number; owner: string | null }
          | undefined;
        return (
          row?.status === 'running' &&
          Number(row.generation) === handle.generation &&
          row.owner === handle.owner
        );
      }
      if (handle.kind === 'illustration') {
        const job = illustrationJob(this.store, handle.id);
        return (
          job.status === 'running' &&
          job.generation === handle.generation &&
          job.owner === handle.owner
        );
      }
      return this.store.context.job(handle.id).status === 'running';
    })();
    if (!isActiveInDb) return;
    handle.reachedProvider = true;
    const attemptId = this.store.product.startAttempt(
      handle.chatId,
      handle.kind === 'run' ? handle.id : null,
      handle.kind === 'job' ? handle.id : null,
      wireFor(
        handle.kind === 'run'
          ? 'main'
          : handle.kind === 'job'
            ? 'translation'
            : handle.kind === 'illustration'
              ? 'illustration'
              : 'context',
        this.connectionId,
        'gpt-5.4'
      )
    );
    if (handle.kind === 'context') {
      this.store.db
        .prepare('INSERT INTO context_job_attempts VALUES(?,?)')
        .run(handle.id, attemptId);
    }
    this.store.product.finishAttempt(attemptId, {
      status: 'completed',
      text: 'ok',
      toolCalls: [],
      refusal: null,
      error: null,
      usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.001, raw: null, priceRevision: null },
      opaqueState: null,
    });
    const taskKey = `${handle.kind}:${handle.id}`;
    this.paidCallsByTask.set(taskKey, (this.paidCallsByTask.get(taskKey) ?? 0) + 1);
    const reqKey = this.taskToRequestKey.get(taskKey);
    if (reqKey) {
      this.paidCallsByRequestKey.set(reqKey, (this.paidCallsByRequestKey.get(reqKey) ?? 0) + 1);
    }
  }

  async shutdownCurrent(): Promise<void> {
    await this.app.close();
    expect(this.runtime.activeWorkCount()).toBe(0);
    expect(this.runtime.pendingTimerCount()).toBe(0);
    expect(this.inFlight.size).toBe(0);
    expect(this.unhandledRejections).toEqual([]);
  }

  async dispose(): Promise<void> {
    try {
      if (this.app) await this.app.close();
    } finally {
      this.store.close();
      process.off('unhandledRejection', this.onUnhandled);
      removeTempDir(this.dir);
    }
  }

  assertInvariants(): void {
    expect(this.unhandledRejections).toEqual([]);
    expect(this.runnerStartedWhileClosed).toEqual([]);

    for (const [, calls] of this.paidCallsByTask) {
      expect(calls).toBeLessThanOrEqual(1);
    }
    for (const [, calls] of this.paidCallsByRequestKey) {
      expect(calls).toBeLessThanOrEqual(1);
    }
    for (const rejected of this.rejectedKeys) {
      expect(this.paidCallsByRequestKey.get(rejected) ?? 0).toBe(0);
      const [kind, chatOrSource, key] = rejected.split('|');
      if (kind === 'run') {
        expect(
          this.store.db
            .prepare('SELECT 1 FROM runs WHERE chat_id=? AND request_key=?')
            .get(chatOrSource, key)
        ).toBeUndefined();
      } else if (kind === 'context') {
        expect(
          this.store.db
            .prepare('SELECT 1 FROM context_jobs WHERE chat_id=? AND request_key=?')
            .get(chatOrSource, key)
        ).toBeUndefined();
      } else if (kind === 'illustration-plan') {
        expect(
          this.store.db
            .prepare(
              "SELECT 1 FROM illustration_jobs WHERE source_revision=? AND json_extract(input,'$.plan.requestKey')=?"
            )
            .get(chatOrSource, key)
        ).toBeUndefined();
      }
    }

    for (const [taskKey, snap] of this.interruptedAfterRestart) {
      expect(this.paidCallsByTask.get(taskKey) ?? 0).toBe(snap.paidCalls);
      const id = taskKey.slice(taskKey.indexOf(':') + 1);
      if (snap.table === 'run') expect(this.store.run(id).status).toBe('interrupted');
      else if (snap.table === 'job') expect(this.store.job(id).status).toBe('interrupted');
      else if (snap.table === 'illustration')
        expect(illustrationJob(this.store, id).status).toBe('interrupted');
      else expect(this.store.context.job(id, false).status).toBe('interrupted');
    }

    for (const runId of this.cancelledRunIds) {
      const run = this.store.run(runId);
      expect(run.status).toBe('cancelled');
      expect(run.sourceRevision).toBeNull();
      expect(
        this.store.db.prepare('SELECT 1 FROM sources WHERE run_id=?').get(runId)
      ).toBeUndefined();
    }

    for (const [sourceId, expectedText] of this.expectedSourceText) {
      expect(this.store.source(sourceId).text).toBe(expectedText);
    }
    for (const [sourceId, expected] of this.expectedManualTranslation) {
      const latest = latestTranslation(this.store, sourceId);
      expect(latest?.id).toBe(expected.jobId);
      expect(latest?.status).toBe('completed');
      expect((latest?.result as { text?: string } | null)?.text).toBe(expected.text);
    }

    for (const chatId of this.chatIds) {
      const activeRuns = Number(
        (
          this.store.db
            .prepare(
              "SELECT COUNT(*) AS n FROM runs WHERE chat_id=? AND status IN ('queued','running')"
            )
            .get(chatId) as { n: number }
        ).n
      );
      expect(activeRuns).toBeLessThanOrEqual(1);
      const inFlightRuns = [...this.inFlight.values()].filter(
        (item) => item.kind === 'run' && item.chatId === chatId
      ).length;
      expect(inFlightRuns).toBeLessThanOrEqual(1);

      const activeContext = Number(
        (
          this.store.db
            .prepare(
              "SELECT COUNT(*) AS n FROM context_jobs WHERE chat_id=? AND status IN ('queued','running')"
            )
            .get(chatId) as { n: number }
        ).n
      );
      expect(activeContext).toBeLessThanOrEqual(1);
      const inFlightContext = [...this.inFlight.values()].filter(
        (item) => item.kind === 'context' && item.chatId === chatId
      ).length;
      expect(inFlightContext).toBeLessThanOrEqual(1);
    }

    const renderInFlight = [...this.inFlight.values()].filter(
      (item) => item.kind === 'illustration' && item.lane === 'render'
    ).length;
    const textInFlight = [...this.inFlight.values()].filter(
      (item) => item.kind === 'illustration' && item.lane === 'text'
    ).length;
    expect(renderInFlight).toBeLessThanOrEqual(1);
    expect(textInFlight).toBeLessThanOrEqual(1);
    const queuedRender = Number(
      (
        this.store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM illustration_jobs WHERE status='queued' AND json_extract(input,'$.task')='render'"
          )
          .get() as { n: number }
      ).n
    );
    const queuedText = Number(
      (
        this.store.db
          .prepare(
            "SELECT COUNT(*) AS n FROM illustration_jobs WHERE status='queued' AND json_extract(input,'$.task')!='render'"
          )
          .get() as { n: number }
      ).n
    );
    if ((renderInFlight > 0 && queuedRender > 0) || (textInFlight > 0 && queuedText > 0)) {
      this.coverage.sameLaneQueuedWhileActive += 1;
    }
  }

  async drainAndAssertLiveness(): Promise<void> {
    if (this.forcedClosed) {
      await this.shutdownCurrent();
      await this.boot(false);
    }
    if (maintenanceState(this.store).status === 'closed') {
      const res = await this.app.inject({
        method: 'POST',
        url: '/api/maintenance',
        payload: { status: 'open' },
      });
      expect(res.statusCode).toBe(200);
      await flushAsync();
    }
    for (let guard = 0; guard < 50; guard++) {
      await flushAsync();
      const handles = [...this.inFlight.values()];
      if (!handles.length) break;
      for (const handle of handles) {
        this.recordProviderReach(handle);
        handle.resolve('complete');
      }
    }
    await flushAsync(8);
    for (const table of ['runs', 'jobs', 'illustration_jobs', 'context_jobs'] as const) {
      const remaining = Number(
        (
          this.store.db
            .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE status IN ('queued','running')`)
            .get() as { n: number }
        ).n
      );
      expect(remaining, `Expected ${table} to drain to terminal states`).toBe(0);
    }
    this.assertInvariants();
  }
}

type OracleCommand = fc.AsyncCommand<ModelState, RuntimeOracleHarness>;

class AdmitRunCommand implements OracleCommand {
  readonly chatIndex: number;
  readonly keySlot: number;
  readonly mode: 'fresh' | 'replay-same' | 'replay-conflict';
  constructor(
    chatIndex: number,
    keySlot: number,
    mode: 'fresh' | 'replay-same' | 'replay-conflict'
  ) {
    this.chatIndex = chatIndex;
    this.keySlot = keySlot;
    this.mode = mode;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const existingKeys = [...r.idempotentAdmissions.values()].filter(
      (item) => item.kind === 'run' && item.scopeKey === chatId
    );
    if (this.mode !== 'fresh' && existingKeys.length > 0 && m.maintenanceOpen && !m.forcedClosed) {
      const target = existingKeys[this.keySlot % existingKeys.length]!;
      if (this.mode === 'replay-same') {
        const res = await r.app.inject({
          method: 'POST',
          url: target.url,
          payload: target.validReplayPayload,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().id).toBe(target.taskId);
      } else {
        const beforeCount = Number(
          (
            r.store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=?').get(chatId) as {
              n: number;
            }
          ).n
        );
        const beforeHead = r.store.chat(chatId).headRevision;
        const res = await r.app.inject({
          method: 'POST',
          url: target.url,
          payload: target.conflictingPayload,
        });
        expect(res.statusCode).toBe(409);
        const afterCount = Number(
          (
            r.store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=?').get(chatId) as {
              n: number;
            }
          ).n
        );
        expect(afterCount).toBe(beforeCount);
        expect(r.store.chat(chatId).headRevision).toBe(beforeHead);
      }
      await flushAsync();
      r.assertInvariants();
      return;
    }

    const chat = r.store.chat(chatId);
    const key = `run-key-${++m.seq}-${this.keySlot}`;
    const reqKeyTag = `run|${chatId}|${key}`;
    const payload = {
      request: `Write scene ${m.seq}`,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: key,
    };
    const url = `/api/chats/${chatId}/runs`;
    const res = await r.app.inject({ method: 'POST', url, payload });
    if (!m.maintenanceOpen || m.forcedClosed) {
      expect(res.statusCode).toBe(503);
      r.rejectedKeys.add(reqKeyTag);
    } else if (res.statusCode === 200) {
      const body = res.json() as { id: string };
      r.taskToRequestKey.set(`run:${body.id}`, reqKeyTag);
      r.idempotentAdmissions.set(reqKeyTag, {
        kind: 'run',
        scopeKey: chatId,
        idempotencyKey: key,
        taskId: body.id,
        payloadSignature: JSON.stringify(payload),
        validReplayPayload: payload,
        conflictingPayload: { ...payload, request: `${payload.request} DIFFERENT` },
        url,
      });
    } else {
      expect(res.statusCode).toBe(409);
      r.rejectedKeys.add(reqKeyTag);
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `AdmitRun(chat=${this.chatIndex}, slot=${this.keySlot}, mode=${this.mode})`;
  }
}

class AdmitDuplicateConcurrentCommand implements OracleCommand {
  readonly chatIndex: number;
  readonly copies: number;
  constructor(chatIndex: number, copies: number) {
    this.chatIndex = chatIndex;
    this.copies = copies;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const chat = r.store.chat(chatId);
    const key = `dup-run-${++m.seq}`;
    const reqKeyTag = `run|${chatId}|${key}`;
    const payload = {
      request: `Concurrent scene ${m.seq}`,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: key,
    };
    const url = `/api/chats/${chatId}/runs`;
    const count = 2 + (this.copies % 3);
    const responses = await Promise.all(
      Array.from({ length: count }, () => r.app.inject({ method: 'POST', url, payload }))
    );
    if (!m.maintenanceOpen || m.forcedClosed) {
      for (const res of responses) expect(res.statusCode).toBe(503);
      r.rejectedKeys.add(reqKeyTag);
    } else {
      const ok = responses.filter((res) => res.statusCode === 200);
      if (ok.length > 0) {
        const ids = new Set(ok.map((res) => (res.json() as { id: string }).id));
        expect(ids.size).toBe(1);
        const taskId = [...ids][0]!;
        r.taskToRequestKey.set(`run:${taskId}`, reqKeyTag);
        r.idempotentAdmissions.set(reqKeyTag, {
          kind: 'run',
          scopeKey: chatId,
          idempotencyKey: key,
          taskId,
          payloadSignature: JSON.stringify(payload),
          validReplayPayload: payload,
          conflictingPayload: { ...payload, request: 'CONFLICTING_REQUEST' },
          url,
        });
        const rows = Number(
          (
            r.store.db
              .prepare('SELECT COUNT(*) AS n FROM runs WHERE chat_id=? AND request_key=?')
              .get(chatId, key) as { n: number }
          ).n
        );
        expect(rows).toBe(1);
      } else {
        for (const res of responses) expect(res.statusCode).toBe(409);
        r.rejectedKeys.add(reqKeyTag);
      }
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `AdmitDuplicateConcurrent(chat=${this.chatIndex}, copies=${this.copies})`;
  }
}

class AdmitTranslationCommand implements OracleCommand {
  readonly chatIndex: number;
  constructor(chatIndex: number) {
    this.chatIndex = chatIndex;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const sourceRow = r.store.db
      .prepare('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at DESC LIMIT 1')
      .get(chatId) as { id: string } | undefined;
    if (!sourceRow) return;
    const res = await r.app.inject({
      method: 'POST',
      url: `/api/sources/${sourceRow.id}/translation`,
      payload: {},
    });
    if (!m.maintenanceOpen || m.forcedClosed) {
      expect(res.statusCode).toBe(503);
    } else if (res.statusCode === 200) {
      const job = res.json() as { id: string; status: string };
      if (job.status === 'queued') {
        r.expectedManualTranslation.delete(sourceRow.id);
        r.taskToRequestKey.set(`job:${job.id}`, `translation|${sourceRow.id}|${job.id}`);
      }
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `AdmitTranslation(chat=${this.chatIndex})`;
  }
}

class AdmitIllustrationCommand implements OracleCommand {
  readonly chatIndex: number;
  readonly taskKind: 'plan' | 'render' | 'placement';
  constructor(chatIndex: number, taskKind: 'plan' | 'render' | 'placement') {
    this.chatIndex = chatIndex;
    this.taskKind = taskKind;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const sourceRow = r.store.db
      .prepare('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at DESC LIMIT 1')
      .get(chatId) as { id: string } | undefined;
    if (!sourceRow) return;
    const source = r.store.source(sourceRow.id);

    if (this.taskKind === 'plan') {
      const key = `ill-plan-${++m.seq}`;
      const reqKeyTag = `illustration-plan|${source.id}|${key}`;
      const url = `/api/sources/${source.id}/illustrations`;
      const payload = {
        expectedSourceHash: source.hash,
        maxTargets: 1,
        idempotencyKey: key,
      };
      const res = await r.app.inject({ method: 'POST', url, payload });
      if (!m.maintenanceOpen || m.forcedClosed) {
        expect(res.statusCode).toBe(503);
        r.rejectedKeys.add(reqKeyTag);
      } else if (res.statusCode === 200) {
        const job = res.json() as { id: string };
        r.taskToRequestKey.set(`illustration:${job.id}`, reqKeyTag);
      } else {
        expect(res.statusCode).toBe(409);
        r.rejectedKeys.add(reqKeyTag);
      }
    } else if (this.taskKind === 'render') {
      if (!m.maintenanceOpen || m.forcedClosed) {
        const res = await r.app.inject({
          method: 'POST',
          url: `/api/sources/${source.id}/illustrations`,
          payload: { expectedSourceHash: source.hash, maxTargets: 1 },
        });
        expect(res.statusCode).toBe(503);
      } else {
        const blocks = splitSource(source);
        const block = blocks.at(-1);
        if (block) {
          try {
            const jobs = reserveSelectedIllustrations(
              r.store,
              source,
              [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: `Moment ${++m.seq}` }],
              { testMode: true }
            );
            for (const job of jobs) {
              r.taskToRequestKey.set(
                `illustration:${job.id}`,
                `illustration-render|${source.id}|${job.id}`
              );
            }
            r.runtime.pumpIllustrations();
          } catch {}
        }
      }
    } else {
      const res = await r.app.inject({
        method: 'POST',
        url: `/api/sources/${source.id}/illustration-placement`,
        payload: { expectedSourceHash: source.hash },
      });
      if (!m.maintenanceOpen || m.forcedClosed) {
        expect(res.statusCode).toBe(503);
      } else if (res.statusCode === 200) {
        const job = res.json() as { id: string };
        r.taskToRequestKey.set(
          `illustration:${job.id}`,
          `illustration-placement|${source.id}|${job.id}`
        );
      }
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `AdmitIllustration(chat=${this.chatIndex}, kind=${this.taskKind})`;
  }
}

class AdmitContextCompactCommand implements OracleCommand {
  readonly chatIndex: number;
  readonly mode: 'fresh' | 'replay-same' | 'replay-conflict';
  constructor(chatIndex: number, mode: 'fresh' | 'replay-same' | 'replay-conflict') {
    this.chatIndex = chatIndex;
    this.mode = mode;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const existing = [...r.idempotentAdmissions.values()].filter(
      (item) => item.kind === 'context' && item.scopeKey === chatId
    );
    if (this.mode !== 'fresh' && existing.length > 0 && m.maintenanceOpen && !m.forcedClosed) {
      const target = existing[0]!;
      if (this.mode === 'replay-same') {
        const res = await r.app.inject({
          method: 'POST',
          url: target.url,
          payload: target.validReplayPayload,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().id).toBe(target.taskId);
      } else {
        const beforeCount = Number(
          (
            r.store.db
              .prepare('SELECT COUNT(*) AS n FROM context_jobs WHERE chat_id=?')
              .get(chatId) as { n: number }
          ).n
        );
        const res = await r.app.inject({
          method: 'POST',
          url: target.url,
          payload: target.conflictingPayload,
        });
        expect(res.statusCode).toBe(409);
        const afterCount = Number(
          (
            r.store.db
              .prepare('SELECT COUNT(*) AS n FROM context_jobs WHERE chat_id=?')
              .get(chatId) as { n: number }
          ).n
        );
        expect(afterCount).toBe(beforeCount);
      }
      await flushAsync();
      r.assertInvariants();
      return;
    }

    const detail = r.store.context.detail(chatId);
    const key = `ctx-key-${++m.seq}`;
    const reqKeyTag = `context|${chatId}|${key}`;
    const url = `/api/chats/${chatId}/context/compact`;
    const payload = {
      expectedRevision: detail.activeRevision,
      expectedHeadRevision: detail.headRevision,
      idempotencyKey: key,
      priorities: `Keep canon ${m.seq}`,
    };
    const res = await r.app.inject({ method: 'POST', url, payload });
    if (!m.maintenanceOpen || m.forcedClosed) {
      expect(res.statusCode).toBe(503);
      r.rejectedKeys.add(reqKeyTag);
    } else if (res.statusCode === 200) {
      const job = res.json() as { id: string };
      r.taskToRequestKey.set(`context:${job.id}`, reqKeyTag);
      r.idempotentAdmissions.set(reqKeyTag, {
        kind: 'context',
        scopeKey: chatId,
        idempotencyKey: key,
        taskId: job.id,
        payloadSignature: JSON.stringify(payload),
        validReplayPayload: payload,
        conflictingPayload: { ...payload, priorities: 'DIFFERENT_PRIORITIES' },
        url,
      });
    } else {
      expect(res.statusCode).toBe(409);
      r.rejectedKeys.add(reqKeyTag);
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `AdmitContextCompact(chat=${this.chatIndex}, mode=${this.mode})`;
  }
}

class ReachProviderCommand implements OracleCommand {
  readonly pick: number;
  constructor(pick: number) {
    this.pick = pick;
  }
  check(m: Readonly<ModelState>): boolean {
    return m.maintenanceOpen && !m.forcedClosed;
  }
  async run(_m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const candidates = [...r.inFlight.values()].filter((item) => !item.reachedProvider);
    if (!candidates.length) return;
    const chosen = candidates[this.pick % candidates.length]!;
    r.recordProviderReach(chosen);
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `ReachProvider(pick=${this.pick})`;
  }
}

class CompleteInFlightCommand implements OracleCommand {
  readonly pick: number;
  constructor(pick: number) {
    this.pick = pick;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const handles = [...r.inFlight.values()];
    if (!handles.length) return;
    const chosen = handles[this.pick % handles.length]!;
    if (m.maintenanceOpen && !m.forcedClosed) r.recordProviderReach(chosen);
    chosen.resolve('complete');
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `CompleteInFlight(pick=${this.pick})`;
  }
}

class FailInFlightCommand implements OracleCommand {
  readonly pick: number;
  constructor(pick: number) {
    this.pick = pick;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const handles = [...r.inFlight.values()];
    if (!handles.length) return;
    const chosen = handles[this.pick % handles.length]!;
    if (m.maintenanceOpen && !m.forcedClosed) r.recordProviderReach(chosen);
    chosen.resolve('fail');
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `FailInFlight(pick=${this.pick})`;
  }
}

class LateFinishAfterCancelOrStaleCommand implements OracleCommand {
  readonly pick: number;
  readonly preferEditOverCancel: boolean;
  constructor(pick: number, preferEditOverCancel: boolean) {
    this.pick = pick;
    this.preferEditOverCancel = preferEditOverCancel;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const handles = [...r.inFlight.values()];
    if (!handles.length) return;
    const chosen = handles[this.pick % handles.length]!;
    chosen.holdOnAbort = true;

    if (chosen.kind === 'run') {
      const beforeHead = r.store.chat(chosen.chatId).headRevision;
      const cancelRes = await r.app.inject({
        method: 'POST',
        url: `/api/runs/${chosen.id}/cancel`,
      });
      expect(cancelRes.statusCode).toBe(200);
      r.cancelledRunIds.add(chosen.id);
      chosen.resolve('late-complete');
      await flushAsync();
      expect(r.store.chat(chosen.chatId).headRevision).toBe(beforeHead);
    } else if (chosen.kind === 'job') {
      const job = r.store.job(chosen.id);
      if (this.preferEditOverCancel && m.maintenanceOpen && !m.forcedClosed) {
        const source = r.store.source(job.sourceRevision);
        const editedText = `Edited over running job ${++m.seq}.\n\nSecond paragraph.`;
        const editRes = await r.app.inject({
          method: 'PUT',
          url: `/api/sources/${source.id}/text`,
          payload: { text: editedText, expectedRevision: source.editRevision ?? 0 },
        });
        expect(editRes.statusCode).toBe(200);
        r.expectedSourceText.set(source.id, editedText);
        r.expectedManualTranslation.delete(source.id);
      } else {
        const cancelRes = await r.app.inject({
          method: 'POST',
          url: `/api/jobs/${chosen.id}/cancel`,
        });
        expect(cancelRes.statusCode).toBe(200);
      }
      chosen.resolve('late-complete');
      await flushAsync();
    } else if (chosen.kind === 'illustration') {
      const cancelRes = await r.app.inject({
        method: 'POST',
        url: `/api/illustrations/${chosen.id}/cancel`,
      });
      expect(cancelRes.statusCode).toBe(200);
      chosen.resolve('late-complete');
      await flushAsync();
      expect(illustrationJob(r.store, chosen.id).status).toBe('cancelled');
    } else {
      const beforeRev = r.store.context.detail(chosen.chatId).activeRevision;
      const cancelRes = await r.app.inject({
        method: 'POST',
        url: `/api/chats/${chosen.chatId}/context/jobs/${chosen.id}/cancel`,
      });
      expect(cancelRes.statusCode).toBe(200);
      chosen.resolve('late-complete');
      await flushAsync();
      expect(r.store.context.job(chosen.id, false).status).toBe('cancelled');
      expect(r.store.context.detail(chosen.chatId).activeRevision).toBe(beforeRev);
    }
    r.assertInvariants();
  }
  toString(): string {
    return `LateFinishAfterCancelOrStale(pick=${this.pick}, edit=${this.preferEditOverCancel})`;
  }
}

class CancelCommand implements OracleCommand {
  readonly kind: HandleKind;
  readonly pick: number;
  constructor(kind: HandleKind, pick: number) {
    this.kind = kind;
    this.pick = pick;
  }
  check(): boolean {
    return true;
  }
  async run(_m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    if (this.kind === 'run') {
      const rows = r.store.db
        .prepare("SELECT id FROM runs WHERE status IN ('queued','running') ORDER BY created_at")
        .all() as { id: string }[];
      if (!rows.length) return;
      const targetId = rows[this.pick % rows.length]!.id;
      const res = await r.app.inject({ method: 'POST', url: `/api/runs/${targetId}/cancel` });
      expect(res.statusCode).toBe(200);
      r.cancelledRunIds.add(targetId);
    } else if (this.kind === 'job') {
      const rows = r.store.db
        .prepare("SELECT id FROM jobs WHERE status IN ('queued','running') ORDER BY created_at")
        .all() as { id: string }[];
      if (!rows.length) return;
      const targetId = rows[this.pick % rows.length]!.id;
      const res = await r.app.inject({ method: 'POST', url: `/api/jobs/${targetId}/cancel` });
      expect(res.statusCode).toBe(200);
    } else if (this.kind === 'illustration') {
      const rows = r.store.db
        .prepare(
          "SELECT id FROM illustration_jobs WHERE status IN ('queued','running') ORDER BY created_at"
        )
        .all() as { id: string }[];
      if (!rows.length) return;
      const targetId = rows[this.pick % rows.length]!.id;
      const res = await r.app.inject({
        method: 'POST',
        url: `/api/illustrations/${targetId}/cancel`,
      });
      expect(res.statusCode).toBe(200);
    } else {
      const rows = r.store.db
        .prepare(
          "SELECT id, chat_id AS chatId FROM context_jobs WHERE status IN ('queued','running') ORDER BY rowid"
        )
        .all() as { id: string; chatId: string }[];
      if (!rows.length) return;
      const target = rows[this.pick % rows.length]!;
      const res = await r.app.inject({
        method: 'POST',
        url: `/api/chats/${target.chatId}/context/jobs/${target.id}/cancel`,
      });
      expect(res.statusCode).toBe(200);
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `Cancel(kind=${this.kind}, pick=${this.pick})`;
  }
}

class EditSceneSourceCommand implements OracleCommand {
  readonly chatIndex: number;
  constructor(chatIndex: number) {
    this.chatIndex = chatIndex;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const row = r.store.db
      .prepare('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at DESC LIMIT 1')
      .get(chatId) as { id: string } | undefined;
    if (!row) return;
    const source = r.store.source(row.id);
    const nextText = `Manually edited source ${++m.seq}.\n\nUpdated second paragraph.`;
    const res = await r.app.inject({
      method: 'PUT',
      url: `/api/sources/${source.id}/text`,
      payload: { text: nextText, expectedRevision: source.editRevision ?? 0 },
    });
    if (!m.maintenanceOpen || m.forcedClosed) {
      expect(res.statusCode).toBe(503);
    } else {
      expect(res.statusCode).toBe(200);
      r.expectedSourceText.set(source.id, nextText);
      r.expectedManualTranslation.delete(source.id);
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `EditSceneSource(chat=${this.chatIndex})`;
  }
}

class EditSceneTranslationCommand implements OracleCommand {
  readonly chatIndex: number;
  constructor(chatIndex: number) {
    this.chatIndex = chatIndex;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const chatId = r.chatIds[this.chatIndex % r.chatIds.length]!;
    const row = r.store.db
      .prepare('SELECT id FROM sources WHERE chat_id=? ORDER BY created_at DESC LIMIT 1')
      .get(chatId) as { id: string } | undefined;
    if (!row) return;
    const source = r.store.source(row.id);
    const latest = latestTranslation(r.store, source.id);
    const shownText =
      latest?.status === 'completed' && latest.sourceHash === source.hash
        ? (latest.result as { text?: string } | null)?.text
        : undefined;
    const nextTranslation = `직접 다듬은 번역 ${++m.seq}.\n\n두 번째 단락.`;
    const res = await r.app.inject({
      method: 'PUT',
      url: `/api/sources/${source.id}/translation`,
      payload: {
        text: nextTranslation,
        expectedRevision:
          latest?.sourceHash === source.hash ? (latest.revision ?? 0) : (latest?.revision ?? 0),
        expectedSourceHash: source.hash,
        ...(shownText !== undefined
          ? { expectedTextHash: createHash('sha256').update(shownText).digest('hex') }
          : {}),
      },
    });
    if (!m.maintenanceOpen || m.forcedClosed) {
      expect(res.statusCode).toBe(503);
    } else if (res.statusCode === 200) {
      const saved = res.json() as { id: string };
      r.expectedManualTranslation.set(source.id, { jobId: saved.id, text: nextTranslation });
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return `EditSceneTranslation(chat=${this.chatIndex})`;
  }
}

class CloseMaintenanceCommand implements OracleCommand {
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const res = await r.app.inject({
      method: 'POST',
      url: '/api/maintenance',
      payload: { status: 'closed', reason: 'oracle-close' },
    });
    expect(res.statusCode).toBe(200);
    m.maintenanceOpen = false;
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return 'CloseMaintenance()';
  }
}

class OpenMaintenanceCommand implements OracleCommand {
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const res = await r.app.inject({
      method: 'POST',
      url: '/api/maintenance',
      payload: { status: 'open' },
    });
    if (m.forcedClosed) {
      expect(res.statusCode).toBe(409);
    } else {
      expect(res.statusCode).toBe(200);
      m.maintenanceOpen = true;
    }
    await flushAsync();
    r.assertInvariants();
  }
  toString(): string {
    return 'OpenMaintenance()';
  }
}

class RestartServerCommand implements OracleCommand {
  readonly nextForcedClosed: boolean;
  constructor(nextForcedClosed: boolean) {
    this.nextForcedClosed = nextForcedClosed;
  }
  check(): boolean {
    return true;
  }
  async run(m: ModelState, r: RuntimeOracleHarness): Promise<void> {
    const activeRunsBefore = (
      r.store.db.prepare("SELECT id FROM runs WHERE status IN ('queued','running')").all() as {
        id: string;
      }[]
    ).map((row) => row.id);
    const runningJobsBefore = (
      r.store.db
        .prepare("SELECT id FROM jobs WHERE status='running' AND kind='translation'")
        .all() as { id: string }[]
    ).map((row) => row.id);
    const runningIllustrationsBefore = (
      r.store.db.prepare("SELECT id FROM illustration_jobs WHERE status='running'").all() as {
        id: string;
      }[]
    ).map((row) => row.id);
    const activeContextsBefore = (
      r.store.db
        .prepare("SELECT id FROM context_jobs WHERE status IN ('queued','running')")
        .all() as { id: string }[]
    ).map((row) => row.id);

    await r.shutdownCurrent();
    await r.boot(this.nextForcedClosed);
    m.forcedClosed = this.nextForcedClosed;

    if (!this.nextForcedClosed) {
      for (const id of activeRunsBefore) {
        const key = `run:${id}`;
        r.interruptedAfterRestart.set(key, {
          table: 'run',
          paidCalls: r.paidCallsByTask.get(key) ?? 0,
        });
      }
      for (const id of runningJobsBefore) {
        const key = `job:${id}`;
        r.interruptedAfterRestart.set(key, {
          table: 'job',
          paidCalls: r.paidCallsByTask.get(key) ?? 0,
        });
      }
      for (const id of runningIllustrationsBefore) {
        const key = `illustration:${id}`;
        r.interruptedAfterRestart.set(key, {
          table: 'illustration',
          paidCalls: r.paidCallsByTask.get(key) ?? 0,
        });
      }
      for (const id of activeContextsBefore) {
        const key = `context:${id}`;
        r.interruptedAfterRestart.set(key, {
          table: 'context',
          paidCalls: r.paidCallsByTask.get(key) ?? 0,
        });
      }
    }
    r.assertInvariants();
  }
  toString(): string {
    return `RestartServer(forcedClosed=${this.nextForcedClosed})`;
  }
}

const commandArbitraries = [
  fc
    .tuple(
      fc.nat(3),
      fc.nat(5),
      fc.constantFrom<'fresh' | 'replay-same' | 'replay-conflict'>(
        'fresh',
        'fresh',
        'replay-same',
        'replay-conflict'
      )
    )
    .map(([chatIndex, slot, mode]) => new AdmitRunCommand(chatIndex, slot, mode)),
  fc
    .tuple(fc.nat(3), fc.nat(3))
    .map(([chatIndex, copies]) => new AdmitDuplicateConcurrentCommand(chatIndex, copies)),
  fc.nat(3).map((chatIndex) => new AdmitTranslationCommand(chatIndex)),
  fc.nat(3).map((chatIndex) => new AdmitTranslationCommand(chatIndex)),
  fc
    .tuple(
      fc.nat(3),
      fc.constantFrom<'plan' | 'render' | 'placement'>('plan', 'render', 'placement')
    )
    .map(([chatIndex, kind]) => new AdmitIllustrationCommand(chatIndex, kind)),
  fc
    .tuple(fc.nat(3), fc.constantFrom<'plan' | 'render'>('plan', 'render'))
    .map(([chatIndex, kind]) => new AdmitIllustrationCommand(chatIndex, kind)),
  fc
    .tuple(
      fc.nat(3),
      fc.constantFrom<'fresh' | 'replay-same' | 'replay-conflict'>(
        'fresh',
        'replay-same',
        'replay-conflict'
      )
    )
    .map(([chatIndex, mode]) => new AdmitContextCompactCommand(chatIndex, mode)),
  fc.nat(7).map((pick) => new ReachProviderCommand(pick)),
  fc.nat(7).map((pick) => new CompleteInFlightCommand(pick)),
  fc.nat(7).map((pick) => new FailInFlightCommand(pick)),
  fc
    .tuple(fc.nat(7), fc.boolean())
    .map(([pick, edit]) => new LateFinishAfterCancelOrStaleCommand(pick, edit)),
  fc
    .tuple(fc.constantFrom<HandleKind>('run', 'job', 'illustration', 'context'), fc.nat(7))
    .map(([kind, pick]) => new CancelCommand(kind, pick)),
  fc.nat(3).map((chatIndex) => new EditSceneSourceCommand(chatIndex)),
  fc.nat(3).map((chatIndex) => new EditSceneTranslationCommand(chatIndex)),
  fc.constant(new CloseMaintenanceCommand()),
  fc.constant(new OpenMaintenanceCommand()),
  fc.boolean().map((forcedClosed) => new RestartServerCommand(forcedClosed)),
];

describe('TaskRuntime fast-check state-machine oracle and runtime bug regressions', () => {
  test('TaskRuntime imports none of sharp, codex-runtime, risu-native-*, or comfyui-client', () => {
    const source = readFileSync(resolve('server/task-runtime.ts'), 'utf8');
    expect(source).not.toMatch(/sharp|codex-runtime|risu-native|comfyui-client/u);
  });

  test('preserves paid non-repetition, no-late-writes, lane limits, liveness, and idempotency across interleaved commands', async () => {
    const coverage: OracleCoverage = {
      jobDispatches: 0,
      illustrationTextDispatches: 0,
      illustrationRenderDispatches: 0,
      sameLaneQueuedWhileActive: 0,
    };
    await fc.assert(
      fc.asyncProperty(fc.commands(commandArbitraries, { maxCommands: 20 }), async (commands) => {
        const harness = new RuntimeOracleHarness(coverage);
        try {
          await harness.boot(false);
          const state: ModelState = {
            maintenanceOpen: true,
            forcedClosed: false,
            seq: 0,
          };
          await fc.asyncModelRun(() => ({ model: state, real: harness }), commands);
          await harness.drainAndAssertLiveness();
          await harness.shutdownCurrent();
        } finally {
          await harness.dispose();
        }
      }),
      { numRuns: 45 }
    );
    expect(coverage.jobDispatches).toBeGreaterThan(0);
    expect(coverage.illustrationTextDispatches).toBeGreaterThan(0);
    expect(coverage.illustrationRenderDispatches).toBeGreaterThan(0);
    expect(coverage.sameLaneQueuedWhileActive).toBeGreaterThan(0);
  }, 30_000);

  describe('five targeted runtime regression guarantees', () => {
    const tempDirs: string[] = [];
    afterEach(() => {
      clearPackagePresentationCaches();
      for (const dir of tempDirs.splice(0)) removeTempDir(dir);
    });

    test('1. automatic refusal retry routes through TaskQueuePort.startRun and defers when admission closes', async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);
      const store = new Store(join(dir, 'story.sqlite'));
      try {
        const chat = createFixtureChat(store, 'Refusal gate');
        const root = store.createRun(
          chat.id,
          {
            request: 'Try scene',
            expectedRevision: null,
            expectedSettingsRevision: chat.settingsRevision,
            idempotencyKey: 'refusal-root',
          },
          (current) => ({
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: current.settingsRevision,
            settings: current.settings,
            request: 'Try scene',
            history: [],
            resources: [],
          })
        ).run;
        const startedRuns: string[] = [];
        const runtime = new TaskRuntime(store, {
          instanceId: 'refusal-test',
          runMain: async (runId) => {
            startedRuns.push(runId);
            store.startRun(runId);
            if (runId === root.id) {
              const retry = finishRefusalWithAutomaticRetry(
                store,
                runId,
                {
                  status: 'refused',
                  error: 'MAIN_RESPONSE_REFUSED',
                  partialText: '',
                  usage: ZERO_USAGE,
                },
                { retryAllowed: runtime.admitted(), requireModel: () => {} }
              );
              setMaintenance(store, { closed: true, reason: 'closing-before-finally' });
              return { refusalRetryId: retry?.id };
            }
            store.completeRun(runId, 'Recovered scene', ZERO_USAGE);
            return {};
          },
          runAuxiliary: async () => null,
          runIllustration: async () => null,
          runContext: async (job) => job.snapshot!,
        });
        runtime.startRun(root.id);
        await flushAsync();
        expect(startedRuns).toEqual([root.id]);
        const retryRow = store.db
          .prepare('SELECT id, status FROM runs WHERE chat_id=? AND id!=?')
          .get(chat.id, root.id) as { id: string; status: string };
        expect(retryRow.status).toBe('queued');

        setMaintenance(store, { closed: false });
        runtime.resume();
        await flushAsync();
        expect(startedRuns).toEqual([root.id, retryRow.id]);
        expect(store.run(retryRow.id).status).toBe('completed');
        await runtime.close();
      } finally {
        store.close();
      }
    });

    test('2. context jobs recheck admitted() after setImmediate, resume on reopen, and mark interrupted on stopping', async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);
      const store = new Store(join(dir, 'story.sqlite'));
      try {
        const connection = store.product.connection({
          title: 'OpenAI',
          protocol: 'openai-responses-v1',
          endpoint: 'https://api.example.test/v1',
          enabled: true,
          apiKey: 'key',
        }) as Connection;
        const model = store.product.model({
          title: 'Main',
          connectionId: connection.id,
          modelId: 'gpt-5.4',
          maxOutputTokens: 2048,
          temperature: null,
        }) as ModelPreset;
        const ws = modelWorkspace(store);
        updateModelWorkspace(store, {
          expectedRevision: ws.revision,
          routes: { main: { id: model.id }, translation: null },
          contextModel: { id: model.id },
          translationPolicy: ws.translationPolicy,
        });
        const chat = createFixtureChat(store, 'Context lifecycle');
        let contextRuns = 0;
        let holdGate!: () => void;
        let holdActive = false;
        const runtime = new TaskRuntime(store, {
          instanceId: 'ctx-test',
          runMain: async () => ({}),
          runAuxiliary: async () => null,
          runIllustration: async () => null,
          runContext: async (job, signal) => {
            contextRuns++;
            if (holdActive) {
              await new Promise<void>((resolveWait) => {
                holdGate = resolveWait;
                signal.addEventListener('abort', () => resolveWait(), { once: true });
              });
              signal.throwIfAborted();
            }
            return readyContextSnapshot(job);
          },
        });

        const snap1 = await prepareNativeRisuReadOnly(
          helperWritingSnapshot(store, chat.id),
          'context'
        );
        const detail1 = store.context.detail(chat.id);
        const deferredJob = store.context.schedule(
          chat.id,
          {
            expectedRevision: detail1.activeRevision,
            expectedHeadRevision: detail1.headRevision,
            idempotencyKey: 'ctx-deferred',
          },
          snap1
        );
        runtime.startContextJob(deferredJob.id);
        setMaintenance(store, { closed: true, reason: 'closed-before-setImmediate' });
        await flushAsync();
        expect(contextRuns).toBe(0);
        expect(store.context.job(deferredJob.id, false).status).toBe('queued');

        setMaintenance(store, { closed: false });
        runtime.resume();
        await flushAsync();
        expect(contextRuns).toBe(1);
        expect(store.context.job(deferredJob.id, false).status).toBe('completed');

        holdActive = true;
        const snap2 = await prepareNativeRisuReadOnly(
          helperWritingSnapshot(store, chat.id),
          'context'
        );
        const detail2 = store.context.detail(chat.id);
        const stoppingJob = store.context.schedule(
          chat.id,
          {
            expectedRevision: detail2.activeRevision,
            expectedHeadRevision: detail2.headRevision,
            idempotencyKey: 'ctx-stopping',
          },
          snap2
        );
        runtime.startContextJob(stoppingJob.id);
        await flushAsync();
        expect(store.context.job(stoppingJob.id, false).status).toBe('running');

        await runtime.close();
        holdGate?.();
        const afterStop = store.context.job(stoppingJob.id, false);
        expect(afterStop.status).toBe('interrupted');
        expect(afterStop.error).toBe(CONTEXT_JOB_INTERRUPTED);
      } finally {
        store.close();
      }
    });

    test('3. clearPackageStart and replacement completion abort running job and illustration controllers post-commit', async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);
      const store = new Store(join(dir, 'story.sqlite'));
      try {
        configureFixtureIllustrations(store);
        const pkg = nativeContent({
          name: 'Start Bot',
          first_mes: 'First opening text.',
          alternate_greetings: ['Second opening text.'],
        });
        const bot = store.product.content({
          kind: 'bot',
          title: pkg.title,
          description: '',
          text: '',
          loading: 'pinned',
          relatedIds: [],
          package: pkg,
        }) as Content;
        const chat = createFixtureChat(store, 'Opening abort', { botId: bot.id });
        const profile = store.product.profile(chat.id);
        const first = createPackageStart(store, chat.id, {
          packageId: bot.id,
          packageRevision: bot.revision,
          startId: 'start-0',
          expectedSettingsRevision: chat.settingsRevision,
          expectedProfileRevision: profile.revision,
          idempotencyKey: 'open-0',
        }).run!;
        const openingSource = store.source(first.sourceRevision!);

        let jobAborted = false;
        let illustrationAborted = false;
        const runtime = new TaskRuntime(store, {
          instanceId: 'abort-test',
          runMain: async () => ({}),
          runAuxiliary: async (jobId, { owner, signal }) => {
            store.claimJob(jobId, owner, {});
            await new Promise<void>((resolveWait) => {
              signal.addEventListener(
                'abort',
                () => {
                  jobAborted = true;
                  resolveWait();
                },
                { once: true }
              );
            });
            return { status: 'cancelled' };
          },
          runIllustration: async (jobId, { owner, signal }) => {
            claimIllustration(store, jobId, owner);
            await new Promise<void>((resolveWait) => {
              signal.addEventListener(
                'abort',
                () => {
                  illustrationAborted = true;
                  resolveWait();
                },
                { once: true }
              );
            });
            return { status: 'cancelled' };
          },
          runContext: async (job) => job.snapshot!,
        });

        store.requestTranslation(openingSource.id);
        const block = splitSource(openingSource)[0]!;
        reserveSelectedIllustrations(
          store,
          openingSource,
          [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: 'Opening cut' }],
          { testMode: true }
        );
        runtime.pumpJobs();
        runtime.pumpIllustrations();
        await flushAsync();
        expect(jobAborted).toBe(false);
        expect(illustrationAborted).toBe(false);

        createPackageStart(
          store,
          chat.id,
          {
            packageId: bot.id,
            packageRevision: bot.revision,
            startId: null,
            expectedRevision: openingSource.id,
            expectedSourceHash: openingSource.hash,
            expectedSettingsRevision: store.chat(chat.id).settingsRevision,
            expectedProfileRevision: store.product.profile(chat.id).revision,
            idempotencyKey: 'clear-0',
          },
          runtime
        );
        await flushAsync();
        expect(jobAborted).toBe(true);
        expect(illustrationAborted).toBe(true);

        const chat2 = createFixtureChat(store, 'Opening replace', { botId: bot.id });
        const second = createPackageStart(store, chat2.id, {
          packageId: bot.id,
          packageRevision: bot.revision,
          startId: 'start-0',
          expectedSettingsRevision: store.chat(chat2.id).settingsRevision,
          expectedProfileRevision: store.product.profile(chat2.id).revision,
          idempotencyKey: 'open-again',
        }).run!;
        const secondSource = store.source(second.sourceRevision!);
        jobAborted = false;
        illustrationAborted = false;
        store.requestTranslation(secondSource.id);
        const block2 = splitSource(secondSource)[0]!;
        reserveSelectedIllustrations(
          store,
          secondSource,
          [{ startAnchor: block2.anchor, endAnchor: block2.anchor, focus: 'Second cut' }],
          { testMode: true }
        );
        runtime.pumpJobs();
        runtime.pumpIllustrations();
        await flushAsync();

        createPackageStart(
          store,
          chat2.id,
          {
            packageId: bot.id,
            packageRevision: bot.revision,
            startId: 'start-1',
            expectedRevision: secondSource.id,
            expectedSourceHash: secondSource.hash,
            expectedSettingsRevision: store.chat(chat2.id).settingsRevision,
            expectedProfileRevision: store.product.profile(chat2.id).revision,
            idempotencyKey: 'replace-with-1',
          },
          runtime
        );
        await flushAsync();
        expect(jobAborted).toBe(true);
        expect(illustrationAborted).toBe(true);
        await runtime.close();
      } finally {
        store.close();
      }
    });

    test('4. connection test recovery skips forcedClosed maintenance boots and runs on normal startup', async () => {
      const dir = makeTempDir();
      tempDirs.push(dir);
      const dbPath = join(dir, 'story.sqlite');
      const initial = new Store(dbPath);
      let testId = '';
      try {
        const connection = initial.product.connection({
          title: 'Synthetic',
          protocol: 'fixture-sse-v1',
          endpoint: 'http://127.0.0.1:9/turn',
          enabled: true,
        }) as Connection;
        const model = initial.product.model({
          title: 'Model',
          connectionId: connection.id,
          modelId: 'fixture',
          maxOutputTokens: 512,
          temperature: null,
        }) as ModelPreset;
        testId = new ProviderConnectionTestStore(initial).create({
          id: model.id,
          expectedRevision: model.revision,
          idempotencyKey: 'boot-probe',
        }).view.id;
      } finally {
        initial.close();
      }

      const candidate = await createApp({
        dbPath,
        buildId: 'candidate-boot',
        testMode: true,
        maintenance: true,
      });
      try {
        expect(new ProviderConnectionTestStore(candidate.store).get(testId).status).toBe('running');
        const directRunner = createConnectionTestRunner(candidate.store, {
          signal: new AbortController().signal,
          track: () => {},
        });
        expect(directRunner.get(testId).status).toBe('running');
      } finally {
        await candidate.close();
      }

      const normal = await createApp({
        dbPath,
        buildId: 'normal-boot',
        testMode: true,
      });
      try {
        expect(new ProviderConnectionTestStore(normal.store).get(testId)).toMatchObject({
          status: 'interrupted',
          error: 'SERVER_RESTARTED',
        });
      } finally {
        await normal.close();
      }
    });

    test('5. presentation precompute state is isolated per app instance and close() clears illustration backoff timers', async () => {
      const dirA = makeTempDir();
      const dirB = makeTempDir();
      tempDirs.push(dirA, dirB);
      const storeA = new Store(join(dirA, 'a.sqlite'));
      const storeB = new Store(join(dirB, 'b.sqlite'));
      try {
        const trackedA: Promise<void>[] = [];
        const trackedB: Promise<void>[] = [];
        const runtimeA = createPackagePresentationRuntime(storeA, {
          canStart: () => true,
          track: (work) => trackedA.push(work),
        });
        const runtimeB = createPackagePresentationRuntime(storeB, {
          canStart: () => false,
          track: (work) => trackedB.push(work),
        });
        const appA = Fastify({ logger: false });
        const appB = Fastify({ logger: false });
        runtimeA.registerRoutes(appA);
        runtimeB.registerRoutes(appB);
        await Promise.all([appA.ready(), appB.ready()]);

        const chatA = createFixtureChat(storeA, 'App A');
        const runA = storeA.createRun(
          chatA.id,
          {
            request: 'Scene A',
            expectedRevision: null,
            expectedSettingsRevision: chatA.settingsRevision,
            idempotencyKey: 'run-a',
          },
          (current) => ({
            chatId: chatA.id,
            parentRevision: null,
            settingsRevision: current.settingsRevision,
            settings: current.settings,
            request: 'Scene A',
            history: [],
            resources: [],
          })
        ).run;
        storeA.startRun(runA.id);
        const sourceA = storeA.completeRun(runA.id, 'Scene A text.', ZERO_USAGE);

        const getRes = await appA.inject({
          method: 'GET',
          url: `/api/chats/${chatA.id}/sources/${sourceA.id}/presentation?viewportWidth=1280&viewportHeight=800`,
        });
        expect(getRes.statusCode).toBe(200);
        runtimeB.precompute('nonexistent');
        storeA.editSource(sourceA.id, { text: 'Updated Scene A.', expectedRevision: 0 });
        runtimeA.precompute(sourceA.id);
        await Promise.all(trackedA);
        expect(trackedA.length).toBeGreaterThan(0);
        expect(trackedB.length).toBe(0);

        configureFixtureIllustrations(storeA, { maxAutoRetries: 2 });
        const block = splitSource(storeA.source(sourceA.id))[0]!;
        const [requeuedJob] = reserveSelectedIllustrations(
          storeA,
          storeA.source(sourceA.id),
          [{ startAnchor: block.anchor, endAnchor: block.anchor, focus: 'Backoff timer check' }],
          { testMode: true }
        );
        const taskRuntime = new TaskRuntime(storeA, {
          instanceId: 'timer-test',
          requeueBackoffMs: () => 60_000,
          runMain: async () => ({}),
          runAuxiliary: async () => null,
          runIllustration: async (jobId, { owner }) => {
            const claimed = claimIllustration(storeA, jobId, owner)!;
            requeueIllustration(storeA, jobId, claimed.job.generation, owner, 'HTTP_503', {
              stage: 'generate',
              attempts: [],
              retries: [],
            });
            return { status: 'requeued' };
          },
          runContext: async (job) => job.snapshot!,
        });
        taskRuntime.pumpIllustrations();
        await flushAsync();
        expect(requeuedJob).toBeDefined();
        expect(taskRuntime.pendingTimerCount()).toBe(1);
        await taskRuntime.close();
        expect(taskRuntime.pendingTimerCount()).toBe(0);
        expect(taskRuntime.activeWorkCount()).toBe(0);

        await Promise.all([appA.close(), appB.close()]);
      } finally {
        storeA.close();
        storeB.close();
      }
    });

    test('6. pumpJobs and pumpIllustrations honor closed maintenance admission and resume when reopened', async () => {
      const harness = new RuntimeOracleHarness();
      try {
        await harness.boot(false);
        const chatId = harness.chatIds[0]!;
        const chat = harness.store.chat(chatId);
        harness.store.settings(chatId, chat.settingsRevision, {
          ...chat.settings,
          autoTranslate: true,
        });
        const source = harness.store.source(harness.store.chat(chatId).headRevision!);

        const runRes = await harness.app.inject({
          method: 'POST',
          url: `/api/chats/${chatId}/runs`,
          payload: {
            request: 'Scene that triggers auto-translation',
            expectedRevision: source.id,
            expectedSettingsRevision: harness.store.chat(chatId).settingsRevision,
            idempotencyKey: 'closed-pump-run',
          },
        });
        expect(runRes.statusCode).toBe(200);

        const planRes = await harness.app.inject({
          method: 'POST',
          url: `/api/sources/${source.id}/illustrations`,
          payload: {
            expectedSourceHash: source.hash,
            maxTargets: 1,
            idempotencyKey: 'closed-pump-plan',
          },
        });
        expect(planRes.statusCode).toBe(200);
        await flushAsync();

        const runHandle = [...harness.inFlight.values()].find((item) => item.kind === 'run');
        const planHandle = [...harness.inFlight.values()].find(
          (item) => item.kind === 'illustration' && item.illustrationTask === 'plan'
        );
        expect(runHandle).toBeDefined();
        expect(planHandle).toBeDefined();

        setMaintenance(harness.store, { closed: true, reason: 'Maintenance window' });
        runHandle!.resolve('complete');
        planHandle!.resolve('complete');
        await flushAsync(8);

        expect(harness.runnerStartedWhileClosed).toEqual([]);
        expect(harness.store.queuedJobs().length).toBeGreaterThan(0);
        const queuedRenders = Number(
          (
            harness.store.db
              .prepare(
                "SELECT COUNT(*) AS n FROM illustration_jobs WHERE status='queued' AND json_extract(input,'$.task')='render'"
              )
              .get() as { n: number }
          ).n
        );
        expect(queuedRenders).toBeGreaterThan(0);
        expect(harness.inFlight.size).toBe(0);

        setMaintenance(harness.store, { closed: false });
        harness.runtime.resume();
        await flushAsync(8);

        const startedKinds = new Set([...harness.inFlight.values()].map((item) => item.kind));
        expect(startedKinds.has('job')).toBe(true);
        expect(startedKinds.has('illustration')).toBe(true);

        await harness.drainAndAssertLiveness();
        await harness.shutdownCurrent();
      } finally {
        await harness.dispose();
      }
    });
  });
});
