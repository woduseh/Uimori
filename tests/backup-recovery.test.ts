import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Chat, Run } from '../core/types.js';
import type { BackupStatus } from '../core/backups.js';
import { illustrationJob } from '../server/illustration/illustrations.js';
import { fixtureSettings, reserveIllustration } from './fixtures/illustration.js';
import { createApp } from '../server/app.js';
import { Store } from '../server/store.js';
import { setFixtureModelRoutes } from './fixtures/chat.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { api, command, completed, detail, until } from './fixtures/server-http.js';
import { chatWithSource, queued } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

async function workspace(dbPath: string) {
  const app = await createApp({
    dbPath,
    buildId: 'backup-recovery',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(() => app.close());
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url };
}

async function fixture(hold?: Promise<void>) {
  const root = createTestDirectory('uimori-replay-');
  onTestFinished(root.remove);
  const provider = await loopbackProvider(async (request, response) => {
    await hold;
    await writeSse(response, [
      {
        type: 'text_delta',
        delta:
          JSON.parse(request.body).role === 'translation'
            ? '작은 등불이 바람에 흔들렸다.'
            : 'A lantern swung in the evening breeze.',
      },
      { type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: null },
      { type: 'done', reason: 'stop' },
    ]);
  });
  onTestFinished(provider.close);
  const path = (name: string) => join(root.directory, name, 'app.sqlite');
  const { app, url } = await workspace(path('original'));
  const connection = await api(url, '/api/connections', {
    title: 'Restored provider',
    protocol: 'fixture-sse-v1',
    endpoint: provider.endpoint,
    enabled: true,
  });
  const model = await api(url, '/api/model-presets', {
    title: 'Synthetic writer',
    connectionId: connection.id,
    modelId: 'fixture',
    tokenizer: 'gemini-gemma4',
    inputTokenLimit: 65536,
    maxOutputTokens: 2048,
    temperature: null,
  });
  await setFixtureModelRoutes(app, { main: { id: model.id }, translation: { id: model.id } });
  async function save(name: string, endpoint = '/api/backup') {
    const response = await fetch(url + endpoint);
    expect(response.status).toBe(200);
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), Buffer.from(await response.arrayBuffer()));
    return path(name);
  }
  return { app, url, save, provider };
}

test('a portable snapshot does not resend an in-flight generation or replay a saved scene', async () => {
  let release!: () => void;
  const { url, save, provider } = await fixture(
    new Promise<void>((resolve) => {
      release = resolve;
    })
  );
  onTestFinished(release);
  const chat = await api<Chat>(url, '/api/chats', { title: 'Backup at a provider boundary' });
  const path = `/api/chats/${chat.id}/runs`;
  const request = command(chat);
  const run = await api<Run>(url, path, request);
  await until(
    async () => provider.requests.length,
    (count) => count === 1
  );
  const busy = await save('running');
  release();
  const original = await completed(url, run.id);
  const done = await save('completed');
  for (const [file, status] of [
    [busy, 'interrupted'],
    [done, 'completed'],
  ] as const) {
    for (let boot = 0; boot < 2; boot++) {
      const copy = await workspace(file);
      expect(await api(copy.url, path, request)).toMatchObject({
        id: run.id,
        status,
        sourceRevision: status === 'completed' ? original.sourceRevision : null,
      });
      await api(copy.url, path, { ...request, request: 'Different command' }, 'POST', 409);
      const restored = await detail(copy.url, chat);
      expect(restored.runs).toHaveLength(1);
      expect(restored.sources).toHaveLength(status === 'completed' ? 1 : 0);
      expect(
        copy.app.store.db.prepare('SELECT status FROM attempts WHERE run_id=?').all(run.id)
      ).toEqual([{ status }]);
      await copy.app.close();
    }
  }
  expect(provider.requests).toHaveLength(1);
});

test('a restart drains pending work, but restored downloads do not repeat it', async () => {
  const { app, url, save, provider } = await fixture();
  const { source } = chatWithSource(app.store);
  const translation = app.store.requestTranslation(source.id);
  const image = reserveIllustration(app.store, source, 'manual', {
    settings: fixtureSettings(),
    testMode: true,
  });
  const file = await save('portable');
  await api(url, '/api/backups', {}, 'POST', 202);
  const saved = await until(
    () => api<BackupStatus>(url, '/api/backups'),
    (state) => state.status === 'idle'
  );
  const automaticFile = await save('scheduled', `/api/backups/${saved.backups[0].id}/download`);
  await app.close();

  const original = await workspace(app.store.path);
  await until(
    async () => original.app.store.job(translation.id),
    (job) => job.status === 'completed'
  );
  await until(
    async () => illustrationJob(original.app.store, image.id),
    (job) => job.status === 'completed'
  );
  await original.app.close();
  expect(provider.requests).toHaveLength(1);
  for (const path of [file, automaticFile]) {
    const copy = await workspace(path);
    expect(copy.app.store.job(translation.id).status).toBe('interrupted');
    expect(illustrationJob(copy.app.store, image.id).status).toBe('interrupted');
    await copy.app.close();
    expect(provider.requests).toHaveLength(1);
  }
  const reopened = await workspace(file);
  const retry = await api(reopened.url, `/api/jobs/${translation.id}/retry`, {});
  await until(
    async () => reopened.app.store.job(retry.id),
    (job) => job.status === 'completed'
  );
  expect(provider.requests).toHaveLength(2);
});

