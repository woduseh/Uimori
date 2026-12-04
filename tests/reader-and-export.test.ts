import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import { replaceAllOccurrences } from '../core/bulk-replace.js';
import {
  parseManuscriptSceneContent,
  renderManuscriptHtmlBook,
} from '../core/manuscript-export.js';
import { compileReadingMarkdown } from '../core/reading-markdown.js';
import { encodeStoryUi, latestStoryUiPins, type StoryUiMessage } from '#story-ui';
import { STORY_UI_CATALOG_ID } from '#story-ui';
import { prepareStoryUiTranslation } from '#story-ui';
import { buildEpubBuffer } from '../server/chat/epub-builder.js';
import { exportManuscriptFile } from '../server/chat/manuscript-export.js';
import { ManuscriptSearch } from '../server/chat/manuscript-search.js';
import { readerDetail } from '../server/chat/reader.js';
import {
  addBookmark,
  captureBookmarks,
  deleteBookmark,
  listBookmarks,
  restoreBookmarks,
  updateBookmark,
} from '../server/chat/reading-state.js';
import { sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { setSceneMemo } from '../server/chat/scene-memos.js';
import { setSceneTitle } from '../server/chat/scene-titles.js';
import { editTranslation, translationVersions } from '../server/chat/source-editing.js';
import { Store } from '../server/store.js';
import { resolveSelectionRange } from '../web/features/reader/reader-selection.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const dirs: string[] = [];
const searches: ManuscriptSearch[] = [];

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave-c-'));
  dirs.push(dir);
  return new Store(join(dir, 'test.sqlite'));
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    offset = dataStart + compressedSize;
  }
  return entries;
}

function sampleStoryUiFence(title: string, pin?: string, spaced = false): string {
  const payload: StoryUiMessage = {
    version: '1.0',
    createSurface: {
      surfaceId: 'main',
      catalogId: STORY_UI_CATALOG_ID,
      components: [
        { id: 'root', component: 'Hero', title, child: 'body' },
        { id: 'body', component: 'Text', text: `${title} 상태` },
      ],
      ...(pin ? { dataModel: { _uimori: { pin } } } : {}),
    },
  };
  if (spaced) {
    return `\`\`\`uimori-ui\n${JSON.stringify(
      { version: 1, expression: `<a2ui>${JSON.stringify([payload])}</a2ui>`, messages: [payload] },
      null,
      2
    )}\n\`\`\``;
  }
  return encodeStoryUi(`<a2ui>${JSON.stringify([payload])}</a2ui>`, [payload]);
}

