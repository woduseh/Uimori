import { expect, test } from 'vitest';
import { encodeStoryUi, projectStoryUiText, scanStoryUi, storyUiEditableText } from '#story-ui';
import { normalizeProseForAlignment } from '../core/anchor-alignment.js';
import { findOccurrenceRanges, replaceAllOccurrences } from '../core/bulk-replace.js';
import { projectCustomViewPlainText, scanCustomViewTags } from '../core/custom-views.js';
import {
  cleanManuscriptMarkdownText,
  parseManuscriptSceneContent,
  renderManuscriptHtmlBook,
  type ManuscriptBookInput,
} from '../core/manuscript-export.js';
import {
  extractNativeMediaTokens,
  stripIncompleteStreamingMediaTail,
} from '../core/native-media.js';
import { renderNativeOpeningTemplate } from '../core/opening-template.js';
import { sanitizePartialStoryText } from '../core/partial-run-recovery.js';
import { extractReadableExcerpt, isNonNarrativeBlock } from '../core/prose-segments.js';
import { splitCompletedParagraphBlocks } from '../core/reading-markdown.js';
import { buildEpubBuffer } from '../server/chat/epub-builder.js';
import { readCardZip } from '../server/risu/risu-card-zip.js';

const map = '<ui:map-card>항구 지도</ui:map-card>';
const panel = '<story-ui><Text>항구 현황</Text></story-ui>';
const prose = '그녀는 등대로 향했다.';

test.each([
  '`<story-ui>`',
  '여기 ``<story-ui> ` 예시``',
  '```html\n<story-ui>\n\n<ui:map-card />\n```',
  '~~~md\r\n<a2ui>\r\n~~~',
  '   ````text\n<uimori-ui>\n````',
])('a literal UI opener in %s does not consume subsequent prose or custom views', (sample) => {
  const source = [sample, prose, map, '{{img::등대}}', '{{user}}', panel].join('\n\n');
  const actual = scanCustomViewTags(source, new Set(['map-card']));
  expect(actual.map((v) => v.raw)).toEqual([map]);
  expect(
    scanStoryUi(source)
      .filter((s) => s.kind === 'ui')
      .map((s) => s.markup)
  ).toEqual([panel]);
  expect(extractNativeMediaTokens(source).map((t) => t.alias)).toEqual(['등대']);
  expect(projectCustomViewPlainText(source)).toContain('항구 지도');
  expect(projectCustomViewPlainText(source)).not.toContain('<ui:map-card>항구 지도');
  expect(parseManuscriptSceneContent(source).storyUiCards).toContain('항구 지도');
  expect(renderNativeOpeningTemplate(source, { userName: '미라' })).toContain('미라');
  const start = source.indexOf(prose);
  expect(findOccurrenceRanges(source, prose, true, true)).toEqual([
    { start, end: start + prose.length },
  ]);
  expect(replaceAllOccurrences(source, prose, '다음', true, true)).toEqual({
    count: 1,
    text: source.replace(prose, '다음'),
  });
});

test.each([
  '<story-ui/>',
  '<story-ui pin="status" />',
  '<Story-UI title="> / >" />',
  `<story-ui title='X /> Y' />`,
  String.raw`<story-ui title="X \" /> Y" />`,
  '<story-ui meta={{ value: "x /> y" }} />',
  '<story-ui pin="status"></story-ui>',
])('a complete root %s ends at its own tag and keeps the following prose', (root) => {
  const source = '시작\n\n' + root + '\n\n' + prose;
  for (const streaming of [true, false]) {
    const segments = scanStoryUi(source, { streaming });
    expect(segments.map((s) => s.kind)).toEqual(['prose', 'ui', 'prose']);
    expect(segments[1]).toMatchObject({ start: 4, end: 4 + root.length, markup: root });
    expect(segments.map((s) => source.slice(s.start, s.end)).join('')).toBe(source);
  }
  expect(projectStoryUiText(source)).toContain(prose);
  expect(sanitizePartialStoryText(source)).toBe(source);
  expect(cleanManuscriptMarkdownText(source)).toBe(source);
  expect(parseManuscriptSceneContent(source)).toEqual({
    paragraphs: ['시작', prose],
    storyUiCards: [],
  });
  expect(replaceAllOccurrences(source, prose, '다음', true, true)).toEqual({
    count: 1,
    text: source.replace(prose, '다음'),
  });
  expect(scanCustomViewTags(root + map).map((v) => v.raw)).toEqual([map]);
  expect(extractNativeMediaTokens(root + '{{img::등대}}').map((t) => t.alias)).toEqual(['등대']);
  expect(stripIncompleteStreamingMediaTail(root + ' {{img::등')).toBe(root + ' ');
});

