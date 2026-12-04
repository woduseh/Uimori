import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { SourceStore } from '../server/chat/source-store.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { JobStore } from '../server/execution/job-store.js';
import { RunStore } from '../server/execution/run-store.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { observeExecutions, observedExecution } from './fixtures/execution-observer.js';
import { completedSource } from './fixtures/illustration.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-store-domains-'));
  directories.push(directory);
  const store = new Store(join(directory, 'app.sqlite'));
  stores.push(store);
  return store;
}

function createRunSnapshot(store: Store, chatId: string, request: string) {
  const profile = store.product.snapshot(chatId);
  return (selected: ReturnType<Store['chat']>) => ({
    chatId,
    parentRevision: selected.headRevision,
    settingsRevision: selected.settingsRevision,
    settings: selected.settings,
    request,
    history: store.history(selected.headRevision),
    profile,
    resources: store.product.resources(chatId, profile),
  });
}

describe('Store domain decomposition (RunStore, JobStore, SourceStore)', () => {
  test('exposes RunStore, JobStore, and SourceStore with facade parity', () => {
    const store = createStore();
    expect(store.runs).toBeInstanceOf(RunStore);
    expect(store.jobs).toBeInstanceOf(JobStore);
    expect(store.sources).toBeInstanceOf(SourceStore);

    const chat = createFixtureChat(store, 'Facade Parity');
    const source = completedSource(store, chat.id, 'First paragraph.\n\nSecond paragraph.');
    const job = store.requestTranslation(source.id);

    expect(store.sources.get(source.id)).toEqual(store.source(source.id));
    expect(store.sources.metadata(source.id)).toEqual(store.sourceMetadata(source.id));
    expect(store.sources.listForChat(chat.id)).toEqual([store.source(source.id)]);
    expect(store.runs.get(source.runId)).toEqual(store.run(source.runId));
    expect(store.runs.listForChat(chat.id)).toEqual([store.run(source.runId)]);
    expect(store.jobs.get(job.id)).toEqual(store.job(job.id));
    expect(store.jobs.queued()).toEqual([job.id]);
    expect(store.detail(chat.id).jobs.map((item) => item.id)).toEqual([job.id]);
  });

  test('publishes Store.changed strictly post-commit and drops notifications on rollback across RunStore, JobStore, and SourceStore', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Post Commit Domain Stores');
    const observed: (string | null)[] = [];
    let firedInsideTransaction = false;

    store.observeChanges((chatId) => {
      if (store.db.isTransaction) firedInsideTransaction = true;
      observed.push(chatId);
    });

    expect(() =>
      store.transaction(() => {
        const current = store.chat(chat.id);
        store.runs.createInTransaction(
          chat.id,
          {
            request: 'Rolled back run',
            expectedRevision: current.headRevision,
            expectedSettingsRevision: current.settingsRevision,
            idempotencyKey: randomUUID(),
          },
          createRunSnapshot(store, chat.id, 'Rolled back run')
        );
        throw new Error('rollback run');
      })
    ).toThrow('rollback run');
    expect(observed).toEqual([]);
    expect(store.runs.listForChat(chat.id)).toEqual([]);

    const current = store.chat(chat.id);
    const { run } = store.runs.create(
      chat.id,
      {
        request: 'Committed run',
        expectedRevision: current.headRevision,
        expectedSettingsRevision: current.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      createRunSnapshot(store, chat.id, 'Committed run')
    );
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    expect(store.runs.start(run.id)).toBe(true);
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    const source = store.runs.complete(run.id, 'A quiet scene by the harbor.', {
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 20,
      costUsd: null,
    });
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    expect(() =>
      store.transaction(() => {
        store.sources.edit(source.id, {
          text: 'Rolled back edit',
          expectedRevision: 0,
        });
        throw new Error('rollback source edit');
      })
    ).toThrow('rollback source edit');
    expect(observed).toEqual([]);
    expect(store.sources.get(source.id).text).toBe('A quiet scene by the harbor.');

    const edited = store.sources.edit(source.id, {
      text: 'Committed edit',
      expectedRevision: 0,
    });
    expect(edited.editRevision).toBe(1);
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    const job = store.jobs.requestTranslation(source.id);
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    expect(() =>
      store.transaction(() => {
        const claimed = store.jobs.claim(job.id, 'worker-1', { step: 'rollback' });
        expect(claimed?.status).toBe('running');
        throw new Error('rollback job claim');
      })
    ).toThrow('rollback job claim');
    expect(observed).toEqual([]);
    expect(store.jobs.get(job.id).status).toBe('queued');

    const claimed = store.jobs.claim(job.id, 'worker-1', { step: 'commit' });
    expect(claimed?.status).toBe('running');
    expect(observed).toEqual([chat.id]);
    observed.length = 0;

    const cancelled = store.jobs.cancel(job.id);
    expect(cancelled.status).toBe('cancelled');
    expect(observed).toEqual([chat.id]);
    expect(firedInsideTransaction).toBe(false);
  });

  test('enforces transaction boundary on RunStore and JobStore recovery hooks', () => {
    const store = createStore();
    expect(() => store.runs.recoverInTransaction()).toThrow('TRANSACTION_REQUIRED');
    expect(() => store.jobs.recoverInTransaction()).toThrow('TRANSACTION_REQUIRED');

    const chat = createFixtureChat(store, 'Recovery Boundary');
    const current = store.chat(chat.id);
    const { run } = store.runs.create(
      chat.id,
      {
        request: 'In-flight run',
        expectedRevision: current.headRevision,
        expectedSettingsRevision: current.settingsRevision,
        idempotencyKey: randomUUID(),
      },
      createRunSnapshot(store, chat.id, 'In-flight run')
    );
    store.runs.start(run.id);

    const observed: (string | null)[] = [];
    let firedInsideTransaction = false;
    store.observeChanges((chatId) => {
      if (store.db.isTransaction) firedInsideTransaction = true;
      observed.push(chatId);
    });

    expect(store.recover()).toEqual([]);
    expect(store.runs.get(run.id).status).toBe('interrupted');
    expect(firedInsideTransaction).toBe(false);
    expect(observed).toEqual([chat.id]);
  });

  test('enforces TRANSACTION_REQUIRED on all *InTransaction methods across Store, RunStore, and JobStore', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Tx Guards');
    const current = store.chat(chat.id);
    const command = {
      request: 'Outside transaction',
      expectedRevision: current.headRevision,
      expectedSettingsRevision: current.settingsRevision,
      idempotencyKey: randomUUID(),
    };
    const snapshot = createRunSnapshot(store, chat.id, command.request);
    const usage = { modelCalls: 1, inputTokens: 5, outputTokens: 10, costUsd: null };

    expect(() => store.createChatInTransaction('Outside tx')).toThrow('TRANSACTION_REQUIRED');
    expect(() => store.createRunInTransaction(chat.id, command, snapshot)).toThrow(
      'TRANSACTION_REQUIRED'
    );
    expect(() => store.runs.createInTransaction(chat.id, command, snapshot)).toThrow(
      'TRANSACTION_REQUIRED'
    );
    expect(() => store.completeRunInTransaction('run-id', 'Scene text', usage)).toThrow(
      'TRANSACTION_REQUIRED'
    );
    expect(() => store.runs.completeInTransaction('run-id', 'Scene text', usage)).toThrow(
      'TRANSACTION_REQUIRED'
    );
    expect(() => store.releaseEndedRunInTransaction('run-id')).toThrow('TRANSACTION_REQUIRED');
    expect(() => store.runs.releaseEndedInTransaction('run-id')).toThrow('TRANSACTION_REQUIRED');
    expect(() => store.runs.recoverInTransaction()).toThrow('TRANSACTION_REQUIRED');
    expect(() => store.jobs.recoverInTransaction()).toThrow('TRANSACTION_REQUIRED');
  });

  test('observeExecutions captures both store.completeRun and store.runs.complete as well as ended releases', () => {
    const store = createStore();
    observeExecutions(store);
    const chat = createFixtureChat(store, 'Observe Both Paths');
    const usage = { modelCalls: 1, inputTokens: 12, outputTokens: 24, costUsd: null };

    const sampleInput = (task: string) => ({
      role: 'main' as const,
      contract: 'test-contract',
      task,
      facts: [],
      history: [],
      catalog: [],
      prefetch: [],
      tools: ['agents.read'],
      results: [],
    });
    const sampleTool = (callId: string) => ({
      callId,
      name: 'agents.read',
      args: { target: callId },
      result: { ok: true },
      denied: false,
    });

    const createStartedRun = (request: string) => {
      const current = store.chat(chat.id);
      const { run } = store.runs.create(
        chat.id,
        {
          request,
          expectedRevision: current.headRevision,
          expectedSettingsRevision: current.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        createRunSnapshot(store, chat.id, request)
      );
      store.runs.start(run.id);
      store.runs.input(run.id, sampleInput(request));
      store.runs.tool(run.id, sampleTool(`call-${run.id}`));
      return run;
    };

    const facadeRun = createStartedRun('Via store.completeRun');
    store.completeRun(facadeRun.id, 'First completed scene.', usage);
    expect(store.run(facadeRun.id).snapshot.settled).toBe(true);
    expect(store.run(facadeRun.id).inputs).toEqual([]);
    const observedFacade = observedExecution(store, facadeRun.id);
    expect(observedFacade.snapshot.settled).toBeUndefined();
    expect(observedFacade.inputs).toEqual([sampleInput('Via store.completeRun')]);
    expect(observedFacade.toolEvents).toHaveLength(1);

    const directRun = createStartedRun('Via store.runs.complete');
    store.runs.complete(directRun.id, 'Second completed scene.', usage);
    expect(store.run(directRun.id).snapshot.settled).toBe(true);
    expect(store.run(directRun.id).inputs).toEqual([]);
    const observedDirect = observedExecution(store, directRun.id);
    expect(observedDirect.snapshot.settled).toBeUndefined();
    expect(observedDirect.inputs).toEqual([sampleInput('Via store.runs.complete')]);
    expect(observedDirect.toolEvents).toHaveLength(1);

    const failedRun = createStartedRun('Via store.runs.finish');
    store.runs.finish(failedRun.id, 'failed', 'synthetic failure');
    expect(store.run(failedRun.id).snapshot.settled).toBe(true);
    const observedFailed = observedExecution(store, failedRun.id);
    expect(observedFailed.snapshot.settled).toBeUndefined();
    expect(observedFailed.inputs).toEqual([sampleInput('Via store.runs.finish')]);
  });

  test('executes constant O(1) SQL statements in store.detail() regardless of scene and translation count with 1:1 entity parity', () => {
    const buildTranslatedChat = (store: Store, title: string, sceneCount: number) => {
      const chat = createFixtureChat(store, title);
      for (let i = 0; i < sceneCount; i++) {
        const source = completedSource(
          store,
          chat.id,
          `Scene ${i + 1} opening paragraph.\n\nScene ${i + 1} closing paragraph.`
        );
        const targetSource =
          i === 0
            ? store.sources.edit(source.id, {
                text: `Edited scene ${i + 1} opening.\n\nEdited scene ${i + 1} closing.`,
                expectedRevision: 0,
              })
            : source;
        const job = store.requestTranslation(targetSource.id);
        const claimed = store.claimJob(job.id, 'worker-1', { step: i });
        expect(claimed).not.toBeNull();
        expect(
          store.finishAuxiliary(claimed!.id, claimed!.generation, 'worker-1', {
            status: 'completed',
            result: {
              mock: false,
              sourceRevision: targetSource.id,
              sourceHash: targetSource.hash,
              text: `장면 ${i + 1} 첫 문단.\n\n장면 ${i + 1} 둘째 문단.`,
            },
            error: null,
          })
        ).toBe(true);
        if (i % 2 === 1) {
          store.retranslate(targetSource.id);
        }
      }
      const head = store.chat(chat.id);
      const { run: pendingRun } = store.runs.create(
        chat.id,
        {
          request: 'Pending scene with unsettled attempt',
          expectedRevision: head.headRevision,
          expectedSettingsRevision: head.settingsRevision,
          idempotencyKey: randomUUID(),
        },
        createRunSnapshot(store, chat.id, 'Pending scene with unsettled attempt')
      );
      store.runs.start(pendingRun.id);
      store.runs.input(pendingRun.id, {
        role: 'main',
        contract: 'test-contract',
        task: 'draft',
        facts: [],
        history: [],
        catalog: [],
        prefetch: [],
        tools: ['agents.read'],
        results: [],
      });
      store.runs.tool(pendingRun.id, {
        callId: `call-${pendingRun.id}`,
        name: 'agents.read',
        args: { scope: 'pending' },
        result: { ok: true },
        denied: false,
      });
      store.product.mockAttempt(chat.id, pendingRun.id, null, 'writer', { prompt: 'draft' });
      store.product.mockAttempt(chat.id, pendingRun.id, null, 'title', { prompt: 'ignored title' });
      return chat.id;
    };

    const smallStore = createStore();
    const smallChatId = buildTranslatedChat(smallStore, 'Two Scenes', 2);
    const smallUsage = { statements: 0, elapsedMs: 0 };
    const smallDetail = measureSql(smallUsage, () => smallStore.detail(smallChatId));

    const largeStore = createStore();
    const largeChatId = buildTranslatedChat(largeStore, 'Twelve Scenes', 12);
    const largeUsage = { statements: 0, elapsedMs: 0 };
    const largeDetail = measureSql(largeUsage, () => largeStore.detail(largeChatId));

    expect(smallDetail.sources).toHaveLength(2);
    expect(largeDetail.sources).toHaveLength(12);
    expect(largeDetail.runs).toHaveLength(13);
    expect(largeDetail.jobs).toHaveLength(12);
    expect(largeDetail.jobs.filter((job) => job.previousResult !== undefined)).toHaveLength(6);
    expect(largeUsage.statements).toBe(smallUsage.statements);
    expect(largeUsage.statements).toBeLessThanOrEqual(20);

    expect(largeDetail.sources).toEqual(
      largeDetail.sources.map((source) => largeStore.source(source.id))
    );
    expect(largeDetail.runs).toEqual(largeDetail.runs.map((run) => largeStore.run(run.id)));
    expect(largeDetail.jobs).toEqual(largeDetail.jobs.map((job) => largeStore.job(job.id)));
    expect(largeDetail.runs.at(-1)?.usage.modelCalls).toBe(1);
  });

  test('JobStore.listForChat filters corrupt completed artifacts and invalid previousResult identically to single-row reads', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Job Validation Parity');
    const sourceA = completedSource(store, chat.id, 'Source A content.');
    const sourceB = completedSource(store, chat.id, 'Source B content.');

    const jobA = store.requestTranslation(sourceA.id);
    const claimedA = store.claimJob(jobA.id, 'worker-1', {})!;
    store.finishAuxiliary(claimedA.id, claimedA.generation, 'worker-1', {
      status: 'completed',
      result: {
        mock: false,
        sourceRevision: sourceA.id,
        sourceHash: sourceA.hash,
        text: '장면 A 번역',
      },
      error: null,
    });
    store.db.prepare('UPDATE job_results SET result=? WHERE job_id=?').run(
      JSON.stringify({
        mock: false,
        sourceRevision: sourceA.id,
        sourceHash: '0'.repeat(64),
        text: 'corrupt hash',
      }),
      jobA.id
    );

    const jobB = store.requestTranslation(sourceB.id);
    const claimedB = store.claimJob(jobB.id, 'worker-1', {})!;
    store.finishAuxiliary(claimedB.id, claimedB.generation, 'worker-1', {
      status: 'completed',
      result: {
        mock: false,
        sourceRevision: sourceB.id,
        sourceHash: sourceB.hash,
        text: '장면 B 번역',
      },
      error: null,
    });
    const retranslatedB = store.retranslate(sourceB.id);
    store.db.prepare('UPDATE job_results SET result=? WHERE job_id=?').run(
      JSON.stringify({
        mock: false,
        sourceRevision: sourceB.id,
        sourceHash: '0'.repeat(64),
        text: 'corrupt previous hash',
      }),
      jobB.id
    );

    const listed = store.jobs.listForChat(chat.id);
    expect(listed.map((job) => job.id)).toEqual([retranslatedB.id]);
    expect(listed[0].previousResult).toBeUndefined();
    expect(listed[0]).toEqual(store.job(retranslatedB.id));
  });
});
