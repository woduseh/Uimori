import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createApp } from '../server/app.js';
import { exportChatBackupArchive, importPreparedChatBackup } from '../server/chat/chat-backup.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import {
  readSceneCheckpoint,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import { createEntity, readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import {
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import { uploadDirectory } from '../server/library/uploads.js';
import type { Store } from '../server/store.js';
import {
  applyChatWorkStateAction,
  executeChatWorkScriptAction,
  readChatWorkState,
} from '../server/story/work-state-action-routes.js';
import { applyWriterWritebackInTransaction } from '../server/story/writer-writeback.js';
import * as runtime from '../server/work-scripts/work-script-runtime.js';
import { runPostCommitWorkScript } from '../server/work-scripts/work-script-turn-runner.js';
import { completedSource, createTestStore } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';

async function fixture(store: Store) {
  const work = createEmptyNativeWork('roleplay');
  work.openings = [{ id: 'dock', title: '부두', textMd: '배가 들어온다.' }];
  work.controls = [
    { id: 'sail', label: '출항', type: 'boolean', intent: '출항한다.', default: false },
  ];
  work.scripts = {
    entry: 'main.js',
    modules: [
      {
        id: 'main.js',
        language: 'js',
        source: `
          export function onTurnCommitted(ctx) {
            ctx.incState('day', 1);
            ctx.setState('weather', ctx.turn.text);
            if (ctx.turn.text.includes('비')) ctx.setControl('sail', true);
            ctx.setState('keyAtStart', ctx.state.key || '없음');
          }
          export function onAction(ctx) {
            if (ctx.action.name === 'count') ctx.incState('coins', 1);
            else ctx.setState(ctx.action.name, true);
          }`,
      },
    ],
  };
  const bot = store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: '항구',
    description: '',
    work,
  });
  const { entity } = createEntity(store, bot.id, {
    kind: 'character',
    name: '선장',
    slug: 'captain',
  });
  const { chat } = await createChatAsync(store, {
    title: '항해',
    botId: bot.id,
    nativeStart: {
      packageRevision: store.product.stored('content', bot.id).revision,
      startId: 'dock',
      idempotencyKey: randomUUID(),
    },
  });
  const scene = completedSource(store, chat.id, '비');
  store.transaction(() =>
    applyWriterWritebackInTransaction(
      store,
      chat.id,
      scene.id,
      {
        sceneState: {
          workState: { key: '열쇠' },
          outfits: [{ entity: 'captain', outfit: 'coat' }],
        },
      },
      { parentRevision: scene.parentRevision }
    )
  );
  const result = await runPostCommitWorkScript(store, {
    chatId: chat.id,
    sourceId: scene.id,
    trigger: 'commit',
    writebackApplied: true,
  });
  expect(result).toEqual({ ran: true, changed: true });
  expect(readChatWorkState(store, chat.id).workState).toMatchObject({
    day: 1,
    weather: '비',
    key: '열쇠',
    outfits: { [entity.id]: 'coat' },
  });
  return { chat, scene, entity };
}
async function edit(store: Store, chatId: string, text: string) {
  const sourceId = store.chat(chatId).headRevision!;
  store.editSource(sourceId, { text });
  const result = await runPostCommitWorkScript(store, { chatId, sourceId, trigger: 'edit' });
  expect(result.error).toBeUndefined();
  return readChatWorkState(store, chatId);
}

test('rewind, return, copy and repeated edits retain writer changes and later choices while replaying only hook effects', async () => {
  const store = createTestStore();
  const { chat, scene } = await fixture(store);
  await executeChatWorkScriptAction(store, { chatId: chat.id, action: 'gem' });
  rewindChatBranch(store, chat.id, { toSourceId: chat.headRevision });
  selectChatBranch(store, chat.id, { targetHeadRevision: scene.id });
  expect(readSceneCheckpoint(store, chat.id, scene.id)?.scriptReceipt?.baseWorkState?.key).toBe(
    '열쇠'
  );
  const copy = restoreChatCopy(store, captureChatCopy(store, chat.id), randomUUID());
  for (const id of [chat.id, copy.id]) {
    const current = await edit(store, id, '갬');
    expect(current.workState).toMatchObject({
      day: 1,
      weather: '갬',
      gem: true,
      key: '열쇠',
      keyAtStart: '열쇠',
    });
    expect(current.workControls).toMatchObject({ sail: false });
    const rain = await edit(store, id, '다시 비');
    expect(rain.workState).toMatchObject({ day: 1, weather: '다시 비', gem: true, key: '열쇠' });
    expect(rain.workControls).toMatchObject({ sail: true });
  }
});

test('manual overrides of a hook field survive later edits', async () => {
  const store = createTestStore();
  const { chat } = await fixture(store);
  applyChatWorkStateAction(store, {
    chatId: chat.id,
    operations: [
      { type: 'setState', key: 'weather', value: '눈' },
      { type: 'setControl', fieldId: 'sail', value: false },
    ],
  });
  for (const text of ['소나기', '장맛비']) {
    const next = await edit(store, chat.id, text);
    expect(next.workState.weather).toBe('눈');
    expect(next.workControls?.sail).toBe(false);
  }
});