test('adjacent UI roots leave the text between them in excerpts, alignment and the manuscript', () => {
  const root = '<story-ui pin="status"/>';
  const source = root + prose + panel;
  expect(scanStoryUi(source).map((s) => s.kind)).toEqual(['ui', 'prose', 'ui']);
  expect(scanStoryUi(root + panel).map((s) => s.kind)).toEqual(['ui', 'ui']);
  expect(normalizeProseForAlignment(source)).toEqual(normalizeProseForAlignment(prose));
  expect(extractReadableExcerpt(source)).toBe(prose);
  expect(isNonNarrativeBlock(source)).toBe(false);
  expect(isNonNarrativeBlock(root + panel)).toBe(true);
  expect(renderNativeOpeningTemplate(root + '{{user}}' + panel, { userName: '미라' })).toBe(
    root + '미라' + panel
  );
  const last = '끝에 남은 등불';
  const scene = parseManuscriptSceneContent(source + '\n\n' + prose.repeat(40) + last);
  const book: ManuscriptBookInput = {
    title: '항구',
    mode: 'source',
    exportedAt: '2026-01-01T00:00:00.000Z',
    scenes: [{ number: 1, heading: '장면 1', illustrations: [], ...scene }],
  };
  expect(renderManuscriptHtmlBook(book)).toContain(last);
  const epub = buildEpubBuffer(book);
  const entries = readCardZip(epub.length, (offset, length) =>
    epub.subarray(offset, offset + length)
  );
  expect(entries.get('OEBPS/chapter-001.xhtml')?.().toString('utf8')).toContain(last);
});

test('quoted slashes are not closing tags and unfinished roots keep streaming content protected', () => {
  const root = '<story-ui title="x /> y">';
  const inner = '\n\n' + map + '\n\n{{img::secret}}\n\n' + prose;
  const partial = root + inner;
  const complete = partial + '</story-ui>\n\n';
  for (const text of [partial, complete]) {
    expect(scanStoryUi(text)[0]).toMatchObject({
      kind: 'ui',
      end: text === partial ? partial.length : complete.length - 2,
    });
    expect(extractNativeMediaTokens(text)).toEqual([]);
    expect(scanCustomViewTags(text)).toEqual([]);
    expect(findOccurrenceRanges(text, prose, true, true)).toEqual([]);
  }
  expect(scanStoryUi(partial)[0]).toMatchObject({ streaming: true });
  expect(scanStoryUi('<story-ui title="incomplete />')[0]).toMatchObject({ streaming: true });
  expect(splitCompletedParagraphBlocks(partial)).toEqual({ blocks: [], pending: partial });
  expect(splitCompletedParagraphBlocks(complete)).toEqual({ blocks: [complete], pending: '' });
  expect(sanitizePartialStoryText('시작\n\n' + partial)).toBe('시작');
  expect(stripIncompleteStreamingMediaTail(root + '{{img::등')).toBe(root + '{{img::등');
});

test.each([
  '`<uimori-ui>`',
  '`<ui:map-card>`',
  '```md\n<uimori-ui>\n```',
  '~~~html\n<ui:map-card>\n~~~',
  '<uimori-ui/>',
])('recovering a partial draft after %s keeps all subsequent prose', (example) => {
  const source = ['설명', example, prose].join('\n\n');
  expect(sanitizePartialStoryText(source)).toBe(source);
  for (const tail of [
    '<uimori-ui>{"surface":1',
    '<ui:map-card>진행 중',
    '<ui:map-card title="미완',
  ]) {
    expect(sanitizePartialStoryText(source + '\n\n' + tail)).toBe(source);
  }
});

test('a closing tag in an example cannot finish an incomplete custom view', () => {
  const open = '<ui:map-card>설명 `</ui:map-card>`';
  expect(sanitizePartialStoryText(prose + '\n\n' + open)).toBe(prose);
  expect(scanCustomViewTags(open)).toEqual([]);
  const complete = open + '이어서</ui:map-card>';
  expect(scanCustomViewTags(complete).map((v) => v.raw)).toEqual([complete]);
  expect(sanitizePartialStoryText(prose + complete)).toBe(prose + complete);
  const nested = '<ui:map>' + map + '</ui:map>';
  expect(scanCustomViewTags(nested).map((v) => v.raw)).toEqual([nested]);
  expect(sanitizePartialStoryText(nested + prose)).toBe(nested + prose);
});

test('stored v2 blocks and legacy payloads remain opaque next to closed roots and Markdown fences', () => {
  const encoded = encodeStoryUi(panel, { port: '/api/assets/port' });
  const legacy = '<a2ui>{"text":"이전 형식"}</a2ui>';
  const source = [encoded, legacy, '<story-ui/>', prose].join('\r\n\r\n');
  expect(scanStoryUi(source).map((s) => s.kind)).toEqual([
    'ui',
    'prose',
    'legacy',
    'prose',
    'ui',
    'prose',
  ]);
  expect(storyUiEditableText(source)).toBe(source.replace(encoded, panel));
  expect(findOccurrenceRanges(source, '이전 형식', true, true)).toEqual([]);
  const blocks = ['설명\r\n한 줄 더', '```md\r\n\r\n<story-ui>\r\n```', '<story-ui/>', prose];
  const chunks = blocks.map((b) => b + '\r\n\r\n');
  expect(splitCompletedParagraphBlocks(chunks.join('') + '아직')).toEqual({
    blocks: chunks,
    pending: '아직',
  });
  expect(scanCustomViewTags('`<ui:map-card />`' + map)).toHaveLength(1);
  expect(scanCustomViewTags('\\`' + map + '\\`')).toHaveLength(1);
});
