import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseStoryUi } from '#story-ui';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { CHAT_TRANSCRIPT_FORMAT, CHAT_TRANSCRIPT_VERSION } from '../core/chat-transcript.js';
import type { ResponseChunk, ResponseStreamPage } from '../core/response-stream.js';
import { executeProvider } from '../core/transport.js';
import type { ChatDetail, Job, ReaderRun, Run } from '../core/types.js';
import { createApp, type App } from '../server/app.js';
import { initResponseStreamsSchema } from '../server/db/schema-ddl.js';
import {
  pruneUnreachableResponseChunks,
  ResponseStreamStore,
  responseStreamRoutes,
} from '../server/execution/response-stream.js';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import {
  createResponseStreamStore,
  type ResponseStreamStoreDeps,
} from '../web/features/reader/response-stream-store.js';
import { ResponseDisplay } from '../web/features/reader/StreamingResponse.js';
import { TurnActivity } from '../web/features/story/TurnActivity.js';
import { ApiError } from '../web/lib/api.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { type CapturedRequest, loopbackProvider, sse } from './fixtures/loopback-provider.js';

const directories: string[] = [];
const databases = new Set<DatabaseSync>();
afterEach(() => {
  vi.useRealTimers();
  for (const db of databases) db.close();
  databases.clear();
  for (const directory of directories.splice(0)) {
    const inside = relative(resolve(tmpdir()), resolve(directory));
    if (isAbsolute(inside) || inside.startsWith('..') || !inside.startsWith('uimori-stream-'))
      throw new Error('Unsafe test cleanup');
    rmSync(directory, { recursive: true, force: true });
  }
});

