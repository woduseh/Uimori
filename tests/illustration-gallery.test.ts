import { createHash } from 'node:crypto';
import { illustrationOperations } from '#contracts/operations';
import { expect, test, vi } from 'vitest';
import { buildSceneTreeResolver, rewindChatBranch } from '../server/chat/scene-tree.js';
import { measureSql } from '../server/db/sql-metrics.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  GALLERY_INDEX_SQL,
  listIllustrationGallery,
} from '../server/illustration/illustration-gallery.js';
import type { Source, Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { chatWithSource, completedSource, createTestStore } from './fixtures/story.js';

function illustrate(
  store: Store,
  source: Source,
  id: string,
  { order = 0, target = id, count = 1, focus = '봄' } = {}
) {
  const bytes = Buffer.from('gallery');
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { bytes, hash, mime: 'image/png' });
  const stamp = '2026-01-01T00:00:00.000Z';
  store.db
    .prepare(`INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
         VALUES(?,?,?,?,'manual','completed',?,?,?)`)
    .run(
      id,
      source.chatId,
      source.id,
      source.hash,
      JSON.stringify({ target: { id: target, order, focus } }),
      stamp,
      stamp
    );
  for (let position = 0; position < count; position++) {
    store.db
      .prepare(`INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,?,'image/png',?,'{}',?)`)
      .run(`${id}-${position}`, id, source.chatId, position, hash, stamp);
  }
}

test('albums choose and count matching plates per chat before pagination, including duplicate titles', () => {
  const store = createTestStore();
  const a = chatWithSource(store, '동일한 제목');
  const b = chatWithSource(store, '동일한 제목');
  illustrate(store, a.source, 'a', { target: 'shared' });
  illustrate(store, b.source, 'b', { target: 'shared' });
  illustrate(store, a.source, 'c', { target: 'shared', count: 2 });
  illustrate(store, b.source, 'd', { focus: '겨울' });

  const options = { view: 'albums', limit: 1, q: '봄' } as const;
  const first = listIllustrationGallery(store, options);
  expect(first).toMatchObject({
    total: 2,
    items: [{ imageId: 'c-0', albumSize: 3, chatId: a.chat.id, cutSize: 3 }],
  });
  expect(first.nextCursor).toBeTruthy();
  const last = listIllustrationGallery(store, { ...options, cursor: first.nextCursor! });
  expect(last).toMatchObject({
    total: 2,
    nextCursor: null,
    items: [{ imageId: 'b-0', albumSize: 1, chatId: b.chat.id, cutSize: 1 }],
  });
  const all = listIllustrationGallery(store, {});
  expect(all.items.map((item) => item.imageId)).toEqual(['d-0', 'c-0', 'c-1', 'b-0', 'a-0']);
  expect(all.items.every((item) => item.albumSize === undefined)).toBe(true);
});

test('scene order follows the active branch first and preserves all alternatives across page boundaries', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const alternate = completedSource(store, chat.id);
  const leaf = completedSource(store, chat.id);
  rewindChatBranch(store, chat.id, { toSourceId: source.id });
  const active = completedSource(store, chat.id);
  illustrate(store, leaf, 'z');
  illustrate(store, alternate, 'y');
  illustrate(store, active, 'x', { order: 3 });
  illustrate(store, source, 'a', { count: 3 });
  illustrate(store, active, 'b', { order: 0 });

  const query = { chatId: chat.id, view: 'scenes', limit: 2 };
  const { input, output } = illustrationOperations.listGallery;
  expect(input.safeParse({ view: 'scenes' }).success).toBe(false);
  const pages = [];
  let cursor: string | null = null;
  do {
    const page = listIllustrationGallery(
      store,
      input.parse({ ...query, cursor: cursor ?? undefined })
    );
    expect(page.total).toBe(7);
    expect(output.safeParse(page).success).toBe(true);
    pages.push(...page.items);
    expect(pages.length).toBeLessThanOrEqual(7);
    cursor = page.nextCursor;
  } while (cursor);
  expect(pages.map((p) => p.imageId)).toEqual(['a-0', 'a-1', 'a-2', 'b-0', 'x-0', 'y-0', 'z-0']);
  expect(pages.map((p) => p.branchHeadRevision)).toEqual([
    null,
    null,
    null,
    null,
    null,
    leaf.id,
    leaf.id,
  ]);
  expect(store.chat(chat.id).headRevision).toBe(active.id);
});

test('bot facets omit chats without an assigned bot id', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store, '봇 없는 채팅');
  store.db.prepare('DELETE FROM chat_organization WHERE chat_id = ?').run(chat.id);
  illustrate(store, source, 'orphan');

  const gallery = listIllustrationGallery(store, {});
  expect(gallery.total).toBe(1);
  expect(gallery.facets.bots).toEqual([]);
});

