import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import {
  DEFAULT_ILLUSTRATION_PRESET_ID,
  emptyIllustrationPreset,
  normalizeIllustrationPresetPreferences,
} from '../core/illustration-presets.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { saveAcpImageToUimori, stageUimoriImageForAcp } from '../server/acp/acp-image-airlock.js';
import { createApp } from '../server/app.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { flushPendingImageCleanup, pruneUnusedData } from '../server/db/unused-data.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import { executeAcpMcpTool } from '../server/helper/mcp-tools.js';
import { listIllustrationGallery } from '../server/illustration/illustration-gallery.js';
import {
  deleteIllustrationPreset,
  illustrationPresetCatalog,
  saveIllustrationPreset,
  updateIllustrationPresetOrganization,
} from '../server/illustration/illustration-presets.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { fixtureBotInput } from './fixtures/chat.js';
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

  test('manages illustration preset previews over external /api/mcp across all source modes, CAS, and cleanup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-preset-preview-mcp-'));
    tempDirs.push(dir);
    const mcpToken = 'synthetic-mcp-preview-token-0123456789';
    const created = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test',
      testMode: true,
      mcpToken,
    });
    openApps.push(created);
    updateAgentPermissions(created.store, { mcpAllowDelete: false });

    let rpcId = 1;
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await created.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          host: '127.0.0.1',
          authorization: `Bearer ${mcpToken}`,
        },
        payload: {
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: { name, arguments: args },
        },
      });
      expect(res.statusCode, res.body).toBe(200);
      const result = res.json().result as {
        isError?: boolean;
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      };
      return {
        isError: result.isError === true,
        value: JSON.parse(result.content[0]!.text!),
        image: result.content.find((part) => part.type === 'image'),
      };
    };

    const preset = saveIllustrationPreset(created.store, {
      ...emptyIllustrationPreset('시네마틱 수채'),
      generator: 'novelai',
    });

    const listToolsRes = await created.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: { host: '127.0.0.1', authorization: `Bearer ${mcpToken}` },
      payload: { jsonrpc: '2.0', id: rpcId++, method: 'tools/list', params: {} },
    });
    expect(listToolsRes.statusCode).toBe(200);
    const listedTools = listToolsRes.json().result.tools as Array<{
      name: string;
      inputSchema: { properties: Record<string, { enum?: string[] }> };
    }>;
    const settingsTool = listedTools.find((t) => t.name === 'settings_manage');
    expect(settingsTool?.inputSchema.properties.action?.enum).toContain(
      'illustration_preset_preview'
    );
    for (const key of ['contentId', 'imageId', 'portrait', 'ref', 'imageHash', 'base64']) {
      expect(settingsTool?.inputSchema.properties[key]).toBeDefined();
    }
    const resourceReadTool = listedTools.find((t) => t.name === 'resource_read');
    expect(resourceReadTool?.inputSchema.properties.presetId).toBeDefined();

    // Seed content with portrait + second package image linked to a native Risu asset name
    const portraitWebp = await createSampleWebp({ r: 210, g: 80, b: 90 });
    const heroWebp = await createSampleWebp({ r: 40, g: 120, b: 220 });
    storeImage(created.store.db, {
      hash: portraitWebp.hash,
      mime: 'image/webp',
      bytes: portraitWebp.bytes,
    });
    storeImage(created.store.db, {
      hash: heroWebp.hash,
      mime: 'image/webp',
      bytes: heroWebp.bytes,
    });
    const botInput = fixtureBotInput('TVoN Bot', 'Lighthouse keeper');
    botInput.package.images = [
      {
        id: 'img-portrait',
        title: 'Main Portrait',
        description: 'Main portrait',
        mime: 'image/webp',
        blobHash: portraitWebp.hash,
        allowedUse: 'both',
      },
      {
        id: 'img-hero-uuid',
        title: 'Cover Hero Title',
        description: 'Hero cover',
        mime: 'image/webp',
        blobHash: heroWebp.hash,
        allowedUse: 'both',
      },
    ];
    botInput.package.portraitImageId = 'img-portrait';
    botInput.package.nativeRisu.assets = [
      { name: 'cover_hero', uri: 'embeded://assets/cover_hero.webp', imageId: 'img-hero-uuid' },
    ];
    const bot = created.store.product.content(botInput);
    const botWithoutPortrait = created.store.product.content(fixtureBotInput('No Portrait Bot'));

    // Seed a chat with a generated illustration cut and a chat reference asset
    const { chat, source } = chatWithSource(created.store, 'Preset Preview MCP Chat');
    const cutWebp = await createSampleWebp({ r: 90, g: 190, b: 120 });
    const refWebp = await createSampleWebp({ r: 160, g: 140, b: 40 });
    const galleryWebp = await createSampleWebp({ r: 130, g: 60, b: 190 });
    for (const img of [cutWebp, refWebp, galleryWebp]) {
      storeImage(created.store.db, { hash: img.hash, mime: 'image/webp', bytes: img.bytes });
    }
    const jobId = randomUUID();
    const cutImageId = randomUUID();
    const now = new Date().toISOString();
    created.store.db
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
        JSON.stringify({ generator: 'novelai', target: { focus: '노을 항구' } }),
        now,
        now
      );
    created.store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        cutImageId,
        jobId,
        chat.id,
        0,
        'image/webp',
        cutWebp.hash,
        JSON.stringify({ width: 640, height: 480, caption: '노을 항구' }),
        now
      );
    const chatRefAsset = created.store.product.reuseIllustrationAsset(chat.id, {
      hash: refWebp.hash,
      mime: 'image/webp',
      caption: '레퍼런스 샘플',
    });

    // 1) contentId + portrait: true (with matching expectedRevision)
    const setPortrait = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      expectedRevision: 0,
      contentId: bot.id,
      portrait: true,
    });
    expect(setPortrait.isError, JSON.stringify(setPortrait.value)).toBe(false);
    expect(setPortrait.value).toMatchObject({
      presetId: preset.id,
      imageHash: portraitWebp.hash,
      previewUrl: `/api/package-image-blobs/${portraitWebp.hash}`,
      cleared: false,
      preferences: {
        revision: 1,
        presetPreviews: { [preset.id]: portraitWebp.hash },
      },
    });

    // resource_read list exposes previewImageHash and kind=image reads it visually
    const listed = await callMcp('resource_read', {
      kind: 'illustration-preset',
      action: 'list',
    });
    expect(listed.isError).toBe(false);
    expect(
      (listed.value.presets as Array<{ id: string; previewImageHash: string | null }>).find(
        (item) => item.id === preset.id
      )?.previewImageHash
    ).toBe(portraitWebp.hash);

    const viewed = await callMcp('resource_read', {
      kind: 'image',
      presetId: preset.id,
      mode: 'thumbnail',
    });
    expect(viewed.isError, JSON.stringify(viewed.value)).toBe(false);
    expect(viewed.value).toMatchObject({
      presetId: preset.id,
      imageHash: portraitWebp.hash,
    });
    expect(viewed.image?.mimeType).toBe('image/webp');
    expect(viewed.image?.data).toBeTruthy();

    // 2) contentId + canonical imageId AND native Risu asset name ('cover_hero')
    const setByAssetName = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      expectedRevision: 1,
      contentId: bot.id,
      imageId: 'cover_hero',
    });
    expect(setByAssetName.isError, JSON.stringify(setByAssetName.value)).toBe(false);
    expect(setByAssetName.value.imageHash).toBe(heroWebp.hash);
    expect(setByAssetName.value.preferences.revision).toBe(2);

    const setByImageId = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      contentId: bot.id,
      imageId: 'img-portrait',
    });
    expect(setByImageId.isError, JSON.stringify(setByImageId.value)).toBe(false);
    expect(setByImageId.value.imageHash).toBe(portraitWebp.hash);
    expect(setByImageId.value.preferences.revision).toBe(3);

    // 3) chatId + imageId (generated cut) and standalone cut imageId
    const setByCut = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      chatId: chat.id,
      imageId: cutImageId,
    });
    expect(setByCut.isError, JSON.stringify(setByCut.value)).toBe(false);
    expect(setByCut.value.imageHash).toBe(cutWebp.hash);

    const setByStandaloneCut = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: DEFAULT_ILLUSTRATION_PRESET_ID,
      imageId: cutImageId,
    });
    expect(setByStandaloneCut.isError, JSON.stringify(setByStandaloneCut.value)).toBe(false);
    expect(setByStandaloneCut.value.imageHash).toBe(cutWebp.hash);

    // 4) chatId + ref (chat illustration reference)
    const setByRef = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      chatId: chat.id,
      ref: chatRefAsset.id,
    });
    expect(setByRef.isError, JSON.stringify(setByRef.value)).toBe(false);
    expect(setByRef.value.imageHash).toBe(refWebp.hash);

    // 5) imageHash (existing blob, accepts uppercase hex normalization too)
    const setByHash = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      imageHash: galleryWebp.hash.toUpperCase(),
    });
    expect(setByHash.isError, JSON.stringify(setByHash.value)).toBe(false);
    expect(setByHash.value.imageHash).toBe(galleryWebp.hash);

    // 6) base64 upload (raw PNG and data URI) + orphan cleanup on replacement and clear
    const pngA = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 22, g: 140, b: 185 } },
    })
      .png()
      .toBuffer();
    const uploadRaw = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      base64: pngA.toString('base64'),
    });
    expect(uploadRaw.isError, JSON.stringify(uploadRaw.value)).toBe(false);
    const uploadedHashA = uploadRaw.value.imageHash as string;
    expect(uploadedHashA).toMatch(/^[a-f0-9]{64}$/u);
    const thumbRes = await created.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${uploadedHashA}?w=512`,
    });
    expect(thumbRes.statusCode).toBe(200);
    expect(thumbRes.headers['content-type']).toContain('image/webp');

    // Replace with data URI PNG -> previous uploaded-only blob A is pruned automatically
    const pngB = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 195, g: 120, b: 30 } },
    })
      .png()
      .toBuffer();
    const uploadDataUri = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      base64: `data:image/png;base64,${pngB.toString('base64')}`,
    });
    expect(uploadDataUri.isError, JSON.stringify(uploadDataUri.value)).toBe(false);
    const uploadedHashB = uploadDataUri.value.imageHash as string;
    expect(uploadedHashB).not.toBe(uploadedHashA);
    flushPendingImageCleanup(created.store.db);
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(uploadedHashA)
    ).toBeUndefined();
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(uploadedHashB)
    ).toBeTruthy();

    // Large PNG (>4.5 MiB base64 JSON payload) succeeds over /api/mcp without 413
    const noisyRaw = randomBytes(1200 * 1200 * 3);
    const largePng = await sharp(noisyRaw, {
      raw: { width: 1200, height: 1200, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(largePng.toString('base64').length).toBeGreaterThan(4.5 * 1024 * 1024);
    const largeUpload = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      base64: largePng.toString('base64'),
    });
    expect(largeUpload.isError, JSON.stringify(largeUpload.value)).toBe(false);
    const largeHash = largeUpload.value.imageHash as string;
    flushPendingImageCleanup(created.store.db);
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(uploadedHashB)
    ).toBeUndefined();

    // 7) CAS conflict (409) rejects stale expectedRevision AND writes zero orphan blobs
    const pngConflict = await sharp({
      create: { width: 128, height: 128, channels: 3, background: { r: 5, g: 245, b: 95 } },
    })
      .png()
      .toBuffer();
    const blobCountBefore = (
      created.store.db.prepare('SELECT COUNT(*) AS count FROM image_blobs').get() as {
        count: number;
      }
    ).count;
    const conflictRes = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      expectedRevision: 0,
      base64: pngConflict.toString('base64'),
    });
    expect(conflictRes).toMatchObject({
      isError: true,
      value: { code: 'REVISION_CONFLICT', retryMode: 'refresh_then_retry' },
    });
    const blobCountAfter = (
      created.store.db.prepare('SELECT COUNT(*) AS count FROM image_blobs').get() as {
        count: number;
      }
    ).count;
    expect(blobCountAfter).toBe(blobCountBefore);

    // 8) Clear preview (imageHash: null) works even with mcpAllowDelete=false and prunes unused blob
    const currentRev = largeUpload.value.preferences.revision as number;
    const cleared = await callMcp('settings_manage', {
      action: 'illustration_preset_preview',
      presetId: preset.id,
      expectedRevision: currentRev,
      imageHash: null,
    });
    expect(cleared.isError, JSON.stringify(cleared.value)).toBe(false);
    expect(cleared.value).toMatchObject({
      presetId: preset.id,
      imageHash: null,
      previewUrl: null,
      cleared: true,
      preferences: { revision: currentRev + 1 },
    });
    expect(cleared.value.preferences.presetPreviews[preset.id]).toBeUndefined();
    flushPendingImageCleanup(created.store.db);
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(largeHash)
    ).toBeUndefined();

    // Viewing a preset without a preview returns 404 IMAGE_NOT_FOUND
    const viewMissing = await callMcp('resource_read', {
      kind: 'image',
      presetId: preset.id,
    });
    expect(viewMissing).toMatchObject({
      isError: true,
      value: { code: 'IMAGE_NOT_FOUND' },
    });

    // 9) Error validation cases (400/404)
    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: 'missing-preset',
        imageHash: null,
      })
    ).toMatchObject({ isError: true });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        imageHash: '0'.repeat(64),
      })
    ).toMatchObject({ isError: true, value: { code: 'IMAGE_NOT_FOUND' } });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        imageHash: 'not-a-hash',
      })
    ).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        contentId: 'missing-content',
        portrait: true,
      })
    ).toMatchObject({ isError: true });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        contentId: botWithoutPortrait.id,
        portrait: true,
      })
    ).toMatchObject({ isError: true, value: { code: 'IMAGE_NOT_FOUND_IN_CONTENT' } });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        contentId: bot.id,
        portrait: true,
        imageHash: galleryWebp.hash,
      })
    ).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
      })
    ).toMatchObject({ isError: true, value: { code: 'INVALID_ARGUMENTS' } });

    expect(
      await callMcp('settings_manage', {
        action: 'illustration_preset_preview',
        presetId: preset.id,
        base64: Buffer.from('not-an-image').toString('base64'),
      })
    ).toMatchObject({ isError: true, value: { code: 'IMAGE_INVALID' } });
  });

  test('supports staging and saving illustration-preset-preview via in-app ACP image_studio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-preset-preview-acp-'));
    tempDirs.push(dir);
    const created = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test',
      testMode: true,
    });
    openApps.push(created);

    const preset = saveIllustrationPreset(created.store, {
      ...emptyIllustrationPreset('나노바나나 테스트 화풍'),
      generator: 'codex',
    });
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const sessionId = 'acp-preset-session';
    const brainDir = join(paths.brainDir, sessionId);
    mkdirSync(brainDir, { recursive: true });

    const img1 = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 240, g: 160, b: 80 } },
    })
      .png()
      .toBuffer();
    const img2 = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 60, g: 90, b: 220 } },
    })
      .png()
      .toBuffer();
    const file1 = join(brainDir, 'style-1.png');
    const file2 = join(brainDir, 'style-2.png');
    writeFileSync(file1, img1);
    writeFileSync(file2, img2);

    const attached: Array<{ url: string; targetLabel?: string; caption?: string }> = [];
    const acpPorts = {
      store: created.store,
      signal: new AbortController().signal,
      chatChanged: () => {},
      chatDeleted: () => {},
      sceneChanged: () => {},
      getTurnContext: () => ({}),
      services: {
        imageAirlock: {
          stage: (input: Parameters<typeof stageUimoriImageForAcp>[3]) =>
            stageUimoriImageForAcp(created.store, paths, sessionId, input),
          preview: async () => ({}),
          save: (input: Parameters<typeof saveAcpImageToUimori>[3]) =>
            saveAcpImageToUimori(
              created.store,
              paths,
              sessionId,
              input,
              { chatChanged: () => {} },
              (image) => attached.push(image)
            ),
        },
      },
    };

    // Save generated image directly as preset preview without requiring expectedRevision
    const save1Res = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'save',
        targetKind: 'illustration-preset-preview',
        path: file1,
        presetId: preset.id,
      },
      acpPorts
    );
    expect(save1Res.isError).toBeFalsy();
    const saved1 = JSON.parse((save1Res.content[0] as { text: string }).text) as {
      targetKind: string;
      presetId: string;
      imageHash: string;
      revision: number;
      url: string;
    };
    expect(saved1).toMatchObject({
      targetKind: 'illustration-preset-preview',
      presetId: preset.id,
      revision: 1,
    });
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({
      url: saved1.url,
      caption: preset.title,
      targetLabel: '삽화 프리셋 대표 이미지로 저장됨',
    });

    // Stage existing preset preview into the session airlock for editing
    const stageRes = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'stage',
        sourceKind: 'illustration-preset-preview',
        presetId: preset.id,
      },
      acpPorts
    );
    expect(stageRes.isError).toBeFalsy();
    const staged = JSON.parse((stageRes.content[0] as { text: string }).text) as {
      path: string;
      hash: string;
      sourceKind: string;
    };
    expect(staged.sourceKind).toBe('illustration-preset-preview');
    expect(staged.hash).toBe(saved1.imageHash);
    expect(existsSync(staged.path)).toBe(true);
    expect(readFileSync(staged.path).length).toBeGreaterThan(0);

    // Stale expectedRevision fails with 409 without creating an orphan blob
    const blobCountBefore = (
      created.store.db.prepare('SELECT COUNT(*) AS count FROM image_blobs').get() as {
        count: number;
      }
    ).count;
    const staleRes = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'save',
        targetKind: 'illustration-preset-preview',
        path: file2,
        presetId: preset.id,
        expectedRevision: 0,
      },
      acpPorts
    );
    expect(staleRes.isError).toBe(true);
    expect(JSON.parse((staleRes.content[0] as { text: string }).text)).toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    expect(
      (
        created.store.db.prepare('SELECT COUNT(*) AS count FROM image_blobs').get() as {
          count: number;
        }
      ).count
    ).toBe(blobCountBefore);

    // Valid expectedRevision replaces the preview and cleans up the old unreferenced blob
    const save2Res = await executeAcpMcpTool(
      'image_studio',
      {
        action: 'save',
        targetKind: 'illustration-preset-preview',
        path: file2,
        presetId: preset.id,
        expectedRevision: 1,
      },
      acpPorts
    );
    expect(save2Res.isError).toBeFalsy();
    const saved2 = JSON.parse((save2Res.content[0] as { text: string }).text) as {
      imageHash: string;
      revision: number;
    };
    expect(saved2.revision).toBe(2);
    expect(saved2.imageHash).not.toBe(saved1.imageHash);
    flushPendingImageCleanup(created.store.db);
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(saved1.imageHash)
    ).toBeUndefined();
    expect(
      created.store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(saved2.imageHash)
    ).toBeTruthy();
  });
});
