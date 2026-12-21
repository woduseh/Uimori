import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { latestStoryUiPins } from '#story-ui';
import { Store } from '../server/store.js';
import { storyUiRoutes } from '../server/story/story-ui-routes.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestDirectory } from './fixtures/test-directory.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createPinsHarness() {
  const dir = createTestDirectory('uimori-story-ui-pins-');
  const store = new Store(join(dir.directory, 'app.sqlite'));
  const app = Fastify();
  storyUiRoutes(app, store, {
    publish: () => {},
    execute: () => {},
    requireRequestModel: () => {},
  });
  cleanup.push(async () => {
    await app.close();
    store.close();
    dir.remove();
  });
  return { store, app };
}

function pinBlock(slot: string, title: string, value: string): string {
  return `<story-ui style="modern" pin="${slot}">\n  <Frame title="${title}">\n    <Stat label="상태" value="${value}" />\n  </Frame>\n</story-ui>`;
}

function appendScene(
  store: Store,
  chatId: string,
  text: string,
  options?: { parentRevision?: string | null; advanceHead?: boolean }
) {
  return store.transaction(() =>
    store.sources.createStandaloneInTransaction(chatId, {
      text,
      ...(options?.parentRevision !== undefined ? { parentRevision: options.parentRevision } : {}),
      ...(options?.advanceHead !== undefined ? { advanceHead: options.advanceHead } : {}),
    })
  );
}

