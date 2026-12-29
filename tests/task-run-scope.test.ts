import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildPrefixFingerprint } from '../core/prefix-fingerprint.js';
import type { ChatTraceCall } from '../core/task-trace.js';
import { createApp } from '../server/app.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { chatTraceCalls } from '../server/execution/task-trace.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

test('one task preserves full-list costs, current translation, tools and cross-scene cache comparisons', async () => {
  const dir = createTestDirectory('uimori-run-scope-');
  onTestFinished(dir.remove);
  const app = await createApp({
    dbPath: join(dir.directory, 'app.sqlite'),
    buildId: 'test-run-scope',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(() => app.close());
  const { store } = app;
  const { db } = store;
  const { id } = createFixtureChat(store, '장면별 비용');
  const a = completedSource(store, id, '하나');
  const b = completedSource(store, id, '둘');
  const other = completedSource(store, createFixtureChat(store, '다른 채팅').id);
  const job =
    db.prepare(`INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,created_at,updated_at)
    VALUES(?,?,?,?,'translation',?,?,?,?)`);
  job.run('old', id, a.id, a.hash, 'failed', 1, a.createdAt, a.createdAt);
  job.run('translation', id, b.id, b.hash, 'completed', 1, b.createdAt, b.createdAt);
  job.run('replacement', id, b.id, b.hash, 'failed', 2, b.createdAt, b.createdAt);
  job.run('stale', id, b.id, a.hash, 'completed', 3, b.createdAt, b.createdAt);
  db.prepare(`INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,diagnostic,created_at,updated_at)
    VALUES('image-job',?,?,?,'manual','completed','{}','{"attempts":["image"]}',?,?)`).run(
    id,
    b.id,
    b.hash,
    b.createdAt,
    b.createdAt
  );
  const add =
    db.prepare(`INSERT INTO attempts(id,chat_id,run_id,job_id,role,usage_kind,connection_id,model_id,status,request,response,started_at,input_tokens,output_tokens,cost_usd,raw_usage)
    VALUES(?,?,?,?,?,?,'local','fixture',?,?,?,?,10,5,0.25,'{"modelCalls":2}')`);
  const at = (index: number) => new Date(1700000000000 + index * 1000).toISOString();
  const request = JSON.stringify({
    prefixFingerprint: buildPrefixFingerprint('openai-chat-v1', 'fixture', {
      messages: [{ role: 'user', content: '등대' }],
    }),
  });
  let index = 0;
  const insert = (
    key: string,
    run: string | null,
    jobId: string | null,
    usage = 'writing',
    status = 'completed',
    role = 'main',
    chat = id
  ) =>
    add.run(
      key,
      chat,
      run,
      jobId,
      role,
      usage,
      status,
      request,
      '{"executionDiagnostic":{"elapsedMs":200}}',
      at(index++)
    );
  insert('first', a.runId, null, 'unclassified');
  insert('other', other.runId, null, 'writing', 'completed', 'main', other.chatId);
  insert('mock', a.runId, null, 'writing', 'mock');
  insert('before', null, 'old', 'translation', 'failed', 'translation');
  insert('cancelled', b.runId, null, 'writing', 'cancelled');
  insert('retry', b.runId, null);
  insert('interleaved', a.runId, null);
  insert('last', b.runId, null);
  insert('paid', null, 'translation', 'translation', 'completed', 'translation');
  insert('image', null, null, 'image', 'completed', 'illustration');
  insert('unowned', null, null);
  const log = (attemptId: string) =>
    JSON.stringify({ name: 'lookup', attemptId, startedAt: at(20), providedResultChars: 42 });
  db.prepare("INSERT INTO execution_tool_diagnostics(run_id,origin,data) VALUES(?,'writer',?)").run(
    b.runId,
    log('retry')
  );
  db.prepare(
    "INSERT INTO execution_tool_diagnostics(job_id,origin,data) VALUES('translation','translation',?)"
  ).run(log('paid'));
  db.prepare(
    "INSERT INTO execution_tool_diagnostics(illustration_job_id,origin,data) VALUES('image-job','illustration',?)"
  ).run(log('image'));
  const get = async (resource: string, runId?: string) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/chats/${id}/${resource}${runId ? '?runId=' + runId : ''}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  const all: ChatTraceCall[] = await get('attempts');
  const scoped: ChatTraceCall[] = await get('attempts', b.runId);
  expect(scoped).toEqual(all.filter((call) => call.sceneRunId === b.runId));
  expect(scoped).toMatchObject([
    {
      id: 'cancelled',
      prefixXray: {
        previousAttemptId: 'first',
        previousSameRun: false,
        startGapMs: 4000,
        idleGapMs: 3800,
        diff: expect.any(Object),
      },
    },
    {
      id: 'retry',
      prefixXray: { previousAttemptId: 'cancelled', previousSameRun: true },
      tools: [{ name: 'lookup' }],
    },
    { id: 'last', prefixXray: { previousAttemptId: 'interleaved', previousSameRun: false } },
    {
      id: 'paid',
      owner: 'job',
      prefixXray: { previousAttemptId: 'before' },
      tools: [{ resultChars: 42 }],
    },
    { id: 'image', owner: 'illustration', tools: [{ resultChars: 42 }] },
  ]);
  const runs = await get('reader-runs');
  expect(await get('reader-runs', b.runId)).toEqual(
    runs.filter((run: { id: string }) => run.id === b.runId)
  );
  expect(await get('reader-runs', b.runId)).toMatchObject([
    { sceneCost: { usd: 1.25, attemptCount: 5 }, estimatedCost: { usd: 0.75 } },
  ]);
  expect(await get('jobs')).toHaveLength(2);
  expect(await get('jobs', b.runId)).toMatchObject([{ id: 'replacement', status: 'failed' }]);
  for (const resource of ['jobs', 'attempts', 'reader-runs'])
    expect(await get(resource, other.runId)).toEqual([]);
  expect(await get('attempts')).toEqual(all);
});

test('one run in a long chat returns only its own attempts with a bounded SQL count', () => {
  const store = createTestStore();
  const { id } = createFixtureChat(store, '긴 채팅');
  const { db } = store;
  const run =
    db.prepare(`INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
    VALUES(?,?,'completed','test','{}',?,'{}',?,'2026','2026')`);
  const source = db.prepare(
    `INSERT INTO sources(id,chat_id,run_id,text,hash,created_at) VALUES(?,?,?,'text','hash','2026')`
  );
  const job =
    db.prepare(`INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,created_at,updated_at)
    VALUES(?,?,?,'hash','translation','completed','2026','2026')`);
  const attempt =
    db.prepare(`INSERT INTO attempts(id,chat_id,run_id,job_id,role,usage_kind,connection_id,model_id,status,request,response,started_at,input_tokens,output_tokens,cost_usd)
    VALUES(?,?,?,?,?,?,'local','fixture','completed','{}','{}','2026-01-01T00:00:00Z',10,3,0.5)`);
  store.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const r = 'run-' + i,
        s = 'scene-' + i,
        j = 'job-' + i;
      run.run(r, id, r, s);
      source.run(s, id, r);
      job.run(j, id, s);
      for (let k = 0; k < 3; k++) attempt.run(r + '-' + k, id, r, null, 'main', 'writing');
      attempt.run(j, id, null, j, 'translation', 'translation');
    }
  });
  const usage = { statements: 0, elapsedMs: 0 };
  const all = chatTraceCalls(store, id);
  const calls = measureSql(usage, () => chatTraceCalls(store, id, 'run-999'));
  expect(all).toHaveLength(4000);
  expect(calls).toHaveLength(4);
  expect(calls).toEqual(all.slice(-4));
  expect(usage.statements).toBeLessThanOrEqual(6);
});
