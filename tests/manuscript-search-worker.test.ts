import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import type { ManuscriptSearchResult } from '../core/manuscript-search.js';
import { authoredOpeningSql } from '../server/chat/authored-opening.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { createManuscriptSearchEngine } from '../server/chat/manuscript-search-worker.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { appendManyHelperScenes, splitHelperScene } from '../server/chat/scene-manuscript-ops.js';
import { foldSearchText } from '../server/chat/search-schema.js';
import type { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function openReadOnlyWorkerDb(store: Store) {
  const db = new DatabaseSync(store.path, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA mmap_size=268435456;');
  const preparedSql: string[] = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    preparedSql.push(sql);
    return origPrepare(sql);
  }) as typeof db.prepare;
  const engine = createManuscriptSearchEngine(db, authoredOpeningSql('r.snapshot'));
  return {
    db,
    engine,
    preparedSql,
    explain(sql: string, ...params: (string | number)[]) {
      return origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
        id: number;
        parent: number;
        notused: number;
        detail: string;
      }[];
    },
    close() {
      db.close();
    },
  };
}

function indexAllClean(store: Store) {
  store.transaction(() => {
    const rows = store.db
      .prepare(
        `SELECT s.id,s.chat_id,COALESCE(e.text,s.text) AS text,COALESCE(e.hash,s.hash) AS hash,
          COALESCE(sc.request_text,r.request,s.request_text) AS request,
          t.title AS custom_title
        FROM sources s
        LEFT JOIN runs r ON r.id=s.run_id
        LEFT JOIN scene_context sc ON sc.source_id=s.id
        LEFT JOIN source_edits e ON e.source_id=s.id
          AND e.revision=(SELECT MAX(revision) FROM source_edits WHERE source_id=s.id)
        LEFT JOIN scene_titles t ON t.source_id=s.id`
      )
      .all();
    const insDoc = store.db.prepare(
      "INSERT OR REPLACE INTO search_documents(source_id,chat_id,kind,content_hash,text,search_text) VALUES(?,?,?,?,?,'')"
    );
    const insTri = store.db.prepare('INSERT INTO search_trigrams(rowid,text) VALUES(?,?)');
    for (const r of rows) {
      const customTitle =
        typeof r.custom_title === 'string' && r.custom_title.trim().length > 0
          ? r.custom_title
          : '';
      const originalText = customTitle ? `${String(r.text)}\n\n${customTitle}` : String(r.text);
      const docId = insDoc.run(r.id, r.chat_id, 'original', r.hash, originalText).lastInsertRowid;
      insTri.run(docId, foldSearchText(originalText));
      if (r.request) {
        const reqId = insDoc.run(
          r.id,
          r.chat_id,
          'request',
          r.hash,
          String(r.request)
        ).lastInsertRowid;
        insTri.run(reqId, foldSearchText(String(r.request)));
      }
    }
    store.db.exec('DELETE FROM search_dirty_sources');
  });
}

