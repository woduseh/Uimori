import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseManuscriptSceneContent,
  renderManuscriptHtmlBook,
} from '../core/manuscript-export.js';
import { buildEpubBuffer } from '../server/chat/epub-builder.js';
import { exportManuscriptFile } from '../server/chat/manuscript-export.js';
import { Store } from '../server/store.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/illustration.js';

const dirs: string[] = [];

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave6-'));
  dirs.push(dir);
  return new Store(join(dir, 'test.sqlite'));
}

function readZipEntries(buffer: Buffer): Map<string, { method: number; data: Buffer }> {
  const entries = new Map<string, { method: number; data: Buffer }>();
  let offset = 0;
  while (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    entries.set(name, { method, data });
    offset = dataStart + compressedSize;
  }
  return entries;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

describe('Wave 6: Rich HTML Book & Pure-Node EPUB 3.0 Manuscript Export', () => {
  it('renders self-contained HTML book with theme switcher, escaped prose, Story UI cards, and inline illustrations', () => {
    const parsed = parseManuscriptSceneContent(
      '첫 문단 <script>alert(1)</script>\n\n<uimori-ui>{"title":"상태창","summary":"체력 100"}</uimori-ui>\n\n둘째 문단'
    );
    expect(parsed.paragraphs).toEqual(['첫 문단 <script>alert(1)</script>', '둘째 문단']);
    expect(parsed.storyUiCards).toEqual(['상태창 · 체력 100']);

    const html = renderManuscriptHtmlBook({
      title: '프로젝트 벨라 <특별편>',
      mode: 'source',
      exportedAt: '2026-11-29T00:00:00.000Z',
      scenes: [
        {
          number: 1,
          heading: '장면 1 · 항구의 밤',
          paragraphs: parsed.paragraphs,
          storyUiCards: parsed.storyUiCards,
          illustrations: [{ mime: 'image/png', base64: TINY_PNG_BASE64, title: '항구 풍경' }],
        },
      ],
    });
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('data-set-theme="light"');
    expect(html).toContain('data-set-theme="sepia"');
    expect(html).toContain('data-set-theme="dark"');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('상태창 · 체력 100');
    expect(html).toContain(`data:image/png;base64,${TINY_PNG_BASE64}`);
  });

  it('builds a spec-compliant EPUB 3.0 archive with uncompressed mimetype first entry and embedded images', () => {
    const epub = buildEpubBuffer({
      title: '은빛 등대',
      mode: 'translation',
      exportedAt: '2026-11-29T00:00:00.000Z',
      scenes: [
        {
          number: 1,
          heading: '장면 1',
          paragraphs: ['파도가 부서지는 소리 & 바람.'],
          storyUiCards: ['메모 카드'],
          illustrations: [{ mime: 'image/png', base64: TINY_PNG_BASE64, title: '등대' }],
        },
      ],
    });

    expect(epub.readUInt32LE(0)).toBe(0x04034b50);
    expect(epub.readUInt16LE(8)).toBe(0);
    expect(epub.subarray(30, 38).toString('utf8')).toBe('mimetype');
    expect(epub.subarray(38, 58).toString('utf8')).toBe('application/epub+zip');

    const entries = readZipEntries(epub);
    expect(entries.get('mimetype')?.method).toBe(0);
    expect(entries.get('META-INF/container.xml')?.data.toString('utf8')).toContain(
      'OEBPS/content.opf'
    );
    const opf = entries.get('OEBPS/content.opf')?.data.toString('utf8') ?? '';
    expect(opf).toContain('version="3.0"');
    expect(opf).toContain('chapter-001.xhtml');
    expect(opf).toContain('images/img-001.png');
    const nav = entries.get('OEBPS/nav.xhtml')?.data.toString('utf8') ?? '';
    expect(nav).toContain('epub:type="toc"');
    const chapter = entries.get('OEBPS/chapter-001.xhtml')?.data.toString('utf8') ?? '';
    expect(chapter).toContain('파도가 부서지는 소리 &amp; 바람.');
    expect(chapter).toContain('images/img-001.png');
    expect(entries.get('OEBPS/images/img-001.png')?.data).toEqual(
      Buffer.from(TINY_PNG_BASE64, 'base64')
    );
  });

  it('exports markdown, html, and epub files from a stored chat', () => {
    const store = createTempStore();
    try {
      const chat = createFixtureChat(store, '내보내기 테스트');
      completedSource(store, chat.id, '첫 번째 장면 본문입니다.');
      completedSource(store, chat.id, '두 번째 장면 본문입니다.');
      const head = store.chat(chat.id).headRevision;

      const md = exportManuscriptFile(store, chat.id, {
        format: 'markdown',
        mode: 'source',
        expectedHeadRevision: head,
      });
      expect(md.filename.endsWith('.md')).toBe(true);
      expect(md.body.toString('utf8')).toContain('첫 번째 장면 본문입니다.');

      const html = exportManuscriptFile(store, chat.id, {
        format: 'html',
        mode: 'source',
        includeIllustrations: true,
        expectedHeadRevision: head,
      });
      expect(html.filename.endsWith('.html')).toBe(true);
      expect(html.contentType).toContain('text/html');
      expect(html.body.toString('utf8')).toContain('두 번째 장면 본문입니다.');

      const epub = exportManuscriptFile(store, chat.id, {
        format: 'epub',
        mode: 'source',
        includeIllustrations: false,
        expectedHeadRevision: head,
      });
      expect(epub.filename.endsWith('.epub')).toBe(true);
      expect(epub.contentType).toBe('application/epub+zip');
      expect(epub.body.subarray(38, 58).toString('utf8')).toBe('application/epub+zip');
    } finally {
      store.close();
    }
  });
});
