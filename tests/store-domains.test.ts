import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { SourceStore } from '../server/chat/source-store.js';
import { JobStore } from '../server/execution/job-store.js';
import { RunStore } from '../server/execution/run-store.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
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
});