afterEach(async () => {
  while (searches.length) await searches.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('Wave C: reader selection, editing, translation, export, search, and Story UI', () => {
  it('resolves repeated phrases via context and matches across markdown emphasis', () => {
    const repeated = '그녀는 문을 열었다. 바람이 불었다. 그녀는 문을 열었다. 비가 쏟아졌다.';
    const secondHit = resolveSelectionRange(repeated, '그녀는 문을 열었다.', {
      prefix: '바람이 불었다. ',
      suffix: ' 비가 쏟아졌다.',
      ratio: 0.7,
    });
    expect(secondHit).not.toBeNull();
    expect(repeated.slice(secondHit!.start, secondHit!.end)).toBe('그녀는 문을 열었다.');
    expect(secondHit!.start).toBeGreaterThan(15);

    const formatted = '밤하늘 아래 **검은 안개**가 피어올랐다.';
    const matched = resolveSelectionRange(formatted, '검은 안개가');
    expect(matched).not.toBeNull();
    expect(formatted.slice(matched!.start, matched!.end)).toBe('**검은 안개**가');
  });

  it('tracks translation edit versions in reverse order', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '번역 이력');
      const source = completedSource(store, chat.id, 'First paragraph.\n\nSecond paragraph.');
      const first = editTranslation(store, source.id, {
        text: '첫 문단.\n\n둘째 문단.',
        expectedRevision: 0,
        expectedSourceHash: source.hash,
      });
      editTranslation(store, source.id, {
        text: '첫 문단 수정.\n\n둘째 문단 수정.',
        expectedRevision: first.revision!,
        expectedSourceHash: source.hash,
      });
      const result = translationVersions(store, source.id);
      expect(result.versions.length).toBe(2);
      expect(result.versions[0].text).toContain('둘째 문단 수정.');
      expect(result.versions[1].text).toContain('첫 문단.');
    } finally {
      store.close();
    }
  });

  it('degrades single missing Story UI translation markers per slot instead of throwing away the whole translation', () => {
    const sourceText = `서문입니다.\n\n${sampleStoryUiFence('Status Window')}\n\n결말입니다.`;
    const prepared = prepareStoryUiTranslation(sourceText);
    expect(prepared.protected).toBe(true);
    const corruptedOutput = prepared.text
      .replace('서문입니다.', '번역된 서문입니다.')
      .replace('Status Window', '상태창')
      .replace(
        new RegExp(
          `<${prepared.markerPrefix}_\\d+>[\\s\\S]*?</${prepared.markerPrefix}_\\d+>`,
          'u'
        ),
        ''
      );
    const restored = prepared.restore(corruptedOutput);
    expect(restored).toContain('번역된 서문입니다.');
    expect(restored).toContain('Status Window');
    expect(() => prepared.restore('   ')).toThrow('OUTPUT_STORY_UI_INVALID');
  });

  it('extracts real Story UI fences cleanly, renders Markdown in HTML/EPUB, supports partial translation fallback, and maps GIF/AVIF extensions', () => {
    const parsed = parseManuscriptSceneContent(
      `첫 문단 **강조**와 *기울임*\n\n${sampleStoryUiFence('모험가 현황')}\n\n> 인용구입니다.`
    );
    expect(parsed.paragraphs).toEqual(['첫 문단 **강조**와 *기울임*', '> 인용구입니다.']);
    expect(parsed.storyUiCards[0]).toContain('모험가 현황');
    expect(parsed.storyUiCards[0]).not.toContain('createSurface');

    const TINY_PNG_BASE64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';
    const html = renderManuscriptHtmlBook({
      title: '마법 책자',
      mode: 'source',
      exportedAt: '2026-12-01T00:00:00.000Z',
      scenes: [
        {
          number: 1,
          heading: '장면 1',
          paragraphs: parsed.paragraphs,
          storyUiCards: parsed.storyUiCards,
          illustrations: [
            {
              mime: 'image/gif',
              base64: TINY_PNG_BASE64,
              title: '문단 뒤 삽화',
              afterParagraphIndex: 0,
            },
          ],
        },
      ],
    });
    expect(html).toContain('<strong>강조</strong>');
    expect(html).toContain('<em>기울임</em>');
    expect(html).toContain('<blockquote>');
    expect(html.indexOf('<strong>강조</strong>')).toBeLessThan(html.indexOf('문단 뒤 삽화'));
    expect(html.indexOf('문단 뒤 삽화')).toBeLessThan(html.indexOf('<blockquote>'));

    const epub = buildEpubBuffer({
      title: '마법 전자책',
      mode: 'source',
      exportedAt: '2026-12-01T00:00:00.000Z',
      scenes: [
        {
          number: 1,
          heading: '장면 1',
          paragraphs: parsed.paragraphs,
          storyUiCards: parsed.storyUiCards,
          illustrations: [
            {
              mime: 'image/avif',
              base64: TINY_PNG_BASE64,
              title: 'AVIF 삽화',
              afterParagraphIndex: 0,
            },
          ],
        },
      ],
    });
    const entries = readZipEntries(epub);
    const opf = entries.get('OEBPS/content.opf')!.toString('utf8');
    expect(opf).toContain('images/img-001.avif');
    expect(opf).toContain('media-type="image/avif"');
    const chapter = entries.get('OEBPS/chapter-001.xhtml')!.toString('utf8');
    expect(chapter).toContain('<strong>강조</strong>');
    expect(chapter).toContain('<img src="images/img-001.avif"');

    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '부분 번역 테스트');
      const s1 = completedSource(store, chat.id, 'First original.');
      completedSource(store, chat.id, 'Second original.');
      editTranslation(store, s1.id, {
        text: '첫 장면 번역.',
        expectedRevision: 0,
        expectedSourceHash: s1.hash,
      });
      const head = store.chat(chat.id).headRevision;
      const fallback = exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'translation',
        missingTranslation: 'fallback-source',
        expectedHeadRevision: head,
      });
      expect(fallback.body.toString('utf8')).toContain('첫 장면 번역.');
      expect(fallback.body.toString('utf8')).toContain('Second original.');

      const skipped = exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'translation',
        missingTranslation: 'skip',
        expectedHeadRevision: head,
      });
      expect(skipped.body.toString('utf8')).toContain('첫 장면 번역.');
      expect(skipped.body.toString('utf8')).not.toContain('Second original.');
    } finally {
      store.close();
    }
  });

  it('protects Story UI, CBS, and HTML tags during prose-safe bulk replace', () => {
    const source = `Aria는 <span class="Aria">웃었다</span>. {{getvar::Aria}}\n\n${sampleStoryUiFence('Aria HUD')}\n\n다시 Aria가 말했다.`;
    const replaced = replaceAllOccurrences(source, 'Aria', '아리아', true, true);
    expect(replaced.count).toBe(2);
    expect(replaced.text).toContain('아리아는 <span class="Aria">웃었다</span>.');
    expect(replaced.text).toContain('{{getvar::Aria}}');
    expect(replaced.text).toContain('"title":"Aria HUD"');
    expect(replaced.text).toContain('다시 아리아가 말했다.');
  });

  it('indexes scene titles/memos, excludes raw Story UI JSON keys, and returns blockAnchor + highlightQuery', async () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '검색 강화 테스트');
      const source = completedSource(
        store,
        chat.id,
        `첫 문단은 평범합니다.\n\n둘째 문단에 은빛 열쇠가 숨겨져 있어요.\n\n${sampleStoryUiFence('탐험 현황')}`
      );
      setSceneTitle(store, source.id, { title: '비밀의 복도', expectedTitle: '' });
      setSceneMemo(store, source.id, { memo: '복선: 붉은 인장 확인' });

      const search = new ManuscriptSearch(store);
      searches.push(search);
      const hit = await search.search({
        query: '은빛 열쇠',
        scope: 'chat',
        chatId: chat.id,
        kinds: ['original'],
      });
      expect(hit.items).toHaveLength(1);
      expect(hit.items[0].matches[0].blockAnchor).toBeTruthy();
      expect(hit.items[0].target.blockAnchor).toBe(hit.items[0].matches[0].blockAnchor);
      expect(hit.items[0].target.highlightQuery).toBe('은빛 열쇠');

      const jsonKeyMiss = await search.search({
        query: 'createSurface',
        scope: 'chat',
        chatId: chat.id,
        kinds: ['original'],
      });
      expect(jsonKeyMiss.items).toHaveLength(0);

      const memoHit = await search.search({
        query: '붉은 인장',
        scope: 'chat',
        chatId: chat.id,
        kinds: ['original'],
      });
      expect(memoHit.items).toHaveLength(1);

      const titleHit = await search.search({
        query: '비밀의 복도',
        scope: 'chat',
        chatId: chat.id,
        kinds: ['original'],
      });
      expect(titleHit.items).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('detects >4 Story Board pins even with pretty-printed JSON spacing', () => {
    const scenes = Array.from({ length: 6 }, (_, idx) => ({
      id: `s-${idx + 1}`,
      text: `본문 ${idx + 1}\n\n${sampleStoryUiFence(`패널 ${idx + 1}`, `slot-${idx + 1}`, true)}`,
    }));
    const pins = latestStoryUiPins(scenes);
    expect(pins).toHaveLength(6);
  });

  it('renders nested inline HTML and safe details/summary in plain reading markdown', () => {
    const { html } = compileReadingMarkdown(
      '<b><i>이중 강조</i></b>와 <mark><u>밑줄</u></mark>\n\n<details><summary>메모 열기</summary>숨겨진 내용</details>'
    );
    expect(html).toContain('<b><i>이중 강조</i></b>');
    expect(html).toContain('<mark><u>밑줄</u></mark>');
    expect(html).toContain('<details><summary>메모 열기</summary>');
  });

  it('preserves translation bookmark block anchors across backup capture and restore', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '번역 책갈피');
      const source = completedSource(store, chat.id, 'Para one.\n\nPara two.');
      const translatedText = '첫 번째 번역 문단.\n\n두 번째 번역 문단.';
      editTranslation(store, source.id, {
        text: translatedText,
        expectedRevision: 0,
        expectedSourceHash: source.hash,
      });
      const textHash = createHash('sha256').update(translatedText).digest('hex');
      const blocks = splitSource({
        id: source.id,
        chatId: chat.id,
        text: translatedText,
        hash: textHash,
      });
      expect(blocks.length).toBe(2);

      addBookmark(store, chat.id, {
        id: randomUUID(),
        title: '두 번째 문단',
        note: '중요',
        quote: '두 번째 번역 문단.',
        target: {
          sourceId: source.id,
          representation: 'translation',
          contentHash: textHash,
          blockAnchor: blocks[1].anchor,
          offsetRatio: 0.4,
        },
      });

      const portable = captureBookmarks(store, chat.id, [source.id]);
      expect(portable).toHaveLength(1);
      expect(portable[0].blockIndex).toBe(1);
      expect(portable[0].offsetRatio).toBe(0.4);

      store.db.prepare('DELETE FROM bookmarks WHERE chat_id=?').run(chat.id);
      restoreBookmarks(store, chat.id, [source.id], portable);
      const restored = listBookmarks(store, chat.id);
      expect(restored).toHaveLength(1);
      expect(restored[0].target.blockAnchor).toBe(blocks[1].anchor);
      expect(restored[0].target.offsetRatio).toBe(0.4);
    } finally {
      store.close();
    }
  });

  it('supports configurable reader page size up to 50 while defaulting to 5', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '페이지네이션');
      for (let i = 1; i <= 12; i++) completedSource(store, chat.id, `장면 ${i} 본문.`);

      const defaultPage = readerDetail(store, chat.id, {});
      expect(defaultPage.reader.order).toHaveLength(5);

      const largePage = readerDetail(store, chat.id, { limit: '15' });
      expect(largePage.reader.order).toHaveLength(12);
    } finally {
      store.close();
    }
  });

  it('publishes bookmarks.updated post-commit on add/update/delete and reports READING_SCENE_NOT_FOUND for missing scenes', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '책갈피 이벤트');
      const other = createFixtureChat(store, '다른 채팅');
      const source = completedSource(store, chat.id, '등불이 켜진 부두.');
      const foreignSource = completedSource(store, other.id, '타 채팅 장면.');

      expect(() => sceneDeletionImpact(store, chat.id, foreignSource.id)).toThrow(
        expect.objectContaining({ statusCode: 404, code: 'READING_SCENE_NOT_FOUND' })
      );

      const changedChats: (string | null)[] = [];
      store.observeChanges((chatId) => changedChats.push(chatId));

      const id = randomUUID();
      addBookmark(store, chat.id, {
        id,
        title: '첫 책갈피',
        note: '메모',
        quote: '등불',
        target: { sourceId: source.id, representation: 'original' },
      });
      updateBookmark(store, { id, title: '수정한 책갈피', note: '갱신 메모' });
      deleteBookmark(store, { id });

      expect(changedChats).toEqual([chat.id, chat.id, chat.id]);
      const kinds = store.db
        .prepare('SELECT kind FROM events WHERE chat_id=? AND kind=?')
        .all(chat.id, 'bookmarks.updated') as { kind: string }[];
      expect(kinds).toHaveLength(3);
    } finally {
      store.close();
    }
  });
});
