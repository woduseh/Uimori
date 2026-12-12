import { observeExecutions, observedExecution } from './fixtures/execution-observer.js';
import { injectWithFixtureBot, fixtureBotInput } from './fixtures/chat.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createApp, type App } from '../server/app.js';
import type { Chat, ChatDetail, Run } from '../core/types.js';

const owned: { app?: App; directory: string }[] = [];
afterEach(async () => {
  for (const item of owned.reverse()) {
    await item.app?.close();
    const target = resolve(item.directory);
    const within = relative(resolve(tmpdir()), target);
    if (isAbsolute(within) || within.startsWith('..') || !basename(target).startsWith('서사 M0 '))
      throw new Error('Refusing cleanup outside owned test directory');
    await rm(target, { recursive: true, force: true });
  }
  owned.length = 0;
});
async function api<T = any>(
  url: string,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  expected = 200
): Promise<T> {
  if (
    path === '/api/chats' &&
    method === 'POST' &&
    expected === 200 &&
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    !Object.hasOwn(body, 'botId')
  ) {
    const owner = await api<{ id: string }>(url, '/api/content', fixtureBotInput());
    body = { ...body, botId: owner.id };
  }
  const response = await fetch(`${url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(expected);
  return value as T;
}
async function until<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeout = 5000
): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await read();
      expect(predicate(value), `Condition not met: ${JSON.stringify(value)}`).toBe(true);
      return value;
    },
    { timeout, interval: 10 }
  );
}
async function setup(testMode = true) {
  const directory = await mkdtemp(join(tmpdir(), '서사 M0 server '));
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    instanceId: randomUUID(),
    buildId: 'unit-integration',
    testMode,
  });
  owned.push({ app, directory });
  observeExecutions(app.store);
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const bot = fixtureBotInput('Synthetic M0 owner');
  bot.package.nativeRisu.card.character_book = {
    entries: [
      {
        keys: ['harbor'],
        comment: 'Synthetic harbor',
        content: 'A blue bell hangs beside the synthetic harbor.',
        enabled: true,
      },
    ],
  };
  bot.package.loreActivation = { mode: 'discoverable' };
  bot.package.nativeRisu.card.post_history_instructions = 'Leave the reader choice open.';
  bot.package.nativeRisu.card.system_prompt = 'RETIRED_CARD_SYSTEM_MUST_NOT_EXECUTE';
  const owner = await api<{ id: string }>(url, '/api/content', bot);
  const chat = await api<Chat>(url, '/api/chats', { title: '합성 항구', botId: owner.id });
  return { app, url, chat, directory };
}
const command = (chat: Chat, key = randomUUID()) => ({
  request: '작은 항구에서 장면을 이어줘.',
  expectedRevision: chat.headRevision,
  expectedSettingsRevision: chat.settingsRevision,
  idempotencyKey: key,
});
const detail = (url: string, chat: Chat) => api<ChatDetail>(url, `/api/chats/${chat.id}`);
const control = (url: string, body: unknown) => api(url, '/api/test/control', body);
const completed = (url: string, id: string) =>
  until(
    () => api<Run>(url, `/api/runs/${id}`),
    (run) => run.status === 'completed'
  );

describe('file SQLite HTTP runtime', () => {
  it('checks queued settings against the admitted snapshot and replays only the same accepted request', async () => {
    const { app, url, chat } = await setup();
    const path = `/api/chats/${chat.id}/runs`;
    const options = await api(url, `/api/chats/${chat.id}/options`);
    const queued = {
      ...command(chat),
      expectedProfileRevision: app.store.product.profile(chat.id).revision,
      expectedQueueOptions: {
        optionsRevision: options.revision,
        workspaceRevision: options.workspaceRevision,
      },
    };
    const stale = [
      { expectedSettingsRevision: queued.expectedSettingsRevision + 1 },
      { expectedProfileRevision: queued.expectedProfileRevision + 1 },
      {
        expectedQueueOptions: {
          ...queued.expectedQueueOptions,
          optionsRevision: options.revision + 1,
        },
      },
      {
        expectedQueueOptions: {
          ...queued.expectedQueueOptions,
          workspaceRevision: options.workspaceRevision + 1,
        },
      },
    ];
    for (const change of stale) {
      await api(url, path, { ...queued, ...change }, 'POST', 409);
      expect((await detail(url, chat)).runs).toHaveLength(0);
    }
    const run = await api<Run>(url, path, queued);
    await completed(url, run.id);
    expect((await api<Run>(url, path, queued)).id).toBe(run.id);
    await api(url, path, { ...queued, expectedQueueOptions: undefined }, 'POST', 409);
    expect((await detail(url, chat)).runs).toHaveLength(1);
  });

  it('keeps server shutdown distinct from user cancellation in the durable response stream', async () => {
    const { app, url, chat, directory } = await setup();
    await control(url, { action: 'hold', barrier: 'run' });
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(chat));
    expect(await api(url, `/api/response-streams/main/${run.id}`)).toMatchObject({
      status: 'running',
    });
    await app.close();
    const db = new DatabaseSync(join(directory, 'story.sqlite'), { readOnly: true });
    try {
      expect(
        db.prepare('SELECT status FROM response_stream_tasks WHERE task_id=?').get(run.id)
      ).toEqual({ status: 'interrupted' });
      expect(db.prepare('SELECT count(*) AS n FROM sources').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('F02 fixes snapshots, rejects stale revisions, and deduplicates a logical command', async () => {
    const { app, url, chat } = await setup();
    const other = await api<Chat>(url, '/api/chats', { title: '별도의 도시' });
    await control(url, { action: 'hold', barrier: 'run' });
    const cmd = command(chat);
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, cmd);
    const duplicate = await api<Run>(url, `/api/chats/${chat.id}/runs`, cmd);
    expect(duplicate.id).toBe(run.id);
    await api(url, `/api/chats/${chat.id}/runs`, { ...cmd, request: '달라진 요청' }, 'POST', 409);
    await api(url, `/api/chats/${chat.id}/runs`, command(chat), 'POST', 409);
    const changed = await api<Chat>(
      url,
      `/api/chats/${chat.id}/settings`,
      { expectedSettingsRevision: 1, ...chat.settings, maxCalls: 6 },
      'PATCH'
    );
    await api(
      url,
      `/api/chats/${chat.id}/settings`,
      { expectedSettingsRevision: 1, ...chat.settings },
      'PATCH',
      409
    );
    expect((await api<Run>(url, `/api/runs/${run.id}`)).snapshot.settings.maxCalls).toBe(8);
    const independent = await api<Run>(url, `/api/chats/${other.id}/runs`, command(other));
    await control(url, { action: 'release', barrier: 'run' });
    await completed(url, run.id);
    const finished = observedExecution(app.store, run.id);
    await completed(url, independent.id);
    expect(finished.snapshot.settings.maxCalls).toBe(8);
    expect(finished.snapshot.resources.every((resource) => resource.chatId === chat.id)).toBe(true);
    expect(observedExecution(app.store, independent.id).snapshot.settings.maxCalls).toBe(8);
    expect((await detail(url, other)).runs[0].inputs).toEqual([]);
    await api(url, `/api/chats/${chat.id}/runs`, command(changed), 'POST', 409);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 2 });
    expect(app.store.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  });

  it('F03 replays durable event IDs and keeps errors out of source; F04 enforces call budget and cancellation', async () => {
    const { app, url, chat } = await setup();
    app.controls.fixture = { mode: 'research' };
    const configured = await api<Chat>(
      url,
      `/api/chats/${chat.id}/settings`,
      { expectedSettingsRevision: 1, ...chat.settings, maxCalls: 2 },
      'PATCH'
    );
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(configured));
    const failed = await until(
      () => api<Run>(url, `/api/runs/${run.id}`),
      (value) => value.status === 'failed'
    );
    expect(failed.error).toBe('Model call budget exhausted');
    expect(failed.usage.modelCalls).toBe(2);
    expect(failed.inputs).toHaveLength(2);
    expect((await detail(url, chat)).sources).toHaveLength(0);
    const events = app.store.events(chat.id, 0) as { seq: number; kind: string }[];
    const cursor = events.find((event) => event.kind === 'run.queued')!.seq;
    const stream = await fetch(`${url}/api/events?chat=${encodeURIComponent(chat.id)}`, {
      headers: { 'Last-Event-ID': String(cursor) },
    });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let chunk = '';
    while (!chunk.includes('run.failed')) chunk += decoder.decode((await reader.read()).value);
    await reader.cancel();
    expect(chunk).toContain('run.failed');
    expect(chunk).not.toContain('run.queued');
    expect(chunk).toContain(`id: ${events.at(-1)!.seq}`);
    await control(url, { action: 'hold', barrier: 'run' });
    const cancelled = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(configured));
    await until(
      () => control(url, { action: 'hold', barrier: 'run' }),
      (value) => value.waiting.run === 1
    );
    expect((await api<Run>(url, `/api/runs/${cancelled.id}/cancel`, {})).status).toBe('cancelled');
    await control(url, { action: 'release', barrier: 'run' });
    expect((await api<Run>(url, `/api/runs/${cancelled.id}`)).inputs).toHaveLength(0);
    expect((await detail(url, chat)).sources).toHaveLength(0);
  });

  it('F05 rolls back source/run/job reservations together and honors snapshotted disabled jobs', async () => {
    const { app, url, chat } = await setup();
    await control(url, { action: 'fail-next', point: 'source-transaction', chatId: chat.id });
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(chat));
    const failed = await until(
      () => api<Run>(url, `/api/runs/${run.id}`),
      (value) => value.status === 'failed'
    );
    expect(failed.error).toContain('source-transaction');
    expect(failed.sourceRevision).toBeNull();
    const empty = await detail(url, chat);
    expect(empty.sources).toEqual([]);
    expect(empty.jobs).toEqual([]);
    expect(empty.chat.headRevision).toBeNull();
    const configured = await api<Chat>(
      url,
      `/api/chats/${chat.id}/settings`,
      { expectedSettingsRevision: 1, ...chat.settings },
      'PATCH'
    );
    const next = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(configured));
    await completed(url, next.id);
    expect((await detail(url, chat)).sources).toHaveLength(1);
    expect((await detail(url, chat)).jobs).toEqual([]);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM sources').get()).toEqual({ n: 1 });
  });

  it('F05 keeps delayed jobs on original revisions and retries result transactions without duplicate effects', async () => {
    const { app, url, chat: initial } = await setup();
    const chat = await api<Chat>(
      url,
      `/api/chats/${initial.id}/settings`,
      { expectedSettingsRevision: initial.settingsRevision, ...initial.settings },
      'PATCH'
    );
    await control(url, { action: 'hold', barrier: 'translation' });
    const first = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(chat));
    await completed(url, first.id);
    const original = await detail(url, chat);
    const source = original.sources[0];
    expect(original.jobs.some((job) => job.kind === 'translation')).toBe(false);
    await api(url, `/api/sources/${source.id}/translation`, {});
    await until(
      () => api(url, '/api/test/control'),
      (value) => value.waiting.translation === 1
    );
    const second = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(original.chat));
    await completed(url, second.id);
    const secondSource = (await detail(url, chat)).sources.find(
      (value) => value.runId === second.id
    )!;
    await api(url, `/api/sources/${secondSource.id}/translation`, {});
    await until(
      () => api(url, '/api/test/control'),
      (value) => value.waiting.translation === 2
    );
    await control(url, { action: 'fail-next', point: 'job-transaction', chatId: chat.id });
    await control(url, { action: 'release', barrier: 'translation' });
    const failedDetail = await until(
      () => detail(url, chat),
      (value) =>
        value.jobs
          .filter((job) => job.kind === 'translation')
          .every((job) => ['failed', 'completed'].includes(job.status))
    );
    const failed = failedDetail.jobs.find((job) => job.status === 'failed')!;
    expect(failed.error).toBe('AUXILIARY_EXECUTION_FAILED');
    expect(failedDetail.jobs.filter((job) => job.status === 'failed')).toHaveLength(1);
    expect((await api(url, '/api/test/control')).failures).toEqual([]);
    expect(failed.result).toMatchObject({
      sourceRevision: failed.sourceRevision,
      sourceHash: failed.sourceHash,
    });
    expect(
      failedDetail.sources.find((value) => value.id === failed.sourceRevision)?.translationRevision
    ).toBe(failed.revision);
    expect(failedDetail.jobs.filter((job) => job.status === 'completed')).toHaveLength(1);
    const retry = await api(url, `/api/jobs/${failed.id}/retry`, {});
    expect(retry.id).not.toBe(failed.id);
    expect(retry.revision).toBe(failed.revision! + 1);
    await control(url, { action: 'release', barrier: 'translation' });
    const all = await until(
      () => detail(url, chat),
      (value) => value.jobs.every((job) => job.status === 'completed')
    );
    const currentSource = all.sources.find((value) => value.id === source.id)!;
    const { translationRevision: beforeTranslationRevision, ...beforeSource } = source;
    const { translationRevision, ...afterSource } = currentSource;
    expect(afterSource).toEqual(beforeSource);
    expect(beforeTranslationRevision).toBe(0);
    expect(translationRevision).toBe(
      all.jobs.find((job) => job.kind === 'translation' && job.sourceRevision === source.id)!
        .revision
    );
    expect(all.sources[1].parentRevision).toBe(source.id);
    for (const job of all.jobs) {
      expect(job.result!.sourceRevision).toBe(job.sourceRevision);
      expect(job.result!.sourceHash).toBe(job.sourceHash);
    }
    const retried = all.jobs.find((job) => job.id === retry.id)!;
    expect(retried.attempt).toBe(1);
    const requestedAgain = await api(url, `/api/sources/${failed.sourceRevision}/translation`, {});
    expect(requestedAgain.id).toBe(retried.id);
    expect(requestedAgain.attempt).toBe(1);
    expect(
      app.store.finishAuxiliary(failed.id, 1, 'wrong-owner', {
        status: 'completed',
        result: { mock: true },
        error: null,
      })
    ).toBe(false);
    expect(
      app.store.finishAuxiliary(failed.id, 2, 'wrong-owner', {
        status: 'completed',
        result: { mock: true },
        error: null,
      })
    ).toBe(false);
    const ownership = app.store.db.prepare('SELECT owner FROM jobs WHERE id=?').get(retried.id) as {
      owner: string;
    };
    expect(
      app.store.finishAuxiliary(retried.id, 1, ownership.owner, {
        status: 'completed',
        result: retried.result,
        error: null,
      })
    ).toBe(false);
    expect(app.store.db.prepare('SELECT count(*) AS n FROM job_results').get()).toEqual({ n: 3 });
    expect(all.runs.map((value) => value.inputs.length)).toEqual([0, 0]);
  });

  it('F01 refuses another owner before recovery; F06 disables controls and prevents cross-origin writes', async () => {
    const { app, url, chat, directory } = await setup(false);
    const { run: active } = app.store.createRun(chat.id, command(chat), (current) => ({
      chatId: current.id,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: command(chat).request,
      history: [],
      resources: [],
      profile: app.store.product.snapshot(current.id),
    }));
    expect(app.store.startRun(active.id)).toBe(true);
    await expect(
      createApp({ dbPath: join(directory, 'story.sqlite'), buildId: 'other' })
    ).rejects.toThrow('running server owner');
    expect((await api<Run>(url, `/api/runs/${active.id}`)).status).toBe('running');
    expect(app.store.chat(chat.id).headRevision).toBeNull();
    await api(url, '/api/test/control', undefined, 'GET', 404);
    const canary = process.env.UIMORI_SECRET_CANARY ?? 'synthetic-canary-not-secret';
    const denied = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: {
        Origin: 'https://untrusted.invalid',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${canary}`,
      },
      body: JSON.stringify({ title: 'must not write' }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(canary);
    expect(app.store.chats()).toHaveLength(1);
    const unknownBody = await fetch(`${url}/api/chats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'must not write', credential: canary }),
    });
    expect(unknownBody.status).toBe(400);
    expect(await unknownBody.text()).not.toContain(canary);
    const rebound = await injectWithFixtureBot(app, {
      method: 'GET',
      url: '/api/chats',
      headers: { Host: 'evil.test', Origin: 'http://evil.test' },
    });
    expect(rebound.statusCode).toBe(403);
  });

  it('F04 reads scoped SQLite references through research calls and applies the native global note', async () => {
    const { app, url, chat } = await setup();
    app.controls.fixture = { mode: 'research' };
    const other = await api<Chat>(url, '/api/chats', { title: '다른 자료 범위' });
    const configured = await api<Chat>(
      url,
      `/api/chats/${chat.id}/settings`,
      { expectedSettingsRevision: 1, ...chat.settings },
      'PATCH'
    );
    const resourceRows = app.store.product.resources(chat.id, app.store.product.snapshot(chat.id));
    expect(resourceRows).toHaveLength(3);
    const run = await api<Run>(url, `/api/chats/${chat.id}/runs`, command(configured));
    await completed(url, run.id);
    const result = observedExecution(app.store, run.id);
    expect(result.inputs).toHaveLength(3);
    expect(result.usage.modelCalls).toBe(3);
    expect(result.inputs[0].prefetch).toEqual([]);
    expect(result.inputs[0].results).toEqual([]);
    expect(result.inputs[0].catalog.every((resource) => !('text' in resource))).toBe(true);
    expect(JSON.stringify(result.snapshot.promptCompilation?.messages)).toContain(
      'Leave the reader choice open.'
    );
    expect(
      JSON.stringify({ inputs: result.inputs, prompt: result.snapshot.promptCompilation })
    ).not.toContain('RETIRED_CARD_SYSTEM_MUST_NOT_EXECUTE');
    expect(result.toolEvents.map((event) => event.name)).toEqual([
      'knowledge.search',
      'knowledge.read',
    ]);
    expect(result.inputs[2].results).toEqual(result.toolEvents);
    expect(JSON.stringify(result.inputs)).not.toContain(other.id);
    expect(JSON.stringify(result.inputs)).not.toContain('previousState');
    expect(JSON.stringify(result.inputs)).not.toContain('schema');
    const detailResult = await detail(url, chat);
    expect(detailResult.sources[0].text).not.toContain('<');
    expect(detailResult.sources[0].text).not.toContain('모의 표시 상태');
  });
});
