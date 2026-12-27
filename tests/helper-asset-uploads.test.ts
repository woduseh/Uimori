import { Readable } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { emptyTheme } from '../core/themes.js';
import { saveTheme } from '../server/library/themes.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { commitHelperAssetUploads } from '../server/helper/helper-asset-tools.js';
import { deleteOrPruneHelperAsset } from '../server/helper/helper-asset-removal.js';
import {
  prepareHelperAssetUpload,
  prepareHelperAssetUploadBatch,
} from '../server/helper/helper-asset-input.js';
import { updateImageMetadata } from '../server/helper/helper-resource-tools.js';
import {
  createEntity,
  readNarrativeGraph,
  updateEntity,
} from '../server/library/narrative-graph-store.js';
import { undoResource } from '../server/library/resource-service.js';
import { readUpload, storeUpload } from '../server/library/uploads.js';
import { createTestStore } from './fixtures/story.js';

const base64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==';

function setup() {
  const store = createTestStore();
  const { id } = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '등대',
    description: '',
    work: createEmptyNativeWork(),
  });
  return {
    store,
    contentId: id,
    read: () => store.product.stored('content', id) as NativeWorkContent,
  };
}

test('a work upload shares its graph lookup and reports the final portrait for every batch item', async () => {
  const { store, contentId, read } = setup();
  const { entity } = createEntity(store, contentId, {
    slug: 'watson',
    kind: 'character',
    name: '왓슨',
  });
  const visibility = { kind: 'known-by', entityIds: ['watson'] };
  const before = read();
  const batch = await prepareHelperAssetUploadBatch(store, {
    contentId,
    items: Array.from({ length: 8 }, (_, i) => ({
      base64,
      assetId: 'face-' + i,
      setAsPortrait: true,
      visualAsset: { role: 'portrait', entityId: 'watson', ...(i < 7 ? { visibility } : {}) },
    })),
  });
  const spy = vi.spyOn(store.db, 'prepare');
  const saved = commitHelperAssetUploads(store, batch);
  const statements = spy.mock.calls.map(([sql]) => sql);
  spy.mockRestore();
  const expectedRevision = before.revision + 1;
  expect(saved).toMatchObject({ contentId, revision: expectedRevision, count: 8 });
  for (const [i, item] of saved.items.entries()) {
    expect(item).toMatchObject({
      assetKind: 'work-image',
      contentId,
      imageId: 'face-' + i,
      revision: expectedRevision,
      isPortrait: i === 7,
    });
  }
  expect(visibility.entityIds).toEqual(['watson']);
  const after = read().work;
  for (let i = 0; i < 7; i++) {
    const asset = after.visuals?.assets?.['face-' + i];
    expect(asset).toMatchObject({
      entityId: entity.id,
      visibility: { kind: 'known-by', entityIds: [entity.id] },
    });
  }
  expect(after.portraitImageId).toBe('face-7');
  // One snapshot for undo, one read for the saved graph. The eight assets share both.
  expect(
    statements.filter((sql) => sql.includes('FROM narrative_voice_seeds')).length
  ).toBeLessThanOrEqual(2);
  undoResource(store, 'content', contentId, expectedRevision);
  expect(read().work).toEqual(before.work);
});

