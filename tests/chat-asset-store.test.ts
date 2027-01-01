import { expect, test } from 'vitest';
import { createFixtureChat } from './fixtures/chat.js';
import { referenceAsset } from './fixtures/illustration.js';
import { completedSource, createTestStore } from './fixtures/story.js';

test('hiding a reference keeps the manuscript image but excludes it from editing and reuse', () => {
  const store = createTestStore();
  const { id: chatId } = createFixtureChat(store, 'Lanterns');
  const assetId = referenceAsset(store, chatId, 'Mira');
  const { asset, bytes } = store.assets.get(assetId);
  completedSource(store, chatId, `![Mira](${asset.url})`);
  const image = { hash: asset.hash, mime: asset.mime, caption: 'Portrait' };
  expect(store.assets.reuseIllustration(chatId, image).id).toBe(assetId);

  const edit = { chatId, assetId, expectedRevision: 1, title: 'Mira at noon', description: '' };
  const saved = store.assets.update(edit);
  expect(saved).toMatchObject({
    revision: 2,
    title: edit.title,
    actor: 'Mira',
    allowedUse: 'both',
  });
  expect(() => store.assets.update(edit)).toThrow('REVISION_CONFLICT');
  store.assets.hide(chatId, assetId);

  expect(store.assets.list(chatId)).toEqual([]);
  expect(store.assets.list(chatId, true)).toEqual([saved]);
  expect(store.assets.get(assetId).bytes).toEqual(bytes);
  expect(() => store.assets.update({ ...edit, expectedRevision: 2 })).toThrow('REVISION_CONFLICT');
  const next = store.assets.reuseIllustration(chatId, image);
  expect(next.id).not.toBe(assetId);
  expect(store.assets.list()).toEqual([next]);

  const minimal = store.assets.create(chatId, {
    title: 'Plain ref',
    description: 'No retired metadata',
    allowedUse: 'inline',
    mime: asset.mime,
    base64: Buffer.from(bytes).toString('base64'),
  });
  expect(minimal).toMatchObject({
    title: 'Plain ref',
    description: 'No retired metadata',
    allowedUse: 'inline',
  });
  expect(minimal.actor).toBeUndefined();
  expect(minimal.outfit).toBeUndefined();
  expect(minimal.location).toBeUndefined();
});
