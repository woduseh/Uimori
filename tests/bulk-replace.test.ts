import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { bulkReplaceHunks } from '../core/bulk-replace.js';
import { chatOperations } from '../packages/contracts/src/domains/chat/operations.js';
import {
  previewChatBulkReplace,
  previewChatBulkReplaceCompact,
} from '../server/chat/bulk-replace.js';
import { editTranslation } from '../server/chat/source-editing.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';

const owned: { dir: string; store: Store }[] = [];

afterEach(() => {
  for (const item of owned.splice(0)) {
    item.store.close();
    rmSync(item.dir, { recursive: true, force: true });
  }
});

function createTestStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-bulk-replace-'));
  const store = new Store(join(dir, 'uimori.sqlite'));
  owned.push({ dir, store });
  return store;
}

test('bulkReplaceHunks merges adjacent matches within context window and splits distant matches', () => {
  const gapShort = '가'.repeat(40);
  const gapLong = '나'.repeat(200);
  const source = `앞문장 민오 ${gapShort} 민오 ${gapLong} 민오 뒷문장`;

  const hunks = bulkReplaceHunks(source, '민오', '민호', true, false, 4, 60);
  expect(hunks).toHaveLength(2);

  expect(hunks[0]!.beforeOffset).toBe(0);
  expect(hunks[0]!.afterOffset).toBe(0);
  expect(hunks[0]!.segments.filter((s) => s.op === 'delete')).toHaveLength(2);
  expect(hunks[0]!.segments.filter((s) => s.op === 'insert')).toHaveLength(2);

  const thirdMatch = source.lastIndexOf('민오');
  expect(hunks[1]!.beforeOffset).toBe(thirdMatch - 60);
  expect(hunks[1]!.afterOffset).toBe(thirdMatch - 60);
  expect(hunks[1]!.segments.filter((s) => s.op === 'delete')).toEqual([
    { op: 'delete', text: '민오' },
  ]);
  expect(hunks[1]!.segments.filter((s) => s.op === 'insert')).toEqual([
    { op: 'insert', text: '민호' },
  ]);
});

test('bulkReplaceHunks tracks afterOffset accurately across length-changing replacements and caps at 4 hunks', () => {
  const spacer = 'x'.repeat(200);
  const parts = Array.from({ length: 7 }, (_, i) => `p${i} foo`);
  const source = parts.join(spacer);

  const hunks = bulkReplaceHunks(source, 'foo', 'foobarbaz', true, false, 4, 30);
  expect(hunks).toHaveLength(4);

  // Each replacement adds +6 chars (9 - 3)
  for (let i = 0; i < hunks.length; i++) {
    expect(hunks[i]!.afterOffset - hunks[i]!.beforeOffset).toBe(i * 6);
  }
});

test('bulkReplaceHunks handles empty replacement (deletion) without emitting empty insert segments', () => {
  const source = '서연은 조용히 [불필요] 문장을 [불필요] 정리했다.';
  const hunks = bulkReplaceHunks(source, '[불필요] ', '', true, false);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.segments.some((s) => s.op === 'insert')).toBe(false);
  expect(hunks[0]!.segments.filter((s) => s.op === 'delete')).toEqual([
    { op: 'delete', text: '[불필요] ' },
    { op: 'delete', text: '[불필요] ' },
  ]);
});

test('bulkReplaceHunks respects caseSensitive=false, protectMarkup=true, and surrogate pair boundaries', () => {
  const prefix = `${'😀'.repeat(35)} `;
  const source = `${prefix}Mira saw <span data-name="Mira">MIRA</span> {{char::Mira}} <a2ui>{"name":"Mira"}</a2ui>`;

  const hunks = bulkReplaceHunks(source, 'mira', 'Sera', false, true, 4, 21);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.segments.filter((s) => s.op === 'delete')).toEqual([
    { op: 'delete', text: 'Mira' },
    { op: 'delete', text: 'MIRA' },
  ]);
  expect(hunks[0]!.segments.filter((s) => s.op === 'insert')).toEqual([
    { op: 'insert', text: 'Sera' },
    { op: 'insert', text: 'Sera' },
  ]);
  // Ensure no lone surrogate at context slice boundary
  const firstText = hunks[0]!.segments[0]!.text;
  const firstCode = firstText.charCodeAt(0);
  expect(firstCode >= 0xdc00 && firstCode <= 0xdfff).toBe(false);
});