test('warm gallery pages use O(1) SQL statements and head_revision updates only invalidate the affected chat', () => {
  const store = createTestStore();
  const bytes = Buffer.from('scale-gallery');
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { bytes, hash, mime: 'image/png' });

  const chatCount = 50;
  const imagesPerChat = 30;
  const chatIds: string[] = [];
  const headByChat = new Map<string, string>();
  for (let c = 0; c < chatCount; c++) {
    chatIds.push(createFixtureChat(store, `채팅 ${c}`).id);
  }

  let seq = 0;
  store.transaction(() => {
    for (let c = 0; c < chatCount; c++) {
      const chatId = chatIds[c]!;
      let parentId: string | null = null;
      const sourceIds: string[] = [];
      for (let s = 0; s < 10; s++) {
        const srcId = `src-${c}-${s}`;
        const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, seq++)).toISOString();
        store.db
          .prepare(
            `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening)
             VALUES(?,?,NULL,?,?,?,?,'req',0)`
          )
          .run(srcId, chatId, parentId, 'body', `h-${srcId}`, stamp);
        parentId = srcId;
        sourceIds.push(srcId);
      }
      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(parentId, chatId);
      headByChat.set(chatId, parentId!);

      for (let i = 0; i < imagesPerChat; i++) {
        const srcId = sourceIds[i % sourceIds.length]!;
        const jobId = `job-${c}-${i}`;
        const stamp = new Date(Date.UTC(2026, 0, 1, 1, 0, i * chatCount + c)).toISOString();
        store.db
          .prepare(
            `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
             VALUES(?,?,?,?,'manual','completed',?,?,?)`
          )
          .run(
            jobId,
            chatId,
            srcId,
            `h-${srcId}`,
            JSON.stringify({ target: { id: `cut-${i % 3}`, order: i % 3, focus: '봄' } }),
            stamp,
            stamp
          );
        store.db
          .prepare(
            `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
             VALUES(?,?,?,0,'image/png',?,'{}',?)`
          )
          .run(`img-${c}-${i}`, jobId, chatId, hash, stamp);
      }
    }
  });

  const targetChat = chatIds[chatCount - 1]!;
  const untouchedChat = chatIds[0]!;

  // Prime gallery index and per-chat scene-tree caches
  const primedRecent = listIllustrationGallery(store, { limit: 48 });
  expect(primedRecent.total).toBe(chatCount * imagesPerChat);
  expect(primedRecent.items).toHaveLength(48);
  const primedScenes = listIllustrationGallery(store, {
    view: 'scenes',
    chatId: targetChat,
    limit: 15,
  });
  expect(primedScenes.total).toBe(imagesPerChat);
  expect(primedScenes.nextCursor).toBeTruthy();

  const countSql = <T>(run: () => T) => {
    const usage = { statements: 0, elapsedMs: 0 };
    const result = measureSql(usage, run);
    return { result, statements: usage.statements };
  };

  const warmRecent = countSql(() => listIllustrationGallery(store, { limit: 48 }));
  expect(warmRecent.result.items).toHaveLength(48);
  expect(warmRecent.statements).toBeLessThanOrEqual(5);

  const warmAlbums = countSql(() => listIllustrationGallery(store, { view: 'albums', limit: 48 }));
  expect(warmAlbums.result.items).toHaveLength(48);
  expect(warmAlbums.statements).toBeLessThanOrEqual(5);

  const warmScenesPage2 = countSql(() =>
    listIllustrationGallery(store, {
      view: 'scenes',
      chatId: targetChat,
      limit: 15,
      cursor: primedScenes.nextCursor!,
    })
  );
  expect(warmScenesPage2.result.items).toHaveLength(15);
  expect(warmScenesPage2.statements).toBeLessThanOrEqual(5);

  // Updating head_revision on one chat must NOT bump _gallery_epoch or invalidate other chats
  const galleryEpochBefore = store.galleryEpoch();
  const targetEpochBefore = store.sceneTreeEpoch(targetChat);
  const untouchedEpochBefore = store.sceneTreeEpoch(untouchedChat);

  const nextSourceId = 'src-new-turn';
  store.transaction(() => {
    store.db
      .prepare(
        `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening)
         VALUES(?,?,NULL,?,?,?,?,'req',0)`
      )
      .run(
        nextSourceId,
        targetChat,
        headByChat.get(targetChat)!,
        'new turn',
        'h-turn',
        '2026-01-02T00:00:00.000Z'
      );
    store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(nextSourceId, targetChat);
  });

  expect(store.galleryEpoch()).toBe(galleryEpochBefore);
  expect(store.sceneTreeEpoch(targetChat)).toBeGreaterThan(targetEpochBefore);
  expect(store.sceneTreeEpoch(untouchedChat)).toBe(untouchedEpochBefore);

  const prepareSpy = vi.spyOn(store.db, 'prepare');
  try {
    const postTurn = countSql(() => listIllustrationGallery(store, { limit: 48 }));
    expect(postTurn.result.items).toHaveLength(48);
    expect(postTurn.statements).toBeLessThanOrEqual(5);
    expect(
      prepareSpy.mock.calls.some(([sql]) => String(sql).includes('FROM illustration_jobs'))
    ).toBe(false);
  } finally {
    prepareSpy.mockRestore();
  }

  // Renaming a chat MUST invalidate _gallery_epoch and update chatTitle
  store.db.prepare('UPDATE chats SET title=? WHERE id=?').run('새 제목', targetChat);
  expect(store.galleryEpoch()).toBeGreaterThan(galleryEpochBefore);
  const renamed = listIllustrationGallery(store, { chatId: targetChat, limit: 1 });
  expect(renamed.items[0]?.chatTitle).toBe('새 제목');
});

