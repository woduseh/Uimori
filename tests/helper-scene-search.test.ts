import { expect, test } from 'vitest';
import { updateSceneContext } from '../server/chat/scene-context.js';
import { invokeHelperSceneSearch } from '../server/helper/helper-scene-tools.js';
import { record } from '../server/request-validation.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';

test('literal scene search counts overlapping hits across pages and preserves Unicode context', async () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, 'Literal search');
  const source = completedSource(store, chat.id, '😀aaa😀');
  const first = record(
    await invokeHelperSceneSearch(store, chat.id, {
      target: 'original',
      sourceId: source.id,
      patterns: ['aa', '😀'],
      context: 1,
      limit: 1,
    })
  );
  expect(first).toMatchObject({
    counts: [
      { pattern: 'aa', count: 2 },
      { pattern: '😀', count: 2 },
    ],
    matches: [{ start: 2, end: 4, before: '😀', after: 'a' }],
    totalMatches: 4,
  });
  expect(first).not.toHaveProperty('regex');
  const { action, chatId, ...next } = first.nextSearch.arguments;
  expect(first.nextSearch.arguments).toMatchObject(first.editTarget);
  expect(action).toBe('search');
  await expect(invokeHelperSceneSearch(store, chatId, next)).resolves.toMatchObject({
    matches: [{ start: 3, end: 5, before: 'a', after: '😀' }],
  });
});

test.each([false, true])(
  'chat search pages carry translation provenance and detect changes (regex=%s)',
  async (regex) => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'Translations');
    const a = completedSource(store, chat.id);
    const b = completedSource(store, chat.id);
    completedSource(store, chat.id, 'missing translation');
    const disabled = completedSource(store, chat.id);
    updateSceneContext(store, disabled.id, { expectedRevision: 0, sceneEnabled: false });
    for (const source of [a, b])
      store.editTranslation(source.id, {
        text: '달빛',
        expectedRevision: 0,
        expectedSourceHash: source.hash,
      });
    const args = { target: 'translation', patterns: [regex ? '달.' : '달빛'], regex, limit: 1 };
    const first = record(await invokeHelperSceneSearch(store, chat.id, args));
    expect(first).toMatchObject({
      scannedScenes: 2,
      excludedScenes: 1,
      unmatchedTranslations: 1,
      matchedScenes: 2,
      matches: [{ editTarget: { sourceId: a.id, target: 'translation', expectedRevision: 1 } }],
    });
    const { action, chatId, ...next } = first.nextSearch.arguments;
    expect(action).toBe('search');
    await expect(invokeHelperSceneSearch(store, chatId, next)).resolves.toMatchObject({
      matches: [{ editTarget: { sourceId: b.id }, match: '달빛' }],
      nextSearch: null,
    });
    await expect(
      invokeHelperSceneSearch(store, chatId, { ...args, offset: 1 })
    ).rejects.toMatchObject({ code: 'SCENE_SEARCH_GUARDS_REQUIRED' });
    store.editTranslation(a.id, { text: '별빛', expectedRevision: 1, expectedSourceHash: a.hash });
    await expect(invokeHelperSceneSearch(store, chatId, next)).rejects.toMatchObject({
      statusCode: 409,
    });
  }
);
