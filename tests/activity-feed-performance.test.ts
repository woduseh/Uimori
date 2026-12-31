import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { activityAcknowledgementKey } from '../core/activity-feed.js';
import { sha256Hex } from '../core/sha256.js';
import {
  ACTIVITY_FEED_UNION_SQL,
  acknowledgeActivities,
  acknowledgedActivities,
  activityFeed,
} from '../server/activity-feed.js';
import { createApp } from '../server/app.js';
import { chatActivities } from '../server/chat/chat-activity.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createTempStore(): Store {
  const dir = createTestDirectory('uimori-activity-perf-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  cleanup.push(() => {
    store.close();
    dir.remove();
  });
  return store;
}

describe('activity feed ordered indexes and batched acknowledgement reads', () => {
  test('EXPLAIN QUERY PLAN uses all three ordered partial indexes with no SCAN and no temp B-tree sort', () => {
    const store = createTempStore();
    const baseline = '2026-01-01T00:00:00.000Z';
    const plan = store.db
      .prepare(`EXPLAIN QUERY PLAN ${ACTIVITY_FEED_UNION_SQL}`)
      .all(baseline, baseline, baseline) as Array<{ id: number; parent: number; detail: string }>;
    const details = plan.map((row) => row.detail);

    expect(
      details.some(
        (d) => d.includes('SEARCH') && d.includes('USING INDEX runs_activity_feed_updated')
      )
    ).toBe(true);
    expect(
      details.some(
        (d) =>
          d.includes('SEARCH') && d.includes('USING INDEX jobs_translation_activity_feed_updated')
      )
    ).toBe(true);
    expect(
      details.some(
        (d) =>
          d.includes('SEARCH') && d.includes('USING INDEX illustration_jobs_activity_feed_updated')
      )
    ).toBe(true);
    expect(details.some((d) => /\bSCAN\b/u.test(d))).toBe(false);
    expect(details.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
  });

  test('GET /api/activity-feed executes at most 4 SQL statements across 50 distinct chats and preserves 404 on deleted chat acks', async () => {
    const dir = createTestDirectory('uimori-activity-metrics-');
    const app = await createApp({
      dbPath: join(dir.directory, 'app.sqlite'),
      buildId: 'test-activity-feed-metrics',
      testMode: true,
      updateCheck: false,
    });
    cleanup.push(async () => {
      await app.close();
      dir.remove();
    });

    const store = app.store;
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    store.db
      .prepare("UPDATE app_metadata SET value=? WHERE key='activity-feed:baseline:v1'")
      .run('2026-01-01T00:00:00.000Z');

    // Empty feed should execute at most 3 statements (skips activity_acknowledgements).
    const emptyRes = await app.inject({ method: 'GET', url: '/api/activity-feed' });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json().items).toEqual([]);

    const chatIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      chatIds.push(createFixtureChat(store, `피드 채팅 ${i}`).id);
    }

    const insertRun = store.db.prepare(
      `INSERT INTO runs(id, chat_id, status, request, snapshot, request_key, command, source_revision, created_at, updated_at)
       VALUES(?, ?, 'completed', '{}', '{}', ?, '{}', ?, ?, ?)`
    );
    const insertSource = store.db.prepare(
      `INSERT INTO sources(id, chat_id, run_id, parent_revision, text, hash, created_at)
       VALUES(?, ?, ?, NULL, ?, ?, ?)`
    );
    const insertAttempt = store.db.prepare(
      `INSERT INTO attempts(id, chat_id, run_id, job_id, role, connection_id, model_id, status, request, started_at, is_synthetic)
       VALUES(?, ?, ?, NULL, 'main', 'c1', 'm1', 'completed', '{}', ?, 0)`
    );

    store.transaction(() => {
      for (let i = 0; i < 50; i++) {
        const chatId = chatIds[i]!;
        const ts = new Date(baseMs + (i + 1) * 1000).toISOString();
        const runId = `run-${String(i).padStart(3, '0')}`;
        const srcId = `src-${String(i).padStart(3, '0')}`;
        const text = `장면 ${i}`;
        insertRun.run(runId, chatId, `rk-${i}`, srcId, ts, ts);
        insertSource.run(srcId, chatId, runId, text, sha256Hex(text), ts);
        insertAttempt.run(`att-${i}`, chatId, runId, ts);
      }
    });

    // Acknowledge 10 of the 50 chats.
    for (let i = 0; i < 10; i++) {
      const runId = `run-${String(i).padStart(3, '0')}`;
      acknowledgeActivities(store, chatIds[i]!, [
        activityAcknowledgementKey({ kind: 'main', id: runId, generation: 0 }),
      ]);
    }

    const feedRes = await app.inject({ method: 'GET', url: '/api/activity-feed' });
    expect(feedRes.statusCode).toBe(200);
    expect(feedRes.json().items).toHaveLength(40);

    const metricsRes = await app.inject({ method: 'GET', url: '/api/diagnostics/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    const metrics = metricsRes.json() as {
      routes: Array<{
        method: string;
        route: string;
        sqlStatements: { p50: number | null; p95: number | null; max: number | null };
      }>;
    };
    const feedRoute = metrics.routes.find(
      (entry) => entry.method === 'GET' && entry.route === '/api/activity-feed'
    );
    expect(feedRoute).toBeDefined();
    expect(feedRoute!.sqlStatements.max).toBeLessThanOrEqual(4);

    // Deleted / missing chat must still return 404 on activity acknowledgements endpoint.
    const missingRes = await app.inject({
      method: 'GET',
      url: '/api/chats/non-existent-chat-id/activity-acknowledgements',
    });
    expect(missingRes.statusCode).toBe(404);
  });

  test('activityFeed returns identical items and running counts to an unindexed reference query across all statuses and edge cases', () => {
    const store = createTempStore();
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    store.db
      .prepare("UPDATE app_metadata SET value=? WHERE key='activity-feed:baseline:v1'")
      .run('2026-01-01T00:00:00.000Z');

    const chatA = createFixtureChat(store, '채팅 A').id;
    const chatB = createFixtureChat(store, '채팅 B').id;
    const chatC = createFixtureChat(store, '채팅 C').id;

    const imgHash = sha256Hex(Buffer.from('equiv-img'));
    storeImage(store.db, { hash: imgHash, mime: 'image/png', bytes: Buffer.from('equiv-img') });

    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();

    const insertRun = store.db.prepare(
      `INSERT INTO runs(id, chat_id, status, request, snapshot, request_key, command, source_revision, created_at, updated_at)
       VALUES(?, ?, ?, '{}', '{}', ?, ?, ?, ?, ?)`
    );
    const insertSource = store.db.prepare(
      `INSERT INTO sources(id, chat_id, run_id, parent_revision, text, hash, created_at)
       VALUES(?, ?, ?, NULL, ?, ?, ?)`
    );
    const insertAttempt = store.db.prepare(
      `INSERT INTO attempts(id, chat_id, run_id, job_id, role, connection_id, model_id, status, request, started_at, is_synthetic)
       VALUES(?, ?, ?, ?, ?, 'c1', 'm1', 'completed', '{}', ?, ?)`
    );
    const insertJob = store.db.prepare(
      `INSERT INTO jobs(id, chat_id, source_revision, source_hash, kind, status, generation, input, created_at, updated_at, revision)
       VALUES(?, ?, ?, ?, 'translation', ?, ?, ?, ?, ?, ?)`
    );
    const insertIll = store.db.prepare(
      `INSERT INTO illustration_jobs(id, chat_id, source_revision, source_hash, origin, status, generation, attempt, input, created_at, updated_at)
       VALUES(?, ?, ?, ?, 'manual', ?, ?, 1, '{}', ?, ?)`
    );
    const insertImg = store.db.prepare(
      `INSERT INTO illustration_images(id, job_id, chat_id, position, mime, hash, body, created_at)
       VALUES(?, ?, ?, 0, 'image/png', ?, '{}', ?)`
    );

    store.transaction(() => {
      // 1. All 5 terminal statuses for runs (completed with real attempt, failed, partial, refused, interrupted).
      const runStatuses = ['completed', 'failed', 'partial', 'refused', 'interrupted'] as const;
      for (let i = 0; i < runStatuses.length; i++) {
        const status = runStatuses[i]!;
        const runId = `r-status-${status}`;
        const srcId = `s-status-${status}`;
        const text = `본문 ${status}`;
        const hash = sha256Hex(text);
        insertRun.run(runId, chatA, status, `rk-s-${i}`, '{}', srcId, ts(10 + i), ts(10 + i));
        insertSource.run(srcId, chatA, runId, text, hash, ts(10 + i));
        if (status === 'completed') {
          insertAttempt.run(`att-r-${i}`, chatA, runId, null, 'main', ts(10 + i), 0);
        }
      }

      // 2. Completed run with only synthetic attempt -> excluded.
      insertRun.run('r-synthetic', chatA, 'completed', 'rk-syn', '{}', 's-syn', ts(20), ts(20));
      insertSource.run('s-syn', chatA, 'r-synthetic', '합성', sha256Hex('합성'), ts(20));
      insertAttempt.run('att-syn', chatA, 'r-synthetic', null, 'main', ts(20), 1);

      // 3. Auto-translated completed run -> run excluded, translation included.
      const autoHash = sha256Hex('자동번역 원문');
      insertRun.run('r-auto', chatB, 'completed', 'rk-auto', '{}', 's-auto', ts(30), ts(30));
      insertSource.run('s-auto', chatB, 'r-auto', '자동번역 원문', autoHash, ts(30));
      insertAttempt.run('att-r-auto', chatB, 'r-auto', null, 'main', ts(30), 0);
      insertJob.run(
        'j-auto-tr',
        chatB,
        's-auto',
        autoHash,
        'completed',
        1,
        JSON.stringify({ autoTranslateRunId: 'r-auto' }),
        ts(31),
        ts(31),
        1
      );
      insertAttempt.run('att-j-auto', chatB, null, 'j-auto-tr', 'translation', ts(31), 0);

      // 4. Failed run with NULL source_revision superseded by a retry -> excluded.
      insertRun.run('r-failed-orig', chatB, 'failed', 'rk-f1', '{}', null, ts(40), ts(40));
      insertRun.run(
        'r-failed-retry',
        chatB,
        'completed',
        'rk-f2',
        JSON.stringify({ retryOf: 'r-failed-orig' }),
        's-retry',
        ts(41),
        ts(41)
      );
      insertSource.run(
        's-retry',
        chatB,
        'r-failed-retry',
        '재시도 본문',
        sha256Hex('재시도 본문'),
        ts(41)
      );
      insertAttempt.run('att-retry', chatB, 'r-failed-retry', null, 'main', ts(41), 0);

      // 5. Edited source: old translation/illustration with stale hash excluded, new hash included.
      const origHash = sha256Hex('편집 전');
      const editedHash = sha256Hex('편집 후');
      insertRun.run('r-edited', chatC, 'completed', 'rk-ed', '{}', 's-edited', ts(50), ts(50));
      insertSource.run('s-edited', chatC, 'r-edited', '편집 전', origHash, ts(50));
      insertAttempt.run('att-ed', chatC, 'r-edited', null, 'main', ts(50), 0);
      store.db
        .prepare(
          'INSERT INTO source_edits(source_id, revision, text, hash, created_at) VALUES(?, 1, ?, ?, ?)'
        )
        .run('s-edited', '편집 후', editedHash, ts(51));

      insertJob.run('j-stale', chatC, 's-edited', origHash, 'failed', 1, '{}', ts(52), ts(52), 1);
      insertJob.run(
        'j-fresh-fail',
        chatC,
        's-edited',
        editedHash,
        'failed',
        1,
        '{}',
        ts(53),
        ts(53),
        2
      );
      insertJob.run(
        'j-fresh-ok',
        chatC,
        's-edited',
        editedHash,
        'completed',
        2,
        '{}',
        ts(54),
        ts(54),
        3
      );
      insertAttempt.run('att-j-fresh', chatC, null, 'j-fresh-ok', 'translation', ts(54), 0);

      insertIll.run('ill-stale', chatC, 's-edited', origHash, 'failed', 1, ts(55), ts(55));
      insertIll.run('ill-ok', chatC, 's-edited', editedHash, 'completed', 1, ts(56), ts(56));
      insertImg.run('img-ok', 'ill-ok', chatC, imgHash, ts(56));
      insertIll.run('ill-refused', chatC, 's-edited', editedHash, 'refused', 1, ts(56), ts(56));

      // 6. Active running work -> appears in running, not items.
      insertRun.run('r-running', chatC, 'running', 'rk-run', '{}', null, ts(60), ts(60));
    });

    // Acknowledge one item in chatA and one in chatC.
    acknowledgeActivities(store, chatA, [
      activityAcknowledgementKey({ kind: 'main', id: 'r-status-failed', generation: 0 }),
    ]);
    acknowledgeActivities(store, chatC, [
      activityAcknowledgementKey({ kind: 'illustration', id: 'ill-ok', generation: 1 }),
    ]);

    const actual = activityFeed(store);

    // Reference implementation: strip INDEXED BY and use per-chat acknowledgedActivities().
    const referenceSql = ACTIVITY_FEED_UNION_SQL.replaceAll(/ INDEXED BY \w+/gu, '');
    const baseline = '2026-01-01T00:00:00.000Z';
    const refRows = store.db.prepare(referenceSql).all(baseline, baseline, baseline) as Array<{
      id: string;
      chatId: string;
      kind: 'main' | 'translation' | 'illustration';
      status: string;
      at: string;
      sourceId: string | null;
      generation: number;
    }>;
    const knownByChat = new Map<string, Set<string>>();
    const refItems = [];
    for (const row of refRows) {
      if (!knownByChat.has(row.chatId)) {
        knownByChat.set(row.chatId, new Set(acknowledgedActivities(store, row.chatId)));
      }
      const key = activityAcknowledgementKey(row);
      if (knownByChat.get(row.chatId)!.has(key)) continue;
      refItems.push({
        chatId: row.chatId,
        acknowledgementKey: key,
        kind: row.kind,
        status: row.status,
        at: row.at,
        sourceId: row.sourceId,
        representation:
          row.kind === 'translation' && row.status === 'completed' ? 'translation' : 'original',
        actionable: row.status !== 'completed',
        canAcknowledge: true,
      });
    }
    const expected = { items: refItems, running: chatActivities(store) };

    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    // Verify tie-break ordering (at DESC, id DESC) and running counts.
    expect(actual.items.length).toBeGreaterThan(0);
    expect(actual.running).toEqual([{ chatId: chatC, kind: 'main', count: 1 }]);
  });

  test('EXPLAIN QUERY PLAN uses jobs_status_created for active-status and queued-job queries with no jobs SCAN or temp B-tree sort', () => {
    const store = createTempStore();
    const explain = (sql: string) =>
      (
        store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
          id: number;
          parent: number;
          detail: string;
        }>
      ).map((row) => row.detail);

    const chatActivitiesDetails = explain(`WITH active AS (
      SELECT chat_id AS chatId,'main' AS kind FROM runs
        WHERE status IN ('queued','running')
      UNION ALL
      SELECT j.chat_id,j.kind FROM jobs j JOIN sources s ON s.id=j.source_revision
        WHERE j.kind='translation' AND j.status IN ('queued','running')
        AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
      UNION ALL
      SELECT j.chat_id,'illustration' FROM illustration_jobs j JOIN sources s ON s.id=j.source_revision
        WHERE j.status IN ('queued','running')
        AND j.source_hash=COALESCE((SELECT hash FROM source_edits WHERE source_id=s.id ORDER BY revision DESC LIMIT 1),s.hash)
    ) SELECT chatId,kind,COUNT(*) AS count FROM active GROUP BY chatId,kind ORDER BY chatId,kind`);
    expect(
      chatActivitiesDetails.some(
        (d) => d.includes('SEARCH') && /USING (?:COVERING )?INDEX jobs_status_created/u.test(d)
      )
    ).toBe(true);
    expect(chatActivitiesDetails.some((d) => /\bSCAN\s+(?:jobs|j)\b/u.test(d))).toBe(false);
    expect(chatActivitiesDetails.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(
      false
    );

    const queuedDetails = explain(
      "SELECT id FROM jobs WHERE status='queued' AND kind='translation' ORDER BY created_at,id"
    );
    expect(
      queuedDetails.some(
        (d) => d.includes('SEARCH') && /USING (?:COVERING )?INDEX jobs_status_created/u.test(d)
      )
    ).toBe(true);
    expect(queuedDetails.some((d) => /\bSCAN\b/u.test(d))).toBe(false);
    expect(queuedDetails.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);

    const recoverDetails = explain(
      "SELECT id,source_revision,kind,status FROM jobs WHERE status IN ('queued','running')"
    );
    expect(
      recoverDetails.some(
        (d) => d.includes('SEARCH') && /USING (?:COVERING )?INDEX jobs_status_created/u.test(d)
      )
    ).toBe(true);
    expect(recoverDetails.some((d) => /\bSCAN\b/u.test(d))).toBe(false);
    expect(recoverDetails.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);

    const workActiveDetails = explain(
      "SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1"
    );
    expect(
      workActiveDetails.some(
        (d) => d.includes('SEARCH') && /USING (?:COVERING )?INDEX jobs_status_created/u.test(d)
      )
    ).toBe(true);
    expect(workActiveDetails.some((d) => /\bSCAN\b/u.test(d))).toBe(false);
    expect(workActiveDetails.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
  });

  test('chatActivities and queuedJobs return identical results and ordering with and without jobs_status_created', () => {
    const store = createTempStore();
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();

    const chatA = createFixtureChat(store, '작업 채팅 A').id;
    const chatB = createFixtureChat(store, '작업 채팅 B').id;

    const insertRun = store.db.prepare(
      `INSERT INTO runs(id, chat_id, status, request, snapshot, request_key, command, source_revision, created_at, updated_at)
       VALUES(?, ?, 'completed', '{}', '{}', ?, '{}', ?, ?, ?)`
    );
    const insertSource = store.db.prepare(
      `INSERT INTO sources(id, chat_id, run_id, parent_revision, text, hash, created_at)
       VALUES(?, ?, ?, NULL, ?, ?, ?)`
    );
    const insertJob = store.db.prepare(
      `INSERT INTO jobs(id, chat_id, source_revision, source_hash, kind, status, generation, input, created_at, updated_at, revision)
       VALUES(?, ?, ?, ?, ?, ?, 1, '{}', ?, ?, ?)`
    );

    const hashA = sha256Hex('원문 A');
    const hashBOrig = sha256Hex('원문 B');
    const hashBEdited = sha256Hex('원문 B 편집');

    store.transaction(() => {
      insertRun.run('run-a', chatA, 'rk-a', 'src-a', ts(1), ts(1));
      insertSource.run('src-a', chatA, 'run-a', '원문 A', hashA, ts(1));
      insertRun.run('run-b', chatB, 'rk-b', 'src-b', ts(2), ts(2));
      insertSource.run('src-b', chatB, 'run-b', '원문 B', hashBOrig, ts(2));
      store.db
        .prepare(
          'INSERT INTO source_edits(source_id, revision, text, hash, created_at) VALUES(?, 1, ?, ?, ?)'
        )
        .run('src-b', '원문 B 편집', hashBEdited, ts(3));

      // Completed and failed jobs that should be skipped.
      insertJob.run('j-done-1', chatA, 'src-a', hashA, 'translation', 'completed', ts(5), ts(5), 1);
      insertJob.run('j-fail-1', chatA, 'src-a', hashA, 'translation', 'failed', ts(6), ts(6), 2);

      // Queued jobs with out-of-order insertion and tied created_at to verify (created_at, id) ordering.
      insertJob.run('j-q-late', chatA, 'src-a', hashA, 'translation', 'queued', ts(30), ts(30), 3);
      insertJob.run(
        'j-q-tie-b',
        chatB,
        'src-b',
        hashBEdited,
        'translation',
        'queued',
        ts(20),
        ts(20),
        4
      );
      insertJob.run('j-q-tie-a', chatA, 'src-a', hashA, 'translation', 'queued', ts(20), ts(20), 5);
      // Retired job kinds can still exist in v1 databases.
      insertJob.run('j-q-status', chatA, 'src-a', hashA, 'status', 'queued', ts(10), ts(10), 6);
      insertJob.run('j-q-image', chatA, 'src-a', hashA, 'image', 'queued', ts(11), ts(11), 1);
      // Stale-hash queued job should appear in queuedJobs but not chatActivities.
      insertJob.run(
        'j-q-stale',
        chatB,
        'src-b',
        hashBOrig,
        'translation',
        'queued',
        ts(15),
        ts(15),
        7
      );
      // Running job should appear in chatActivities but not queuedJobs.
      insertJob.run(
        'j-run-1',
        chatB,
        'src-b',
        hashBEdited,
        'translation',
        'running',
        ts(12),
        ts(12),
        8
      );
    });

    expect(store.claimJob('j-q-status', 'worker', {})).toBeNull();
    expect(store.claimJob('j-q-image', 'worker', {})).toBeNull();
    const indexedActivities = chatActivities(store);
    const indexedQueued = store.queuedJobs();

    expect(indexedQueued).toEqual(['j-q-stale', 'j-q-tie-a', 'j-q-tie-b', 'j-q-late']);
    expect(indexedActivities).toEqual(
      [
        { chatId: chatA, kind: 'translation', count: 2 },
        { chatId: chatB, kind: 'translation', count: 2 },
      ].sort((a, b) => a.chatId.localeCompare(b.chatId))
    );

    store.db.exec('DROP INDEX jobs_status_created');

    const unindexedActivities = chatActivities(store);
    const unindexedQueued = store.queuedJobs();

    expect(indexedActivities).toEqual(unindexedActivities);
    expect(indexedQueued).toEqual(unindexedQueued);
  });
});