test('chained renames and swaps update each projection once and undo restores both images and graph', async () => {
  const { store, contentId, read } = setup();
  const { entity } = createEntity(store, contentId, {
    slug: 'watson',
    kind: 'character',
    name: '왓슨',
  });
  const batch = await prepareHelperAssetUploadBatch(store, {
    contentId,
    items: [
      {
        base64,
        assetId: 'coat',
        setAsPortrait: true,
        visualAsset: { role: 'cutout', entityId: 'watson' },
      },
      { base64, assetId: 'desk' },
      { base64, assetId: 'draft' },
      { base64, assetId: 'unused' },
    ],
  });
  commitHelperAssetUploads(store, batch);
  const projection = {
    illustration: { referenceImageId: 'coat' },
    storyUi: { assetAliases: [{ alias: '방', imageId: 'desk' }] },
  };
  updateEntity(store, contentId, entity.id, { projection });
  const readProjection = () => readNarrativeGraph(store.db, contentId).entities[0]!.projection;
  const before = read();
  const previousProjection = readProjection();
  store.db.exec(`CREATE TEMP TABLE projection_writes(id TEXT);
    CREATE TEMP TRIGGER note_projection AFTER UPDATE OF projection_json ON narrative_entities
    BEGIN INSERT INTO projection_writes VALUES(NEW.id); END;`);
  const saved = updateImageMetadata(store, {
    contentId,
    updates: [
      { imageId: 'coat', newImageId: 'tmp' },
      { imageId: 'desk', newImageId: 'coat', visualAsset: { role: 'background' } },
      { imageId: 'tmp', newImageId: 'desk' },
    ],
  });
  expect(read().work).toMatchObject({
    portraitImageId: 'desk',
    visuals: {
      assets: { desk: { role: 'cutout', entityId: entity.id }, coat: { role: 'background' } },
    },
  });
  expect(readProjection()).toMatchObject({
    illustration: { referenceImageId: 'desk' },
    storyUi: { assetAliases: [{ alias: '방', imageId: 'coat' }] },
  });
  expect(store.db.prepare('SELECT id FROM projection_writes').all()).toEqual([{ id: entity.id }]);
  undoResource(store, 'content', contentId, saved.revision);
  expect(read().work).toEqual(before.work);
  expect(readProjection()).toEqual(previousProjection);
  expect(deleteOrPruneHelperAsset(store, { contentId, pruneUnused: true })).toMatchObject({
    removedImages: ['draft', 'unused'],
  });
  expect(read().work.images.map((i) => i.id)).toEqual(['coat', 'desk']);
});

test('conflicts roll back staged uploads and leave them usable for retry', async () => {
  const { store, contentId, read } = setup();
  const bytes = Buffer.from(base64, 'base64');
  const { uploadId } = await storeUpload(store.path, Readable.from([bytes]), bytes.length);
  const before = read();
  const batch = await prepareHelperAssetUploadBatch(store, {
    contentId,
    items: [
      { uploadId, assetId: 'cover' },
      { base64, assetId: 'other', expectedRevision: before.revision + 1 },
    ],
  });
  expect(() => commitHelperAssetUploads(store, batch)).toThrow(
    expect.objectContaining({ code: 'REVISION_CONFLICT' })
  );
  expect(read()).toEqual(before);
  expect(readUpload(store.path, uploadId)).toEqual(bytes);
  const upload = await prepareHelperAssetUpload(store, { contentId, uploadId, assetId: 'cover' });
  expect(commitHelperAssetUploads(store, [upload]).items[0]).toMatchObject({
    imageId: 'cover',
    revision: before.revision + 1,
  });
  expect(() => readUpload(store.path, uploadId)).toThrow(
    expect.objectContaining({ code: 'UPLOAD_NOT_FOUND' })
  );
});

test('standalone and attached uploads keep separate receipts in mixed batches', async () => {
  const { store, contentId } = setup();
  const theme = saveTheme(store, emptyTheme('새벽'));
  const standalone = { assetKind: 'work-image', base64 };
  const receipt = commitHelperAssetUploads(store, [
    await prepareHelperAssetUpload(store, standalone),
  ]).items[0]!;
  const batch = await prepareHelperAssetUploadBatch(store, {
    items: [
      standalone,
      { ...standalone, contentId, assetId: 'dawn' },
      { assetKind: 'theme-asset', themeId: theme.id, assetName: 'sky', base64 },
    ],
  });
  const result = commitHelperAssetUploads(store, batch);
  expect(result.items).toEqual([
    receipt,
    {
      ...receipt,
      contentId,
      revision: 2,
      imageId: 'dawn',
      title: 'dawn',
      isPortrait: false,
      allowedUse: 'both',
    },
    {
      assetKind: 'theme-asset',
      themeAssetKind: 'image',
      themeId: theme.id,
      revision: theme.revision + 1,
      assetName: 'sky',
      cssVar: 'var(--theme-image-sky)',
      hash: receipt.hash,
      mime: receipt.mime,
      byteLength: receipt.byteLength,
      url: '/api/theme-assets/' + receipt.hash,
      cssUrl: 'url("/api/theme-assets/' + receipt.hash + '")',
    },
  ]);
  expect(receipt).not.toHaveProperty('contentId');
});
