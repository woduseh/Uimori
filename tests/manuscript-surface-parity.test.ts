import { expect, test } from 'vitest';
import { forkChat } from '../server/chat/chat-fork.js';
import { exportChatTranscript, importChatTranscript } from '../server/chat/chat-transcript.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { readerDetail } from '../server/chat/reader.js';
import { compareSceneTakes, inspectSceneBranchTree } from '../server/chat/scene-branch-ops.js';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { appendManyHelperScenes, splitHelperScene } from '../server/chat/scene-manuscript-ops.js';
import { readHelperChatIndex } from '../server/helper/helper-store-operations.js';
import { captureLogicalHistory } from '../server/library/prompt-snapshot.js';
import { createFixtureChat } from './fixtures/chat.js';
import { chatWithSource, createTestStore } from './fixtures/story.js';

test('search follows edited requests and reader numbers after splitting before an older scene', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Search');
  const { sourceIds } = appendManyHelperScenes(store, chat.id, {
    scenes: [
      { text: 'Intro', isOpening: true },
      { text: 'One', requestText: 'unrevised' },
      { text: 'Three', requestText: 'finale' },
    ],
  });
  const search = new ManuscriptSearch(store);
  const lookup = async (query: string) =>
    (
      await search.search({
        scope: 'chat',
        chatId: chat.id,
        kinds: ['request'],
        query,
      })
    ).items.map((item) => item.sceneNumber);
  try {
    await search.refreshBatch();
    expect(await lookup('unrevised')).toEqual([1]);
    splitHelperScene(store, chat.id, {
      sourceId: sourceIds[1],
      parts: [
        { text: 'One', requestText: 'corrected' },
        { text: 'Two', requestText: 'middle' },
      ],
    });
    const verify = async () => {
      expect(await lookup('unrevised')).toEqual([]);
      expect(await lookup('corrected')).toEqual([1]);
      expect(await lookup('middle')).toEqual([2]);
      expect(await lookup('finale')).toEqual([3]);
    };
    await verify();
    await search.refreshBatch();
    await verify();
    updateSceneContext(store, sourceIds[1]!, { expectedRevision: 1, requestText: null });
    expect(await lookup('unrevised')).toEqual([1]);
    expect(await lookup('corrected')).toEqual([]);
  } finally {
    await search.close();
  }
});

test('a pre-existing request edit replaces the original in an older search index', async () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const oldIndex = new ManuscriptSearch(store);
  try {
    await oldIndex.refreshBatch();
  } finally {
    await oldIndex.close();
  }
  store.db.exec("DELETE FROM app_metadata WHERE key='search-edited-requests'");
  store.db
    .prepare(
      "INSERT INTO scene_context(source_id,revision,request_text,request_enabled,scene_enabled) VALUES(?,1,'amended',1,1)"
    )
    .run(source.id);
  const search = new ManuscriptSearch(store);
  try {
    const find = async (query: string) =>
      (
        await search.search({
          scope: 'chat',
          chatId: chat.id,
          kinds: ['request'],
          query,
        })
      ).items;
    expect(await find('amended')).toHaveLength(1);
    await search.refreshBatch();
    expect(await find('amended')).toHaveLength(1);
    expect(await find('Synthetic')).toHaveLength(0);
  } finally {
    await search.close();
  }
});

test('split edits the effective request across reader, helper and history while preserving the original run', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  const original = store.run(source.runId);
  updateSceneContext(store, source.id, { expectedRevision: 0, requestText: 'prior edit' });
  const before = readerDetail(store, chat.id, {});
  const split = splitHelperScene(store, chat.id, {
    sourceId: source.id,
    parts: [
      { text: source.text, requestText: 'corrected' },
      { text: 'After', requestText: 'continue' },
    ],
  });
  expect(store.run(source.runId).request).toBe(original.request);
  const reader = readerDetail(store, chat.id, {
    since: String(before.reader.cursor),
    known: source.id,
  });
  expect(reader.sources.find((item) => item.id === source.id)?.sceneContext).toMatchObject({
    requestText: 'corrected',
    revision: 2,
  });
  expect(reader.reader.navigation.map((item) => item.label)).toEqual(['corrected', 'continue']);
  expect(inspectSceneBranchTree(store, chat.id).nodes[0]?.requestPreview).toBe('corrected');
  expect(compareSceneTakes(store, chat.id, { sourceId: source.id }).takes[0]?.requestText).toBe(
    'corrected'
  );
  expect(readHelperChatIndex(store, chat.id, { includeRequest: true }).messages[0]?.request).toBe(
    'corrected'
  );
  const messages = captureLogicalHistory(store, {
    ...original.snapshot,
    history: store.history(split.headRevision),
  });
  expect(messages.filter((item) => item.role === 'user').map((item) => item.text)).toEqual([
    'corrected',
    'continue',
  ]);
  const transcript = exportChatTranscript(store, chat.id);
  expect(transcript.entries[0]).toMatchObject({
    request: original.request,
    sceneContext: { requestText: 'corrected' },
  });
  const copy = importChatTranscript(
    store,
    { transcript, idempotencyKey: 'edited-copy' },
    'library'
  ).chat;
  expect(exportChatTranscript(store, copy.id).entries).toEqual(transcript.entries);
  updateSceneContext(store, source.id, { expectedRevision: 2, requestEnabled: false });
  expect(inspectSceneBranchTree(store, chat.id).nodes[0]).not.toHaveProperty('requestPreview');
  expect(compareSceneTakes(store, chat.id, { sourceId: source.id }).takes[0]).not.toHaveProperty(
    'requestText'
  );
  expect(
    readHelperChatIndex(store, chat.id, { includeRequest: true }).messages[0]?.request
  ).toBeNull();
});

