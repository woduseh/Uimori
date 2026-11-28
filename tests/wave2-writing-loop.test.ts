import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { matchingOriginalExcerpt, replaceAllOccurrences } from '../core/bulk-replace.js';
import type { Content } from '../core/product.js';
import { applyChatBulkReplace, previewChatBulkReplace } from '../server/chat/bulk-replace.js';
import { captureChatCopy, restoreChatCopy } from '../server/chat/chat-copy.js';
import { forkChat } from '../server/chat/chat-fork.js';
import { applyEpisodeHandover } from '../server/chat/episode-handover.js';
import { sceneMemo, setSceneMemo } from '../server/chat/scene-memos.js';
import { editTranslation } from '../server/chat/source-editing.js';
import { sanitizeGeneratedGuide } from '../server/execution/translation-guide-generator.js';
import { helperChatOrientation } from '../server/helper/helper-orientation.js';
import { helperWritingSnapshot } from '../server/helper/helper-runtime.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave2-'));
  dirs.push(dir);
  return new Store(join(dir, 'app.sqlite'));
}

test('scene memos persist, survive chat backup copy/restore, and appear in Helper Round-0 orientation', () => {
  const store = createStore();
  try {
    const chat = createFixtureChat(store, 'Memo Story');
    const source = completedSource(store, chat.id, 'Rain fell over the lantern pier.');
    setSceneMemo(store, source.id, { memo: '복선: 붉은 우산의 주인은 7년 전 인물' });
    expect(sceneMemo(store, source.id)).toBe('복선: 붉은 우산의 주인은 7년 전 인물');

    const snapshot = helperWritingSnapshot(store, chat.id);
    const orientation = helperChatOrientation(store, chat.id, snapshot);
    expect(orientation.sceneMemos).toEqual([
      {
        sourceId: source.id,
        sceneIndex: 1,
        memo: '복선: 붉은 우산의 주인은 7년 전 인물',
      },
    ]);

    const copy = captureChatCopy(store, chat.id);
    expect(copy.state.sceneMemos).toEqual([
      { atIndex: 0, memo: '복선: 붉은 우산의 주인은 7년 전 인물' },
    ]);
    const restored = restoreChatCopy(store, copy, 'memo-restore-key', 'Restored Memo Story');
    const restoredHistory = store.history(restored.headRevision);
    expect(sceneMemo(store, restoredHistory[0].revision)).toBe(
      '복선: 붉은 우산의 주인은 7년 전 인물'
    );
  } finally {
    store.close();
  }
});

test('forkChat persists forkedFromChatId and forkedFromSourceId', () => {
  const store = createStore();
  try {
    const parent = createFixtureChat(store, 'Main Route');
    const source = completedSource(store, parent.id, 'A crossroads appeared.');
    const forked = forkChat(store, parent.id, {
      fromRevision: source.id,
      title: 'Fluff Route',
      idempotencyKey: 'fork-key-1',
    });
    expect(forked.forkedFromChatId).toBe(parent.id);
    expect(forked.forkedFromSourceId).toBe(source.id);
  } finally {
    store.close();
  }
});

test('bulk replace previews and atomically applies translation replacements with CAS conflict check', () => {
  const store = createStore();
  try {
    const chat = createFixtureChat(store, 'Translation Fix');
    const s1 = completedSource(store, chat.id, 'Jaeyeon smiled quietly.');
    const s2 = completedSource(store, chat.id, 'Jaeyeon opened the letter.');
    editTranslation(store, s1.id, {
      text: '재영이 조용히 미소 지었다. 재영은 창밖을 보았다.',
      expectedRevision: 0,
      expectedSourceHash: s1.hash,
    });
    editTranslation(store, s2.id, {
      text: '재영은 편지를 열었다.',
      expectedRevision: 0,
      expectedSourceHash: s2.hash,
    });

    const preview = previewChatBulkReplace(store, chat.id, {
      find: '재영',
      replace: '재연',
      kind: 'translation',
      caseSensitive: true,
    });
    expect(preview.totalMatches).toBe(3);
    expect(preview.items).toHaveLength(2);

    const applied = applyChatBulkReplace(store, chat.id, {
      find: '재영',
      replace: '재연',
      kind: 'translation',
      caseSensitive: true,
      targets: preview.items.map((item) => ({
        sourceId: item.sourceId,
        kind: item.kind,
        expectedRevision: item.expectedRevision,
        expectedSourceHash: item.expectedSourceHash,
        expectedTextHash: item.expectedTextHash,
      })),
    });
    expect(applied.updatedCount).toBe(2);
    expect(applied.totalReplacements).toBe(3);

    // Re-applying with stale expectedRevision must reject with 409 conflict
    expect(() =>
      applyChatBulkReplace(store, chat.id, {
        find: '재영',
        replace: '재연',
        kind: 'translation',
        caseSensitive: true,
        targets: [
          {
            sourceId: preview.items[0].sourceId,
            kind: 'translation',
            expectedRevision: preview.items[0].expectedRevision,
            expectedSourceHash: preview.items[0].expectedSourceHash,
            expectedTextHash: preview.items[0].expectedTextHash,
          },
        ],
      })
    ).toThrow(/REVISION_CONFLICT/);
  } finally {
    store.close();
  }
});

