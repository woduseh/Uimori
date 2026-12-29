import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { ReaderActivity } from '../core/types.js';
import { createApp } from '../server/app.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';
import { taskHistoryRows } from '../web/features/story/TaskHistory.js';

test('illustration history filters before paging, counts all statuses and leaves the mixed activity cursor intact', async () => {
  const dir = createTestDirectory('uimori-task-illustrations-');
  onTestFinished(dir.remove);
  const app = await createApp({
    dbPath: join(dir.directory, 'app.sqlite'),
    buildId: 'test-task-illustrations',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(() => app.close());
  const store = app.store;
  const { id } = createFixtureChat(store, '긴 채팅의 삽화');
  const source = completedSource(store, id);
  const other = createFixtureChat(store, '다른 채팅');
  const elsewhere = completedSource(store, other.id);
  const request = (query: string, chatId = id) =>
    app.inject({ method: 'GET', url: `/api/chats/${chatId}/activities?${query}` });
  const insert =
    store.db.prepare(`INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,created_at,updated_at)
 VALUES(?,?,?,?,'manual',?,1,1,'{"task":"render","generator":"fixture"}',?,?)`);
  const at = '2026-01-01T00:00:00.000Z';
  const run =
    store.db.prepare(`INSERT INTO runs(id,chat_id,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
 VALUES(?,?,'completed','test','{}',?,'{}',?,?,?)`);
  store.transaction(() => {
    for (let i = 0; i < 100; i++) {
      const key = 'new-run-' + i;
      run.run(key, id, key, source.id, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    }
    insert.run('other-ill', other.id, elsewhere.id, elsewhere.hash, 'failed', at, at);
    for (const [i, status] of [
      'failed',
      'interrupted',
      'cancelled',
      'running',
      'queued',
      ...Array<string>(100).fill('completed'),
    ].entries()) {
      insert.run('ill-' + String(i).padStart(3, '0'), id, source.id, source.hash, status, at, at);
    }
  });
  const mixed = await request('limit=100');
  expect(mixed.statusCode).toBe(200);
  expect(mixed.json().items).toHaveLength(100);
  expect(mixed.json().items.every((row: ReaderActivity) => row.kind === 'main')).toBe(true);
  expect(mixed.json()).not.toHaveProperty('illustrationCounts');
  expect((await request('before=' + mixed.json().nextCursor)).statusCode).toBe(200);

  const first = await request('illustrationFilter=all&limit=100');
  expect(first.statusCode).toBe(200);
  const { items, nextCursor, illustrationCounts } = first.json();
  expect(illustrationCounts).toEqual({ all: 105, running: 2, issue: 2 });
  expect(items).toHaveLength(100);
  expect(
    items.every((row: ReaderActivity) => row.kind === 'illustration' && row.status === 'completed')
  ).toBe(true);
  expect(taskHistoryRows([], [], items, 'all', null, illustrationCounts).counts).toEqual(
    illustrationCounts
  );
  const last = await request('illustrationFilter=all&before=' + nextCursor);
  expect(last.json().items.map((row: ReaderActivity) => row.id)).toEqual([
    'ill-004',
    'ill-003',
    'ill-002',
    'ill-001',
    'ill-000',
  ]);
  expect(last.json().nextCursor).toBeNull();
  const issue = (await request('illustrationFilter=issue&limit=1')).json();
  expect(issue.items).toMatchObject([
    { id: 'ill-001', status: 'interrupted', executionUncertain: true },
  ]);
  expect(
    (await request('illustrationFilter=issue&before=' + issue.nextCursor)).json().items
  ).toMatchObject([{ id: 'ill-000', status: 'failed' }]);
  expect((await request('illustrationFilter=running')).json().items).toMatchObject([
    { status: 'queued' },
    { status: 'running' },
  ]);
  expect((await request('illustrationFilter=issue&before=' + nextCursor)).statusCode).toBe(400);
  expect((await request('illustrationFilter=all&before=' + nextCursor, other.id)).statusCode).toBe(
    400
  );
  expect((await request('illustrationFilter=unknown')).statusCode).toBe(400);
  expect((await request('before=' + nextCursor)).statusCode).toBe(400);
});