function connection(path: string) {
  const db = new DatabaseSync(path);
  databases.add(db);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
  return {
    db,
    transaction: <T>(action: () => T): T => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = action();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-stream-'));
  directories.push(directory);
  const path = join(directory, 'synthetic.sqlite');
  const store = connection(path);
  store.db.exec(
    "CREATE TABLE chats(id TEXT PRIMARY KEY); INSERT INTO chats VALUES('chat-1'); CREATE TABLE runs(id TEXT PRIMARY KEY); INSERT INTO runs VALUES('run-1');"
  );
  initResponseStreamsSchema(store.db);
  const streams = new ResponseStreamStore(store);
  const signal = new AbortController();
  return {
    ...store,
    streams,
    path,
    signal,
    create: (taskId = 'run-1') =>
      streams.createWriter({
        taskKind: 'main',
        taskId,
        chatId: 'chat-1',
        signal: signal.signal,
        isActive: () => true,
      }),
  };
}

describe('durable public response batches', () => {
  test('batches tokens, delivers them from memory before persisting, supports cursor recovery, and separates attempt/segment text', () => {
    vi.useFakeTimers();
    const state = fixture();
    const reader = new DatabaseSync(state.path, { readOnly: true });
    databases.add(reader);
    const persisted = () =>
      Number(
        (
          reader.prepare('SELECT COUNT(*) AS total FROM response_stream_chunks').get() as {
            total: number;
          }
        ).total
      );
    const writer = state.create();
    const notices: number[] = [];
    state.streams.subscribeChat('chat-1', () => {
      notices.push(persisted());
    });
    for (let offset = 1; offset <= 1000; offset++)
      writer.progress({ attemptId: 'attempt-1', segment: 0, offset, text: 'a' });
    expect(state.streams.read('main', 'run-1').chunks).toEqual([]);
    vi.advanceTimersByTime(50);
    expect(notices).toEqual([0]);
    const delivered = state.streams.read('main', 'run-1');
    vi.advanceTimersByTime(750);
    expect(persisted()).toBe(1);
    expect(notices).toEqual([0]);
    const first = state.streams.read('main', 'run-1');
    expect(first).toEqual(delivered);
    expect(first.chunks).toEqual([
      {
        seq: first.cursor,
        attemptId: 'attempt-1',
        segment: 0,
        offset: 1000,
        text: 'a'.repeat(1000),
      },
    ]);
    writer.progress({ attemptId: 'attempt-2', segment: 1, offset: 2, text: '다음' });
    writer.flush();
    const next = state.streams.read('main', 'run-1', first.cursor);
    expect(next.status).toBe('running');
    expect(next.chunks).toHaveLength(1);
    expect(next.chunks[0]).toMatchObject({
      attemptId: 'attempt-2',
      segment: 1,
      offset: 2,
      text: '다음',
    });
    writer.finish('completed');
    expect(state.streams.read('main', 'run-1', next.cursor)).toMatchObject({
      status: 'completed',
      chunks: [],
    });
  });

  test('a thought summary is delivered from memory only, bounded, and gone once cleared or finished', () => {
    vi.useFakeTimers();
    const state = fixture();
    const writer = state.create();
    let notices = 0;
    state.streams.subscribeChat('chat-1', () => notices++);
    writer.thought('자료를 ');
    writer.thought('확인하는 중');
    expect(state.streams.read('main', 'run-1')).toMatchObject({
      thought: '자료를 확인하는 중',
      chunks: [],
    });
    vi.advanceTimersByTime(50);
    expect(notices).toBe(1);
    writer.thought(null);
    expect(notices).toBe(2);
    expect(state.streams.read('main', 'run-1')).not.toHaveProperty('thought');
    writer.thought('가'.repeat(5000));
    expect(state.streams.read('main', 'run-1').thought).toHaveLength(4000);
    writer.finish('failed');
    expect(state.streams.read('main', 'run-1')).not.toHaveProperty('thought');
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM response_stream_chunks').get()).toEqual({
      n: 0,
    });
  });

  test('cancel flushes admitted partial text and ignores late deltas and final results', () => {
    const state = fixture();
    const writer = state.create();
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 2, text: '부분' });
    state.signal.abort();
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 4, text: '늦음' });
    writer.finish('completed');
    expect(state.streams.read('main', 'run-1')).toMatchObject({
      status: 'cancelled',
      chunks: [{ text: '부분', offset: 2 }],
    });
  });

  test('server restart marks durable partial output interrupted and never replays the task', () => {
    const state = fixture();
    const writer = state.create();
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 2, text: '부분' });
    writer.flush();
    state.db.close();
    databases.delete(state.db);
    const reopened = new ResponseStreamStore(connection(state.path));
    reopened.recover();
    expect(reopened.read('main', 'run-1')).toMatchObject({
      status: 'interrupted',
      chunks: [{ text: '부분' }],
    });
    expect(() =>
      reopened.createWriter({
        taskKind: 'main',
        taskId: 'run-1',
        signal: new AbortController().signal,
        isActive: () => true,
      })
    ).toThrow();
  });

  test('offset duplicates are harmless but gaps and backward segments cannot corrupt a stream', () => {
    const state = fixture();
    const writer = state.create();
    const progress = { attemptId: 'attempt-1', segment: 1, offset: 2, text: '부분' };
    writer.progress(progress);
    writer.progress(progress);
    expect(() => writer.progress({ ...progress, text: 'gap', offset: 8 })).toThrow('OFFSET');
    expect(() =>
      writer.progress({ attemptId: 'attempt-2', segment: 0, offset: 1, text: 'x' })
    ).toThrow('INVALID');
    writer.finish('partial');
    expect(
      state.streams
        .read('main', 'run-1')
        .chunks.map((chunk) => chunk.text)
        .join('')
    ).toBe('부분');
  });

  test('inactive owners cannot append and deleting a run cascades its public stream', () => {
    const state = fixture();
    let active = true;
    const writer = state.streams.createWriter({
      taskKind: 'main',
      taskId: 'run-1',
      chatId: 'chat-1',
      signal: state.signal.signal,
      isActive: () => active,
    });
    writer.progress({ attemptId: 'attempt-1', segment: 0, text: '부분', offset: 2 });
    writer.flush();
    active = false;
    writer.progress({ attemptId: 'attempt-1', segment: 0, text: '확인 전', offset: 6 });
    writer.flush();
    writer.progress({ attemptId: 'attempt-1', segment: 0, text: '늦음', offset: 8 });
    writer.finish('partial');
    expect(state.streams.read('main', 'run-1').chunks.map((chunk) => chunk.text)).toEqual(['부분']);
    expect(state.db.prepare('SELECT text FROM response_stream_chunks ORDER BY seq').all()).toEqual([
      { text: '부분' },
    ]);
    state.db.prepare('DELETE FROM runs WHERE id=?').run('run-1');
    expect(() => state.streams.read('main', 'run-1')).toThrow('LIBRARY_ITEM_DELETED');
    expect(state.db.prepare('SELECT COUNT(*) AS count FROM response_stream_chunks').get()).toEqual({
      count: 0,
    });
  });

  test('a cursor sees one gapless sequence across memory delivery, a second reader and persistence', () => {
    vi.useFakeTimers();
    const state = fixture();
    const reader = new DatabaseSync(state.path, { readOnly: true });
    databases.add(reader);
    const stored = () =>
      reader
        .prepare(
          'SELECT seq,attempt_id AS attemptId,segment,offset,text FROM response_stream_chunks ORDER BY seq'
        )
        .all()
        .map((row) => ({ ...row }));
    const writer = state.create();
    const texts = ['하나', '둘', '셋'];
    for (const [index, text] of texts.entries()) {
      writer.progress({
        attemptId: 'attempt-1',
        segment: 0,
        offset: texts.slice(0, index + 1).join('').length,
        text,
      });
      vi.advanceTimersByTime(50);
    }
    const live = state.streams.read('main', 'run-1');
    expect(live.chunks.map((chunk) => chunk.text)).toEqual(texts);
    expect(live.chunks.map((chunk) => chunk.seq)).toEqual([
      live.chunks[0].seq,
      live.chunks[0].seq + 1,
      live.chunks[0].seq + 2,
    ]);
    expect(stored()).toEqual([]);
    expect(state.streams.read('main', 'run-1', live.chunks[0].seq).chunks).toEqual(
      live.chunks.slice(1)
    );
    vi.advanceTimersByTime(750);
    expect(stored()).toEqual(live.chunks);
    expect(state.streams.read('main', 'run-1')).toEqual(live);
    expect(state.streams.read('main', 'run-1', live.chunks[1].seq).chunks).toEqual(
      live.chunks.slice(2)
    );
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 5, text: '넷' });
    vi.advanceTimersByTime(50);
    const merged = state.streams.read('main', 'run-1');
    expect(merged.chunks.map((chunk) => chunk.text)).toEqual([...texts, '넷']);
    expect(merged.chunks[3].seq).toBe(live.cursor + 1);
    expect(state.streams.read('main', 'run-1', live.cursor).chunks).toEqual([merged.chunks[3]]);
    writer.finish('partial');
    expect(state.streams.read('main', 'run-1')).toEqual({ ...merged, status: 'partial' });
    expect(stored()).toEqual(merged.chunks);
  });

  test('a restart drops only the unpersisted tail and never reuses a delivered sequence number', () => {
    vi.useFakeTimers();
    const state = fixture();
    const writer = state.streams.createWriter({
      taskKind: 'main',
      taskId: 'run-1',
      chatId: 'chat-1',
      signal: state.signal.signal,
      isActive: () => true,
    });
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 2, text: '저장' });
    writer.flush();
    writer.progress({ attemptId: 'attempt-1', segment: 0, offset: 4, text: '유실' });
    vi.advanceTimersByTime(50);
    const before = state.streams.read('main', 'run-1');
    expect(before.chunks.map((chunk) => chunk.text)).toEqual(['저장', '유실']);
    vi.clearAllTimers();
    state.db.close();
    databases.delete(state.db);
    const reopened = new ResponseStreamStore(connection(state.path));
    reopened.recover();
    expect(reopened.read('main', 'run-1')).toMatchObject({
      status: 'interrupted',
      chunks: [{ text: '저장' }],
    });
    const resumed = reopened.createWriter({
      taskKind: 'main',
      taskId: 'run-1',
      chatId: 'chat-1',
      signal: new AbortController().signal,
      isActive: () => true,
      resume: true,
    });
    resumed.progress({ attemptId: 'attempt-2', segment: 0, offset: 2, text: '재개' });
    vi.advanceTimersByTime(50);
    const after = reopened.read('main', 'run-1', before.cursor);
    expect(after.chunks).toMatchObject([{ attemptId: 'attempt-2', text: '재개' }]);
    expect(after.chunks[0].seq).toBeGreaterThan(before.cursor);
    resumed.finish('partial');
    expect(reopened.read('main', 'run-1').chunks.map((chunk) => chunk.text)).toEqual([
      '저장',
      '재개',
    ]);
  });

  test('a translation task restarts under the same id, wakes chat subscribers and keeps no text after it ends', async () => {
    vi.useFakeTimers();
    const state = fixture();
    const woken: string[] = [];
    const unsubscribe = state.streams.subscribeChat('chat-1', (identity) =>
      woken.push(`${identity.taskKind}:${identity.taskId}`)
    );
    const translation = () =>
      state.streams.createWriter({
        taskKind: 'translation',
        taskId: 'job-1',
        chatId: 'chat-1',
        signal: state.signal.signal,
      });
    const first = translation();
    expect(state.streams.runningTasks('chat-1')).toEqual([
      { taskKind: 'translation', taskId: 'job-1' },
    ]);
    expect(state.streams.runningTasks('chat-2')).toEqual([]);
    first.progress({ attemptId: 'attempt-1', segment: 0, offset: 2, text: '거절' });
    vi.advanceTimersByTime(50);
    expect(woken).toEqual(['translation:job-1', 'translation:job-1']);
    expect(state.streams.read('translation', 'job-1').chunks).toMatchObject([{ text: '거절' }]);
    first.finish('failed');
    expect(woken).toHaveLength(3);
    expect(state.streams.read('translation', 'job-1')).toMatchObject({
      status: 'failed',
      chunks: [],
    });
    expect(state.streams.runningTasks('chat-1')).toEqual([]);
    const stale = translation();
    const second = translation();
    stale.progress({ attemptId: 'attempt-2', segment: 0, offset: 2, text: '밀림' });
    second.progress({ attemptId: 'attempt-3', segment: 0, offset: 2, text: '번역' });
    vi.advanceTimersByTime(50);
    expect(state.streams.read('translation', 'job-1').chunks).toMatchObject([
      { attemptId: 'attempt-3', text: '번역' },
    ]);
    stale.finish('completed');
    expect(state.streams.read('translation', 'job-1').status).toBe('running');
    expect(state.streams.runningTasks('chat-1')).toHaveLength(1);
    vi.advanceTimersByTime(750);
    vi.useRealTimers();
    const app = Fastify();
    responseStreamRoutes(app, state.streams);
    expect((await app.inject('/api/response-streams/translation/job-1')).json()).toMatchObject({
      taskKind: 'translation',
      status: 'running',
      chunks: [{ text: '번역' }],
    });
    expect((await app.inject('/api/response-streams/unknown/job-1')).statusCode).toBe(400);
    await app.close();
    unsubscribe();
    state.db.close();
    databases.delete(state.db);
    const reopened = new ResponseStreamStore(connection(state.path));
    reopened.recover();
    expect(reopened.read('translation', 'job-1')).toMatchObject({
      status: 'interrupted',
      chunks: [],
    });
    expect(reopened.runningTasks('chat-1')).toEqual([]);
  });

  test('loopback provider reaches durable public chunks before EOF and reconnect route returns only missing batches', async () => {
    const state = fixture();
    const writer = state.create();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = await loopbackProvider(async (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse({ type: 'opaque_state', state: 'PRIVATE_OPAQUE' }));
      response.write(sse({ type: 'text_delta', delta: '먼저 받은 부분' }));
      await barrier;
      response.end(
        sse({ type: 'text_delta', delta: ' 그리고 끝' }) + sse({ type: 'done', reason: 'stop' })
      );
    });
    const app = Fastify();
    responseStreamRoutes(app, state.streams);
    try {
      let done = false;
      const resultPromise = executeProvider(
        { id: 'synthetic', protocol: 'fixture-sse-v1', endpoint: provider.endpoint },
        {
          role: 'main',
          modelId: 'synthetic-model',
          stable: { contract: 'Synthetic response', tools: [] },
          input: { task: 'Answer.', controls: {} },
        },
        {
          signal: state.signal.signal,
          onProgress: (progress) =>
            writer.progress({ ...progress, attemptId: 'attempt-1', segment: 0 }),
        }
      ).then((result) => {
        done = true;
        return result;
      });
      await vi.waitFor(() => expect(state.streams.read('main', 'run-1').chunks).toHaveLength(1));
      expect(done).toBe(false);
      const first = (await app.inject('/api/response-streams/main/run-1')).json();
      expect(first.chunks[0].text).toBe('먼저 받은 부분');
      release();
      expect((await resultPromise).status).toBe('completed');
      writer.finish('completed');
      const reconnected = await app.inject({
        url: `/api/response-streams/main/run-1?after=${first.cursor}`,
      });
      expect(reconnected.json()).toMatchObject({ status: 'completed', chunks: [] });
      expect(reconnected.body).not.toContain(' 그리고 끝');
      expect(reconnected.body).not.toContain('먼저 받은 부분');
      expect(reconnected.body).not.toContain('PRIVATE_OPAQUE');
    } finally {
      release();
      writer.finish('failed');
      await provider.close();
      await app.close();
    }
  });
});

