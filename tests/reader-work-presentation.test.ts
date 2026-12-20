import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { readerOperations } from '#contracts/operations';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { sha256Hex } from '../core/sha256.js';
import { createApp } from '../server/app.js';
import { readerDetail } from '../server/chat/reader.js';
import { rewindChatBranch } from '../server/chat/scene-tree.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { createEntity, createEpistemic } from '../server/library/narrative-graph-store.js';
import type { Store } from '../server/store.js';
import { readReaderPage } from '../web/features/reader/reader-blocks.js';
import { completedSource, createTestStore } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

function workInput(store: Store) {
  const bytes = Buffer.from('reader-image');
  const blobHash = sha256Hex(bytes);
  storeImage(store.db, { hash: blobHash, mime: 'image/png', bytes });
  const work = createEmptyNativeWork('novel');
  work.images = [
    {
      id: 'map',
      title: '지도',
      description: '',
      blobHash,
      mime: 'image/png',
      allowedUse: 'inline',
    },
  ];
  work.scripts = {
    entry: 'main.js',
    modules: [{ id: 'main.js', language: 'js', source: 'export function onAction() {}' }],
  };
  return { format: NATIVE_WORK_FORMAT, kind: 'bot', title: '항구', description: '', work };
}

test('an incremental reader reuses only matching presentation data and clears removed scripts', async () => {
  const temp = createTestDirectory('uimori-reader-presentation-');
  const app = await createApp({
    dbPath: join(temp.directory, 'db.sqlite'),
    buildId: 'reader-test',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(async () => {
    await app.close();
    temp.remove();
  });
  const { store } = app;
  const input = workInput(store);
  const bot = store.product.content(input);
  const { id: chatId } = store.createChat('지도', { botId: bot.id });
  const wire: unknown[] = [];
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const response = await app.inject({ method: 'GET', url: String(url) });
    expect(response.statusCode, response.body).toBe(200);
    wire.push(readerOperations.readReader.output.parse(response.json()).reader);
    return new Response(response.body);
  });
  onTestFinished(() => network.mockRestore());

  const first = await readReaderPage({ chatId });
  const since = first.reader.cursor;
  expect(first.reader.workPresentation?.scriptImages?.[0]?.id).toBe('map');
  expect(first.reader.workPresentationHash).toHaveLength(64);
  store.event(chatId, 'context.updated', chatId);
  const same = await readReaderPage({ chatId, since }, first);
  expect(wire.at(-1)).not.toHaveProperty('workPresentation');
  expect(wire.at(-1)).not.toHaveProperty('imageAliases');
  expect(same.reader.workPresentation).toBe(first.reader.workPresentation);
  expect(same.reader.imageAliases).toBe(first.reader.imageAliases);
  expect(same.reader.cursor).toBeGreaterThan(since);

  // Clients that send no hash and full reads still get self-contained presentation data.
  await readReaderPage({ chatId, since });
  expect(wire.at(-1)).toHaveProperty('workPresentation');
  await readReaderPage({ chatId }, first);
  expect(wire.at(-1)).toHaveProperty('workPresentation');
  store.settings(chatId, first.chat.settingsRevision, { ...first.chat.settings, botAssets: false });
  const disabled = await readReaderPage({ chatId, since: same.reader.cursor }, same);
  expect(disabled.reader.workPresentationHash).not.toBe(first.reader.workPresentationHash);
  expect(disabled.reader.workPresentation?.scriptImages).toBeUndefined();
  expect(disabled.reader.imageAliases).toEqual({});
  createEntity(store, bot.id, { kind: 'character', name: '선장', slug: 'captain' });
  const changed = await readReaderPage({ chatId, since: disabled.reader.cursor }, disabled);
  expect(changed.reader.workPresentation?.scriptEntities?.[0]?.name).toBe('선장');
  store.product.content(
    {
      ...input,
      expectedRevision: store.product.stored('content', bot.id).revision,
      work: createEmptyNativeWork('novel'),
    },
    bot.id
  );
  const cleared = await readReaderPage({ chatId, since: changed.reader.cursor }, changed);
  expect(cleared.reader.workPresentation).toBeUndefined();
  expect(cleared.reader.imageAliases).toEqual({});
});

test('rewinding past a reveal replaces cached aliases and script images together', () => {
  const store = createTestStore();
  const input = workInput(store);
  const bot = store.product.content(input);
  const { entity } = createEntity(store, bot.id, {
    kind: 'character',
    name: '선장',
    slug: 'captain',
  });
  const { epistemic } = createEpistemic(store, bot.id, {
    slug: 'lost-map',
    title: '지도',
    truthMd: '항구의 낡은 지도',
  });
  const work = input.work;
  work.defaultPolicy.perspective.focalEntityId = entity.id;
  work.defaultCastIds = [entity.id];
  work.protagonistIds = [entity.id];
  work.visuals = {
    assets: {
      map: { role: 'cg', visibility: { kind: 'requires-secret', secretId: epistemic.id } },
    },
  };
  store.product.content(
    { ...input, expectedRevision: store.product.stored('content', bot.id).revision },
    bot.id
  );
  const chat = store.createChat('항구', { botId: bot.id });
  const first = completedSource(store, chat.id);
  const second = completedSource(store, chat.id);
  store.narrativeLedger.appendEvent(chat.id, {
    sourceId: second.id,
    kind: 'epistemic',
    op: 'assert',
    payload: {
      kind: 'epistemic',
      epistemicId: epistemic.id,
      holderEntityId: entity.id,
      state: 'knows',
    },
  });
  const revealed = readerDetail(store, chat.id, {}).reader;
  expect(revealed.imageAliases?.map).toBeTruthy();
  expect(revealed.workPresentation?.scriptImages?.[0]?.id).toBe('map');
  rewindChatBranch(store, chat.id, { toSourceId: first.id });
  const hidden = readerDetail(store, chat.id, {
    since: String(revealed.cursor),
    workPresentationHash: revealed.workPresentationHash,
  }).reader;
  expect(hidden.workPresentationHash).not.toBe(revealed.workPresentationHash);
  expect(hidden.imageAliases).toEqual({});
  expect(hidden.workPresentation?.scripts).toBeDefined();
  expect(hidden.workPresentation?.scriptImages).toBeUndefined();
});
