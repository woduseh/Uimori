import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createEmptyNativeWork } from '../core/native-work.js';
import { expect, test } from 'vitest';
import {
  readSceneCheckpoint,
  rewindChatBranch,
  selectChatBranch,
} from '../server/chat/scene-tree.js';
import { databaseBackupStream } from '../server/db/database-backup.js';
import { Store } from '../server/store.js';
import { freezeLoreContext, loreDependencies } from '../server/story/lore-context.js';
import { matchesRetainedHistory, readLoreRetention } from '../server/story/lore-retention-state.js';
import { completedSource, createTestStore } from './fixtures/story.js';

function startStory(store: Store) {
  const work = createEmptyNativeWork();
  work.premiseMd = '항구에서 시작하는 이야기';
  const bot = store.product.content({
    kind: 'bot',
    format: 'native-work-v1',
    title: '등대',
    description: '',
    work,
  });
  const chat = store.createChat('바닷가', { botId: bot.id });
  return { chat, source: completedSource(store, chat.id) };
}

function nextSnapshot(store: Store, chatId: string) {
  const chat = store.chat(chatId);
  const profile = store.profiles.snapshot(chatId);
  return {
    chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: chat.settings,
    request: '다음 장면',
    history: store.history(chat.headRevision),
    resources: store.profiles.resources(chatId, profile),
    profile,
  };
}

test('both checkpoint formats require the exact ordered history, including scenes with identical text', () => {
  const store = createTestStore();
  const { chat } = startStory(store);
  completedSource(store, chat.id, '같은 내용');
  completedSource(store, chat.id, '같은 내용');
  const head = completedSource(store, chat.id);
  const stored = readLoreRetention(store, chat.id, head.id)!;
  const expected = loreDependencies(nextSnapshot(store, chat.id)).slice(0, -1);
  const { dependencyDigest, ...rest } = stored.context;
  expect(dependencyDigest).toMatch(/^[0-9a-f]{64}$/u);
  expect(rest).not.toHaveProperty('dependencies');
  const legacy = { ...rest, dependencies: expected };
  for (const context of [stored.context, legacy]) {
    expect(matchesRetainedHistory(context, expected)).toBe(true);
    expect(matchesRetainedHistory(context, [expected[0]!, expected[2]!, expected[1]!])).toBe(false);
    expect(matchesRetainedHistory(context, expected.slice(1))).toBe(false);
    expect(matchesRetainedHistory(context, expected.concat(expected[0]!))).toBe(false);
    expect(
      matchesRetainedHistory(context, [
        { ...expected[0]!, sourceHash: 'changed' },
        ...expected.slice(1),
      ])
    ).toBe(false);
  }
  // A restored older workspace keeps the array until the next successful turn.
  store.db
    .prepare('UPDATE chat_lore_state SET body=? WHERE chat_id=?')
    .run(JSON.stringify({ ...stored, context: legacy }), chat.id);
  expect(
    freezeLoreContext(store, nextSnapshot(store, chat.id)).loreContext!.stats.reasons
  ).not.toContain('source-or-canon-changed');
  store.editSource(expected[1]!.sourceRevision, { expectedRevision: 0, text: '원고가 바뀜' });
  expect(
    freezeLoreContext(store, nextSnapshot(store, chat.id)).loreContext!.stats.reasons
  ).toContain('source-or-canon-changed');
});

test('checkpoint history stays bounded and survives branch changes and a standalone DB backup', async () => {
  const store = createTestStore();
  const { chat, source: first } = startStory(store);
  const second = completedSource(store, chat.id, '갈림길');
  let head = second;
  for (let i = 0; i < 20; i++) head = completedSource(store, chat.id, '들판 ' + i);
  const body = (id: string) => readSceneCheckpoint(store, chat.id, id)!.loreState!.body;
  expect(body(head.id)).not.toContain(first.id);
  expect(Math.abs(body(head.id).length - body(second.id).length)).toBeLessThan(64);
  rewindChatBranch(store, chat.id, { toSourceId: second.id, expectedHeadRevision: head.id });
  const alternate = completedSource(store, chat.id, '바다');
  const stream = await databaseBackupStream(store);
  const bytes: Buffer[] = [];
  for await (const chunk of stream) bytes.push(Buffer.from(chunk));
  const copyPath = join(dirname(store.path), 'lore-backup.sqlite');
  writeFileSync(copyPath, Buffer.concat(bytes));
  const restored = new Store(copyPath);
  try {
    selectChatBranch(restored, chat.id, {
      targetHeadRevision: head.id,
      expectedHeadRevision: alternate.id,
    });
    const next = nextSnapshot(restored, chat.id);
    const live = freezeLoreContext(restored, next).loreContext!;
    expect(live.stats.reasons).not.toContain('source-or-canon-changed');
    expect(live.dependencies).toEqual(loreDependencies(next));
    expect(live.dependencies).toHaveLength(22);
    restored.editSource(first.id, { expectedRevision: 0, text: '편집된 첫 장면' });
    expect(
      freezeLoreContext(restored, nextSnapshot(restored, chat.id)).loreContext!.stats.reasons
    ).toContain('source-or-canon-changed');
  } finally {
    restored.close();
  }
});