test('startup cleanup drops main-run chunks that no screen can show any more', () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-stream-'));
  directories.push(directory);
  const { db } = connection(join(directory, 'synthetic.sqlite'));
  db.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY); INSERT INTO chats VALUES('chat-1'),('chat-2');
    CREATE TABLE runs(id TEXT PRIMARY KEY, chat_id TEXT, status TEXT, command TEXT, partial_text TEXT, source_revision TEXT);`);
  initResponseStreamsSchema(db);
  const run = db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)');
  const retry = (of: string) => JSON.stringify({ retryOf: of });
  run.run('refused-retried', 'chat-1', 'refused', '{}', null, null);
  run.run('retry', 'chat-1', 'completed', retry('refused-retried'), null, 'source-1');
  run.run('cancelled-retried', 'chat-1', 'cancelled', '{}', '', null);
  run.run('retry-2', 'chat-1', 'running', retry('cancelled-retried'), null, null);
  run.run('failed-pending', 'chat-1', 'failed', '{}', '부분', null);
  run.run('refused-copied', 'chat-1', 'refused', '{}', null, null);
  run.run('copy', 'chat-2', 'completed', retry('refused-copied'), null, 'source-2');
  run.run('partial-saved', 'chat-1', 'partial', '{}', '부분', 'source-3');
  run.run('running', 'chat-1', 'running', '{}', null, null);
  const task = db.prepare("INSERT INTO response_stream_tasks VALUES(?,?,?,?,'owner',?,'t','t')");
  const chunk = db.prepare(
    "INSERT INTO response_stream_chunks(task_kind,task_id,attempt_id,segment,offset,text) VALUES(?,?,'a',0,2,'부분')"
  );
  const ids = [
    'refused-retried',
    'cancelled-retried',
    'failed-pending',
    'refused-copied',
    'partial-saved',
    'running',
  ];
  for (const id of ids) {
    task.run('main', id, 'chat-1', id, id === 'running' ? 'running' : 'failed');
    chunk.run('main', id);
  }
  expect(pruneUnreachableResponseChunks(db)).toBe(2);
  expect(
    db
      .prepare('SELECT task_id FROM response_stream_chunks ORDER BY task_id')
      .all()
      .map((row) => row.task_id)
  ).toEqual(['cancelled-retried', 'failed-pending', 'refused-copied', 'running']);
  expect(db.prepare('SELECT count(*) AS n FROM response_stream_tasks').get()!.n).toBe(6);
});

describe('end-to-end Story UI translation and main streams through createApp', () => {
  type Split = (text: string) => number[];
  type Turn = {
    role: string;
    sample: string | null;
    sent: string;
    visible: string;
    finish: () => void;
  };

  const MARKER_TAG = /<\/?UIMORI_UI_TRANSLATION(?:_X)*_\d+>/gu;
  const MARKER_BLOCK = /<(UIMORI_UI_TRANSLATION(?:_X)*_\d+)>[\s\S]*?<\/\1>/gu;

  const splits: Record<string, Split> = {
    'one delta per response': () => [],
    'every character of every marker tag its own delta': (text) => {
      const cuts: number[] = [];
      for (const match of text.matchAll(MARKER_TAG))
        for (let index = match.index; index <= match.index + match[0].length; index++)
          cuts.push(index);
      for (let index = 500; index < text.length; index += 500) cuts.push(index);
      return cuts;
    },
    'a delta every 7 characters': (text) =>
      Array.from({ length: Math.floor(text.length / 7) }, (_, index) => (index + 1) * 7),
  };

  const deltas = (text: string, cuts: number[]) => {
    const points = [...new Set(cuts.filter((cut) => cut > 0 && cut < text.length))].sort(
      (a, b) => a - b
    );
    return [0, ...points].map((start, index) => text.slice(start, points[index] ?? text.length));
  };

  const stringLeaves = (value: unknown): string[] => {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(stringLeaves);
    if (value && typeof value === 'object') return Object.values(value).flatMap(stringLeaves);
    return [];
  };

  const sampleText = (request: CapturedRequest) => {
    for (const leaf of stringLeaves(JSON.parse(request.body))) {
      const match = /<Sample_Text>\n([\s\S]*?)\n<\/Sample_Text>/u.exec(leaf);
      if (match) return match[1];
    }
    return null;
  };

  const translateProse = (prose: string) => prose.replaceAll('EN-', 'KO-');

  const fakeTranslation = (sample: string) => {
    let sent = '';
    let visible = '';
    let last = 0;
    for (const block of sample.matchAll(MARKER_BLOCK)) {
      const prose = translateProse(sample.slice(last, block.index));
      sent += prose + block[0];
      visible += prose;
      last = block.index + block[0].length;
    }
    const tail = translateProse(sample.slice(last));
    return { sent: sent + tail, visible: visible + tail };
  };

  const paragraph = (index: number) => {
    const id = String(index).padStart(3, '0');
    return `EN-${id} Mira walked the harbor wall and counted the lanterns while x < y held for ${index} tides. 미라는 등불을 하나씩 세며 방파제를 따라 걸었다 — 바람은 <소금>과 기름 냄새를 실어 왔다. The bell rang twice, and nobody on the pier looked up from the nets.`;
  };

  const storyUiBlocks = [
    '<story-ui><Message sender="미라">항구에 도착했어</Message></story-ui>',
    '<story-ui><Text>Harbor status</Text><Button action="ring">Ring the bell</Button></story-ui>',
    '<story-ui><Message sender="Harbor master">The tide is turning</Message></story-ui>',
    '<story-ui><Text>Lanterns lit</Text><Text>Nets mended</Text></story-ui>',
  ].map((expression) => normalizeStoryUiOutput(expression));

  const sceneText = () => {
    const parts: string[] = [];
    for (let index = 1; index <= 48; index++) {
      parts.push(paragraph(index));
      if (index % 12 === 6) parts.push(storyUiBlocks[(index - 6) / 12]!);
    }
    return parts.join('\n\n');
  };

  const MAIN_TEXT = Array.from(
    { length: 12 },
    (_, index) =>
      `${index + 1}. 미라는 등대 계단을 올랐다. The wind knocked on the window; 3 < 5 and <b>bold</b> stays literal.`
  ).join('\n\n');

  let app: App;
  let url: string;
  let directory: string;
  let provider: Awaited<ReturnType<typeof loopbackProvider>>;
  let split: Split = splits['one delta per response']!;
  const turns: Turn[] = [];

  async function call<T>(path: string, body?: unknown, method?: string) {
    const response = await fetch(`${url}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, value: (await response.json()) as T };
  }

  async function api<T = Record<string, unknown>>(path: string, body?: unknown, method?: string) {
    const { status, value } = await call<T>(path, body, method);
    expect(status, JSON.stringify(value)).toBe(200);
    return value;
  }

  function respond(request: CapturedRequest, response: ServerResponse) {
    const role = String(JSON.parse(request.body).role);
    const sample = role === 'translation' ? sampleText(request) : null;
    const { sent, visible } =
      role === 'translation'
        ? fakeTranslation(sample ?? '')
        : { sent: MAIN_TEXT, visible: MAIN_TEXT };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const delta of deltas(sent, split(sent)))
      response.write(sse({ type: 'text_delta', delta }));
    return new Promise<void>((done) => {
      turns.push({
        role,
        sample,
        sent,
        visible,
        finish: () => {
          response.write(sse({ type: 'usage', inputTokens: 10, outputTokens: 10, costUsd: null }));
          response.end(sse({ type: 'done', reason: 'stop' }));
          done();
        },
      });
    });
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'uimori-streamed-text-'));
    app = await createApp({
      dbPath: join(directory, 'story.sqlite'),
      acp: { executable: join(directory, 'missing-agy') },
      instanceId: randomUUID(),
      buildId: 'streamed-text-reaches-reader',
    });
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    provider = await loopbackProvider(respond);
    const connectionRecord = await api<{ id: string }>('/api/connections', {
      title: 'Scripted streaming provider',
      protocol: 'fixture-sse-v1',
      endpoint: provider.endpoint,
      enabled: true,
    });
    const model = await api<{ id: string }>('/api/model-presets', {
      title: 'Scripted streaming model',
      connectionId: connectionRecord.id,
      modelId: 'scripted-streaming-model',
      tokenizer: 'gemini-gemma4',
      inputTokenLimit: 65536,
      maxOutputTokens: 8192,
      temperature: null,
    });
    const workspace = await api<{
      revision: number;
      routes: Record<string, unknown>;
      translationPolicy: { judgment: Record<string, unknown> };
    }>('/api/model-workspace');
    await api(
      '/api/model-workspace',
      {
        expectedRevision: workspace.revision,
        routes: { ...workspace.routes, main: { id: model.id }, translation: { id: model.id } },
        titleModel: null,
        translationPolicy: {
          ...workspace.translationPolicy,
          judgment: { ...workspace.translationPolicy.judgment, enabled: false },
        },
      },
      'PUT'
    );
  });

  afterAll(async () => {
    for (const turn of turns) turn.finish();
    await provider?.close();
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function chatWithScene(text: string | null) {
    const owner = await api<{ id: string }>('/api/content', fixtureBotInput());
    const draft = await api<{ id: string }>('/api/chats', {
      title: 'Streamed text',
      botId: owner.id,
    });
    if (text === null) return api<ChatDetail>(`/api/chats/${draft.id}`);
    const profile = await api<{
      packageAttachments: { id: string; revision: number; role: string }[];
    }>(`/api/chats/${draft.id}/profile`);
    const { chat } = await api<{ chat: { id: string } }>('/api/chats/import-transcript', {
      idempotencyKey: randomUUID(),
      transcript: {
        format: CHAT_TRANSCRIPT_FORMAT,
        version: CHAT_TRANSCRIPT_VERSION,
        exportedAt: new Date().toISOString(),
        title: 'Streamed text',
        packageAttachments: profile.packageAttachments.map(({ id, revision, role }) => ({
          id,
          revision,
          role,
        })),
        notes: [],
        entries: [{ request: 'Synthetic scene', text, translation: null }],
      },
    });
    return api<ChatDetail>(`/api/chats/${chat.id}`);
  }

  function streamReader(taskKind: 'main' | 'translation', taskId: string) {
    const chunks: ResponseChunk[] = [];
    let cursor = 0;
    const groups = () => {
      const byAttempt = new Map<string, ResponseChunk[]>();
      for (const chunk of chunks) {
        const key = JSON.stringify([chunk.attemptId, chunk.segment]);
        byAttempt.set(key, [...(byAttempt.get(key) ?? []), chunk]);
      }
      return [...byAttempt.values()];
    };
    return {
      chunks,
      groups,
      async read() {
        for (;;) {
          const { status, value } = await call<ResponseStreamPage>(
            `/api/response-streams/${taskKind}/${taskId}?after=${cursor}`
          );
          if (status === 404) return;
          expect(status).toBe(200);
          chunks.push(...value.chunks);
          cursor = value.cursor;
          if (!value.hasMore) return;
        }
      },
    };
  }

  async function untilTurn(index: number, finished: () => Promise<boolean>) {
    return vi.waitFor(
      async () => {
        if (turns.length > index) return true;
        if (await finished()) return false;
        throw new Error(`waiting for provider request ${index + 1}`);
      },
      { timeout: 10_000, interval: 10 }
    );
  }

  async function streamCatchesUp(
    reader: ReturnType<typeof streamReader>,
    group: number,
    expected: string
  ) {
    await vi.waitFor(
      async () => {
        await reader.read();
        const text = (reader.groups()[group] ?? []).map((chunk) => chunk.text).join('');
        expect(text, `streamed text of provider response ${group + 1}`).toBe(expected);
      },
      { timeout: 5_000, interval: 10 }
    );
  }

  function expectContiguous(reader: ReturnType<typeof streamReader>) {
    const seqs = reader.chunks.map((chunk) => chunk.seq);
    expect(new Set(seqs).size, 'no chunk is delivered twice').toBe(seqs.length);
    expect(
      seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]!),
      'chunks arrive in sequence order'
    ).toBe(true);
    for (const group of reader.groups()) {
      let offset = 0;
      for (const chunk of group) {
        expect(chunk.offset, 'each chunk starts where the previous one ended').toBe(
          offset + chunk.text.length
        );
        offset = chunk.offset;
      }
    }
  }

  test('main generation streams exactly the saved text with contiguous offsets from one provider call', async () => {
    split = splits['a delta every 7 characters']!;
    const before = provider.requests.length;
    const firstTurn = turns.length;
    const detail = await chatWithScene(null);
    const run = await api<Run>(`/api/chats/${detail.chat.id}/runs`, {
      request: '등대 장면을 이어 써 주세요.',
      expectedRevision: detail.chat.headRevision,
      expectedSettingsRevision: detail.chat.settingsRevision,
      idempotencyKey: randomUUID(),
    });
    const reader = streamReader('main', run.id);
    expect(await untilTurn(firstTurn, async () => false)).toBe(true);
    await streamCatchesUp(reader, 0, MAIN_TEXT);
    turns[firstTurn]!.finish();
    const finished = await vi.waitFor(
      async () => {
        const value = await api<Run>(`/api/runs/${run.id}`);
        expect(value.status).not.toMatch(/^(queued|running)$/u);
        return value;
      },
      { timeout: 10_000, interval: 10 }
    );

    expect(finished.status).toBe('completed');
    const saved = (await api<ChatDetail>(`/api/chats/${detail.chat.id}`)).sources.at(-1)?.text;
    expect(saved).toBe(MAIN_TEXT);
    expect(reader.groups()).toHaveLength(1);
    expect(
      reader
        .groups()[0]!
        .map((chunk) => chunk.text)
        .join('')
    ).toBe(saved);
    expectContiguous(reader);
    expect(provider.requests.length - before).toBe(1);
  });

  describe.each(Object.keys(splits))('translation with Story UI blocks, %s', (name) => {
    test('never leaks markers to the reader, keeps contiguous offsets, restores every block, and uses one provider call', async () => {
      split = splits[name]!;
      const source = sceneText();
      const before = provider.requests.length;
      const firstTurn = turns.length;
      const detail = await chatWithScene(source);
      const scene = detail.sources.at(-1)!;
      expect(scene.text).toBe(source);
      const job = await api<Job>(`/api/sources/${scene.id}/translation`, {});
      const reader = streamReader('translation', job.id);
      const jobDone = async () =>
        !/^(queued|running)$/u.test((await api<Job>(`/api/jobs/${job.id}`)).status);

      let turn = 0;
      while (await untilTurn(firstTurn + turn, jobDone)) {
        const current = turns[firstTurn + turn]!;
        expect(current.role).toBe('translation');
        await streamCatchesUp(reader, turn, current.visible);
        current.finish();
        turn++;
      }

      const finished = await api<Job>(`/api/jobs/${job.id}`);
      expect(finished.status, finished.error ?? '').toBe('completed');
      const saved = finished.result?.text ?? '';
      const ownTurns = turns.slice(firstTurn);

      expect(ownTurns).toHaveLength(1);
      expect(provider.requests.length - before).toBe(1);
      for (let index = 1; index <= 48; index++) {
        const id = `EN-${String(index).padStart(3, '0')} `;
        expect(ownTurns.filter((item) => item.sample?.includes(id)).length).toBe(1);
      }

      const streamed = reader.chunks.map((chunk) => chunk.text).join('');
      expect(streamed).not.toMatch(/UIMORI_UI_TRANSLATION/u);
      expect(reader.groups()).toHaveLength(1);
      expect(
        reader
          .groups()[0]!
          .map((chunk) => chunk.text)
          .join('')
      ).toBe(ownTurns[0]!.visible);
      expectContiguous(reader);

      expect(saved).not.toMatch(/UIMORI_UI_TRANSLATION/u);
      expect(saved).toBe(translateProse(source));
      expect(parseStoryUi(saved).filter((part) => part.kind === 'ui')).toEqual(
        parseStoryUi(source).filter((part) => part.kind === 'ui')
      );
    });
  });
});

