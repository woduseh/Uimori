import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test, expect } from 'vitest';
import { REQUEST_TEXT_MAX_CHARS } from '#contracts';
import { readerOperations } from '#contracts/operations';
import { createApp } from '../server/app.js';
import { readSceneContext, updateSceneContext } from '../server/chat/scene-context.js';
import { updateHelperSceneContext } from '../server/helper/helper-chat-state-tools.js';
import { restoreReaderBlockText } from '../web/features/reader/reader-blocks.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

async function scene() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-reader-context-'));
  const app = await createApp({
    dbPath: join(directory, 'reader.sqlite'),
    buildId: 'reader-context',
    testMode: true,
  });
  onTestFinished(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { store } = app;
  const chat = createFixtureChat(store, '문맥');
  const source = completedSource(store, chat.id);
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/api/sources/${source.id}/scene-context`, payload });
  const read = async (since?: number) => {
    const url = `/api/chats/${chat.id}/reader`;
    const response = await app.inject({
      method: 'GET',
      url:
        since === undefined
          ? url
          : `${url}?since=${since}&known=${source.id}&navigationCursor=${since}`,
    });
    expect(response.statusCode).toBe(200);
    return readerOperations.readReader.output.parse(response.json());
  };
  return { store, source, patch, read, chat };
}

test('reader returns the same scene controls on full and incremental reads and omits untouched sources', async () => {
  const { patch, read, source } = await scene();
  const before = await read();
  expect(before.sources[0]).toMatchObject({
    id: source.id,
    sceneContext: { revision: 0, sceneEnabled: true, requestEnabled: true, requestText: null },
  });
  const changed = await patch({
    expectedRevision: 0,
    requestText: '수정한 요청',
    sceneEnabled: false,
  });
  expect(changed.statusCode).toBe(200);
  const after = await read(before.reader.cursor);
  expect(after.sources).toEqual((await read()).sources);
  expect(after.sources[0].blocks?.[0]).not.toHaveProperty('text');
  expect(restoreReaderBlockText(after).sources[0].blocks).toEqual(source.blocks);
  expect(after.sources[0]).toMatchObject({ id: source.id, sceneContext: changed.json() });
  expect(after.reader).toMatchObject({
    navigationUnchanged: false,
    navigation: [{ label: '수정한 요청' }],
  });
  const repeat = await patch({ expectedRevision: 1, sceneEnabled: false });
  expect(repeat.json()).toEqual(changed.json());
  expect(await read(after.reader.cursor)).toMatchObject({
    sources: [],
    reader: { cursor: after.reader.cursor, navigationUnchanged: true },
  });
  const invalid = { ...after, sources: [{ ...after.sources[0], sceneContext: undefined }] };
  expect(readerOperations.readReader.output.safeParse(invalid).success).toBe(false);
});

test('the scene patch accepts a full length Korean request within the declared character budget', async () => {
  const { patch, source, store } = await scene();
  const requestText = '가'.repeat(REQUEST_TEXT_MAX_CHARS);
  const accepted = await patch({ expectedRevision: 0, requestText });
  expect(accepted.statusCode).toBe(200);
  expect(readSceneContext(store.db, source.id).requestText === requestText).toBe(true);
  expect((await patch({ expectedRevision: 1, requestText: requestText + '가' })).statusCode).toBe(
    400
  );
  expect(readSceneContext(store.db, source.id).revision).toBe(1);
});

test('helper, HTTP and direct changes share the revision and reject invalid or stale writes', async () => {
  const { patch, source, chat, store } = await scene();
  const sourceId = source.id;
  const helper = (change: Record<string, unknown>) =>
    updateHelperSceneContext(store, chat.id, { sourceId, ...change });
  expect(helper({ expectedRevision: 0, requestEnabled: false })).toMatchObject({
    changed: true,
    contextRevision: 1,
  });
  expect(helper({ expectedRevision: 1, requestEnabled: false })).toMatchObject({
    changed: false,
    contextRevision: 1,
  });
  expect((await patch({ expectedRevision: 0, sceneEnabled: false })).statusCode).toBe(409);
  expect((await patch({ expectedRevision: 1, requestText: '수정' })).statusCode).toBe(200);
  expect(() => helper({ expectedRevision: 1, requestText: null })).toThrow('REVISION_CONFLICT');
  for (const change of [{}, { sceneEnabled: 1 }, { requestText: 0 }, { unknown: true }]) {
    const body = { expectedRevision: 2, ...change };
    const invalid = await patch(body);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(() => helper(body)).toThrow();
    expect(() => updateSceneContext(store, sourceId, body)).toThrow();
  }
  const tooHigh = await patch({ expectedRevision: 1_000_000_001, requestText: null });
  expect(tooHigh.statusCode).toBe(400);
  expect(tooHigh.json()).toMatchObject({
    error: expect.stringContaining('scene context revision'),
  });
  expect((await patch({ expectedRevision: 1_000_000_000, requestText: null })).statusCode).toBe(
    409
  );
  expect(readSceneContext(store.db, sourceId)).toEqual({
    revision: 2,
    requestEnabled: false,
    requestText: '수정',
    sceneEnabled: true,
  });
  expect(helper({ expectedRevision: 2, requestText: null })).toMatchObject({
    contextRevision: 3,
    requestEdited: false,
  });
});