test('sources insert, update, and delete invalidate that chat scene-tree cache immediately', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const alt = completedSource(store, chat.id);
  rewindChatBranch(store, chat.id, { toSourceId: source.id });
  const active = completedSource(store, chat.id);
  illustrate(store, alt, 'alt-img');
  illustrate(store, active, 'active-img');

  const initial = listIllustrationGallery(store, { chatId: chat.id, view: 'scenes' });
  expect(initial.items.find((i) => i.id === 'alt-img')?.branchHeadRevision).toBe(alt.id);

  // INSERT a new leaf under alt
  store.db
    .prepare(
      `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at,request_text,is_opening)
       VALUES('alt-child',?,NULL,?,'child','h-child','2026-01-03T00:00:00.000Z','req',0)`
    )
    .run(chat.id, alt.id);
  const afterInsert = listIllustrationGallery(store, { chatId: chat.id, view: 'scenes' });
  expect(afterInsert.items.find((i) => i.id === 'alt-img')?.branchHeadRevision).toBe('alt-child');

  // UPDATE reparenting alt-child under active so alt is the leaf again
  store.db.prepare("UPDATE sources SET parent_revision=? WHERE id='alt-child'").run(active.id);
  expect(buildSceneTreeResolver(store, chat.id)(alt.id).leafRevision).toBe(alt.id);
  expect(buildSceneTreeResolver(store, chat.id)(active.id).leafRevision).toBe('alt-child');

  // DELETE alt-child so active is the leaf again
  store.db.prepare("DELETE FROM sources WHERE id='alt-child'").run();
  expect(buildSceneTreeResolver(store, chat.id)(active.id).leafRevision).toBe(active.id);
});

test('transactional reads bypass gallery and scene-tree caches without polluting them on rollback', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const alt = completedSource(store, chat.id);
  rewindChatBranch(store, chat.id, { toSourceId: source.id });
  const active = completedSource(store, chat.id);
  illustrate(store, alt, 'alt-img');
  illustrate(store, active, 'active-img');

  // Prime both caches
  const before = listIllustrationGallery(store, { chatId: chat.id, view: 'scenes' });
  expect(before.total).toBe(2);
  expect(before.items.find((i) => i.id === 'alt-img')?.branchHeadRevision).toBe(alt.id);
  expect(before.items.find((i) => i.id === 'active-img')?.branchHeadRevision).toBeNull();

  expect(() =>
    store.transaction(() => {
      store.db.prepare('UPDATE chats SET head_revision=? WHERE id=?').run(alt.id, chat.id);
      illustrate(store, alt, 'tx-img');

      const insideTx = listIllustrationGallery(store, { chatId: chat.id, view: 'scenes' });
      expect(insideTx.total).toBe(3);
      expect(insideTx.items.find((i) => i.id === 'alt-img')?.branchHeadRevision).toBeNull();
      expect(insideTx.items.find((i) => i.id === 'active-img')?.branchHeadRevision).toBe(active.id);

      throw new Error('force-rollback');
    })
  ).toThrow('force-rollback');

  // After rollback, committed state is intact and caches were not polluted
  const afterRollback = listIllustrationGallery(store, { chatId: chat.id, view: 'scenes' });
  expect(afterRollback.total).toBe(2);
  expect(afterRollback.items.find((i) => i.id === 'alt-img')?.branchHeadRevision).toBe(alt.id);
  expect(afterRollback.items.find((i) => i.id === 'active-img')?.branchHeadRevision).toBeNull();
});

test('BASE_SELECT uses illustration_jobs_completed_created without temp B-tree sorting', () => {
  const store = createTestStore();
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${GALLERY_INDEX_SQL}`).all() as {
    detail: string;
  }[];
  const details = plan.map((row) => row.detail);
  expect(details.some((line) => line.includes('illustration_jobs_completed_created'))).toBe(true);
  expect(details.some((line) => line.includes('USE TEMP B-TREE'))).toBe(false);
});