function seedTranslationJob(
  store: Store,
  source: { id: string; chatId: string; hash: string },
  opts: { id: string; status: string; revision: number; text?: string }
) {
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,generation,owner,input,error,created_at,updated_at,revision)
      VALUES(?,?,?,?,'translation',?,0,NULL,NULL,NULL,?,?,?)`
    )
    .run(opts.id, source.chatId, source.id, source.hash, opts.status, now, now, opts.revision);
  if (opts.text !== undefined) {
    store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,0,?,?)')
      .run(
        opts.id,
        JSON.stringify({
          mock: false,
          text: opts.text,
          sourceRevision: source.id,
          sourceHash: source.hash,
        }),
        now
      );
  }
}

describe('manuscript-search-worker query planning and batched lookups', () => {
  test('EXPLAIN QUERY PLAN resolves search_trigrams and search_dirty_sources before visible and skips runs', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Plan Check');
    appendManyHelperScenes(store, chat.id, {
      scenes: [
        { text: 'Opening scene', isOpening: true },
        { text: 'Starlight lantern over the harbor', requestText: 'describe harbor' },
      ],
    });
    indexAllClean(store);

    const worker = openReadOnlyWorkerDb(store);
    try {
      // 1. FTS query (>= 3 chars)
      worker.preparedSql.length = 0;
      const ftsResult = worker.engine.executeRequest('search', {
        query: 'lantern',
        scope: 'workspace',
        kinds: ['original', 'translation', 'request'],
        limit: 20,
      });
      expect(ftsResult.items).toHaveLength(1);
      const candidateSql = worker.preparedSql[0]!;
      expect(candidateSql).toContain('search_trigrams');
      expect(candidateSql).toContain('search_dirty_sources');
      expect(candidateSql).not.toContain('LEFT JOIN runs');
      expect(candidateSql).not.toContain('json_extract');

      const ftsPlan = worker.explain(
        candidateSql,
        '"lan" AND "ant" AND "nte" AND "ter" AND "ern"',
        0
      );
      const details = ftsPlan.map((row) => row.detail);
      const trigramsIdx = details.findIndex(
        (d) => d.includes('VIRTUAL TABLE INDEX') || d.includes('search_trigrams')
      );
      const dirtyIdx = details.findIndex((d) => d.includes('search_dirty_sources'));
      const visibleIdx = details.findIndex((d) => d.includes('MATERIALIZE visible'));
      expect(trigramsIdx).toBeGreaterThanOrEqual(0);
      expect(dirtyIdx).toBeGreaterThanOrEqual(0);
      expect(visibleIdx).toBeGreaterThan(trigramsIdx);
      expect(visibleIdx).toBeGreaterThan(dirtyIdx);
      expect(details.some((d) => /\bruns\b/u.test(d))).toBe(false);

      // 2. Short non-FTS query (< 3 chars)
      worker.preparedSql.length = 0;
      const shortResult = worker.engine.executeRequest('search', {
        query: 'zz',
        scope: 'workspace',
        kinds: ['original', 'translation', 'request'],
        limit: 20,
      });
      expect(shortResult.items).toHaveLength(0);
      const shortCandidateSql = worker.preparedSql[0]!;
      expect(shortCandidateSql).not.toContain('runs');
      expect(shortCandidateSql).not.toContain('json_extract');
      expect(shortCandidateSql).not.toContain('OVER(');

      const shortPlan = worker.explain(shortCandidateSql, 0);
      expect(shortPlan.some((row) => /\bruns\b/u.test(row.detail))).toBe(false);
    } finally {
      worker.close();
    }
  });

  test('executes bounded SQLite statements on a multi-chat 20-item page without N+1 queries', () => {
    const store = createTestStore();
    const ownerBotId = store.product.content(fixtureBotInput()).id;

    store.transaction(() => {
      for (let c = 0; c < 25; c++) {
        const chat = store.createChat(`MultiChat ${c}`, { botId: ownerBotId });
        appendManyHelperScenes(store, chat.id, {
          scenes: [
            { text: `Opening for chat ${c}`, isOpening: true },
            { text: `Chapter body with sharedneedle in chat ${c}`, requestText: `req ${c}` },
            { text: `Another scene in chat ${c}` },
          ],
        });
      }
    });
    indexAllClean(store);

    const worker = openReadOnlyWorkerDb(store);
    try {
      const result = worker.engine.executeRequest('search', {
        query: 'sharedneedle',
        scope: 'workspace',
        kinds: ['original', 'translation', 'request'],
        limit: 20,
      });
      expect(result.items).toHaveLength(20);
      expect(result.coverage).toBe('partial');
      expect(result.nextCursor).not.toBeNull();
      // Regression guard: must remain well below 15 statements (previously 122)
      expect(worker.preparedSql.length).toBeLessThanOrEqual(15);
    } finally {
      worker.close();
    }
  });

  test('executes bounded SQLite statements for 2-char non-FTS 2,000-scene scan, 2,000-candidate cap, and unindexed 1,200-scene scan', () => {
    const seedBulkScenes = (
      store: Store,
      botId: string,
      chatCount: number,
      scenesPerChat: number,
      prefix: string
    ) => {
      const now = new Date().toISOString();
      store.transaction(() => {
        const insSource = store.db.prepare(
          'INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening) VALUES(?,?,NULL,?,?,?,?,?,?)'
        );
        const setHead = store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?');
        for (let c = 0; c < chatCount; c++) {
          const chat = store.createChat(`${prefix}Chat ${c}`, { botId });
          let parent: string | null = null;
          for (let i = 0; i < scenesPerChat; i++) {
            const id = `${prefix}-s-${c}-${i}`;
            const text = `${prefix} scene ${c}-${i} ordinary harbor text`;
            insSource.run(
              id,
              chat.id,
              parent,
              text,
              `h-${id}`,
              now,
              `Continue ${c}-${i}`,
              i === 0 ? 1 : 0
            );
            parent = id;
          }
          setHead.run(parent, chat.id);
        }
      });
    };

    // 1. 2-char non-FTS across 2,050 indexed scenes (also verifies 2,000-candidate cap -> partial)
    {
      const store = createTestStore();
      const botId = store.product.content(fixtureBotInput()).id;
      seedBulkScenes(store, botId, 41, 50, 'c2k');
      indexAllClean(store);

      const worker = openReadOnlyWorkerDb(store);
      try {
        const result = worker.engine.executeRequest('search', {
          query: 'qx',
          scope: 'workspace',
          kinds: ['original', 'translation', 'request'],
          limit: 20,
        });
        expect(result.items).toHaveLength(0);
        // 2,050 > 2,000 cap -> partial with nextCursor; second page finishes the remaining 50 -> complete
        expect(result.coverage).toBe('partial');
        expect(result.nextCursor).not.toBeNull();
        // Previously 4,002 statements
        expect(worker.preparedSql.length).toBeLessThanOrEqual(75);

        const page2 = worker.engine.executeRequest('search', {
          query: 'qx',
          scope: 'workspace',
          kinds: ['original', 'translation', 'request'],
          limit: 20,
          cursor: result.nextCursor,
        });
        expect(page2.items).toHaveLength(0);
        expect(page2.coverage).toBe('complete');
        expect(page2.nextCursor).toBeNull();
      } finally {
        worker.close();
      }
    }

    // 2. Unindexed 1,200-scene dirty scan
    {
      const store = createTestStore();
      const botId = store.product.content(fixtureBotInput()).id;
      seedBulkScenes(store, botId, 24, 50, 'dirty1200');

      const worker = openReadOnlyWorkerDb(store);
      try {
        const result = worker.engine.executeRequest('search', {
          query: 'nonexistenttermxyz',
          scope: 'workspace',
          kinds: ['original', 'translation', 'request'],
          limit: 20,
        });
        expect(result.items).toHaveLength(0);
        expect(result.coverage).toBe('building');
        // Previously 4,806 statements
        expect(worker.preparedSql.length).toBeLessThanOrEqual(100);
      } finally {
        worker.close();
      }
    }
  });

  test('dirty matches reuse loaded raw text for block anchors and match clean results byte-for-byte', async () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Parity Chat');
    const { sourceIds } = appendManyHelperScenes(store, chat.id, {
      scenes: [
        {
          text: 'First paragraph\n\nSecond paragraph with moonstone',
          requestText: 'Original request alpha',
          title: 'Custom Moon Title',
        },
        {
          text: 'Another scene text',
          requestText: 'Second req',
        },
      ],
    });
    const s1 = store.source(sourceIds[0]!);
    const s2 = store.source(sourceIds[1]!);
    updateSceneContext(store, s1.id, {
      expectedRevision: 0,
      requestText: 'Edited request moonstone',
    });
    // Completed translation followed by a failed retry -> must use completed translation
    seedTranslationJob(store, s1, {
      id: 'job-tr-1',
      status: 'completed',
      revision: 1,
      text: '첫 문단\n\n둘째 문단 월장석',
    });
    seedTranslationJob(store, s1, {
      id: 'job-tr-2',
      status: 'failed',
      revision: 2,
    });

    // Second scene with stale translation -> translation must NOT match
    seedTranslationJob(store, s2, {
      id: 'job-tr-stale-1',
      status: 'completed',
      revision: 1,
      text: '이전 번역 월장석',
    });
    seedTranslationJob(store, s2, {
      id: 'job-tr-stale-2',
      status: 'stale',
      revision: 2,
    });

    // Branched off-head scene containing the same needle -> must NOT appear in results
    appendManyHelperScenes(store, chat.id, {
      parentRevision: s1.id,
      advanceHead: false,
      scenes: [{ text: 'Hidden branch moonstone should not match' }],
    });

    const workerBefore = openReadOnlyWorkerDb(store);
    let dirtyOriginal: ManuscriptSearchResult;
    let dirtyTranslation: ManuscriptSearchResult;
    let dirtyCustomTitle: ManuscriptSearchResult;
    try {
      dirtyOriginal = workerBefore.engine.executeRequest('search', {
        query: 'moonstone',
        scope: 'workspace',
        kinds: ['original', 'request', 'translation'],
        limit: 20,
      });
      // Dirty match must not re-query sources/source_edits for blockAnchor (only 1 dirty batch load + 1 translation load)
      const sourceEditQueries = workerBefore.preparedSql.filter((sql) =>
        sql.includes('FROM sources s LEFT JOIN source_edits')
      );
      expect(sourceEditQueries).toHaveLength(0);

      workerBefore.preparedSql.length = 0;
      dirtyTranslation = workerBefore.engine.executeRequest('search', {
        query: '월장석',
        scope: 'workspace',
        kinds: ['translation'],
        limit: 20,
      });
      expect(dirtyTranslation.items.map((item) => item.target.sourceId)).toEqual([s1.id]);

      dirtyCustomTitle = workerBefore.engine.executeRequest('search', {
        query: 'Custom Moon Title',
        scope: 'workspace',
        kinds: ['original'],
        limit: 20,
      });
      expect(dirtyCustomTitle.items).toHaveLength(1);
    } finally {
      workerBefore.close();
    }

    // Index all dirty sources through the real ManuscriptSearch worker
    const search = new ManuscriptSearch(store);
    try {
      await search.refreshBatch();
      expect(store.db.prepare('SELECT 1 FROM search_dirty_sources').get()).toBeUndefined();

      const cleanOriginal = await search.search({
        query: 'moonstone',
        scope: 'workspace',
        kinds: ['original', 'request', 'translation'],
        limit: 20,
      });
      const cleanTranslation = await search.search({
        query: '월장석',
        scope: 'workspace',
        kinds: ['translation'],
        limit: 20,
      });
      const cleanCustomTitle = await search.search({
        query: 'Custom Moon Title',
        scope: 'workspace',
        kinds: ['original'],
        limit: 20,
      });

      expect(cleanOriginal.items).toEqual(dirtyOriginal.items);
      expect(cleanOriginal.coverage).toBe('complete');
      expect(dirtyOriginal.coverage).toBe('building');

      expect(cleanTranslation.items).toEqual(dirtyTranslation.items);
      expect(cleanCustomTitle.items).toEqual(dirtyCustomTitle.items);
    } finally {
      await search.close();
    }
  });

  test('preserves cursor pagination, ordinal ordering, staleness checks, and scene numbers across authored openings and splits', async () => {
    const store = createTestStore();
    const botId = store.product.content(fixtureBotInput()).id;
    const chatA = store.createChat('Chat A', { botId });
    const chatB = store.createChat('Chat B', { botId });

    const { sourceIds: aIds } = appendManyHelperScenes(store, chatA.id, {
      scenes: [
        { text: 'Opening paginateword A0', isOpening: true },
        { text: 'Scene paginateword A1' },
        { text: 'Scene paginateword A2' },
      ],
    });
    // Split A1 into two parts so rowid order differs from reader scene order
    splitHelperScene(store, chatA.id, {
      sourceId: aIds[1]!,
      parts: [{ text: 'Scene paginateword A1-part1' }, { text: 'Scene paginateword A1-part2' }],
    });

    appendManyHelperScenes(store, chatB.id, {
      scenes: [
        { text: 'Opening B0', isOpening: true },
        { text: 'Scene paginateword B1' },
        { text: 'Scene paginateword B2' },
        { text: 'Scene paginateword B3' },
      ],
    });

    const search = new ManuscriptSearch(store);
    try {
      await search.refreshBatch();
      await search.refreshBatch();

      // Paginate with limit: 2 across all 7 matches
      const seenIds: string[] = [];
      const seenSceneNumbers = new Map<string, number>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await search.search({
          query: 'paginateword',
          scope: 'workspace',
          kinds: ['original'],
          limit: 2,
          cursor,
        });
        pages++;
        for (const item of page.items) {
          expect(seenIds).not.toContain(item.target.sourceId);
          seenIds.push(item.target.sourceId);
          seenSceneNumbers.set(item.target.sourceId, item.sceneNumber);
        }
        if (page.nextCursor) {
          expect(page.coverage).toBe('partial');
        } else {
          expect(page.coverage).toBe('complete');
        }
        cursor = page.nextCursor;
      } while (cursor);

      expect(seenIds).toHaveLength(7);
      expect(pages).toBe(4);
      // Opening in Chat A has sceneNumber 0; split A1-part1 is 1, A1-part2 is 2, A2 is 3
      expect(seenSceneNumbers.get(aIds[0]!)).toBe(0);
      expect(seenSceneNumbers.get(aIds[2]!)).toBe(3);

      // Verify SEARCH_CURSOR_STALE on mismatched query
      const firstPage = await search.search({
        query: 'paginateword',
        scope: 'workspace',
        kinds: ['original'],
        limit: 2,
      });
      await expect(
        search.search({
          query: 'differentword',
          scope: 'workspace',
          kinds: ['original'],
          limit: 2,
          cursor: firstPage.nextCursor,
        })
      ).rejects.toThrow('SEARCH_CURSOR_STALE');
    } finally {
      await search.close();
    }
  });
});