test('matchingOriginalExcerpt aligns translated paragraph selection to source paragraph', () => {
  const original =
    'First English paragraph.\n\nSecond English paragraph with lantern.\n\nThird English paragraph.';
  const translated = '첫 번째 한국어 문단.\n\n등불이 빛나는 두 번째 문단.\n\n세 번째 한국어 문단.';
  const idx = translated.indexOf('등불이');
  expect(matchingOriginalExcerpt(translated, idx, idx + 3, original)).toBe(
    'Second English paragraph with lantern.'
  );
  expect(replaceAllOccurrences('Mira and MIRA', 'mira', '미라', false)).toEqual({
    text: '미라 and 미라',
    count: 2,
  });
});

test('sanitizeGeneratedGuide parses fenced JSON and deduplicates terms', () => {
  const raw = [
    '```json',
    JSON.stringify({
      instructions: '미라는 반말, 로언에게는 존댓말을 써요.',
      terms: [
        { source: 'Mira', target: '미라', note: '인물 이름' },
        { source: 'mira', target: '미라' },
        { source: '', target: '무시됨' },
      ],
    }),
    '```',
  ].join('\n');
  const guide = sanitizeGeneratedGuide(raw);
  expect(guide.instructions).toContain('미라는 반말');
  expect(guide.terms).toEqual([{ source: 'Mira', target: '미라', note: '인물 이름' }]);
});

test('applyEpisodeHandover supports merge-bot and spinoff-bot while keeping original chat untouched', () => {
  const store = createStore();
  try {
    const chat = createFixtureChat(store, 'Project Vela Ep1');
    completedSource(store, chat.id, 'They promised to meet again seven years later.');
    const originalBot = store.product.available<Content>('content', chat.botId);

    const spinoff = applyEpisodeHandover(store, chat.id, {
      mode: 'spinoff-bot',
      expectedBotRevision: originalBot.revision,
      spinoffTitle: 'Project Vela — 7 Years Later',
      chatTitle: '7년 뒤의 재회',
      firstMessage: 'Seven years had passed since that rainy night.',
      loreEntries: [
        {
          name: 'Summary of Events',
          keys: ['promise'],
          content: 'They made a vow at the pier seven years ago.',
          constant: true,
        },
      ],
    });
    expect(spinoff.mode).toBe('spinoff-bot');
    expect(spinoff.botId).not.toBe(originalBot.id);
    expect(spinoff.chat.botId).toBe(spinoff.botId);
    expect(store.product.available<Content>('content', originalBot.id).revision).toBe(
      originalBot.revision
    );
    const spinoffBot = store.product.available<Content>('content', spinoff.botId);
    expect(spinoffBot.package.nativeRisu.card.first_mes).toBe(
      'Seven years had passed since that rainy night.'
    );
    const spinoffEntries = (
      spinoffBot.package.nativeRisu.card.character_book as { entries: { name: string }[] }
    ).entries;
    expect(spinoffEntries.some((e) => e.name === 'Summary of Events')).toBe(true);

    const merged = applyEpisodeHandover(store, chat.id, {
      mode: 'merge-bot',
      expectedBotRevision: originalBot.revision,
      chatTitle: 'Project Vela Ep2',
      loreEntries: [
        {
          name: 'Pier Promise',
          keys: ['pier'],
          content: 'Vela kept the lantern key.',
          constant: false,
        },
      ],
    });
    expect(merged.mode).toBe('merge-bot');
    expect(merged.botId).toBe(originalBot.id);
    expect(merged.botRevision).toBe(originalBot.revision + 1);
    expect(merged.chat.id).not.toBe(chat.id);
    expect(store.history(store.chat(chat.id).headRevision)).toHaveLength(1);
  } finally {
    store.close();
  }
});