test('split accepts explicit opening flags on standalone parts and rejects a conflicting run flag atomically', () => {
  const store = createTestStore();
  const { chat, source } = chatWithSource(store);
  expect(() =>
    splitHelperScene(store, chat.id, {
      sourceId: source.id,
      parts: [{ text: 'Changed', isOpening: true }, { text: 'After' }],
    })
  ).toThrow('Cannot change isOpening');
  expect(store.source(source.id).text).toBe(source.text);
  expect(store.chat(chat.id).headRevision).toBe(source.id);

  const standalone = createFixtureChat(store, 'Standalone');
  const { firstSourceId } = appendManyHelperScenes(store, standalone.id, {
    scenes: [{ text: 'Intro', isOpening: true }],
  });
  const split = splitHelperScene(store, standalone.id, {
    sourceId: firstSourceId,
    parts: [
      { text: 'Intro', isOpening: false, requestText: 'start here' },
      { text: 'Other intro', isOpening: true },
    ],
  });
  expect(store.source(split.lastPartSourceId).isOpening).toBe(true);
  const first = readerDetail(store, standalone.id, {}).reader.navigation[0];
  expect(first).toMatchObject({ number: 1, label: 'start here' });
  const transcript = exportChatTranscript(store, standalone.id);
  const copy = importChatTranscript(
    store,
    { transcript, idempotencyKey: 'changed-opening' },
    'library'
  ).chat;
  expect(readerDetail(store, copy.id, {}).reader.navigation[0]).toMatchObject({
    number: 1,
    label: 'start here',
  });
});

test('helper indexes match reader numbers on copies and keep enabled scene ordinals unchanged', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Original');
  const { sourceIds, lastSourceId } = appendManyHelperScenes(store, chat.id, {
    scenes: [
      { text: 'Intro', isOpening: true },
      { text: 'One', requestText: 'first' },
      { text: 'Two', requestText: 'second' },
    ],
  });
  updateSceneContext(store, sourceIds[1]!, { expectedRevision: 0, sceneEnabled: false });
  const copy = forkChat(store, chat.id, {
    fromRevision: lastSourceId,
    idempotencyKey: 'fork-opening',
  });
  const firstCopy = store.history(copy.headRevision)[0]!.revision;
  expect(store.source(firstCopy).isOpening).toBe(true);
  // Legacy forks recorded the greeting in the run only.
  store.db.prepare('UPDATE sources SET is_opening=0 WHERE id=?').run(firstCopy);
  for (const id of [chat.id, copy.id]) {
    const expected = [
      { readerNumber: 0, sceneNumber: 1, isOpening: true },
      { readerNumber: 1, sceneNumber: null, isOpening: false },
      { readerNumber: 2, sceneNumber: 2, isOpening: false },
    ];
    expect(readerDetail(store, id, {}).reader.navigation.map((scene) => scene.number)).toEqual([
      0, 1, 2,
    ]);
    expect(inspectSceneBranchTree(store, id).nodes).toMatchObject(expected);
    expect(readHelperChatIndex(store, id, {}).messages).toMatchObject(expected);
  }
  const side = appendManyHelperScenes(store, chat.id, {
    parentRevision: sourceIds[0],
    advanceHead: false,
    scenes: [{ text: 'Alternate' }],
  });
  const node = inspectSceneBranchTree(store, chat.id).nodes.find(
    (item) => item.sourceId === side.firstSourceId
  );
  expect(node).toMatchObject({ readerNumber: null, sceneNumber: null });
  expect(
    readHelperChatIndex(store, chat.id, { headRevision: side.firstSourceId, offset: 1 }).messages[0]
  ).toMatchObject({ readerNumber: 1, sceneNumber: 2 });
});