function insertTranslationJob(
  store: Store,
  input: {
    id: string;
    chatId: string;
    sourceId: string;
    sourceHash: string;
    revision: number;
    status: 'completed' | 'failed' | 'running' | 'queued';
    translatedText?: string;
  }
) {
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO jobs(id, chat_id, source_revision, source_hash, kind, status, generation, input, error, created_at, updated_at, revision)
       VALUES(?, ?, ?, ?, 'translation', ?, 1, '{}', NULL, ?, ?, ?)`
    )
    .run(
      input.id,
      input.chatId,
      input.sourceId,
      input.sourceHash,
      input.status,
      now,
      now,
      input.revision
    );
  if (input.translatedText !== undefined) {
    store.db
      .prepare('INSERT INTO job_results(job_id, generation, result, created_at) VALUES(?, 1, ?, ?)')
      .run(
        input.id,
        JSON.stringify({
          mock: false,
          sourceRevision: input.sourceId,
          sourceHash: input.sourceHash,
          text: input.translatedText,
        }),
        now
      );
  }
}

describe('Story UI pins SQLite scan, batching, and cache regressions', () => {
  test('skips hydrating non-pin scenes on a 300-scene chat with 0 pins', async () => {
    const { store, app } = createPinsHarness();
    const chat = createFixtureChat(store, '핀 없는 300장면');
    let parentRevision: string | null = null;
    for (let i = 1; i <= 300; i++) {
      const created = appendScene(store, chat.id, `서술 장면 ${i}입니다. 조용한 밤이 이어진다.`, {
        parentRevision,
        advanceHead: true,
      });
      parentRevision = created.id;
    }

    expect(store.sources.pinCandidates(parentRevision)).toEqual([]);

    const executedSql: string[] = [];
    const origPrepare = store.db.prepare.bind(store.db);
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
      executedSql.push(sql);
      return origPrepare(sql);
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/story-ui/pins`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ pins: [] });
      expect(executedSql.some((sql) => sql.includes('scene_context'))).toBe(false);
      expect(executedSql.some((sql) => /\bFROM jobs\b/u.test(sql))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('batches translation lookups into one SQL query and skips per-pin source hydration', async () => {
    const { store, app } = createPinsHarness();
    const chat = createFixtureChat(store, '배치 번역 핀');

    const s1 = appendScene(store, chat.id, `도입\n\n${pinBlock('alpha', 'Alpha EN', '10')}`);
    const s2 = appendScene(store, chat.id, '일반 서술 장면 2');
    const s3 = appendScene(store, chat.id, `중반\n\n${pinBlock('beta', 'Beta EN', '20')}`);
    const s4 = appendScene(store, chat.id, `후반\n\n${pinBlock('gamma', 'Gamma EN', '30')}`);
    appendScene(store, chat.id, '일반 서술 장면 5');

    insertTranslationJob(store, {
      id: 'tr-1',
      chatId: chat.id,
      sourceId: s1.id,
      sourceHash: s1.hash,
      revision: 1,
      status: 'completed',
      translatedText: `도입 번역\n\n${pinBlock('alpha', '알파 KR', '10')}`,
    });
    insertTranslationJob(store, {
      id: 'tr-3',
      chatId: chat.id,
      sourceId: s3.id,
      sourceHash: s3.hash,
      revision: 1,
      status: 'completed',
      translatedText: `중반 번역\n\n${pinBlock('beta', '베타 KR', '20')}`,
    });
    insertTranslationJob(store, {
      id: 'tr-4',
      chatId: chat.id,
      sourceId: s4.id,
      sourceHash: s4.hash,
      revision: 1,
      status: 'completed',
      translatedText: `후반 번역\n\n${pinBlock('gamma', '감마 KR', '30')}`,
    });

    // Verify only pin-candidate scenes are returned from SQLite
    const candidates = store.sources.pinCandidates(store.chat(chat.id).headRevision);
    expect(candidates.map((c) => c.id)).toEqual([s4.id, s3.id, s1.id]);
    expect(candidates.some((c) => c.id === s2.id)).toBe(false);

    const executedSql: string[] = [];
    const origPrepare = store.db.prepare.bind(store.db);
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
      executedSql.push(sql);
      return origPrepare(sql);
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/story-ui/pins`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        pins: Array<{
          slot: string;
          sourceId: string;
          original: { markup: string };
          translated?: { markup: string };
        }>;
      };
      expect(body.pins.map((p) => p.slot)).toEqual(['alpha', 'beta', 'gamma']);
      expect(body.pins[0]?.translated?.markup).toContain('알파 KR');
      expect(body.pins[1]?.translated?.markup).toContain('베타 KR');
      expect(body.pins[2]?.translated?.markup).toContain('감마 KR');

      // Translation lookup must be a single batched SQL query (not 1 per pin)
      const translationQueries = executedSql.filter((sql) => sql.includes("kind = 'translation'"));
      expect(translationQueries).toHaveLength(1);
      expect(executedSql.some((sql) => sql.includes('scene_context'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('matches latestStoryUiPins across original, edited, branched, deleted-ancestor, and translated scenes', async () => {
    const { store, app } = createPinsHarness();
    const chat = createFixtureChat(store, '정합성 검증');

    // Original scene with two blocks on the same slot: latest block index wins
    const s1 = appendScene(
      store,
      chat.id,
      [
        pinBlock('status', '초기 상태 1', '1'),
        pinBlock('status', '초기 상태 2', '2'),
        pinBlock('party', '파티 초기', 'A'),
      ].join('\n\n')
    );
    const s2 = appendScene(store, chat.id, `진행\n\n${pinBlock('status', '업데이트 상태', '3')}`);

    // Branch B off s1 with a different status pin
    const branchB = appendScene(
      store,
      chat.id,
      `갈림길 B\n\n${pinBlock('status', '갈림길 B 상태', '99')}`,
      { parentRevision: s1.id, advanceHead: false }
    );

    // Verify branch A (at s2) vs branch B (at branchB) match latestStoryUiPins exactly
    for (const target of [s1.id, s2.id, branchB.id]) {
      const expected = latestStoryUiPins(
        store.history(target).map((entry) => ({ id: entry.revision, text: entry.text })),
        16
      );
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${chat.id}/story-ui/pins?at=${target}`,
      });
      expect(res.statusCode).toBe(200);
      const actual = res.json().pins as Array<{
        slot: string;
        sourceId: string;
        original: { markup: string };
      }>;
      expect(
        actual.map((p) => ({ slot: p.slot, sourceId: p.sourceId, markup: p.original.markup }))
      ).toEqual(
        expected.map((p) => ({ slot: p.slot, sourceId: p.sourceId, markup: p.segment.markup }))
      );
    }

    // Add a completed translation for s2, then supersede it with a failed translation revision -> must omit translated
    insertTranslationJob(store, {
      id: 'tr-s2-v1',
      chatId: chat.id,
      sourceId: s2.id,
      sourceHash: s2.hash,
      revision: 1,
      status: 'completed',
      translatedText: `번역 v1\n\n${pinBlock('status', '업데이트 번역', '3')}`,
    });
    const resWithTranslation = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins?at=${s2.id}`,
    });
    expect(
      (
        resWithTranslation.json().pins as Array<{ slot: string; translated?: { markup: string } }>
      ).find((p) => p.slot === 'status')?.translated?.markup
    ).toContain('업데이트 번역');

    insertTranslationJob(store, {
      id: 'tr-s2-v2',
      chatId: chat.id,
      sourceId: s2.id,
      sourceHash: s2.hash,
      revision: 2,
      status: 'failed',
    });
    const resAfterFailed = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins?at=${s2.id}`,
    });
    expect(
      (resAfterFailed.json().pins as Array<{ slot: string; translated?: unknown }>).find(
        (p) => p.slot === 'status'
      )?.translated
    ).toBeUndefined();

    // Edit s2 -> cache invalidates via new hash, updated pin appears immediately, stale translation omitted
    store.sources.edit(s2.id, {
      text: `편집됨\n\n${pinBlock('status', '편집된 상태', '42')}`,
    });
    const resAfterEdit = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins?at=${s2.id}`,
    });
    const editedStatusPin = (
      resAfterEdit.json().pins as Array<{
        slot: string;
        original: { markup: string };
        translated?: unknown;
      }>
    ).find((p) => p.slot === 'status');
    expect(editedStatusPin?.original.markup).toContain('편집된 상태');
    expect(editedStatusPin?.translated).toBeUndefined();

    // Edit s2 to remove the pin entirely -> falls back to s1's latest status pin
    store.sources.edit(s2.id, { text: '핀을 제거한 일반 본문입니다.' });
    const resAfterRemove = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins?at=${s2.id}`,
    });
    const fallbackStatusPin = (
      resAfterRemove.json().pins as Array<{
        slot: string;
        sourceId: string;
        original: { markup: string };
      }>
    ).find((p) => p.slot === 'status');
    expect(fallbackStatusPin?.sourceId).toBe(s1.id);
    expect(fallbackStatusPin?.original.markup).toContain('초기 상태 2');

    // Deleted ancestor (dangling parent_revision) returns 404 just like store.history
    store.db.exec('PRAGMA foreign_keys = OFF');
    try {
      store.db.prepare('DELETE FROM sources WHERE id = ?').run(s1.id);
    } finally {
      store.db.exec('PRAGMA foreign_keys = ON');
    }
    const resDeletedAncestor = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins?at=${s2.id}`,
    });
    expect(resDeletedAncestor.statusCode).toBe(404);
  });
});
