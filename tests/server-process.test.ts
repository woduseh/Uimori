import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { Chat, ChatDetail, Run } from '../core/types.js';
import packageJson from '../package.json' with { type: 'json' };
import { assertBuild } from '../scripts/lib.mjs';
import { fixtureBotInput } from './fixtures/chat.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';

type OwnedProcess = { directory: string; child?: ChildProcess };

async function cleanupOwned(owned: OwnedProcess[]) {
  for (const item of owned.reverse()) {
    if (item.child && item.child.exitCode === null && item.child.signalCode === null) {
      item.child.kill();
      await new Promise<void>((resolveExit) => item.child!.once('exit', () => resolveExit()));
    }
    const target = resolve(item.directory);
    const within = relative(resolve(tmpdir()), target);
    if (isAbsolute(within) || within.startsWith('..') || !basename(target).startsWith('서사 M0 '))
      throw new Error('Refusing cleanup outside owned test directory');
    await rm(target, { recursive: true, force: true });
  }
  owned.length = 0;
}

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

let currentBuild: ReturnType<typeof assertBuild> | undefined;
async function startChild(directory: string, owned: OwnedProcess[]) {
  currentBuild ??= assertBuild();
  const build = await currentBuild;
  const child = spawn(process.execPath, [resolve('dist/server/index.js')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      UIMORI_ACCESS_TOKEN: undefined,
      UIMORI_MCP_TOKEN: undefined,
      UIMORI_PUBLIC_ORIGIN: undefined,
      UIMORI_BUILD_ID: undefined,
      UIMORI_DB: join(directory, 'story.sqlite'),
      UIMORI_PORT: '0',
      UIMORI_INSTANCE: randomUUID(),
      UIMORI_TEST_MODE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const entry: OwnedProcess = { child, directory };
  owned.push(entry);
  let stderr = '';
  child.stderr!.on('data', (data) => {
    stderr += String(data);
  });
  const ready = await new Promise<{ url: string; buildId: string }>((resolveReady, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`Child ready timeout: ${stderr}`)), 10000);
    child.stdout!.on('data', (data) => {
      output += String(data);
      for (const line of output.split('\n')) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'ready') {
            clearTimeout(timer);
            resolveReady(parsed);
          }
        } catch {}
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Child exited ${code}: ${stderr}`));
    });
  });
  expect(ready.buildId).toBe(build.buildId);
  expect(await api(ready.url, '/api/health')).toMatchObject({
    ready: true,
    version: packageJson.version,
    buildId: build.buildId,
  });
  return { child, url: ready.url, entry };
}

describe.concurrent('built server process boundary', () => {
  it('resumes Batch HTTP runs across process stops without recreating batches or replaying saved tools', async () => {
    const owned: OwnedProcess[] = [];
    let phase = 0;
    const batches: { customId: string; tool: string }[] = [];
    const provider = await loopbackProvider((request, response) => {
      const json = (value: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (request.url === '/v1/messages/batches') {
        const body = JSON.parse(request.body).requests[0];
        batches.push({
          customId: body.custom_id,
          tool: body.params.tools.find((tool: { name: string }) => tool.name === 'knowledge_search')
            .name,
        });
        json({ id: `batch-${batches.length}`, processing_status: 'in_progress' });
        return;
      }
      const match = /^\/v1\/messages\/batches\/batch-(\d+)(\/results)?$/u.exec(request.url);
      if (!match) throw new Error(`Unexpected Batch request: ${request.url}`);
      const ordinal = Number(match[1]);
      if (!match[2]) {
        json({
          id: `batch-${ordinal}`,
          processing_status: phase >= ordinal ? 'ended' : 'in_progress',
        });
        return;
      }
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.end(
        JSON.stringify({
          custom_id: batches[ordinal - 1].customId,
          result: {
            type: 'succeeded',
            message: {
              id: `message-${ordinal}`,
              type: 'message',
              role: 'assistant',
              model: 'claude-opus-5-5',
              content:
                ordinal === 1
                  ? [
                      {
                        type: 'tool_use',
                        id: 'batch-search',
                        name: batches[0].tool,
                        input: { query: 'harbor' },
                      },
                    ]
                  : [{ type: 'text', text: 'Recovered Batch manuscript.' }],
              stop_reason: ordinal === 1 ? 'tool_use' : 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 11, output_tokens: 6 },
            },
          },
        }) + '\n'
      );
    });
    try {
      const directory = await mkdtemp(join(tmpdir(), '서사 M0 batch-restart '));
      let instance = await startChild(directory, owned);
      const bot = fixtureBotInput('Batch callback fixture');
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
      bot.package.nativeRisu.card.extensions = {
        risuai: {
          triggerscript: [
            {
              type: 'start',
              effect: [
                {
                  type: 'triggerlua',
                  code: `listenEdit('editRequest', function(id, messages)
          local count = (tonumber(getChatVar(id, 'requestCount')) or 0) + 1
          setChatVar(id, 'requestCount', tostring(count))
          messages[#messages].content = messages[#messages].content .. ' Stable request callback'
          return messages
        end)`,
                },
              ],
            },
          ],
        },
      };
      const owner = await api(instance.url, '/api/content', bot);
      const initial = await api<Chat>(instance.url, '/api/chats', {
        title: 'Batch restart',
        botId: owner.id,
      });
      const chat = await api<Chat>(
        instance.url,
        `/api/chats/${initial.id}/settings`,
        {
          expectedSettingsRevision: initial.settingsRevision,
          ...initial.settings,
        },
        'PATCH'
      );
      const connection = await api(instance.url, '/api/connections', {
        title: 'Local Batch fixture',
        protocol: 'anthropic-messages-v1',
        endpoint: `${provider.origin}/v1`,
        apiKey: 'synthetic-batch-key',
        enabled: true,
      });
      const model = await api(instance.url, '/api/model-presets', {
        title: 'Batch writer',
        connectionId: connection.id,
        modelId: 'claude-opus-5-5',
        maxOutputTokens: 2048,
        temperature: null,
        executionMode: 'batch',
      });
      const workspace = await api(instance.url, '/api/model-workspace');
      await api(
        instance.url,
        '/api/model-workspace',
        {
          expectedRevision: workspace.revision,
          routes: { main: { id: model.id }, translation: null },
          translationPolicy: workspace.translationPolicy,
          mainJudgmentEnabled: false,
        },
        'PUT'
      );
      const run = await api<Run>(instance.url, `/api/chats/${chat.id}/runs`, command(chat));
      for (const checkpoint of [1, 2]) {
        await until(
          async () =>
            provider.requests.some(
              (request) => request.url === `/v1/messages/batches/batch-${checkpoint}`
            ),
          Boolean
        );
        const before = await api<Run>(instance.url, `/api/runs/${run.id}`);
        expect(before.status).toBe('running');
        expect(before.toolEvents).toHaveLength(checkpoint - 1);
        expect(before.snapshot.nativeRisuExecution?.variables.requestCount).toBe(
          String(checkpoint)
        );
        expect(before.snapshot.nativeRisuExecution?.requestEdits).toHaveLength(checkpoint);
        if (checkpoint === 2)
          expect(before.toolEvents[0]).toMatchObject({ name: 'knowledge.search', denied: false });
        const stopped = new Promise<void>((done) => instance.child.once('exit', () => done()));
        instance.child.kill('SIGKILL');
        await stopped;
        owned.splice(owned.indexOf(instance.entry), 1);
        phase = checkpoint;
        instance = await startChild(directory, owned);
        if (checkpoint === 1) {
          await until(
            async () => ({
              run: await api<Run>(instance.url, `/api/runs/${run.id}`),
              batches: batches.length,
            }),
            (value) => value.batches === 2 || !['queued', 'running'].includes(value.run.status)
          );
          const restarted = await api<Run>(instance.url, `/api/runs/${run.id}`);
          expect(restarted.status, restarted.error ?? undefined).toBe('running');
        }
      }
      const done = await until(
        () => api<Run>(instance.url, `/api/runs/${run.id}`),
        (value) => !['queued', 'running'].includes(value.status)
      );
      expect(done).toMatchObject({ status: 'completed', usage: { modelCalls: 2 } });
      const final = await detail(instance.url, chat);
      expect(final.sources).toHaveLength(1);
      expect(final.sources[0].text).toBe('Recovered Batch manuscript.');
      expect(final.runs).toHaveLength(1);
      expect(batches).toHaveLength(2);
      expect(provider.requests.filter((request) => request.url.endsWith('/results'))).toHaveLength(
        2
      );
      expect(await api(instance.url, `/api/response-streams/main/${run.id}`)).toMatchObject({
        status: 'completed',
        chunks: [],
      });
      const db = new DatabaseSync(join(directory, 'story.sqlite'), { readOnly: true });
      try {
        expect(db.prepare('SELECT count(*) AS n FROM attempts WHERE run_id=?').get(run.id)).toEqual(
          { n: 2 }
        );
        expect(
          db
            .prepare(
              'SELECT count(*) AS n FROM provider_batches WHERE run_id=? AND result IS NOT NULL'
            )
            .get(run.id)
        ).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    } finally {
      await cleanupOwned(owned);
      await provider.close();
    }
  });

  it('isolates two processes and databases from one build', async () => {
    const owned: OwnedProcess[] = [];
    try {
      const directories = await Promise.all(
        ['a', 'b'].map((name) => mkdtemp(join(tmpdir(), `서사 M0 isolate-${name}-`)))
      );
      const instances = await Promise.all(
        directories.map((directory) => startChild(directory, owned))
      );
      expect(instances[0].url).not.toBe(instances[1].url);
      expect(instances[0].child.pid).not.toBe(instances[1].child.pid);
      const records = await Promise.all(
        instances.map(async ({ url }, index) => {
          const chat = await api<Chat>(url, '/api/chats', { title: `Isolated ${index}` });
          const admitted = await api<Run>(
            url,
            `/api/chats/${chat.id}/runs`,
            command(chat, 'same-key-in-independent-databases')
          );
          const run = await completed(url, admitted.id);
          return { chat, run };
        })
      );
      for (const [index, instance] of instances.entries()) {
        const chat = await detail(instance.url, records[index].chat);
        expect(chat.sources).toHaveLength(1);
        expect(chat.runs.map((run) => run.id)).toEqual([records[index].run.id]);
        await api(instance.url, `/api/chats/${records[1 - index].chat.id}`, undefined, 'GET', 404);
      }
    } finally {
      await cleanupOwned(owned);
    }
  });

  it('F03 restarts after source commit without regenerating source or creating auxiliary jobs', async () => {
    const owned: OwnedProcess[] = [];
    try {
      const directory = await mkdtemp(join(tmpdir(), '서사 M0 crash '));
      const first = await startChild(directory, owned);
      const initial = await api<Chat>(first.url, '/api/chats', { title: '합성 커밋 경계' });
      const chat = await api<Chat>(
        first.url,
        `/api/chats/${initial.id}/settings`,
        { expectedSettingsRevision: initial.settingsRevision, ...initial.settings },
        'PATCH'
      );
      await control(first.url, { action: 'hold', barrier: 'run' });
      const run = await api<Run>(first.url, `/api/chats/${chat.id}/runs`, command(chat));
      await control(first.url, { action: 'crash-after-source-commit' });
      const exited = new Promise<number | null>((resolveExit) =>
        first.child.once('exit', resolveExit)
      );
      await control(first.url, { action: 'release', barrier: 'run' }).catch(() => undefined);
      expect(await exited).toBe(86);
      const db = new DatabaseSync(join(directory, 'story.sqlite'), { readOnly: true });
      const originalText = (() => {
        try {
          expect(db.prepare('SELECT status FROM runs').get()).toEqual({ status: 'completed' });
          expect(db.prepare('SELECT count(*) AS n FROM sources').get()).toEqual({ n: 1 });
          expect(db.prepare("SELECT count(*) AS n FROM jobs WHERE status='queued'").get()).toEqual({
            n: 0,
          });
          expect(db.prepare('SELECT count(*) AS n FROM job_results').get()).toEqual({ n: 0 });
          return db.prepare('SELECT text,hash FROM sources').get();
        } finally {
          db.close();
        }
      })();
      owned.splice(owned.indexOf(first.entry), 1);
      const second = await startChild(directory, owned);
      const recovered = await until(
        () => detail(second.url, chat),
        (value) => value.jobs.every((job) => job.status === 'completed')
      );
      expect(recovered.runs).toHaveLength(1);
      expect(recovered.runs[0].id).toBe(run.id);
      expect(recovered.runs[0].inputs).toHaveLength(0);
      expect(recovered.sources).toHaveLength(1);
      expect({ text: recovered.sources[0].text, hash: recovered.sources[0].hash }).toEqual(
        originalText
      );
      expect(recovered.jobs).toEqual([]);
      const held = await control(second.url, { action: 'hold', barrier: 'run' });
      expect(held.held).toContain('run');
      const interrupted = await api<Run>(
        second.url,
        `/api/chats/${chat.id}/runs`,
        command(recovered.chat)
      );
      const stop = new Promise<void>((resolveExit) =>
        second.child.once('exit', () => resolveExit())
      );
      second.child.kill();
      await stop;
      owned.splice(owned.indexOf(second.entry), 1);
      const third = await startChild(directory, owned);
      const result = await api<Run>(third.url, `/api/runs/${interrupted.id}`);
      expect(result.status).toBe('interrupted');
      expect(result.inputs).toHaveLength(0);
      expect(result.sourceRevision).toBeNull();
      expect((await detail(third.url, chat)).sources).toHaveLength(1);
      const stopped = new Promise<void>((resolveExit) =>
        third.child.once('exit', () => resolveExit())
      );
      third.child.kill();
      await stopped;
    } finally {
      await cleanupOwned(owned);
    }
  }, 20000);
});
