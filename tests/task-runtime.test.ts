import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { setMaintenance } from '../server/db/maintenance.js';
import { Store } from '../server/store.js';
import { TaskRuntime } from '../server/execution/task-runtime.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const owned: { runtime?: TaskRuntime; store: Store; remove: () => void }[] = [];

afterEach(async () => {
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
