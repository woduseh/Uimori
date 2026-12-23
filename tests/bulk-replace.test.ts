import { describe, expect, test } from 'vitest';
import {
  bulkReplaceExcerpts,
  bulkReplaceHunks,
  findOccurrenceRanges,
} from '../core/bulk-replace.js';
import {
  previewChatBulkReplace,
  previewChatBulkReplaceCompact,
} from '../server/chat/bulk-replace.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource, createTestStore } from './fixtures/story.js';

describe('bounded bulk replace preview hunks', () => {
  test('builds bounded hunks with merged adjacent matches, max cap, deletion, and surrogate safety', () => {
    const closeText = '앞문맥 알파 중간 알파 뒷문맥';
    const merged = bulkReplaceHunks(closeText, '알파', '베타', true);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.segments).toEqual([
      { op: 'equal', text: '앞문맥 ' },
      { op: 'delete', text: '알파' },
      { op: 'insert', text: '베타' },
      { op: 'equal', text: ' 중간 ' },
      { op: 'delete', text: '알파' },
      { op: 'insert', text: '베타' },
      { op: 'equal', text: ' 뒷문맥' },
    ]);

    const filler = '가'.repeat(120);
    const many = Array.from({ length: 6 }, (_, i) => `${filler}대상${i}${filler}`).join('');
    const capped = bulkReplaceHunks(many, '대상', '교체', true);
    expect(capped).toHaveLength(4);

    // Deletion omits empty insert segments
    const deleted = bulkReplaceHunks('은빛 등불이 켜졌다.', '은빛 ', '', true);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.segments.some((s) => s.op === 'insert')).toBe(false);
    expect(deleted[0]!.segments.some((s) => s.op === 'delete' && s.text === '은빛 ')).toBe(true);

    // Case-insensitive match where text already equals replacement produces no no-op hunks
    expect(bulkReplaceHunks('Alice arrived.', 'alice', 'Alice', false)).toEqual([]);

    // Surrogate pairs near context boundaries are never split into lone surrogates
    const emojiPad = '✨🌟'.repeat(30);
    const withEmoji = `${emojiPad}target${emojiPad}`;
    const emojiHunks = bulkReplaceHunks(withEmoji, 'target', 'replacement', true, false, 4, 15);
    expect(emojiHunks).toHaveLength(1);
    const hasLoneSurrogate = (text: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
    for (const seg of emojiHunks[0]!.segments) {
      expect(hasLoneSurrogate(seg.text)).toBe(false);
    }
  });

  test('findOccurrenceRanges matches case-insensitive and markup-protected prose without altering ranges', () => {
    const text = 'Alpha <story-ui>alpha</story-ui> {{var::alpha}} alpha';
    const protectedRanges = findOccurrenceRanges(text, 'alpha', false, true);
    expect(protectedRanges.map((r) => text.slice(r.start, r.end))).toEqual(['Alpha', 'alpha']);
    const excerpts = bulkReplaceExcerpts(text, 'alpha', 'beta', false, true);
    expect(excerpts).toHaveLength(2);
  });

  test('previewChatBulkReplace returns bounded hunks without full before/after while compact keeps excerpts', () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, 'bulk-replace-hunks');
    const longPrefix = '긴 도입부 문장입니다. '.repeat(250);
    const longSuffix = '긴 결말부 문장입니다. '.repeat(250);
    completedSource(store, chat.id, `${longPrefix}은빛 등불이 켜졌다.${longSuffix}`);

    const preview = previewChatBulkReplace(store, chat.id, {
      find: '은빛 등불',
      replace: '붉은 등불',
      kind: 'original',
      caseSensitive: true,
    });
    expect(preview.totalMatches).toBe(1);
    expect(preview.items).toHaveLength(1);
    const item = preview.items[0]!;
    expect(item.hunks).toHaveLength(1);
    expect('before' in item).toBe(false);
    expect('after' in item).toBe(false);
    expect(JSON.stringify(item.hunks).length).toBeLessThan(400);
    expect(item.hunks[0]!.segments).toContainEqual({ op: 'delete', text: '은빛 등불' });
    expect(item.hunks[0]!.segments).toContainEqual({ op: 'insert', text: '붉은 등불' });

    const compact = previewChatBulkReplaceCompact(store, chat.id, {
      find: '은빛 등불',
      replace: '붉은 등불',
      kind: 'original',
      caseSensitive: true,
    });
    expect(compact.totalMatches).toBe(1);
    expect(compact.items[0]!.excerpts).toHaveLength(1);
    expect(compact.items[0]!.excerpts[0]!.before).toContain('은빛 등불');
    expect(compact.items[0]!.excerpts[0]!.after).toContain('붉은 등불');
  });
});
