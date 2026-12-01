import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { setMaintenance } from '../server/db/maintenance.js';
import { Store } from '../server/store.js';
import {
  defaultIllustrationBucketPacingMs,
  defaultIllustrationRequeueBackoffMs,
  TaskRuntime,
} from '../server/execution/task-runtime.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const owned: { runtime?: TaskRuntime; store: Store; remove: () => void }[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const item of owned.splice(0).reverse()) {
    if (item.runtime) await item.runtime.close();
    item.store.close();
    item.remove();
  }
});

function setup(overrides: Partial<ConstructorParameters<typeof TaskRuntime>[1]> = {}) {
  const dir = createTestDirectory('uimori-task-runtime-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  const entry: { runtime?: TaskRuntime; store: Store; remove: () => void } = {
    store,
    remove: dir.remove,
  };
  owned.push(entry);
  const runtime = new TaskRuntime(store, {
    instanceId: 'test-instance',
    runMain: async () => undefined,
    runAuxiliary: async () => ({ status: 'completed' }),
    runIllustration: async () => ({ status: 'completed' }),
    runContext: async (job) => job.snapshot!,
    ...overrides,
  });
  entry.runtime = runtime;
  return { store, runtime };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 5) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test('startRun deduplicates concurrent calls for the same runId', async () => {
  const gate = deferred();
  const runMain = vi.fn(async () => {
    await gate.promise;
    return undefined;
  });
  const { runtime } = setup({ runMain });

  runtime.startRun('run-1');
  runtime.startRun('run-1');
  await flushMicrotasks();

  expect(runMain).toHaveBeenCalledTimes(1);
  gate.resolve();
  await runtime.close();
});

test('abortRun and abortStaleSceneJobs immediately abort active controllers', async () => {
  const runGate = deferred();
  const jobGate = deferred();
  let runSignal: AbortSignal | undefined;
  let jobSignal: AbortSignal | undefined;

  const { store, runtime } = setup({
    runMain: async (_id, { signal }) => {
      runSignal = signal;
      await runGate.promise;
      return undefined;
    },
    runAuxiliary: async (_id, { signal }) => {
      jobSignal = signal;
      await jobGate.promise;
      return { status: 'completed' };
    },
  });

  const chat = createFixtureChat(store, 'Abort test');
  const source = completedSource(store, chat.id, 'Initial scene');
  const job = store.requestTranslation(source.id);

  runtime.startRun('run-abort');
  runtime.pumpJobs();
  await flushMicrotasks();

  expect(runSignal?.aborted).toBe(false);
  expect(jobSignal?.aborted).toBe(false);

  runtime.abortRun('run-abort');
  expect(runSignal?.aborted).toBe(true);

  store.editSource(source.id, { expectedRevision: 0, text: 'Edited scene' });
  runtime.abortStaleSceneJobs(source.id);
  expect(job.id).toBeTruthy();
  expect(jobSignal?.aborted).toBe(true);

  runGate.resolve();
  jobGate.resolve();
  await runtime.close();
});

test('closed maintenance blocks queued runs and jobs until reopened and resumed', async () => {
  const runMain = vi.fn(async () => undefined);
  let storeRef!: Store;
  const runAuxiliary = vi.fn(async (jobId: string) => {
    storeRef.db.prepare("UPDATE jobs SET status='completed' WHERE id=?").run(jobId);
    return { status: 'completed' };
  });
  const { store, runtime } = setup({ runMain, runAuxiliary });
  storeRef = store;

  const chat = createFixtureChat(store, 'Maintenance test');
  const source = completedSource(store, chat.id, 'Scene text');
  store.requestTranslation(source.id);

  setMaintenance(store, { closed: true, reason: 'backup' });
  runtime.startRun('deferred-run');
  runtime.pumpJobs();
  runtime.pumpIllustrations();
  await flushMicrotasks();

  expect(runMain).not.toHaveBeenCalled();
  expect(runAuxiliary).not.toHaveBeenCalled();

  setMaintenance(store, { closed: false });
  runtime.resume();
  await flushMicrotasks();

  expect(runMain).toHaveBeenCalledTimes(1);
  expect(runMain).toHaveBeenCalledWith('deferred-run', expect.objectContaining({ resume: false }));
  expect(runAuxiliary).toHaveBeenCalledTimes(1);
});

