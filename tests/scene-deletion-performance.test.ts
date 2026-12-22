import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { sha256Hex } from '../core/sha256.js';
import { AppError } from '../server/app-errors.js';
import { deleteScenesSync, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) {
    fn();
  }
});

function createTempStore(): Store {
  const dir = createTestDirectory('uimori-scene-del-perf-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  cleanup.push(() => {
    store.close();
    dir.remove();
  });
  return store;
}

function queryPlanDetails(store: Store, sql: string, ...params: unknown[]): string[] {
  return (
    store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as {
      detail: string;
    }[]
  ).map((row) => row.detail);
}

function tableScans(details: string[]): string[] {
  return details.filter((d) => /\bSCAN\b/u.test(d) && !d.includes('json_each'));
}

describe('scene deletion indexes and batched queries', () => {
  test('creates all 10 non-partial deletion and FK indexes', () => {
    const store = createTempStore();
    const expectedIndexes: ReadonlyArray<[string, string]> = [
      ['sources_parent_revision', 'sources'],
      ['chats_head_revision', 'chats'],
      ['runs_parent_revision', 'runs'],
      ['push_outbox_source', 'push_outbox'],
      ['provider_batches_run', 'provider_batches'],
      ['provider_batches_job', 'provider_batches'],
      ['bookmarks_source', 'bookmarks'],
      ['reading_positions_source', 'reading_positions'],
      ['chat_lore_state_source', 'chat_lore_state'],
      ['response_stream_tasks_run', 'response_stream_tasks'],
    ];

    for (const [name, table] of expectedIndexes) {
      const row = store.db
        .prepare(
          "SELECT name, tbl_name AS tableName, sql FROM sqlite_schema WHERE type='index' AND name=?"
        )
        .get(name) as { name?: string; tableName?: string; sql?: string } | undefined;
      expect(row?.name).toBe(name);
      expect(row?.tableName).toBe(table);
      expect(row?.sql).toBeDefined();
      expect(row?.sql).not.toMatch(/\bWHERE\b/iu);
    }
  });

  test('EXPLAIN QUERY PLAN uses indexes with zero table SCANs for cross-chat checks and batched deletion under PRAGMA foreign_keys=ON', () => {
    const store = createTempStore();
    const fkOn = store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    expect(fkOn.foreign_keys).toBe(1);

    const crossChatChecks: ReadonlyArray<[string, string, string[]]> = [
      [
        'sources_parent_revision',
        'SELECT 1 FROM sources WHERE chat_id!=? AND parent_revision IN (SELECT value FROM json_each(?)) LIMIT 1',
        ['chat-1', '["src-1"]'],
      ],
      [
        'chats_head_revision',
        'SELECT 1 FROM chats WHERE id!=? AND head_revision IN (SELECT value FROM json_each(?)) LIMIT 1',
        ['chat-1', '["src-1"]'],
      ],
      [
        'runs_parent_revision',
        'SELECT 1 FROM runs WHERE chat_id!=? AND parent_revision IN (SELECT value FROM json_each(?)) LIMIT 1',
        ['chat-1', '["src-1"]'],
      ],
    ];

    for (const [expectedIndex, sql, params] of crossChatChecks) {
      const details = queryPlanDetails(store, sql, ...params);
      expect(tableScans(details)).toEqual([]);
      expect(details.some((d) => d.includes('SEARCH') && d.includes(expectedIndex))).toBe(true);
    }

    const batchedQueries: ReadonlyArray<[string, string[]]> = [
      [
        'SELECT text FROM source_edits WHERE source_id IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      [
        'SELECT id,input FROM jobs WHERE source_revision IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      [
        'SELECT result FROM job_results WHERE job_id IN (SELECT value FROM json_each(?))',
        ['["job-1"]'],
      ],
      [
        'SELECT id FROM attempts WHERE job_id IS NOT NULL AND job_id IN (SELECT value FROM json_each(?))',
        ['["job-1"]'],
      ],
      [
        'DELETE FROM provider_batches WHERE job_id IN (SELECT value FROM json_each(?))',
        ['["job-1"]'],
      ],
      ['DELETE FROM job_results WHERE job_id IN (SELECT value FROM json_each(?))', ['["job-1"]']],
      [
        'SELECT id,input,diagnostic FROM illustration_jobs WHERE source_revision IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      [
        "SELECT id FROM attempts WHERE id IN (SELECT value FROM json_each(?)) AND chat_id=? AND role='illustration'",
        ['["att-1"]', 'chat-1'],
      ],
      [
        'SELECT hash FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?))',
        ['["ij-1"]'],
      ],
      [
        'DELETE FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?))',
        ['["ij-1"]'],
      ],
      ['DELETE FROM illustration_jobs WHERE id IN (SELECT value FROM json_each(?))', ['["ij-1"]']],
      [
        'DELETE FROM source_edits WHERE source_id IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      ['SELECT id FROM attempts WHERE run_id IN (SELECT value FROM json_each(?))', ['["run-1"]']],
      [
        'DELETE FROM provider_batches WHERE run_id IN (SELECT value FROM json_each(?))',
        ['["run-1"]'],
      ],
      ['DELETE FROM model_inputs WHERE run_id IN (SELECT value FROM json_each(?))', ['["run-1"]']],
      ['DELETE FROM tool_events WHERE run_id IN (SELECT value FROM json_each(?))', ['["run-1"]']],
      [
        'DELETE FROM push_outbox WHERE source_id IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      ['DELETE FROM jobs WHERE source_revision IN (SELECT value FROM json_each(?))', ['["src-1"]']],
      [
        'DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id IN (SELECT value FROM json_each(?))',
        ['chat-1', '["src-1"]'],
      ],
      [
        'UPDATE sources SET parent_revision=NULL WHERE id IN (SELECT value FROM json_each(?))',
        ['["src-1"]'],
      ],
      ['DELETE FROM sources WHERE id IN (SELECT value FROM json_each(?))', ['["src-1"]']],
      ['DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))', ['["run-1"]']],
    ];

    for (const [sql, params] of batchedQueries) {
      const details = queryPlanDetails(store, sql, ...params);
      expect(tableScans(details), `Unexpected table SCAN in: ${sql}`).toEqual([]);
      expect(details.some((d) => d.includes('SEARCH'))).toBe(true);
    }
  });

  test('batches child-table reads/deletes, preserves image cleanup and attempt detachment, and passes PRAGMA foreign_key_check', () => {
    const store = createTempStore();
    const now = '2026-12-20T00:00:00.000Z';
    const chat = createFixtureChat(store, 'Batched Deletion Chat');

    const hKeep = '0'.repeat(64);
    const hSource = 'a'.repeat(64);
    const hEdit = 'b'.repeat(64);
    const hJobInput = 'c'.repeat(64);
    const hJobResult = 'd'.repeat(64);
    const hIllInput = 'e'.repeat(64);
    const hIllImage = 'f'.repeat(64);

    store.transaction(() => {
      for (const h of [hKeep, hSource, hEdit, hJobInput, hJobResult, hIllInput, hIllImage]) {
        store.db
          .prepare('INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
          .run(h, 'image/png', Buffer.from([1, 2, 3]), 3);
      }

      const insertRun = store.db.prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
         VALUES(?,?,?,'completed','{}','{}',?,'{}',?,?,?)`
      );
      const insertSource = store.db.prepare(
        `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,is_opening)
         VALUES(?,?,?,?,?,?,?,?)`
      );

      const s1Text = `Root scene ![](/api/package-image-blobs/${hKeep})`;
      insertRun.run('run-1', chat.id, null, 'rk-1', 'src-1', now, now);
      insertSource.run('src-1', chat.id, 'run-1', null, s1Text, sha256Hex(s1Text), now, 1);

      const s2Text = `Scene 2 ![](/api/images/${hSource})`;
      insertRun.run('run-2', chat.id, 'src-1', 'rk-2', 'src-2', now, now);
      insertSource.run('src-2', chat.id, 'run-2', 'src-1', s2Text, sha256Hex(s2Text), now, 0);

      insertRun.run('run-3', chat.id, 'src-2', 'rk-3', 'src-3', now, now);
      insertSource.run('src-3', chat.id, 'run-3', 'src-2', 'Scene 3', sha256Hex('Scene 3'), now, 0);

      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run('src-3', chat.id);

      // source_edits
      const editText = `Edited ![](/api/images/${hEdit})`;
      store.db
        .prepare(
          'INSERT INTO source_edits(source_id,revision,text,hash,created_at) VALUES(?,1,?,?,?)'
        )
        .run('src-2', editText, sha256Hex(editText), now);

      // jobs + job_results + job attempt + provider_batches(job)
      store.db
        .prepare(
          `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,input,created_at,updated_at)
           VALUES('job-2',?,'src-2','h','translation','completed',?,?,?)`
        )
        .run(chat.id, JSON.stringify({ url: `/api/images/${hJobInput}` }), now, now);
      store.db
        .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,0,?,?)')
        .run('job-2', JSON.stringify({ url: `/api/images/${hJobResult}` }), now);

      const insertAttempt = store.db.prepare(
        `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,started_at)
         VALUES(?,?,?,?,?, 'c1','m1','completed','{}',?)`
      );
      insertAttempt.run('att-run-2', chat.id, 'run-2', null, 'main', now);
      insertAttempt.run('att-job-2', chat.id, null, 'job-2', 'translation', now);
      insertAttempt.run('att-ill-3', chat.id, null, null, 'illustration', now);

      store.db
        .prepare(
          `INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,custom_id,request_sha256,status,created_at,updated_at)
           VALUES('att-run-2','run','run-2',NULL,'anthropic-messages-v1',1,'c-run','sha','completed',?,?),
                 ('att-job-2','job',NULL,'job-2','anthropic-messages-v1',1,'c-job','sha','completed',?,?)`
        )
        .run(now, now, now, now);

      // illustration_jobs + illustration_images
      store.db
        .prepare(
          `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,diagnostic,created_at,updated_at)
           VALUES('ij-3',?,'src-3','h','manual','completed',?,?,?,?)`
        )
        .run(
          chat.id,
          JSON.stringify({ ref: `/api/images/${hIllInput}` }),
          JSON.stringify({ attempts: ['att-ill-3'] }),
          now,
          now
        );
      store.db
        .prepare(
          `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
           VALUES('img-3','ij-3',?,0,'image/png',?,'{}',?)`
        )
        .run(chat.id, hIllImage, now);

      // model_inputs, tool_events, response_stream_tasks, bookmarks, reading_positions, chat_lore_state, push_outbox
      store.db.prepare("INSERT INTO model_inputs(run_id,input) VALUES('run-2','{}')").run();
      store.db.prepare("INSERT INTO tool_events(run_id,event) VALUES('run-2','{}')").run();
      store.db
        .prepare(
          `INSERT INTO response_stream_tasks(task_kind,task_id,chat_id,run_id,owner,status,created_at,updated_at)
           VALUES('run','run-2',?,'run-2','w1','completed',?,?)`
        )
        .run(chat.id, now, now);
      store.db
        .prepare(
          `INSERT INTO bookmarks(id,chat_id,source_id,target,title,note,quote,revision,created_at,updated_at)
           VALUES('bm-2',?,'src-2','t','title','note','q',1,?,?)`
        )
        .run(chat.id, now, now);
      store.db
        .prepare(
          `INSERT INTO reading_positions(client_id,chat_id,source_id,target,revision,updated_at)
           VALUES('cli-1',?,'src-3','t',1,?)`
        )
        .run(chat.id, now);
      store.db
        .prepare("INSERT INTO chat_lore_state(chat_id,source_id,body) VALUES(?,'src-2','{}')")
        .run(chat.id);
      store.db
        .prepare(
          "INSERT INTO access_sessions(token_hash,authority_hash,last_seen_at) VALUES('th','ah',0)"
        )
        .run();
      store.db
        .prepare(
          `INSERT INTO push_subscriptions(id,client_id,session_hash,endpoint,keys,preferences,origin,revision,created_at,updated_at)
           VALUES('sub-1','cli-1','th','https://push.example/1','{}','{}','https://app',1,?,?)`
        )
        .run(now, now);
      store.db
        .prepare(
          `INSERT INTO push_outbox(id,subscription_id,event_key,chat_id,source_id,kind,next_at,expires_at,created_at)
           VALUES(1,'sub-1','ev-1',?,'src-2','reply',?,?,?)`
        )
        .run(chat.id, now, now, now);
    });

    const impact = sceneDeletionImpact(store, chat.id, 'src-2');
    const result = deleteScenesSync(store, chat.id, 'src-2', {
      scope: 'following',
      idempotencyKey: 'batched-full-cleanup',
      ...impact.request,
    });

    expect(result.deleted).toBe(true);
    expect(result.sourceIds).toEqual(['src-2', 'src-3']);
    expect(result.headRevision).toBe('src-1');
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    for (const table of [
      'source_edits',
      'jobs',
      'job_results',
      'provider_batches',
      'illustration_jobs',
      'illustration_images',
      'model_inputs',
      'tool_events',
      'push_outbox',
      'bookmarks',
      'reading_positions',
      'chat_lore_state',
      'response_stream_tasks',
    ]) {
      const count = (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number })
        .n;
      expect(count, `Expected ${table} to be empty`).toBe(0);
    }

    const detached = store.db
      .prepare('SELECT id, chat_id, run_id, job_id, usage_detached FROM attempts ORDER BY id')
      .all() as Array<{
      id: string;
      chat_id: string | null;
      run_id: string | null;
      job_id: string | null;
      usage_detached: number;
    }>;
    expect(detached).toEqual([
      { id: 'att-ill-3', chat_id: null, run_id: null, job_id: null, usage_detached: 1 },
      { id: 'att-job-2', chat_id: null, run_id: null, job_id: null, usage_detached: 1 },
      { id: 'att-run-2', chat_id: null, run_id: null, job_id: null, usage_detached: 1 },
    ]);

    const remainingBlobs = (
      store.db.prepare('SELECT hash FROM image_blobs ORDER BY hash').all() as {
        hash: string;
      }[]
    ).map((r) => r.hash);
    expect(remainingBlobs).toEqual([hKeep]);
  });

  test('rejects cross-chat references on descendant scenes with 409 SCENE_DELETE_REFERENCED', () => {
    const now = '2026-12-20T00:00:00.000Z';

    for (const refKind of ['sources', 'chats', 'runs'] as const) {
      const store = createTempStore();
      const chat1 = createFixtureChat(store, 'Chat 1');
      const chat2 = createFixtureChat(store, 'Chat 2');

      store.transaction(() => {
        const insertSource = store.db.prepare(
          `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,is_opening)
           VALUES(?,?,NULL,?,?,?,?,?)`
        );
        insertSource.run('s1', chat1.id, null, 'Root', sha256Hex('Root'), now, 1);
        insertSource.run('s2', chat1.id, 's1', 'Child', sha256Hex('Child'), now, 0);
        insertSource.run('s3', chat1.id, 's2', 'Grandchild', sha256Hex('Grandchild'), now, 0);
        store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run('s3', chat1.id);

        if (refKind === 'sources') {
          insertSource.run('other-s', chat2.id, 's3', 'Forked', sha256Hex('Forked'), now, 0);
        } else if (refKind === 'chats') {
          store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run('s3', chat2.id);
        } else {
          store.db
            .prepare(
              `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
               VALUES('other-r',?,'s3','completed','{}','{}','rk-other','{}',NULL,?,?)`
            )
            .run(chat2.id, now, now);
        }
      });

      const impact = sceneDeletionImpact(store, chat1.id, 's2');
      let caught: unknown;
      try {
        deleteScenesSync(store, chat1.id, 's2', {
          scope: 'following',
          idempotencyKey: `cross-chat-${refKind}`,
          ...impact.request,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).statusCode).toBe(409);
      expect((caught as AppError).code).toBe('SCENE_DELETE_REFERENCED');
    }
  });

  test('deletes a 200-scene branch with constant batched SQL statement count and supports scope=only reanchoring', () => {
    const store = createTempStore();
    const now = '2026-12-20T00:00:00.000Z';
    const chat = createFixtureChat(store, 'Large Branch Chat');

    const insertRun = store.db.prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,source_revision,created_at,updated_at)
       VALUES(?,?,?,'completed','{}','{}',?,'{}',?,?,?)`
    );
    const insertSource = store.db.prepare(
      `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,is_opening)
       VALUES(?,?,?,?,?,?,?,?)`
    );

    let prev: string | null = null;
    store.transaction(() => {
      for (let i = 0; i < 250; i++) {
        const sid = `src-${String(i).padStart(3, '0')}`;
        const rid = `run-${String(i).padStart(3, '0')}`;
        const text = `Scene ${i}`;
        insertRun.run(rid, chat.id, prev, `rk-${i}`, sid, now, now);
        insertSource.run(sid, chat.id, rid, prev, text, sha256Hex(text), now, i === 0 ? 1 : 0);
        prev = sid;
      }
      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(prev, chat.id);
    });

    // 1. Delete 200 scenes in one branch (src-050 .. src-249)
    const impact = sceneDeletionImpact(store, chat.id, 'src-050');
    const usage = { statements: 0, elapsedMs: 0 };
    const result = measureSql(usage, () =>
      deleteScenesSync(store, chat.id, 'src-050', {
        scope: 'following',
        idempotencyKey: 'delete-200-branch',
        ...impact.request,
      })
    );

    expect(result.sourceIds).toHaveLength(200);
    expect(result.headRevision).toBe('src-049');
    expect(usage.statements).toBeLessThan(65);
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // 2. Delete a single middle scene with scope='only' and verify child reanchoring
    const onlyImpact = sceneDeletionImpact(store, chat.id, 'src-010');
    const onlyResult = deleteScenesSync(store, chat.id, 'src-010', {
      scope: 'only',
      idempotencyKey: 'delete-only-middle',
      ...onlyImpact.request,
    });
    expect(onlyResult.sourceIds).toEqual(['src-010']);
    expect(onlyResult.headRevision).toBe('src-049');
    const child = store.db
      .prepare("SELECT parent_revision FROM sources WHERE id='src-011'")
      .get() as { parent_revision: string | null };
    expect(child.parent_revision).toBe('src-009');
    expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
