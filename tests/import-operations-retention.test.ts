import { describe, expect, test } from 'vitest';
import {
  pruneExpiredExecutionInputs,
  pruneImportOperations,
} from '../server/execution/execution-retention.js';
import { retryRun } from '../server/execution/run-retry.js';
import { saveImportReceipt } from '../server/library/import-operations.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function insertRun(
  store: ReturnType<typeof createTestStore>,
  chatId: string,
  id: string,
  status: 'queued' | 'running' | 'completed' | 'failed',
  updatedAt: string,
  command: Record<string, unknown> = {}
) {
  store.db
    .prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,usage,created_at,updated_at)
       VALUES(?,?,NULL,?,'req','{}',?,?,'{"modelCalls":0,"inputTokens":0,"outputTokens":0,"costUsd":0}',?,?)`
    )
    .run(id, chatId, status, `rk-${id}`, JSON.stringify(command), updatedAt, updatedAt);
}

describe('import_operations bounded retention', () => {
  test('prunes orphan retry receipts whose original or retried run is gone while keeping live retries', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '보관 테스트');
    const cutoff = '2026-12-20T00:00:00.000Z';

    insertRun(store, chat.id, 'orig-live', 'completed', '2026-12-01T00:00:00.000Z');
    insertRun(store, chat.id, 'run-old-orphan-orig', 'completed', '2026-12-10T00:00:00.000Z', {
      retryOf: 'orig-deleted',
    });
    insertRun(store, chat.id, 'run-old-live-orig', 'completed', '2026-12-10T00:00:00.000Z', {
      retryOf: 'orig-live',
    });
    insertRun(store, chat.id, 'run-recent-done', 'completed', '2026-12-25T00:00:00.000Z', {
      retryOf: 'orig-deleted',
    });
    insertRun(store, chat.id, 'run-active', 'running', '2026-12-01T00:00:00.000Z', {
      retryOf: 'orig-deleted',
    });

    saveImportReceipt(store, 'retry:orig-deleted:k1', 'd1', { runId: 'run-old-orphan-orig' });
    saveImportReceipt(store, 'retry:orig-live:k2', 'd2', { runId: 'run-old-live-orig' });
    saveImportReceipt(store, 'retry:orig-gone:k3', 'd3', { runId: 'run-deleted' });
    saveImportReceipt(store, 'retry:orig-deleted:k4', 'd4', { runId: 'run-recent-done' });
    saveImportReceipt(store, 'retry:orig-deleted:k5', 'd5', { runId: 'run-active' });
    saveImportReceipt(store, 'chat:keep-me', 'd6', { chatId: chat.id });

    const pruned = pruneImportOperations(store.db, cutoff, 500);
    expect(pruned).toBe(2);

    const remaining = (
      store.db.prepare('SELECT key FROM import_operations ORDER BY rowid ASC').all() as {
        key: string;
      }[]
    ).map((r) => r.key);
    expect(remaining).toEqual([
      'retry:orig-live:k2',
      'retry:orig-deleted:k4',
      'retry:orig-deleted:k5',
      'chat:keep-me',
    ]);
  });

  test('caps non-protected rows to maxRows by rowid DESC without evicting live or active retry receipts', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '상한 테스트');
    insertRun(store, chat.id, 'orig-1', 'completed', '2026-12-01T00:00:00.000Z');
    insertRun(store, chat.id, 'run-queued', 'queued', '2026-12-01T00:00:00.000Z');
    insertRun(store, chat.id, 'run-copy-done', 'completed', '2026-12-02T00:00:00.000Z', {
      retryOf: 'orig-1',
    });

    saveImportReceipt(store, 'retry:deleted-orig:active', 'd0', { runId: 'run-queued' });
    saveImportReceipt(store, 'retry:orig-1:copy-key', 'd00', { runId: 'run-copy-done' });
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
      'retry:deleted-orig:active',
      'retry:orig-1:copy-key',
      'chat:item-8',
      'chat:item-9',
      'chat:item-10',
    ]);
  });

  test('copy retry deduplication survives retention sweep and 500+ subsequent receipts without duplicating chats or runs', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '복사 재시도 멱등성');
    const origRunId = 'orig-run-1';
    insertRun(store, chat.id, origRunId, 'completed', '2026-01-01T00:00:00.000Z');

    const first = retryRun(store, origRunId, 'idem-copy-1', { mode: 'copy' });
    expect(first.created).toBe(true);
    store.db
      .prepare("UPDATE runs SET status='completed', updated_at=? WHERE id=?")
      .run('2026-01-02T00:00:00.000Z', first.run.id);

    for (let i = 0; i < 520; i++) {
      saveImportReceipt(store, `chat:noise-${i}`, `d-${i}`, { chatId: chat.id });
    }

    pruneExpiredExecutionInputs(store.db, { nowMs: Date.parse('2026-12-28T00:00:00.000Z') });

    const replay = retryRun(store, origRunId, 'idem-copy-1', { mode: 'copy' });
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(first.run.id);

    const chatCount = Number(
      (store.db.prepare('SELECT COUNT(*) AS count FROM chats').get() as { count: number }).count
    );
    expect(chatCount).toBe(2);
  });

  test('pruneExpiredExecutionInputs prunes orphan retry receipts automatically', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '자동 정리 테스트');
    insertRun(store, chat.id, 'run-expired', 'failed', '2026-01-01T00:00:00.000Z', {
      retryOf: 'deleted-original',
    });
    saveImportReceipt(store, 'retry:deleted-original:k1', 'd1', { runId: 'run-expired' });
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