test('recoverOnStartup interrupts leftover running runs and invokes recovery hooks', () => {
  const onBeforeRecover = vi.fn();
  const onAfterRecover = vi.fn();
  const interruptHelper = vi.fn();
  const recoverConnectionTests = vi.fn();

  const { store, runtime } = setup({
    onBeforeRecover,
    onAfterRecover,
    helper: { pump: vi.fn(), interrupt: interruptHelper },
    connectionTests: { recover: recoverConnectionTests },
  });

  const chat = createFixtureChat(store, 'Recovery test');
  const { run } = store.createRun(
    chat.id,
    {
      request: 'hello',
      expectedRevision: null,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'recover-k1',
    },
    (current) => ({
      chatId: current.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'hello',
      history: [],
      resources: [],
    })
  );
  store.startRun(run.id);

  runtime.recoverOnStartup();

  expect(onBeforeRecover).toHaveBeenCalledTimes(1);
  expect(onAfterRecover).toHaveBeenCalledTimes(1);
  expect(interruptHelper).toHaveBeenCalledTimes(1);
  expect(recoverConnectionTests).toHaveBeenCalledTimes(1);
  expect(store.run(run.id).status).toBe('interrupted');
});

function insertQueuedIllustration(
  store: Store,
  {
    id,
    chatId,
    sourceId,
    sourceHash,
    task,
    generator = 'novelai',
    order = 0,
    createdAt = '2026-12-01T18:00:00.000Z',
  }: {
    id: string;
    chatId: string;
    sourceId: string;
    sourceHash: string;
    task: 'plan' | 'render' | 'placement';
    generator?: 'novelai' | 'comfyui' | 'codex' | 'fixture';
    order?: number;
    createdAt?: string;
  }
) {
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
       VALUES(?,?,?,?,'automatic','queued',?,?,?)`
    )
    .run(
      id,
      chatId,
      sourceId,
      sourceHash,
      JSON.stringify({ task, generator, target: { order } }),
      createdAt,
      createdAt
    );
}

test('serializes NovelAI renders strictly one-at-a-time in FIFO order with inter-request pacing while allowing text tasks concurrently', async () => {
  vi.useFakeTimers();
  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  const started: string[] = [];
  let activeNovelAi = 0;
  let maxNovelAi = 0;
  let storeRef!: Store;

  const { store, runtime } = setup({
    illustrationBucketPacingMs: defaultIllustrationBucketPacingMs,
    runIllustration: async (id) => {
      started.push(id);
      const isRender = id.startsWith('nai-');
      if (isRender) {
        activeNovelAi++;
        maxNovelAi = Math.max(maxNovelAi, activeNovelAi);
      }
      const gate = deferred();
      gates.set(id, gate);
      await gate.promise;
      if (isRender) activeNovelAi--;
      storeRef.db.prepare("UPDATE illustration_jobs SET status='completed' WHERE id=?").run(id);
      return { status: 'completed', code: null };
    },
  });
  storeRef = store;

  const chat = createFixtureChat(store, 'NAI queue test');
  const source = completedSource(store, chat.id, 'Long scene with cuts');
  insertQueuedIllustration(store, {
    id: 'nai-2',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'render',
    order: 2,
  });
  insertQueuedIllustration(store, {
    id: 'nai-1',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'render',
    order: 1,
  });
  insertQueuedIllustration(store, {
    id: 'place-1',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'placement',
  });

  runtime.pumpIllustrations();
  await flushMicrotasks();

  expect(started).toEqual(['place-1', 'nai-1']);
  expect(maxNovelAi).toBe(1);

  gates.get('nai-1')!.resolve();
  await flushMicrotasks();

  expect(started).toEqual(['place-1', 'nai-1']);
  expect(runtime.pendingTimerCount()).toBe(1);

  runtime.pumpIllustrations();
  await flushMicrotasks();
  expect(started).toEqual(['place-1', 'nai-1']);

  await vi.advanceTimersByTimeAsync(1199);
  await flushMicrotasks();
  expect(started).toEqual(['place-1', 'nai-1']);

  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(started).toEqual(['place-1', 'nai-1', 'nai-2']);
  expect(maxNovelAi).toBe(1);

  gates.get('nai-2')!.resolve();
  gates.get('place-1')!.resolve();
  await flushMicrotasks();
  expect(runtime.pendingTimerCount()).toBe(0);

  insertQueuedIllustration(store, {
    id: 'nai-3',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'render',
    order: 3,
    createdAt: '2026-12-01T18:00:01.000Z',
  });
  runtime.pumpIllustrations();
  await flushMicrotasks();
  expect(started).toEqual(['place-1', 'nai-1', 'nai-2']);
  expect(runtime.pendingTimerCount()).toBe(1);

  await vi.advanceTimersByTimeAsync(1200);
  await flushMicrotasks();
  expect(started).toEqual(['place-1', 'nai-1', 'nai-2', 'nai-3']);

  gates.get('nai-3')!.resolve();
  await flushMicrotasks();
  await runtime.close();
});

test('NOVELAI_BUSY requeue enforces bucket cooldown honoring retryAfterMs without bypass from concurrent pumps', async () => {
  vi.useFakeTimers();
  const started: string[] = [];
  let naiCalls = 0;
  let storeRef!: Store;

  const { store, runtime } = setup({
    requeueBackoffMs: defaultIllustrationRequeueBackoffMs,
    illustrationBucketPacingMs: defaultIllustrationBucketPacingMs,
    runIllustration: async (id) => {
      started.push(id);
      if (id === 'nai-busy') {
        naiCalls++;
        if (naiCalls === 1) {
          storeRef.db
            .prepare("UPDATE illustration_jobs SET status='queued',attempt=attempt+1 WHERE id=?")
            .run(id);
          return { status: 'requeued', code: 'NOVELAI_BUSY', retryAfterMs: 4000 };
        }
      }
      storeRef.db.prepare("UPDATE illustration_jobs SET status='completed' WHERE id=?").run(id);
      return { status: 'completed', code: null };
    },
  });
  storeRef = store;

  const chat = createFixtureChat(store, 'NAI busy cooldown');
  const source = completedSource(store, chat.id, 'Scene text');
  insertQueuedIllustration(store, {
    id: 'nai-busy',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'render',
    order: 1,
  });
  insertQueuedIllustration(store, {
    id: 'nai-second',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'render',
    order: 2,
  });

  runtime.pumpIllustrations();
  await flushMicrotasks();
  expect(started).toEqual(['nai-busy']);

  insertQueuedIllustration(store, {
    id: 'place-during-cooldown',
    chatId: chat.id,
    sourceId: source.id,
    sourceHash: source.hash,
    task: 'placement',
  });
  runtime.pumpIllustrations();
  await flushMicrotasks();
  expect(started).toEqual(['nai-busy', 'place-during-cooldown']);

  await vi.advanceTimersByTimeAsync(3999);
  runtime.pumpIllustrations();
  await flushMicrotasks();
  expect(started).toEqual(['nai-busy', 'place-during-cooldown']);

  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(started).toEqual(['nai-busy', 'place-during-cooldown', 'nai-busy']);

  await vi.advanceTimersByTimeAsync(1200);
  await flushMicrotasks();
  expect(started).toEqual(['nai-busy', 'place-during-cooldown', 'nai-busy', 'nai-second']);
  await runtime.close();
});

test('default illustration backoff escalates NOVELAI_BUSY and honors Retry-After', () => {
  expect(defaultIllustrationRequeueBackoffMs(1, { code: 'NOVELAI_BUSY' })).toBe(2500);
  expect(defaultIllustrationRequeueBackoffMs(2, { code: 'NOVELAI_BUSY' })).toBe(5000);
  expect(defaultIllustrationRequeueBackoffMs(3, { code: 'NOVELAI_BUSY' })).toBe(8000);
  expect(defaultIllustrationRequeueBackoffMs(4, { code: 'NOVELAI_BUSY' })).toBe(12000);
  expect(defaultIllustrationRequeueBackoffMs(5, { code: 'NOVELAI_BUSY' })).toBe(15000);
  expect(defaultIllustrationRequeueBackoffMs(1, { code: 'NOVELAI_BUSY', retryAfterMs: 7000 })).toBe(
    7000
  );
  expect(defaultIllustrationRequeueBackoffMs(2, { code: 'CODEX_BUSY' })).toBe(2000);
  expect(defaultIllustrationBucketPacingMs('render:novelai')).toBe(1200);
  expect(defaultIllustrationBucketPacingMs('render:comfyui:localhost')).toBe(0);
  expect(defaultIllustrationBucketPacingMs('text')).toBe(0);
});
