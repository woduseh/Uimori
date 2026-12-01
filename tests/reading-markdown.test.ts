import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import {
  compileReadingMarkdown,
  createReadingMarkdown,
  projectReadingText,
  splitCompletedParagraphBlocks,
  splitCompletedParagraphs,
} from '../core/reading-markdown.js';

function source(text: string) {
  const source = {
    id: 'whole-markdown',
    chatId: 'chat',
    runId: 'run',
    parentRevision: null,
    text,
    hash: createHash('sha256').update(text).digest('hex'),
  };
  return { ...source, blocks: splitSource(source) };
}

test('display offsets follow length-changing image removal without changing the stored blocks or separators', () => {
  const value = source(
    'first ![image](/api/assets/local)\r\n\r\nsecond\r\n\r\n- third\r\n\r\n- fourth'
  );
  const before = structuredClone(value);
  const projected = projectReadingText(value.text, value.blocks, (text) =>
    text.replace('![image](/api/assets/local)', '')
  );
  expect(projected.text).toBe('first \r\n\r\nsecond\r\n\r\n- third\r\n\r\n- fourth');
  expect(projected.blocks[1].start).toBe(10);
  expect(projected.blocks.map((block) => block.anchor)).toEqual(
    value.blocks.map((block) => block.anchor)
  );
  expect(value).toEqual(before);
  const compiled = compileReadingMarkdown(projected.text, projected.blocks);
  expect(compiled.inlineAnchors).toEqual([
    value.blocks[0].anchor,
    value.blocks[1].anchor,
    value.blocks[2].anchor,
    value.blocks[3].anchor,
  ]);
  expect(compiled.html).toContain(`<div data-prose-slot="${value.blocks[2].anchor}"></div></li>`);
  expect(compiled.html).toContain(`</ul>\n<div data-prose-slot="${value.blocks[3].anchor}"></div>`);
});

test('native prose markers admit complete safe reading inline markup, while controls and malformed markup stay author-owned', () => {
  const md = createReadingMarkdown('native');
  for (const text of [
    'before “<ruby>港<rt>‘항구’</rt></ruby>에 가자” after',
    'before “<u>함께</u><br>가자” after',
    '- “<ruby>港<rt>항구</rt></ruby>”',
  ])
    expect(md.render(text)).toContain('data-uimori-prose');
  for (const text of [
    'before <u onclick="x()">“unsafe”</u>',
    'before <button>“action”</button>',
    'before <ruby>missing rt</ruby> “quote”',
    'before <u>unclosed “quote”',
    'before <ruby><rt>no base</rt></ruby>',
  ])
    expect(md.render(text)).not.toContain('data-uimori-prose');
  expect(md.render('`<ruby>港<rt>항구</rt></ruby>`')).toContain('&lt;ruby&gt;');
});

test('unapproved Markdown images preserve their authored title, escapes, angle destination and reference syntax', () => {
  for (const image of [
    '![x](<https://x.test/a> "title")',
    '![\\*x\\*](https://x.test/a "a title")',
    '![x][picture]',
    '![picture][]',
    '![picture]',
  ]) {
    const result = compileReadingMarkdown(
      `${image}\n\n[picture]: https://x.test/a "reference title"`
    );
    const literal = image
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
    expect(result.html).toContain(literal);
    expect(result.html).not.toContain('<img');
  }
});

test('table code uses whole matching backtick runs inside Markdown containers and leaves authored HTML alone', () => {
  const adjacent = compileReadingMarkdown('Before\n| A | B |\n|---|---|\n| `a|b` | c |').html;
  expect(adjacent).toContain('>Before</p>');
  expect(adjacent).toContain('<table>');
  expect(adjacent).toContain('<code>a|b</code>');
  expect(adjacent).toMatch(/>c<\/td>/u);
  for (const size of [1, 2, 3]) {
    const tick = '`'.repeat(size);
    const middle = '`'.repeat(size + 2);
    const row = `| ${tick}a ${middle} b | c${tick} | d | ${tick}z | y${tick} |`;
    for (const prefix of ['', '> ']) {
      const text = ['| A | B | C |', '|---|---|---|', row].map((line) => prefix + line).join('\n');
      const html = compileReadingMarkdown(text).html;
      expect(html.match(/<td\b/gu)).toHaveLength(3);
      expect(html).toContain(`<code>a ${middle} b | c</code>`);
      expect(html).toMatch(/>d<\/td>/u);
      expect(html).toContain('<code>z | y</code>');
    }
  }
  const raw = '<div>\n| A | B |\n|---|---|\n| `a|b` | c |\n</div>';
  expect(createReadingMarkdown('native').render(raw)).toBe(raw);
});

test('a failed story block becomes its own slot and keeps the prose that touches it', () => {
  for (const text of [
    'Before.\n<a2ui>\nroot = Text("x", tone="muted")\n</a2ui>\nRight after.',
    'Before.\n\n<a2ui>\nroot = Text("x", tone="muted")\n</a2ui> Same line.\n\nLater.',
  ]) {
    const start = text.indexOf('<a2ui>');
    const end = text.indexOf('</a2ui>') + '</a2ui>'.length;
    const { html } = compileReadingMarkdown(
      text,
      [],
      [],
      [{ id: 'failed', start, end, kind: 'invalid' }]
    );
    expect(html).toContain('data-story-ui-slot="failed"');
    expect(html).not.toContain('root = Text');
    expect(html).toContain('Before.');
    const after = text.slice(end).trim().split('\n')[0];
    expect(html).toContain(after);
    const paragraph = html.match(/<p data-prose-start="(\d+)"[^>]*>([^<]*)/g)?.at(-1);
    const offset = Number(paragraph?.match(/data-prose-start="(\d+)"/)?.[1]);
    expect(
      text.slice(offset).trimStart().startsWith(text.slice(end).trim().split('\n').at(-1)!)
    ).toBe(true);
  }
});

test('splitCompletedParagraphBlocks keeps completed chunks stable across streaming growth and respects fences and story UI blocks', () => {
  const full = [
    'First paragraph.',
    '',
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '',
    '<a2ui>',
    'root = Text("hi")',
    '',
    'status = "ok"',
    '</a2ui>',
    '',
    'Final tail in progress',
  ].join('\n');

  const split = splitCompletedParagraphBlocks(full);
  expect(split.blocks).toEqual([
    'First paragraph.\n\n',
    '```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n',
    '<a2ui>\nroot = Text("hi")\n\nstatus = "ok"\n</a2ui>\n\n',
  ]);
  expect(split.pending).toBe('Final tail in progress');
  expect(splitCompletedParagraphs(full)).toEqual({
    complete: split.blocks.join(''),
    pending: split.pending,
  });

  // Unclosed fence or story-ui block must remain in pending without prematurely splitting.
  const midFence = 'Intro.\n\n```js\nline1\n\nline2';
  expect(splitCompletedParagraphBlocks(midFence)).toEqual({
    blocks: ['Intro.\n\n'],
    pending: '```js\nline1\n\nline2',
  });
  const midStoryUi = 'Intro.\n\n<a2ui>\nline1\n\nline2';
  expect(splitCompletedParagraphBlocks(midStoryUi)).toEqual({
    blocks: ['Intro.\n\n'],
    pending: '<a2ui>\nline1\n\nline2',
  });
});
