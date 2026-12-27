import Fastify from 'fastify';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { createApp, type App } from '../server/app.js';
import { maintenanceState, setMaintenance, maintenanceRoutes } from '../server/db/maintenance.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

const owned: { app: App; directory: string }[] = [];
afterEach(async () => {
  for (const { app, directory } of owned.splice(0).reverse()) {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function boot(
  options: { maintenance?: boolean; directory?: string; testMode?: boolean } = {}
) {
  const directory =
    options.directory ?? (await mkdtemp(join(await realpath(tmpdir()), 'uimori-maintenance-')));
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    acp: { executable: join(directory, 'missing-agy') },
    buildId: 'maintenance-test',
    testMode: options.testMode,
    ...(options.maintenance ? { maintenance: true } : {}),
  });
  owned.push({ app, directory });
  await app.ready();
  return { app, directory };
}

test('a closed gate blocks new writes, keeps reads and cancellation, and survives a restart', async () => {
  const { app, directory } = await boot();
  const chat = createFixtureChat(app.store, 'Maintenance fixture');
  const opened = await app.inject({ method: 'GET', url: '/api/maintenance' });
  expect(opened.json()).toMatchObject({ status: 'open', epoch: 0, forcedClosed: false });
  expect((await app.inject({ method: 'GET', url: '/api/session' })).json()).toMatchObject({
    maintenance: { status: 'open', epoch: 0, forcedClosed: false },
  });

  const closed = await app.inject({
    method: 'POST',
    url: '/api/maintenance',
    payload: { status: 'closed', reason: 'update' },
  });
  expect(closed.json()).toMatchObject({ status: 'closed', epoch: 1, reason: 'update' });

  expect((await app.inject({ method: 'GET', url: '/api/session' })).json().maintenance).toEqual({
    status: 'closed',
    epoch: 1,
    reason: 'update',
    updatedAt: expect.any(String),
    forcedClosed: false,
  });
  const write = await app.inject({
    method: 'POST',
    url: `/api/chats/${chat.id}/runs`,
    payload: {
      request: 'Blocked while closed.',
      expectedRevision: null,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'maintenance-blocked',
    },
  });
  expect(write.statusCode).toBe(503);
  expect(write.json()).toEqual({ code: 'MAINTENANCE_CLOSED' });
  expect(app.store.db.prepare('SELECT COUNT(*) AS count FROM runs').get()).toEqual({ count: 0 });

  const read = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}` });
  expect(read.statusCode).toBe(200);
  const search = await app.inject({
    method: 'POST',
    url: '/api/search',
    payload: { query: 'fixture', scope: 'workspace', kinds: ['original'] },
  });
  expect(search.statusCode, search.body).toBe(200);
  const cancel = await app.inject({ method: 'POST', url: '/api/runs/missing-run/cancel' });
  expect(cancel.statusCode).not.toBe(503);

  await app.close();
  owned.splice(
    owned.findIndex((item) => item.app === app),
    1
  );
  const reopened = await boot({ directory });
  expect(
    (await reopened.app.inject({ method: 'GET', url: '/api/maintenance' })).json()
  ).toMatchObject({ status: 'closed', epoch: 1 });
  const stillBlocked = await reopened.app.inject({
    method: 'POST',
    url: `/api/chats/${chat.id}/runs`,
    payload: {
      request: 'Still blocked.',
      expectedRevision: null,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'maintenance-blocked-2',
    },
  });
  expect(stillBlocked.statusCode).toBe(503);

  const reopenedGate = await reopened.app.inject({
    method: 'POST',
    url: '/api/maintenance',
    payload: { status: 'open' },
  });
  expect(reopenedGate.json()).toMatchObject({ status: 'open', epoch: 1 });
  expect(maintenanceState(reopened.app.store)).toMatchObject({ status: 'open', epoch: 1 });
  const accepted = await reopened.app.inject({
    method: 'POST',
    url: `/api/chats/${chat.id}/runs`,
    payload: {
      request: 'Accepted after reopening.',
      expectedRevision: null,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'maintenance-accepted',
    },
  });
  expect(accepted.statusCode).not.toBe(503);
});

test('automatic work queued while admission is closed resumes when it opens', async () => {
  const { app } = await boot({ testMode: true });
  const chat = createFixtureChat(app.store, 'Deferred translation');
  const settings = await app.inject({
    method: 'PATCH',
    url: `/api/chats/${chat.id}/settings`,
    payload: {
      ...chat.settings,
      autoTranslate: true,
      expectedSettingsRevision: chat.settingsRevision,
    },
  });
  expect(settings.statusCode).toBe(200);
  app.controls.hold('run');
  const run = await app.inject({
    method: 'POST',
    url: `/api/chats/${chat.id}/runs`,
    payload: {
      request: 'A synthetic scene.',
      expectedRevision: null,
      expectedSettingsRevision: settings.json().settingsRevision,
      idempotencyKey: 'deferred-translation',
    },
  });
  expect(run.statusCode).toBe(200);
  await until(() => app.controls.snapshot().waiting.run === 1);
  await app.inject({ method: 'POST', url: '/api/maintenance', payload: { status: 'closed' } });
  app.controls.release('run');
  await until(() =>
    Boolean(app.store.db.prepare("SELECT 1 FROM jobs WHERE status='queued'").get())
  );
  expect(app.store.db.prepare("SELECT status FROM jobs WHERE kind='translation'").get()).toEqual({
    status: 'queued',
  });
  await app.inject({ method: 'POST', url: '/api/maintenance', payload: { status: 'open' } });
  await until(() =>
    Boolean(app.store.db.prepare("SELECT 1 FROM jobs WHERE status='completed'").get())
  );
  expect(
    app.store.db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='translation'").get()
  ).toEqual({ n: 1 });
});

test('forced maintenance boot leaves queued auxiliary recovery untouched', async () => {
  const { app, directory } = await boot();
  const chat = createFixtureChat(app.store, 'Pending job');
  const s1 = completedSource(app.store, chat.id, 'Scene 1');
  const job = app.store.requestTranslation(s1.id);
  const now = new Date().toISOString();
  app.store.db
    .prepare("UPDATE jobs SET status='running',owner='prev-worker' WHERE id=?")
    .run(job.id);
  app.store.db
    .prepare(
      `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at,usage_kind)
       VALUES('att-maint',?,NULL,?,'translation','c-maint','m-maint','sent','{}',?,'translation')`
    )
    .run(chat.id, job.id, now);
  await app.close();
  owned.splice(
    owned.findIndex((item) => item.app === app),
    1
  );
  const candidate = await boot({ directory, maintenance: true });
  expect(candidate.app.store.job(job.id).status).toBe('running');
  await candidate.app.close();
  owned.splice(
    owned.findIndex((item) => item.app === candidate.app),
    1
  );
  const normal = await boot({ directory });
  expect(normal.app.store.job(job.id).status).toBe('interrupted');
});

test('a persisted closed gate holds recovered Batch execution until reopening', async () => {
  const { app, directory } = await boot({ testMode: true });
  const chat = createFixtureChat(app.store, 'Batch recovery');
  const profile = app.store.profiles.snapshot(chat.id);
  const run = app.store.createRun(
    chat.id,
    {
      request: 'Resume the scene',
      expectedRevision: null,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'batch-recovery',
    },
    () => ({
      chatId: chat.id,
      parentRevision: null,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: 'Resume the scene',
      history: [],
      resources: app.store.profiles.resources(chat.id, profile),
      profile,
    })
  ).run;
  app.store.startRun(run.id);
  const attempt = app.store.attempts.start(chat.id, run.id, null, {
    connectionId: 'anthropic',
    protocol: 'anthropic-messages-v1',
    role: 'main',
    modelId: 'fixture',
    method: 'POST',
    url: 'https://example.test/v1/messages/batches',
    headers: {},
    body: {},
    bodySha256: 'batch-request',
    stablePrefixSha256: 'stable',
    executionMode: 'batch',
  });
  const now = new Date().toISOString();
  app.store.db
    .prepare(`INSERT INTO provider_batches
    (attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,created_at,updated_at)
    VALUES(?,'run',?,NULL,'anthropic-messages-v1',0,?,?,?,'in_progress',?,?)`)
    .run(attempt, run.id, 'batch-1', attempt, 'batch-request', now, now);
  setMaintenance(app.store, { closed: true, reason: 'restart' });
  await app.close();
  owned.splice(
    owned.findIndex((item) => item.app === app),
    1
  );

  const restarted = await boot({ directory, testMode: true });
  restarted.app.controls.hold('run');
  await restarted.app.listen({ host: '127.0.0.1', port: 0 });
  expect(restarted.app.store.run(run.id).status).toBe('queued');
  expect((await restarted.app.inject('/api/maintenance')).json().activeWork).toBe(0);
  await restarted.app.inject({
    method: 'POST',
    url: '/api/maintenance',
    payload: { status: 'open' },
  });
  await until(() => restarted.app.controls.snapshot().waiting.run === 1);
  expect(restarted.app.store.run(run.id).status).toBe('running');
  expect(
    restarted.app.store.db
      .prepare('SELECT count(*) AS n FROM provider_batches WHERE run_id=?')
      .get(run.id)
  ).toEqual({ n: 1 });
  restarted.app.controls.release('run');
});

async function until(condition: () => boolean) {
  await vi.waitFor(
    () => {
      expect(condition()).toBe(true);
    },
    { timeout: 5000, interval: 10 }
  );
}

test('closing admission waits for previously admitted HTTP writes and releases failed writes', async () => {
  const { app } = await boot();
  const http = Fastify();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  http.post('/slow-write', async () => {
    entered();
    await barrier;
    return { saved: true };
  });
  http.post('/failed-write', async () => {
    throw new Error('synthetic write failed');
  });
  maintenanceRoutes(http, app.store, { forcedClosed: false, activeWork: () => 0 });
  const pending = http.inject({ method: 'POST', url: '/slow-write' }).then((response) => response);
  await started;
  try {
    const closed = await http.inject({
      method: 'POST',
      url: '/api/maintenance',
      payload: { status: 'closed', reason: 'oracle:test' },
    });
    expect(closed.json()).toMatchObject({ status: 'closed', activeWork: 1 });
    expect((await http.inject({ method: 'POST', url: '/slow-write' })).statusCode).toBe(503);
    release();
    await pending;
    expect((await http.inject('/api/maintenance')).json().activeWork).toBe(0);
    await http.inject({ method: 'POST', url: '/api/maintenance', payload: { status: 'open' } });
    expect((await http.inject({ method: 'POST', url: '/failed-write' })).statusCode).toBe(500);
    expect((await http.inject('/api/maintenance')).json().activeWork).toBe(0);
  } finally {
    release();
    await pending;
    await http.close();
  }
});

test('aborted HTTP writes stay counted while the handler runs and release once server work ends', async () => {
  const { app } = await boot();
  const http = Fastify();
  let releaseHandler!: () => void;
  let enteredHandler!: () => void;
  const handlerStarted = new Promise<void>((resolve) => {
    enteredHandler = resolve;
  });
  const handlerBarrier = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  let releasePreHook!: () => void;
  let enteredPreHook!: () => void;
  const preHookStarted = new Promise<void>((resolve) => {
    enteredPreHook = resolve;
  });
  const preHookBarrier = new Promise<void>((resolve) => {
    releasePreHook = resolve;
  });
  let releaseStream!: () => void;
  let streamStarted!: () => void;
  const streaming = new Promise<void>((resolve) => {
    streamStarted = resolve;
  });
  const streamBarrier = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  http.addHook('onRequest', async (request) => {
    if (request.url === '/slow-auth-write') {
      enteredPreHook();
      await preHookBarrier;
    }
  });
  http.post('/slow-write', async () => {
    enteredHandler();
    await handlerBarrier;
    return { saved: true };
  });
  http.post('/slow-auth-write', async () => ({ saved: true }));
  http.post('/stream-write', async (_request, reply) => {
    const stream = new Readable({ read() {} });
    stream.push('part-1\n');
    streamStarted();
    void streamBarrier.then(() => {
      if (!stream.destroyed) {
        stream.push('part-2\n');
        stream.push(null);
      }
    });
    return reply.type('text/plain').send(stream);
  });
  maintenanceRoutes(http, app.store, { forcedClosed: false, activeWork: () => 0 });
  await http.listen({ host: '127.0.0.1', port: 0 });
  const address = http.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const readActiveWork = async () =>
    ((await http.inject('/api/maintenance')).json() as { activeWork: number }).activeWork;
  try {
    // 1. Client disconnects while the write handler is still executing.
    const midHandler = net.connect(port, '127.0.0.1');
    midHandler.write(
      'POST /slow-write HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}'
    );
    await handlerStarted;
    expect(await readActiveWork()).toBe(1);
    midHandler.destroy();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await readActiveWork()).toBe(1);
    releaseHandler();
    await vi.waitFor(async () => expect(await readActiveWork()).toBe(0), { timeout: 5000 });

    // 2. Client disconnects mid-body upload before the handler runs.
    const midBody = net.connect(port, '127.0.0.1');
    midBody.write(
      'POST /slow-write HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{"part":'
    );
    await vi.waitFor(async () => expect(await readActiveWork()).toBe(1), { timeout: 5000 });
    midBody.destroy();
    await vi.waitFor(async () => expect(await readActiveWork()).toBe(0), { timeout: 5000 });

    // 3. Client disconnects mid-body while an earlier async onRequest hook is still pending.
    const duringHook = net.connect(port, '127.0.0.1');
    duringHook.write(
      'POST /slow-auth-write HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{"part":'
    );
    await preHookStarted;
    duringHook.destroy();
    await new Promise((resolve) => setTimeout(resolve, 60));
    releasePreHook();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await readActiveWork()).toBe(0);

    // 4. Client disconnects while a streaming response is flushing after onSend.
    const midStream = net.connect(port, '127.0.0.1');
    midStream.write('POST /stream-write HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n');
    await streaming;
    expect(await readActiveWork()).toBe(1);
    midStream.destroy();
    await vi.waitFor(async () => expect(await readActiveWork()).toBe(0), { timeout: 5000 });
  } finally {
    releaseHandler();
    releasePreHook();
    releaseStream();
    await http.close();
  }
});
