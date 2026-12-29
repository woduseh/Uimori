import { createHash } from 'node:crypto';
import { illustrationOperations } from '#contracts/operations';
import { expect, test, vi } from 'vitest';
import { rewindChatBranch } from '../server/chat/scene-tree.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { listIllustrationGallery } from '../server/illustration/illustration-gallery.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import type { Source, Store } from '../server/store.js';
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

test('deleting the confirmed cut checks all its versions, including those hidden by a filter', () => {
  const store = createTestStore();
  const { source } = chatWithSource(store);
  illustrate(store, source, 'a', { target: 'shared' });
  const read = () => listIllustrationGallery(store, { q: '봄', limit: 1 }).items[0]!;
  const first = read();
  illustrate(store, source, 'b', { target: 'shared', focus: '겨울' });
  const remove = (expectedImageIds: string[]) =>
    removeIllustration(store, first.id, { expectedImageIds, schedulePlacement: false });
  const changed = { code: 'ILLUSTRATION_PRESENTATION_CHANGED' };
  expect(() => remove([first.imageId])).toThrowError(expect.objectContaining(changed));
  const both = read();
  expect(both.cutSize).toBe(2);
  expect(both.cutImageIds?.toSorted()).toEqual(['a-0', 'b-0']);

  store.db.prepare("UPDATE illustration_images SET id='new' WHERE id='b-0'").run();
  expect(() => remove(both.cutImageIds!)).toThrowError(expect.objectContaining(changed));
  const current = read();
  expect(current.cutImageIds?.toSorted()).toEqual(['a-0', 'new']);
  illustrate(store, source, 'c', { target: 'other' });
  remove(current.cutImageIds!.toReversed());
  expect(listIllustrationGallery(store, {}).items.map((item) => item.imageId)).toEqual(['c-0']);
});

test('an active cut still blocks deletion when the image set matches', () => {
  const store = createTestStore();
  const { source } = chatWithSource(store);
  illustrate(store, source, 'a', { target: 'shared' });
  illustrate(store, source, 'b', { target: 'shared', count: 0 });
  store.db.prepare("UPDATE illustration_jobs SET status='queued' WHERE id='b'").run();
  expect(() => removeIllustration(store, 'a', { expectedImageIds: ['a-0'] })).toThrowError(
    expect.objectContaining({ code: 'ILLUSTRATION_ACTIVE' })
  );
  expect(listIllustrationGallery(store, {}).total).toBe(1);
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

test('chat head_revision updates keep gallery epoch warm while chat rename and deletion invalidate it', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store, '원래 제목');
  illustrate(store, source, 'img-1');

  const first = listIllustrationGallery(store, { chatId: chat.id });
  expect(first.items[0]?.chatTitle).toBe('원래 제목');
  const epochBefore = store.galleryEpoch();

  const nextSource = completedSource(store, chat.id);
  expect(store.chat(chat.id).headRevision).toBe(nextSource.id);
  expect(store.galleryEpoch()).toBe(epochBefore);

  const prepareSpy = vi.spyOn(store.db, 'prepare');
  try {
    const afterTurn = listIllustrationGallery(store, { chatId: chat.id });
    expect(afterTurn.total).toBe(1);
    expect(
      prepareSpy.mock.calls.some(([sql]) => String(sql).includes('FROM illustration_jobs'))
    ).toBe(false);
  } finally {
    prepareSpy.mockRestore();
  }

  store.db.prepare('UPDATE chats SET title=? WHERE id=?').run('바뀐 제목', chat.id);
  expect(store.galleryEpoch()).toBeGreaterThan(epochBefore);
  const renamed = listIllustrationGallery(store, { chatId: chat.id });
  expect(renamed.items[0]?.chatTitle).toBe('바뀐 제목');
});