test('bulkReplaceHunks splits dense clusters cleanly without overlapping offsets', () => {
  const source = Array.from({ length: 60 }, () => '민오가 걸었다. ').join('');
  const hunks = bulkReplaceHunks(source, '민오', '민호', true, false, 4, 60, 120);
  expect(hunks).toHaveLength(4);
  for (let i = 1; i < hunks.length; i++) {
    expect(hunks[i]!.beforeOffset).toBeGreaterThan(hunks[i - 1]!.beforeOffset);
    const prevBeforeLen = hunks[i - 1]!.segments.reduce(
      (sum, s) => sum + (s.op === 'insert' ? 0 : s.text.length),
      0
    );
    expect(hunks[i]!.beforeOffset).toBeGreaterThanOrEqual(
      hunks[i - 1]!.beforeOffset + prevBeforeLen
    );
  }
});

test('previewChatBulkReplace returns bounded hunks matching contract while previewChatBulkReplaceCompact returns excerpts', () => {
  const store = createTestStore();
  const chat = createFixtureChat(store, '대규모 한국어 원고');

  const matchedParagraph =
    '새벽 안개가 항구 위로 천천히 내려앉았다. 서연은 낡은 등대 계단을 오르며 민오가 남긴 편지를 다시 펼쳐 보았다. 바람 사이로 파도 소리가 길게 이어졌고, 창문 너머로 희미한 불빛이 흔들렸다.';
  const fillerParagraph =
    '부두 끝에는 밤새 비를 맞은 나무 상자들이 조용히 쌓여 있었다. 멀리서 들려오는 뱃고동 소리가 젖은 돌바닥 위로 낮게 울려 퍼졌고, 항구 마을의 지붕마다 엷은 물빛이 감돌았다. 서연은 외투 깃을 여미며 계단 난간을 붙잡았다.';
  const longScene = Array.from({ length: 16 }, (_, idx) =>
    idx % 4 === 1 ? `${idx + 1}. ${matchedParagraph}` : `${idx + 1}. ${fillerParagraph}`
  ).join('\n\n');

  let fullPayloadBytes = 0;
  let parentRevision: string | null = chat.headRevision;
  const createdSources: { id: string; hash: string }[] = [];
  store.transaction(() => {
    for (let i = 0; i < 300; i++) {
      const source = store.sources.createStandaloneInTransaction(chat.id, {
        text: `Scene ${i + 1} original text.`,
        parentRevision,
      });
      parentRevision = source.id;
      createdSources.push({ id: source.id, hash: source.hash });
    }
    store.db
      .prepare('UPDATE chats SET head_revision = ? WHERE id = ?')
      .run(parentRevision, chat.id);
  });

  for (let i = 0; i < createdSources.length; i++) {
    const source = createdSources[i]!;
    editTranslation(store, source.id, {
      text: longScene,
      expectedRevision: 0,
      expectedSourceHash: source.hash,
    });
    fullPayloadBytes += Buffer.byteLength(
      JSON.stringify({
        sourceId: source.id,
        sceneNumber: i + 1,
        sceneLabel: `장면 ${i + 1}`,
        kind: 'translation',
        matchCount: 4,
        before: longScene,
        after: longScene.replaceAll('민오', '민호'),
        expectedRevision: 1,
        expectedSourceHash: source.hash,
        expectedTextHash: '0'.repeat(64),
      })
    );
  }

  const preview = previewChatBulkReplace(store, chat.id, {
    find: '민오',
    replace: '민호',
    kind: 'translation',
    caseSensitive: true,
  });

  expect(preview.items).toHaveLength(300);
  expect(preview.totalMatches).toBe(1200);
  expect(() => chatOperations.previewBulkReplace.output.parse(preview)).not.toThrow();

  for (const item of preview.items) {
    expect('before' in item).toBe(false);
    expect('after' in item).toBe(false);
    expect(item.hunks.length).toBeGreaterThan(0);
    expect(item.hunks.length).toBeLessThanOrEqual(4);
    expect(item.expectedRevision).toBe(1);
    expect(item.expectedSourceHash).toBeTruthy();
    expect(item.expectedTextHash).toBeTruthy();
  }

  const previewBytes = Buffer.byteLength(JSON.stringify(preview));
  const reduction = 1 - previewBytes / fullPayloadBytes;
  expect(reduction).toBeGreaterThanOrEqual(0.8);
  expect(previewBytes).toBeLessThanOrEqual(Math.ceil(612.4 * 1024));

  const compact = previewChatBulkReplaceCompact(store, chat.id, {
    find: '민오',
    replace: '민호',
    kind: 'translation',
    caseSensitive: true,
  });
  expect(compact.items).toHaveLength(300);
  expect(compact.items[0]!.excerpts.length).toBeGreaterThan(0);
  expect(compact.items[0]!.excerpts.length).toBeLessThanOrEqual(5);
  expect('hunks' in compact.items[0]!).toBe(false);
  expect('before' in compact.items[0]!).toBe(false);
});
