import { describe, expect, test } from 'vitest';
import {
  pruneExpiredExecutionInputs,
  pruneImportOperations,
} from '../server/execution/execution-retention.js';
import { saveImportReceipt } from '../server/library/import-operations.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function insertRun(
  store: ReturnType<typeof createTestStore>,
  chatId: string,
  id: string,
  status: 'queued' | 'running' | 'completed' | 'failed',
  updatedAt: string
) {
  store.db
    .prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,usage,created_at,updated_at)
       VALUES(?,?,NULL,?,'req','{}',?,'{}','{"modelCalls":0,"inputTokens":0,"outputTokens":0,"costUsd":0}',?,?)`
    )
    .run(id, chatId, status, `rk-${id}`, updatedAt, updatedAt);
}

describe('import_operations bounded retention', () => {
  test('prunes stale/orphan retry receipts while keeping active and recent retries', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '보관 테스트');
    const cutoff = '2026-12-20T00:00:00.000Z';

    insertRun(store, chat.id, 'run-old-done', 'completed', '2026-12-10T00:00:00.000Z');
    insertRun(store, chat.id, 'run-recent-done', 'completed', '2026-12-25T00:00:00.000Z');
    insertRun(store, chat.id, 'run-active', 'running', '2026-12-01T00:00:00.000Z');

    saveImportReceipt(store, 'retry:old-done', 'd1', { runId: 'run-old-done' });
    saveImportReceipt(store, 'retry:orphan', 'd2', { runId: 'run-deleted' });
    saveImportReceipt(store, 'retry:recent-done', 'd3', { runId: 'run-recent-done' });
    saveImportReceipt(store, 'retry:active', 'd4', { runId: 'run-active' });
    saveImportReceipt(store, 'chat:keep-me', 'd5', { chatId: chat.id });

    const pruned = pruneImportOperations(store.db, cutoff, 500);
    expect(pruned).toBe(2);

    const remaining = (
      store.db.prepare('SELECT key FROM import_operations ORDER BY rowid ASC').all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(remaining).toEqual(['retry:recent-done', 'retry:active', 'chat:keep-me']);
  });

  test('caps total rows to maxRows by rowid DESC without evicting active retry receipts', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '상한 테스트');
    insertRun(store, chat.id, 'run-queued', 'queued', '2026-12-01T00:00:00.000Z');

    saveImportReceipt(store, 'retry:queued-active', 'd0', { runId: 'run-queued' });
    for (let i = 1; i <= 10; i++) {
      saveImportReceipt(store, `chat:item-${i}`, `d${i}`, { chatId: chat.id });
    }

    const pruned = pruneImportOperations(store.db, '2026-12-20T00:00:00.000Z', 3);
    expect(pruned).toBe(7);

    const remaining = (
      store.db.prepare('SELECT key FROM import_operations ORDER BY rowid ASC').all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(remaining).toEqual([
      'retry:queued-active',
      'chat:item-8',
      'chat:item-9',
      'chat:item-10',
    ]);
  });

  test('pruneExpiredExecutionInputs invokes import_operations retention automatically', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '자동 정리 테스트');
    insertRun(store, chat.id, 'run-expired', 'failed', '2026-01-01T00:00:00.000Z');
    saveImportReceipt(store, 'retry:expired', 'd1', { runId: 'run-expired' });
    saveImportReceipt(store, 'transcript:recent', 'd2', { chatId: chat.id });

    pruneExpiredExecutionInputs(store.db, { nowMs: Date.parse('2026-12-28T00:00:00.000Z') });

    const remaining = (
      store.db.prepare('SELECT key FROM import_operations ORDER BY rowid ASC').all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(remaining).toEqual(['transcript:recent']);
  });
});