test('an in-flight Batch is resumable only on the original, never on a snapshot copy', async () => {
  const { app, save, provider } = await fixture();
  const { chat, source } = chatWithSource(app.store);
  const run = queued(app.store, chat.id);
  app.store.startRun(run.id);
  const job = app.store.requestTranslation(source.id);
  app.store.claimJob(job.id, 'test-worker', {});
  const ids = [];
  for (const kind of ['run', 'job'] as const) {
    const runId = kind === 'run' ? run.id : null;
    const jobId = kind === 'job' ? job.id : null;
    const id = app.store.product.startAttempt(chat.id, runId, jobId, {
      connectionId: 'batch',
      protocol: 'anthropic-messages-v1',
      role: kind === 'run' ? 'main' : 'translation',
      modelId: 'synthetic',
      method: 'POST',
      url: provider.endpoint,
      headers: {},
      body: {},
      bodySha256: 'request',
      stablePrefixSha256: 'prefix',
      executionMode: 'batch',
    });
    ids.push(id);
    const now = new Date().toISOString();
    app.store.db
      .prepare(`INSERT INTO provider_batches
      (attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,created_at,updated_at)
      VALUES(?,?,?,?,'anthropic-messages-v1',0,?,?,'request','in_progress',?,?)`)
      .run(id, kind, runId, jobId, kind, id, now, now);
  }
  const file = await save('batch');
  expect(app.store.recover()).toEqual([run.id]);
  expect(app.store.job(job.id).status).toBe('queued');
  const restored = new Store(file);
  onTestFinished(() => restored.close());
  expect(restored.recover()).toEqual([]);
  expect(restored.run(run.id).status).toBe('interrupted');
  expect(restored.job(job.id).status).toBe('interrupted');
  for (const id of ids) {
    expect(restored.db.prepare('SELECT status FROM attempts WHERE id=?').get(id)).toEqual({
      status: 'interrupted',
    });
  }
  expect(provider.requests).toHaveLength(0);
});

test('a failed first recovery keeps the backup boundary for the next boot only', async () => {
  const { app, save } = await fixture();
  const { source, chat } = chatWithSource(app.store);
  const other = chatWithSource(app.store);
  app.store.event(chat.id, 'chat.title.deferred', source.runId);
  app.store.event(other.chat.id, 'chat.title.deferred', other.source.runId);
  app.store.event(other.chat.id, 'chat.title.generated', other.source.runId);
  const job = app.store.requestTranslation(source.id);
  const now = new Date().toISOString();
  app.store.db
    .prepare(`INSERT INTO context_jobs
    (id,chat_id,request_key,command,status,snapshot,created_at,updated_at)
    VALUES('pending',?,'context','{}','queued','{}',?,?)`)
    .run(chat.id, now, now);
  const copy = new Store(await save('retry-recovery'));
  onTestFinished(() => copy.close());
  const context = copy.db.prepare("SELECT status FROM context_jobs WHERE id='pending'");
  copy.db.exec(`CREATE TEMP TRIGGER fail_recovery BEFORE UPDATE ON jobs BEGIN
    SELECT RAISE(ABORT, 'synthetic recovery failure'); END`);
  expect(() => copy.recover()).toThrow('synthetic recovery failure');
  expect(copy.job(job.id).status).toBe('queued');
  expect(context.get()).toEqual({ status: 'queued' });
  copy.db.exec('DROP TRIGGER fail_recovery');
  copy.recover();
  expect(context.get()).toEqual({ status: 'interrupted' });
  expect(copy.job(job.id).status).toBe('interrupted');
  expect(
    copy.db.prepare("SELECT entity_id FROM events WHERE kind='chat.title.failed'").all()
  ).toEqual([{ entity_id: source.runId }]);

  const fresh = copy.requestTranslation(other.source.id);
  copy.recover();
  expect(copy.job(fresh.id).status).toBe('queued');
});
