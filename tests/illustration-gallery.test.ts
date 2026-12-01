import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'vitest';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { flushPendingImageCleanup } from '../server/db/unused-data.js';
import { listIllustrationGallery } from '../server/illustration/illustration-gallery.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, illustrationDatabases } from './fixtures/illustration.js';

const dbs = illustrationDatabases('uimori-wave5-gallery-');
afterEach(() => dbs.cleanup());

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function seedCompletedIllustration(
  store: ReturnType<typeof dbs.create>,
  opts: {
    chatId: string;
    sourceId: string;
    sourceHash: string;
    generator: string;
    focus: string;
    caption: string;
    prompt: string;
    presetId?: string;
    presetTitle?: string;
    createdAt: string;
    uniqueByte: number;
  }
) {
  const bytes = Buffer.concat([TINY_PNG, Buffer.from([opts.uniqueByte])]);
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  const jobId = randomUUID();
  const imageId = randomUUID();
  store.db
    .prepare(
      `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,error,diagnostic,created_at,updated_at)
       VALUES(?,?,?,?,'manual','completed',1,NULL,1,?,NULL,NULL,?,?)`
    )
    .run(
      jobId,
      opts.chatId,
      opts.sourceId,
      opts.sourceHash,
      JSON.stringify({
        version: 1,
        task: 'render',
        generator: opts.generator,
        target: { id: randomUUID(), focus: opts.focus },
        ...(opts.presetId
          ? { preset: { id: opts.presetId, title: opts.presetTitle ?? opts.presetId } }
          : {}),
      }),
      opts.createdAt,
      opts.createdAt
    );
  store.db
    .prepare(
      `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
       VALUES(?,?,?,0,'image/png',?,?,?)`
    )
    .run(
      imageId,
      jobId,
      opts.chatId,
      hash,
      JSON.stringify({
        width: 832,
        height: 1216,
        caption: opts.caption,
        prompt: opts.prompt,
        seed: 424242,
      }),
      opts.createdAt
    );
  return { jobId, imageId, hash };
}

describe('Wave 5: Illustration Gallery listing, facets, pagination, and blob-reclaiming delete', () => {
  test('filters by chatId, generator, presetId, query, paginates with cursor, and reclaims blob on delete', () => {
    const store = dbs.create();
    const chatA = createFixtureChat(store, '별빛 항구');
    const chatB = createFixtureChat(store, '겨울 고서관');
    const srcA = completedSource(store, chatA.id, '등불 아래 미라.');
    const srcB = completedSource(store, chatB.id, '눈 내리는 서재.');

    store.db
      .prepare('INSERT OR REPLACE INTO scene_titles(source_id,title) VALUES(?,?)')
      .run(srcA.id, '항구의 첫 만남');

    const ill1 = seedCompletedIllustration(store, {
      chatId: chatA.id,
      sourceId: srcA.id,
      sourceHash: srcA.hash,
      generator: 'novelai',
      focus: 'lantern harbor portrait',
      caption: '부두의 등불을 든 미라',
      prompt: 'masterpiece, lantern harbor, twilight',
      presetId: 'preset-oil',
      presetTitle: '유화 수채',
      createdAt: '2026-01-01T01:00:00Z',
      uniqueByte: 1,
    });
    const ill2 = seedCompletedIllustration(store, {
      chatId: chatB.id,
      sourceId: srcB.id,
      sourceHash: srcB.hash,
      generator: 'comfyui',
      focus: 'snowy library window',
      caption: '창밖 눈을 바라보는 서재',
      prompt: 'snowfall, antique library, warm lamp',
      presetId: 'preset-ink',
      presetTitle: '수묵 담채',
      createdAt: '2026-01-01T02:00:00Z',
      uniqueByte: 2,
    });
    const ill3 = seedCompletedIllustration(store, {
      chatId: chatA.id,
      sourceId: srcA.id,
      sourceHash: srcA.hash,
      generator: 'novelai',
      focus: 'night pier reflection',
      caption: '밤바다에 비친 별빛',
      prompt: 'starry sky, calm ocean',
      presetId: 'preset-oil',
      presetTitle: '유화 수채',
      createdAt: '2026-01-01T03:00:00Z',
      uniqueByte: 3,
    });

    const all = listIllustrationGallery(store, {});
    expect(all.total).toBe(3);
    expect(all.items.map((item) => item.id)).toEqual([ill3.jobId, ill2.jobId, ill1.jobId]);
    expect(all.items[2]!.sceneTitle).toBe('항구의 첫 만남');
    expect(all.facets.chats.length).toBe(2);
    expect(all.facets.generators.map((g) => g.id).sort()).toEqual(['comfyui', 'novelai']);
    expect(all.facets.presets.length).toBe(2);

    // Filter by chatId
    const byChat = listIllustrationGallery(store, { chatId: chatB.id });
    expect(byChat.total).toBe(1);
    expect(byChat.items[0]!.id).toBe(ill2.jobId);

    // Filter by presetId + query
    const byQuery = listIllustrationGallery(store, { presetId: 'preset-oil', q: '등불' });
    expect(byQuery.total).toBe(1);
    expect(byQuery.items[0]!.id).toBe(ill1.jobId);

    // Cursor pagination
    const page1 = listIllustrationGallery(store, { limit: 2 });
    expect(page1.items.map((i) => i.id)).toEqual([ill3.jobId, ill2.jobId]);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = listIllustrationGallery(store, { limit: 2, cursor: page1.nextCursor! });
    expect(page2.items.map((i) => i.id)).toEqual([ill1.jobId]);
    expect(page2.nextCursor).toBeNull();

    // Deleting an illustration removes it from gallery and reclaims its external blob!
    const blobPath = blobFilePath(blobStoreDir(store.path), ill2.hash);
    expect(existsSync(blobPath)).toBe(true);
    removeIllustration(store, ill2.jobId);
    const afterDelete = listIllustrationGallery(store, {});
    expect(afterDelete.total).toBe(2);
    expect(afterDelete.items.some((i) => i.id === ill2.jobId)).toBe(false);
    flushPendingImageCleanup(store.db);
    expect(existsSync(blobPath)).toBe(false);
  });
});
