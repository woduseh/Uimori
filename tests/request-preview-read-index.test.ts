import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Store } from '../server/store.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    fn();
  }
});

function createTempStore(): Store {
  const dir = createTestDirectory('uimori-preview-index-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  cleanup.push(() => {
    store.close();
    dir.remove();
  });
  return store;
}

const PREVIOUS_WRITING_SNAPSHOT_SQL = `SELECT request, input_tokens AS inputTokens
  FROM attempts
  WHERE chat_id=? AND job_id IS NULL AND usage_kind='writing' AND status='completed'
  ORDER BY rowid DESC LIMIT 1`;

const PREVIOUS_WRITING_FINGERPRINT_SQL = `SELECT id, json_extract(request, '$.prefixFingerprint') AS prefixFingerprint
  FROM attempts
  WHERE chat_id=? AND job_id IS NULL AND usage_kind='writing' AND status='completed'
    AND json_extract(request, '$.prefixFingerprint') IS NOT NULL
  ORDER BY rowid DESC LIMIT 1`;

describe('request-preview partial read index', () => {
  test('uses attempts_chat_writing_status without TEMP B-TREE for previous writing snapshot and prefix fingerprint queries', () => {
    const store = createTempStore();

    const indexRow = store.db
      .prepare(
        "SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type='index' AND name='attempts_chat_writing_status'"
      )
      .get() as { name?: string; tableName?: string; sql?: string } | undefined;
    expect(indexRow?.name).toBe('attempts_chat_writing_status');
    expect(indexRow?.tableName).toBe('attempts');

    const snapshotPlan = (
      store.db.prepare(`EXPLAIN QUERY PLAN ${PREVIOUS_WRITING_SNAPSHOT_SQL}`).all('chat-1') as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(snapshotPlan.some((d) => d.includes('attempts_chat_writing_status'))).toBe(true);
    expect(snapshotPlan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);

    const fingerprintPlan = (
      store.db.prepare(`EXPLAIN QUERY PLAN ${PREVIOUS_WRITING_FINGERPRINT_SQL}`).all('chat-1') as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(fingerprintPlan.some((d) => d.includes('attempts_chat_writing_status'))).toBe(true);
    expect(fingerprintPlan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
  });

  test('returns the latest completed writing attempt in reverse rowid order via the partial index', () => {
    const store = createTempStore();
    const now = new Date().toISOString();

    const insertChat = store.db.prepare(
      'INSERT INTO chats(id,title,head_revision,settings_revision,settings,created_at) VALUES(?,?,?,?,?,?)'
    );
    insertChat.run('chat-1', 'Target Chat', null, 1, '{}', now);
    insertChat.run('chat-2', 'Other Chat', null, 1, '{}', now);

    const insertRun = store.db.prepare(
      'INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,error,usage,created_at,updated_at,partial_text) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    insertRun.run(
      'run-1',
      'chat-1',
      null,
      'completed',
      'r1',
      '{}',
      'rk-1',
      '{}',
      null,
      null,
      null,
      now,
      now,
      null
    );
    insertRun.run(
      'run-2',
      'chat-1',
      null,
      'completed',
      'r2',
      '{}',
      'rk-2',
      '{}',
      null,
      null,
      null,
      now,
      now,
      null
    );
    insertRun.run(
      'run-3',
      'chat-2',
      null,
      'completed',
      'r3',
      '{}',
      'rk-3',
      '{}',
      null,
      null,
      null,
      now,
      now,
      null
    );

    const insertAttempt = store.db.prepare(
      'INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,input_tokens,output_tokens,cost_usd,raw_usage,price_revision,error,started_at,usage_kind,is_synthetic,usage_detached) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );

    const req1 = JSON.stringify({
      requestReceipt: { model: { title: 'Model A' } },
      prefixFingerprint: { version: 1, blocks: [{ key: 'sys', hash: 'h1', tokens: 10 }] },
    });
    const req2 = JSON.stringify({
      requestReceipt: { model: { title: 'Model B' } },
    });
    const reqOtherChat = JSON.stringify({
      requestReceipt: { model: { title: 'Other Model' } },
      prefixFingerprint: { version: 1, blocks: [{ key: 'sys', hash: 'h-other', tokens: 20 }] },
    });

    insertAttempt.run(
      'att-1',
      'chat-1',
      'run-1',
      null,
      'main',
      'c1',
      'm1',
      'completed',
      req1,
      null,
      111,
      50,
      0,
      null,
      null,
      null,
      now,
      'writing',
      0,
      0
    );
    insertAttempt.run(
      'att-2',
      'chat-1',
      'run-2',
      null,
      'main',
      'c1',
      'm1',
      'completed',
      req2,
      null,
      222,
      60,
      0,
      null,
      null,
      null,
      now,
      'writing',
      0,
      0
    );
    insertAttempt.run(
      'att-3',
      'chat-1',
      'run-2',
      null,
      'main',
      'c1',
      'm1',
      'failed',
      req1,
      null,
      333,
      0,
      0,
      null,
      null,
      'err',
      now,
      'writing',
      0,
      0
    );
    insertAttempt.run(
      'att-4',
      'chat-1',
      'run-2',
      null,
      'title',
      'c1',
      'm1',
      'completed',
      req1,
      null,
      444,
      10,
      0,
      null,
      null,
      null,
      now,
      'title',
      0,
      0
    );
    insertAttempt.run(
      'att-5',
      'chat-2',
      'run-3',
      null,
      'main',
      'c1',
      'm1',
      'completed',
      reqOtherChat,
      null,
      555,
      70,
      0,
      null,
      null,
      null,
      now,
      'writing',
      0,
      0
    );

    const latestSnapshot = store.db.prepare(PREVIOUS_WRITING_SNAPSHOT_SQL).get('chat-1') as
      | { request: string; inputTokens: number }
      | undefined;
    expect(latestSnapshot?.inputTokens).toBe(222);
    expect(JSON.parse(latestSnapshot!.request).requestReceipt.model.title).toBe('Model B');

    const latestFingerprint = store.db.prepare(PREVIOUS_WRITING_FINGERPRINT_SQL).get('chat-1') as
      | { id: string; prefixFingerprint: string }
      | undefined;
    expect(latestFingerprint?.id).toBe('att-1');
  });
});
