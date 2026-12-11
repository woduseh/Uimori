import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import {
  DEFAULT_ILLUSTRATION_PRESET_ID,
  emptyIllustrationPreset,
  normalizeIllustrationPresetPreferences,
} from '../core/illustration-presets.js';
import { createApp } from '../server/app.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { flushPendingImageCleanup, pruneUnusedData } from '../server/db/unused-data.js';
import { listIllustrationGallery } from '../server/illustration/illustration-gallery.js';
import {
  deleteIllustrationPreset,
  illustrationPresetCatalog,
  saveIllustrationPreset,
  updateIllustrationPresetOrganization,
} from '../server/illustration/illustration-presets.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { chatWithSource, illustrationDatabases } from './fixtures/illustration.js';

const databases = illustrationDatabases('uimori-preset-preview-');
const tempDirs: string[] = [];
const openApps: Array<Awaited<ReturnType<typeof createApp>>> = [];

async function createSampleWebp(seedColor: { r: number; g: number; b: number }) {
  const bytes = await sharp({
    create: { width: 640, height: 480, channels: 3, background: seedColor },
  })
    .webp({ quality: 85 })
    .toBuffer();
  return {
    bytes,
    hash: createHash('sha256').update(bytes).digest('hex'),
  };
}

afterEach(async () => {
  databases.cleanup();
  for (const instance of openApps.splice(0)) await instance.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('illustration preset preview images', () => {
  test('normalizes legacy preferences without presetPreviews and filters malformed hashes', () => {
    const legacy = normalizeIllustrationPresetPreferences({
      revision: 3,
      defaultPresetId: DEFAULT_ILLUSTRATION_PRESET_ID,
      folders: [],
    });
    expect(legacy.presetPreviews).toEqual({});

    const validHash = 'a'.repeat(64);
    const cleaned = normalizeIllustrationPresetPreferences({
      hideBuiltinDefault: true,
      presetPreviews: {
        [DEFAULT_ILLUSTRATION_PRESET_ID]: validHash,
        'custom-1': validHash,
        'custom-bad': 'not-a-sha256',
      },
    });
    expect(cleaned.presetPreviews).toEqual({ 'custom-1': validHash });
  });

  test('sets, preserves across source illustration deletion, replaces, and cleans up preset preview blobs', async () => {
    const store = databases.create();
    const preset = saveIllustrationPreset(store, {
      ...emptyIllustrationPreset('수채화 화풍'),
      generator: 'novelai',
    });

    const { chat, source } = chatWithSource(store, 'Preview Preservation Chat');
    const generated = await createSampleWebp({ r: 180, g: 120, b: 90 });
    storeImage(store.db, { hash: generated.hash, mime: 'image/webp', bytes: generated.bytes });

    const jobId = randomUUID();
    const imageId = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)`
      )
      .run(
        jobId,
        chat.id,
        source.id,
        source.hash,
        'manual',
        'completed',
        JSON.stringify({
          generator: 'novelai',
          preset: { id: preset.id, revision: preset.revision, title: preset.title },
          target: { focus: '강가의 등불' },
        }),
        now,
        now
      );
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        imageId,
        jobId,
        chat.id,
        0,
        'image/webp',
        generated.hash,
        JSON.stringify({ width: 640, height: 480, caption: '강가 장면' }),
        now
      );

    // Gallery exposes the image hash for one-click preset preview selection
    const gallery = listIllustrationGallery(store, { presetId: preset.id });
    expect(gallery.items).toHaveLength(1);
    expect(gallery.items[0]?.hash).toBe(generated.hash);

    // Register generated illustration as the preset preview
    const updated = updateIllustrationPresetOrganization(store, {
      action: 'set-preview',
      presetId: preset.id,
      imageHash: generated.hash,
    });
    expect(updated.preferences.presetPreviews[preset.id]).toBe(generated.hash);

    // Deleting the original illustration MUST NOT delete the shared blob while referenced as a preview
    removeIllustration(store, jobId);
    pruneUnusedData(store.db, null);
    expect(
      store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(generated.hash)
    ).toBeTruthy();
    expect(existsSync(blobFilePath(blobStoreDir(store.path), generated.hash))).toBe(true);

    // Replacing with a manually uploaded preview prunes the old unreferenced blob
    const uploaded = await createSampleWebp({ r: 70, g: 130, b: 190 });
    storeImage(store.db, { hash: uploaded.hash, mime: 'image/webp', bytes: uploaded.bytes });
    updateIllustrationPresetOrganization(store, {
      action: 'set-preview',
      presetId: preset.id,
      imageHash: uploaded.hash,
    });
    expect(
      store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(generated.hash)
    ).toBeUndefined();
    expect(
      store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(uploaded.hash)
    ).toBeTruthy();

    // Deleting the preset removes its preview mapping and prunes the now-unreferenced blob
    deleteIllustrationPreset(store, preset.id, preset.revision);
    expect(illustrationPresetCatalog(store).preferences.presetPreviews[preset.id]).toBeUndefined();
    expect(
      store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(uploaded.hash)
    ).toBeUndefined();
    expect(existsSync(blobFilePath(blobStoreDir(store.path), uploaded.hash))).toBe(false);
  });

  test('serves 256px and 512px thumbnails and validates set-preview HTTP contract', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-preset-preview-http-'));
    tempDirs.push(dir);
    const created = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test',
      testMode: true,
    });
    openApps.push(created);

    const png = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 64, g: 96, b: 160 } },
    })
      .png()
      .toBuffer();

    const uploadRes = await created.inject({
      method: 'POST',
      url: '/api/package-image-blobs',
      payload: { base64: png.toString('base64') },
    });
    expect(uploadRes.statusCode).toBe(200);
    const { hash } = uploadRes.json() as { hash: string };

    // Missing blob hash is rejected
    const missingBlobRes = await created.inject({
      method: 'POST',
      url: '/api/illustration-presets/organization',
      payload: {
        action: 'set-preview',
        presetId: DEFAULT_ILLUSTRATION_PRESET_ID,
        imageHash: '0'.repeat(64),
      },
    });
    expect(missingBlobRes.statusCode).toBe(400);

    // Valid hash succeeds for builtin preset
    const setRes = await created.inject({
      method: 'POST',
      url: '/api/illustration-presets/organization',
      payload: {
        action: 'set-preview',
        presetId: DEFAULT_ILLUSTRATION_PRESET_ID,
        imageHash: hash,
      },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().preferences.presetPreviews[DEFAULT_ILLUSTRATION_PRESET_ID]).toBe(hash);

    // Serves both 256 and 512 width thumbnails and rejects unsupported widths
    const thumb256 = await created.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${hash}?w=256`,
    });
    expect(thumb256.statusCode).toBe(200);
    expect(thumb256.headers['content-type']).toContain('image/webp');
    const meta256 = await sharp(thumb256.rawPayload).metadata();
    expect(meta256.width).toBe(256);

    const thumb512 = await created.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${hash}?w=512`,
    });
    expect(thumb512.statusCode).toBe(200);
    expect(thumb512.headers['content-type']).toContain('image/webp');
    const meta512 = await sharp(thumb512.rawPayload).metadata();
    expect(meta512.width).toBe(512);

    const badWidth = await created.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${hash}?w=999`,
    });
    expect(badWidth.statusCode).toBe(400);

    // Hiding the builtin preset clears its preview mapping and queues/prunes the unreferenced blob
    const hideRes = await created.inject({
      method: 'POST',
      url: '/api/illustration-presets/organization',
      payload: { action: 'set-builtin-hidden', hidden: true },
    });
    expect(hideRes.statusCode).toBe(200);
    expect(hideRes.json().preferences.presetPreviews).toEqual({});
    flushPendingImageCleanup(created.store.db);
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(hash)
    ).toBeUndefined();
  });
});