test('an ancestor edit follows the active path and respects choices in copies', async () => {
  const store = createTestStore();
  const { chat, scene } = await fixture(store);
  const middle = completedSource(store, chat.id, '부두로 간다.');
  const other = completedSource(store, chat.id, '돌아간다.');
  rewindChatBranch(store, chat.id, { toSourceId: middle.id });
  completedSource(store, chat.id, '닻을 올린다.');
  for (const value of [false, true]) {
    applyChatWorkStateAction(store, {
      chatId: chat.id,
      operations: [{ type: 'setControl', fieldId: 'sail', value }],
    });
  }
  const copy = restoreChatCopy(store, captureChatCopy(store, chat.id), randomUUID());
  const copyScene = store.history(copy.headRevision).find((h) => h.text === scene.text)!;
  for (const [chatId, sourceId] of [
    [chat.id, scene.id],
    [copy.id, copyScene.revision],
  ] as const) {
    store.editSource(sourceId, { text: '흐림' });
    const result = await runPostCommitWorkScript(store, { chatId, sourceId, trigger: 'edit' });
    expect(result.changed).toBe(true);
    expect(readChatWorkState(store, chatId)).toMatchObject({
      workState: { weather: '흐림' },
      workControls: { sail: true },
    });
  }
  expect(readChatWorkState(store, chat.id, middle.id).workControls?.sail).toBe(false);
  expect(readChatWorkState(store, chat.id, other.id)).toMatchObject({
    workState: { weather: '비' },
    workControls: { sail: true },
  });
});

test('archive replay in a fresh workspace remaps outfits and keeps post-turn actions', async () => {
  const store = createTestStore();
  const { chat, entity } = await fixture(store);
  await executeChatWorkScriptAction(store, { chatId: chat.id, action: 'gem' });
  const archive: Buffer[] = [];
  for await (const chunk of exportChatBackupArchive(store, chat.id))
    archive.push(Buffer.from(chunk));
  const other = createTestStore();
  const dir = uploadDirectory(other.path),
    key = randomBytes(16).toString('hex');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, key + '.bin'), Buffer.concat(archive));
  const prep = await prepareNativeArchive(other, key, 'chat');
  const file = readPreparedArchive(other, prep.preparedId, prep.digest, 'chat');
  const restored = importPreparedChatBackup(other, file, randomUUID()).chat;
  const newId = readNarrativeGraph(other.db, restored.botId).entities[0]!.id;
  expect(newId).not.toBe(entity.id);
  const next = await edit(other, restored.id, '맑음');
  expect(next.workState).toEqual({
    day: 1,
    weather: '맑음',
    gem: true,
    key: '열쇠',
    keyAtStart: '열쇠',
    outfits: { [newId]: 'coat' },
  });
  expect(readChatWorkState(store, chat.id).workState.weather).toBe('비');
});

test('old copies keep unknown changes and malformed replay payloads roll back the whole copy', async () => {
  const store = createTestStore();
  const { chat } = await fixture(store);
  const copy = captureChatCopy(store, chat.id);
  const last = copy.state.messages!.at(-1)!;
  delete last.scriptReplay;
  const restored = restoreChatCopy(store, copy, randomUUID());
  expect((await edit(store, restored.id, '개임')).workState).toMatchObject({ day: 1, key: '열쇠' });
  last.scriptReplay = { baseWorkState: { bad: { constructor: 'no' } } };
  expect(() => restoreChatCopy(store, copy, randomUUID())).toThrow(/CHAT_BACKUP_INVALID/);
  expect(store.chats()).toHaveLength(2);
});

test('concurrent actions merge independent fields and reject same-field stale increments', async () => {
  const store = createTestStore();
  const { chat } = await fixture(store);
  const act = (action: string) => executeChatWorkScriptAction(store, { chatId: chat.id, action });
  await Promise.all([act('gem'), act('ruby')]);
  expect(readChatWorkState(store, chat.id).workState).toMatchObject({ gem: true, ruby: true });
  const attempts = await Promise.allSettled([act('count'), act('count')]);
  expect(attempts.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { code: 'REVISION_CONFLICT' } },
  ]);
  expect(readChatWorkState(store, chat.id).workState.coins).toBe(1);
});

test('unchanged source saves validate revisions but never reenter a potentially paid hook', async () => {
  const temp = createTestDirectory('uimori-replay-');
  const app = await createApp({
    dbPath: join(temp.directory, 'db.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  onTestFinished(async () => {
    await app.close();
    temp.remove();
  });
  const { chat, scene } = await fixture(app.store);
  await executeChatWorkScriptAction(app.store, { chatId: chat.id, action: 'gem' });
  const hook = vi.spyOn(runtime, 'runWorkScriptTurnCommittedHook');
  onTestFinished(() => hook.mockRestore());
  const put = (text: string, expectedRevision: number) =>
    app.inject({
      method: 'PUT',
      url: '/api/sources/' + scene.id + '/text',
      payload: { text, expectedRevision },
    });
  expect((await put(scene.text, 0)).statusCode).toBe(200);
  expect((await put(scene.text, 0)).statusCode).toBe(200);
  expect((await put(scene.text, 1)).statusCode).toBe(409);
  expect(hook).not.toHaveBeenCalled();
  expect((await put('개임', 0)).statusCode).toBe(200);
  expect(hook).toHaveBeenCalledTimes(1);
  expect(readChatWorkState(app.store, chat.id).workState).toMatchObject({
    gem: true,
    weather: '개임',
    day: 1,
  });
});