describe('client response stream store connection states and recovery', () => {
  function createTestHarness(readPage: NonNullable<ResponseStreamStoreDeps['readPage']>) {
    const scheduled: { delay: number; callback: () => void; cancelled: boolean }[] = [];
    const frames: { callback: () => void; cancelled: boolean }[] = [];
    const deps: ResponseStreamStoreDeps = {
      readPage,
      watchPush: () => () => {},
      isPushed: () => false,
      isHidden: () => false,
      scheduleFrame: (callback) => {
        const entry = { callback, cancelled: false };
        frames.push(entry);
        return frames.length;
      },
      cancelFrame: (handle) => {
        const entry = frames[handle - 1];
        if (entry) entry.cancelled = true;
      },
      setTimeout: (callback, delay) => {
        const entry = { delay, callback, cancelled: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle) => {
        const entry = handle as unknown as { cancelled: boolean } | undefined;
        if (entry) entry.cancelled = true;
      },
      listenResume: () => () => {},
    };
    const store = createResponseStreamStore({
      taskKind: 'main',
      taskId: 'run-1',
      settled: false,
      deps,
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };
    const flushFrames = () => {
      for (const entry of frames.splice(0)) {
        if (!entry.cancelled) entry.callback();
      }
    };
    const runNextTimer = async () => {
      const next = scheduled.find((item) => !item.cancelled);
      expect(next).toBeDefined();
      scheduled.splice(scheduled.indexOf(next!), 1);
      next!.callback();
      await flushMicrotasks();
    };
    return { store, scheduled, flushMicrotasks, flushFrames, runNextTimer };
  }

  test('transient HTTP 5xx and network errors emit reconnecting with exponential backoff and recover automatically', async () => {
    let calls = 0;
    const harness = createTestHarness(async (_kind, _id, after) => {
      calls++;
      if (calls === 1) throw new ApiError('Bad gateway', 502, 'BAD_GATEWAY');
      if (calls === 2) throw new TypeError('Failed to fetch');
      return {
        taskKind: 'main',
        taskId: 'run-1',
        status: 'running',
        cursor: after + 1,
        hasMore: false,
        chunks: [{ seq: 1, attemptId: 'a1', segment: 0, offset: 2, text: '복구' }],
      };
    });

    harness.store.start();
    await harness.flushMicrotasks();
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: true,
      connectionState: 'reconnecting',
    });
    expect(harness.store.getSnapshot().haltReason).toBeUndefined();
    expect(harness.scheduled.at(-1)?.delay).toBe(1200);

    await harness.runNextTimer();
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: true,
      connectionState: 'reconnecting',
    });
    expect(harness.scheduled.at(-1)?.delay).toBe(2400);

    await harness.runNextTimer();
    harness.flushFrames();
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: false,
      connectionState: 'connected',
      segments: [['0:a1', '복구']],
    });
    expect(harness.store.getSnapshot().haltReason).toBeUndefined();
    harness.store.dispose();
  });

  test('HTTP 401/403 halts polling with auth reason and reconnect() preserves cursor/segments and resumes', async () => {
    const requestedAfter: number[] = [];
    let failAuth = false;
    const harness = createTestHarness(async (_kind, _id, after) => {
      requestedAfter.push(after);
      if (requestedAfter.length === 1) {
        return {
          taskKind: 'main',
          taskId: 'run-1',
          status: 'running',
          cursor: 1,
          hasMore: false,
          chunks: [{ seq: 1, attemptId: 'a1', segment: 0, offset: 2, text: '앞문' }],
        };
      }
      if (failAuth) {
        throw new ApiError('Auth required', 401, 'UNAUTHORIZED');
      }
      return {
        taskKind: 'main',
        taskId: 'run-1',
        status: 'completed',
        cursor: 2,
        hasMore: false,
        chunks: [{ seq: 2, attemptId: 'a1', segment: 0, offset: 4, text: '뒷문' }],
      };
    });

    harness.store.start();
    await harness.flushMicrotasks();
    harness.flushFrames();
    expect(harness.store.getSnapshot().segments).toEqual([['0:a1', '앞문']]);

    failAuth = true;
    await harness.runNextTimer();
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: true,
      connectionState: 'halted',
      haltReason: 'auth',
      segments: [['0:a1', '앞문']],
    });
    expect(harness.scheduled.filter((item) => !item.cancelled)).toHaveLength(0);

    failAuth = false;
    harness.store.reconnect();
    await harness.flushMicrotasks();
    expect(requestedAfter).toEqual([0, 1, 1]);
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: false,
      connectionState: 'connected',
      status: 'completed',
      loaded: true,
      segments: [['0:a1', '앞문뒷문']],
    });
    expect(harness.store.getSnapshot().haltReason).toBeUndefined();

    // Calling reconnect() after natural completion is a no-op
    harness.store.reconnect();
    await harness.flushMicrotasks();
    expect(requestedAfter).toEqual([0, 1, 1]);
    harness.store.dispose();
  });

  test('ResponseStreamError halts polling with stream_error and reconnect() resets cursor, texts, and offsets', async () => {
    const requestedAfter: number[] = [];
    let phase: 'initial' | 'corrupt' | 'recovered' = 'initial';
    const harness = createTestHarness(async (_kind, _id, after) => {
      requestedAfter.push(after);
      if (phase === 'initial') {
        return {
          taskKind: 'main',
          taskId: 'run-1',
          status: 'running',
          cursor: 1,
          hasMore: false,
          chunks: [{ seq: 1, attemptId: 'a1', segment: 0, offset: 2, text: '첫줄' }],
        };
      }
      if (phase === 'corrupt') {
        return {
          taskKind: 'main',
          taskId: 'run-1',
          status: 'running',
          cursor: 2,
          hasMore: false,
          chunks: [{ seq: 2, attemptId: 'a1', segment: 0, offset: 99, text: '깨짐' }],
        };
      }
      return {
        taskKind: 'main',
        taskId: 'run-1',
        status: 'completed',
        cursor: 2,
        hasMore: false,
        chunks: [
          { seq: 1, attemptId: 'a1', segment: 0, offset: 2, text: '첫줄' },
          { seq: 2, attemptId: 'a1', segment: 0, offset: 4, text: '둘줄' },
        ],
      };
    });

    harness.store.start();
    await harness.flushMicrotasks();
    harness.flushFrames();
    expect(harness.store.getSnapshot().segments).toEqual([['0:a1', '첫줄']]);

    phase = 'corrupt';
    await harness.runNextTimer();
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: true,
      connectionState: 'halted',
      haltReason: 'stream_error',
    });

    phase = 'recovered';
    harness.store.reconnect();
    await harness.flushMicrotasks();
    expect(requestedAfter).toEqual([0, 1, 0]);
    expect(harness.store.getSnapshot()).toMatchObject({
      disconnected: false,
      connectionState: 'connected',
      status: 'completed',
      loaded: true,
      segments: [['0:a1', '첫줄둘줄']],
    });
    expect(harness.store.getSnapshot().haltReason).toBeUndefined();
    harness.store.dispose();
  });

  test('ResponseDisplay renders Korean async wait copy without mounting StreamingResponse for active batch runs', () => {
    const scheduledHtml = renderToStaticMarkup(
      createElement(ResponseDisplay, {
        mode: 'stream',
        taskKind: 'main',
        taskId: 'run-batch-1',
        taskStatus: 'running',
        executionMode: 'batch',
        executionProtocol: 'anthropic-messages-v1',
      })
    );
    expect(scheduledHtml).toContain('예약 생성');
    expect(scheduledHtml).toContain('화면을 나가도 괜찮아요');
    expect(scheduledHtml).not.toContain('Batch');
    expect(scheduledHtml).not.toContain('streaming-response');

    const deferredHtml = renderToStaticMarkup(
      createElement(ResponseDisplay, {
        mode: 'stream',
        taskKind: 'main',
        taskId: 'run-deferred-1',
        taskStatus: 'queued',
        executionMode: 'batch',
        executionProtocol: 'vertex-gemini-v1',
      })
    );
    expect(deferredHtml).toContain('지연 응답');
    expect(deferredHtml).toContain('화면을 나가도 괜찮아요');
    expect(deferredHtml).not.toContain('Deferred');
  });

  test('TurnActivity preserves elapsed time and active phase summary when SSE disconnects', () => {
    const startedAt = new Date(Date.now() - 45_000).toISOString();
    const run = {
      id: 'run-1',
      chatId: 'chat-1',
      status: 'running',
      phase: 'lore',
      request: '계속 써 주세요',
      createdAt: startedAt,
    } as unknown as ReaderRun;
    const html = renderToStaticMarkup(
      createElement(TurnActivity, {
        run,
        jobs: [],
        activities: [
          {
            id: 'run-1',
            kind: 'main',
            status: 'running',
            startedAt,
            createdAt: startedAt,
            updatedAt: startedAt,
            finishedAt: null,
            sourceRevision: null,
            generation: 1,
          },
        ],
        connected: false,
        revision: 1,
        refresh: async () => {},
        onError: () => {},
      })
    );
    expect(html).toContain('로어를 고르는 중');
    expect(html).toContain('상태를 주기적으로 확인 중');
    expect(html).toMatch(/<small>[^<]+<\/small>/u);
  });
});
