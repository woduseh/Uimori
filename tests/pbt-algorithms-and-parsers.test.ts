import { encodeStoryUi, scanStoryUi, storyUiEditableText } from '#story-ui/scan';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  alignBlocksToDomRuns,
  alignExcerptToDomRuns,
  normalizeProseForAlignment,
} from '../core/anchor-alignment.js';
import { analyzeCbs } from '../core/cbs-analysis.js';
import { MessagePackError, pack, unpack } from '../core/msgpack.js';
import {
  compileReadingMarkdown,
  createReadingMarkdown,
  splitCompletedParagraphBlocks,
} from '../core/reading-markdown.js';
import { sha256Hex } from '../core/sha256.ts';
import { splitSource, splitSourceBlocks } from '../core/source-blocks.js';
import { diffText, intralineDiff, TEXT_DIFF_LIMITS, type TextDiffHunk } from '../core/text-diff.js';
import { pbtOptions } from './fixtures/pbt.js';

function reconstructFromHunks(
  before: string,
  after: string,
  hunks: readonly TextDiffHunk[]
): { rebuiltBefore: string; rebuiltAfter: string } {
  let bCursor = 0;
  let aCursor = 0;
  let rebuiltBefore = '';
  let rebuiltAfter = '';
  for (const hunk of hunks) {
    expect(hunk.beforeOffset).toBeGreaterThanOrEqual(bCursor);
    expect(hunk.afterOffset).toBeGreaterThanOrEqual(aCursor);
    const bGap = before.slice(bCursor, hunk.beforeOffset);
    const aGap = after.slice(aCursor, hunk.afterOffset);
    expect(bGap).toBe(aGap);
    rebuiltBefore += bGap;
    rebuiltAfter += aGap;
    bCursor = hunk.beforeOffset;
    aCursor = hunk.afterOffset;
    for (const seg of hunk.segments) {
      if (seg.op === 'equal') {
        rebuiltBefore += seg.text;
        rebuiltAfter += seg.text;
        bCursor += seg.text.length;
        aCursor += seg.text.length;
      } else if (seg.op === 'delete') {
        rebuiltBefore += seg.text;
        bCursor += seg.text.length;
      } else {
        rebuiltAfter += seg.text;
        aCursor += seg.text.length;
      }
    }
  }
  const bTail = before.slice(bCursor);
  const aTail = after.slice(aCursor);
  expect(bTail).toBe(aTail);
  rebuiltBefore += bTail;
  rebuiltAfter += aTail;
  return { rebuiltBefore, rebuiltAfter };
}

describe('PBT: core/text-diff patch reconstruction & context preservation', () => {
  test('diffText hunks bit-for-bit reconstruct before & after and preserve leading blank line context in code mode', () => {
    const lineArb = fc.constantFrom('', 'alpha', 'beta', '가나다', '  indent', 'line with 🌊');
    const docArb = fc.array(lineArb, { maxLength: 10 }).map((lines) => lines.join('\n'));

    fc.assert(
      fc.property(
        docArb,
        docArb,
        fc.constantFrom('prose', 'code') as fc.Arbitrary<'prose' | 'code'>,
        (before, after, mode) => {
          const result = diffText(before, after, mode, { ...TEXT_DIFF_LIMITS, context: 2 });
          if ('omitted' in result) return;
          if (before === after) {
            expect(result.hunks).toEqual([]);
            expect(result.added).toBe(0);
            expect(result.removed).toBe(0);
            return;
          }
          expect(result.hunks.length).toBeGreaterThan(0);
          const { rebuiltBefore, rebuiltAfter } = reconstructFromHunks(before, after, result.hunks);
          expect(rebuiltBefore).toBe(before);
          expect(rebuiltAfter).toBe(after);
        }
      ),
      pbtOptions(120)
    );

    // Explicit check for leading blank line context bug in code mode
    const leadingBlank = diffText('\nfoo\n', '\nbar\n', 'code', {
      ...TEXT_DIFF_LIMITS,
      context: 2,
    });
    expect('hunks' in leadingBlank).toBe(true);
    if ('hunks' in leadingBlank) {
      expect(leadingBlank.hunks[0]?.beforeOffset).toBe(0);
      expect(leadingBlank.hunks[0]?.afterOffset).toBe(0);
      expect(leadingBlank.hunks[0]?.segments[0]).toEqual({ op: 'equal', text: '\n' });
    }
  });

  test('intralineDiff preserves exact reconstruction and never splits surrogate pairs', () => {
    const tokenArb = fc.constantFrom('a', 'b', '한글', '🌊', '😀', ' ', 'x');
    const strArb = fc.array(tokenArb, { minLength: 1, maxLength: 15 }).map((t) => t.join(''));

    fc.assert(
      fc.property(strArb, strArb, (before, after) => {
        const res = intralineDiff(before, after);
        if (!res) return;
        const bText = res.before.map((s) => s.text).join('');
        const aText = res.after.map((s) => s.text).join('');
        expect(bText).toBe(before);
        expect(aText).toBe(after);
        for (const seg of [...res.before, ...res.after]) {
          expect(seg.text.length).toBeGreaterThan(0);
          const hasLoneSurrogate =
            /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(
              seg.text
            );
          expect(hasLoneSurrogate).toBe(false);
        }
      }),
      pbtOptions(100)
    );
  });
});

describe('PBT: core/msgpack round-trip, subarray safety, fuzz crash-freedom & NaN guards', () => {
  test('canonical round-trip across nested structures, binary views, and Unicode strings', () => {
    const valueArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        fc.constant(null),
        fc.boolean(),
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.double({ noNaN: true, noDefaultInfinity: true }).map((n) => (Object.is(n, -0) ? 0 : n)),
        fc.string({ unit: 'grapheme', maxLength: 20 }),
        fc.uint8Array({ maxLength: 16 }),
        fc.array(tie('node'), { maxLength: 5 }),
        fc.dictionary(fc.stringMatching(/^[a-z0-9_]{1,8}$/), tie('node'), { maxKeys: 5 })
      ),
    })).node;

    fc.assert(
      fc.property(valueArb, fc.integer({ min: 0, max: 8 }), (value, pad) => {
        const bytes = pack(value);
        const decoded = unpack(bytes);
        expect(decoded).toEqual(value);
        // Canonical re-encoding
        expect(pack(decoded)).toEqual(bytes);
        // Subarray view with leading/trailing padding bytes
        const padded = new Uint8Array(bytes.byteLength + pad * 2);
        padded.fill(0xff);
        padded.set(bytes, pad);
        const view = padded.subarray(pad, pad + bytes.byteLength);
        expect(unpack(view)).toEqual(value);
      }),
      pbtOptions(100)
    );
  });

  test('fuzz bytes never throw unhandled errors and NaN limits never bypass depth/node/size guards', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        try {
          const decoded = unpack(bytes, { maxDepth: 16, maxNodes: 256, maxByteLength: 64 });
          if (decoded && typeof decoded === 'object') {
            expect(Object.hasOwn(decoded, '__proto__')).toBe(false);
          }
        } catch (error) {
          expect(error).toBeInstanceOf(MessagePackError);
        }
      }),
      pbtOptions(150)
    );

    expect(() => unpack(pack([[[1]]]), { maxDepth: Number.NaN })).toThrow(MessagePackError);
    expect(() => unpack(pack([1, 2, 3]), { maxNodes: Number.NaN })).toThrow(MessagePackError);
    expect(() => unpack(pack([1, 2, 3]), { maxByteLength: Number.NaN })).toThrow(MessagePackError);
    expect(() => pack([[[1]]], { maxDepth: Number.NaN })).toThrow(MessagePackError);
  });
});

describe('PBT: core/source-blocks slice integrity, losslessness & cache validation', () => {
  test('all non-whitespace characters survive splitSourceBlocks even with \\u2028/\\u2029 and inline backtick fences', () => {
    const pieceArb = fc.constantFrom(
      'hello',
      '세계',
      '\n',
      '\r\n',
      '\n\n',
      '\u2028',
      '\u2029',
      '```inline```',
      '```js\ncode\n```',
      '```\n```js\n\ninside\n```',
      '   '
    );
    const docArb = fc.array(pieceArb, { minLength: 1, maxLength: 12 }).map((p) => p.join(''));

    fc.assert(
      fc.property(docArb, (raw) => {
        const blocks = splitSourceBlocks('src-1', raw);
        let prevEnd = -1;
        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i]!;
          expect(block.index).toBe(i);
          expect(block.start).toBeGreaterThanOrEqual(0);
          expect(block.end).toBeGreaterThan(block.start);
          expect(block.end).toBeLessThanOrEqual(raw.length);
          expect(block.text).toBe(raw.slice(block.start, block.end));
          expect(block.text.trim().length).toBeGreaterThan(0);
          if (prevEnd >= 0) expect(block.start).toBeGreaterThan(prevEnd);
          prevEnd = block.end;
        }
        // Losslessness: every non-whitespace char outside blocks must be whitespace
        const covered = new Uint8Array(raw.length);
        for (const block of blocks) {
          for (let k = block.start; k < block.end; k++) covered[k] = 1;
        }
        for (let k = 0; k < raw.length; k++) {
          if (!covered[k]) {
            expect(
              /\s/u.test(raw[k]!),
              `dropped non-ws char at ${k} in ${JSON.stringify(raw)}`
            ).toBe(true);
          }
        }
      }),
      pbtOptions(120)
    );

    // Inline backticks must not open an unclosed fence swallowing following paragraphs
    const inlineFence = splitSourceBlocks('s1', '```foo```\n\nsecond paragraph');
    expect(inlineFence).toHaveLength(2);
    expect(inlineFence[1]!.text).toBe('second paragraph');

    // Warm cache must still enforce validateSourceIdentity and prevent mutation poisoning
    const text = 'Cached paragraph.';
    const hash = sha256Hex(text);
    const first = splitSource({ id: 'src-cache', chatId: 'chat-1', text, hash });
    first.push({ anchor: 'poison', index: 99, start: 0, end: 1, text: 'x' });
    expect(() => splitSource({ id: 'src-cache', chatId: '', text, hash })).toThrow(
      'SOURCE_IDENTITY_INVALID'
    );
    expect(splitSource({ id: 'src-cache', chatId: 'chat-1', text, hash })).toHaveLength(1);
  });
});

describe('PBT: core/anchor-alignment astral, NFD, entity & CBS invariants', () => {
  test('self-alignment recovers exact slices across astral CJK/emoji, NFD Hangul/combining marks, and prototype entities', () => {
    const sampleArb = fc.constantFrom(
      'hello world',
      '\u{20000}hello',
      '😀hello world',
      '😀...!',
      '\u1112\u1161\u11AB글 테스트',
      'cafe\u0301 au lait',
      '&constructor; test',
      'normal 한국어 문장'
    );

    fc.assert(
      fc.property(fc.array(sampleArb, { minLength: 1, maxLength: 4 }), (paragraphs) => {
        // Use unique paragraphs so exact matching is unambiguous
        const unique = paragraphs.map((p, i) => `${p} p${i}`);
        const blocks = unique.map((text, i) => ({ anchor: `b${i}`, text }));
        const runs = unique.map((text, i) => ({
          id: i,
          text,
          blockBreakBefore: i > 0,
        }));
        const aligned = alignBlocksToDomRuns(blocks, runs);
        expect(aligned).toHaveLength(blocks.length);
        for (let i = 0; i < aligned.length; i++) {
          const match = aligned[i]!;
          expect(match.status, `failed to align ${JSON.stringify(unique[i])}`).toBe('matched');
          if (match.status === 'matched') {
            expect(match.startRunId).toBe(i);
            expect(match.endRunId).toBe(i);
            expect(match.startCharOffset).toBeGreaterThanOrEqual(0);
            expect(match.endCharOffset).toBeLessThanOrEqual(runs[i]!.text.length);
            expect(match.startCharOffset).toBeLessThan(match.endCharOffset);
            const sliced = runs[i]!.text.slice(match.startCharOffset, match.endCharOffset);
            expect(sliced).toContain(`p${i}`);
          }
        }
      }),
      pbtOptions(60)
    );

    // Prototype entity must not resolve Object.prototype.constructor
    const entityNorm = normalizeProseForAlignment('&constructor;');
    expect(entityNorm.loose).not.toContain('native code');

    // CBS hint containing $ replacement syntax must be substituted literally (no $` prefix duplication)
    const cbsNorm = normalizeProseForAlignment('prefix {{char}}', { charName: '$`' });
    expect(cbsNorm.compact).toBe('prefix');
    expect(cbsNorm.loose).toBe('prefix $');

    // Punctuation-only excerpt on punctuation-only DOM must reach looseText fallback
    const punctMatch = alignExcerptToDomRuns('...', [
      { id: 0, text: '...', blockBreakBefore: false },
    ]);
    expect(punctMatch).not.toBeNull();
    expect(punctMatch?.startCharOffset).toBe(0);
    expect(punctMatch?.endCharOffset).toBe(3);
  });
});

describe('PBT: core/cbs-analysis partition, range containment & variable refs', () => {
  test('tokens form a contiguous partition and every call range/nameRange stays inside bounds', () => {
    const cbsPieceArb = fc.constantFrom(
      '{{',
      '}}',
      '{#',
      '#}',
      '{{//c}}',
      '::',
      'setvar',
      'getvar',
      '#when',
      '/when',
      '#pure',
      '/pure',
      ':else',
      'var',
      'and',
      'a',
      '#',
      '<char>',
      'text'
    );
    const cbsArb = fc.array(cbsPieceArb, { minLength: 0, maxLength: 14 }).map((p) => p.join(''));

    fc.assert(
      fc.property(cbsArb, (text) => {
        const analysis = analyzeCbs(text);
        // Contiguous partition of [0, text.length]
        let cursor = 0;
        for (const tok of analysis.tokens) {
          expect(tok.from).toBe(cursor);
          expect(tok.to).toBeGreaterThan(tok.from);
          expect(tok.to).toBeLessThanOrEqual(text.length);
          cursor = tok.to;
        }
        expect(cursor).toBe(text.length);

        // Call & nameRange containment
        for (const call of analysis.calls) {
          expect(call.from).toBeGreaterThanOrEqual(0);
          expect(call.to).toBeLessThanOrEqual(text.length);
          expect(call.from).toBeLessThanOrEqual(call.open.from);
          expect(call.open.from).toBeLessThan(call.open.to);
          expect(call.nameRange.from).toBeGreaterThanOrEqual(call.open.to);
          expect(call.nameRange.from).toBeLessThanOrEqual(call.nameRange.to);
          expect(call.nameRange.to).toBeLessThanOrEqual(call.to);
        }
      }),
      pbtOptions(150)
    );

    // Value ending with '#' must not close standard {{...}} as legacy '#}'
    const hashVal = analyzeCbs('{{setvar::color::#}}');
    expect(hashVal.calls[0]?.kind).toBe('call');
    expect(hashVal.references.map((r) => r.name)).toContain('color');

    // #when infix 'and' must preserve both left-hand and right-hand var reads
    const whenBoth = analyzeCbs('{{#when::var::a::and::var::b}}ok{{/when}}');
    expect(whenBoth.references.map((r) => r.name)).toEqual(['a', 'b']);
  });
});

describe('PBT: core/reading-markdown offsets, linear-time inline HTML & streaming stability', () => {
  test('inline formatting escapes text and keeps unmatched tags local to their line', () => {
    const md = createReadingMarkdown('plain');
    expect(md.render('<b>첫 & 둘 <i>골목</i><br />셋</b>')).toContain(
      '<b>첫 &amp; 둘 <i>골목</i><br>셋</b>'
    );
    const mismatch = md.render('<b>왼쪽</i><u>오른쪽</u>');
    expect(mismatch).toContain('&lt;b&gt;');
    expect(mismatch).toContain('&lt;/i&gt;');
    expect(mismatch).toContain('<u>오른쪽</u>');
    expect(md.render('<b>한 줄\n다음 줄</b>')).not.toContain('<b>');
    const deep = md.render('<b>'.repeat(17) + '끝' + '</b>'.repeat(17));
    expect(deep).toContain('<b>'.repeat(16) + '끝' + '</b>'.repeat(16));
    expect(deep.match(/data-reading-literal/gu)).toHaveLength(2);
  });

  test('compileReadingMarkdown always emits valid non-inverted in-bounds prose offsets', () => {
    const pieceArb = fc.constantFrom(
      'a',
      '한글',
      '\n',
      '\n\n',
      '\u2028',
      '\u2029',
      '**b**',
      '`c`',
      '> q\n'
    );
    const mdArb = fc.array(pieceArb, { minLength: 1, maxLength: 14 }).map((p) => p.join(''));

    fc.assert(
      fc.property(mdArb, (text) => {
        const compiled = compileReadingMarkdown(text);
        for (const match of compiled.html.matchAll(
          /data-prose-start="([^"]*)"[^>]*data-prose-end="([^"]*)"/gu
        )) {
          const s = Number(match[1]);
          const e = Number(match[2]);
          expect(Number.isInteger(s), `start=${match[1]} in ${JSON.stringify(text)}`).toBe(true);
          expect(Number.isInteger(e), `end=${match[2]} in ${JSON.stringify(text)}`).toBe(true);
          expect(s).toBeGreaterThanOrEqual(0);
          expect(e).toBeGreaterThanOrEqual(s);
          expect(e).toBeLessThanOrEqual(text.length);
        }
      }),
      pbtOptions(120)
    );

    // Reversed invalid slot must not rewind cursor and duplicate prose
    const reversed = compileReadingMarkdown(
      'abcdef',
      [],
      [],
      [{ id: 's1', start: 4, end: 2, kind: 'invalid' }]
    );
    expect(reversed.html).toContain('abcdef');
    expect(reversed.html.match(/cd/gu)).toHaveLength(1);

    // Linear-time inline HTML scan on 2500 unclosed tags
    const md = createReadingMarkdown('plain');
    const t0 = performance.now();
    md.render('<b>'.repeat(2500));
    expect(performance.now() - t0).toBeLessThan(60);

    // Inline code `<a2ui>` must not stall splitCompletedParagraphBlocks
    const streamed = splitCompletedParagraphBlocks('use `<a2ui>` here\n\nnext para\n\n');
    expect(streamed.blocks).toHaveLength(2);
  });
});

describe('PBT: story-ui-scan partition, round-trip & fence consistency', () => {
  test('scanStoryUi produces exact contiguous partition and preserves inline-backtick fence boundaries', () => {
    const segArb = fc.constantFrom(
      'prose ',
      '\n\n',
      '```inline```',
      '```\ncode\n```',
      '<story-ui><Card title="상태">내용</Card></story-ui>',
      '<story-ui><Frame title="진행중"><Gauge label="HP" value="50"',
      '```uimori-ui\n{"version":2,"markup":"<story-ui><Card/></story-ui>","imageUrls":{"a":"/api/assets/1"}}\n```',
      '```uimori-ui\n{"version":1,"expression":"<a2ui>ok</a2ui>","messages":[]}\n```',
      '`<story-ui>code</story-ui>`'
    );
    const docArb = fc.array(segArb, { minLength: 0, maxLength: 8 }).map((s) => s.join(''));

    fc.assert(
      fc.property(docArb, (text) => {
        for (const streaming of [false, true]) {
          const segments = scanStoryUi(text, { streaming });
          let cursor = 0;
          let rebuilt = '';
          for (const seg of segments) {
            expect(seg.start).toBe(cursor);
            expect(seg.end).toBeGreaterThan(seg.start);
            expect(seg.end).toBeLessThanOrEqual(text.length);
            rebuilt += text.slice(seg.start, seg.end);
            cursor = seg.end;
          }
          expect(cursor).toBe(text.length);
          expect(rebuilt).toBe(text);
        }
      }),
      pbtOptions(120)
    );

    // Encode -> scan -> editableText round-trip (with pinned imageUrls and without)
    const markup = '<story-ui><Card title="상태">내용</Card></story-ui>';
    const encodedRaw = encodeStoryUi(markup);
    expect(encodedRaw).toBe(markup);
    const encodedWithImg = encodeStoryUi(markup, { hero: '/api/assets/hero_1' });
    const scanned = scanStoryUi(encodedWithImg);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]?.kind).toBe('ui');
    expect(storyUiEditableText(encodedWithImg)).toBe(markup);

    // Inline backtick run must not swallow subsequent <story-ui>
    const afterInline = scanStoryUi('```inline```\n\n<story-ui><Badge>hi</Badge></story-ui>');
    expect(afterInline.some((s) => s.kind === 'ui')).toBe(true);
    expect(afterInline.length).toBeGreaterThan(1);

    // Closing fence with trailing spaces must close canonical v2 block
    const trailingSpaces =
      '```uimori-ui\n{"version":2,"markup":"<story-ui><Card/></story-ui>","imageUrls":{"a":"/api/assets/1"}}\n```  \n';
    const trailingRes = scanStoryUi(trailingSpaces);
    expect(trailingRes[0]?.kind).toBe('ui');

    // Legacy v1 fence is classified as legacy without crashing
    const legacyRes = scanStoryUi(
      '```uimori-ui\n{"version":1,"expression":"<a2ui>ok</a2ui>","messages":[]}\n```'
    );
    expect(legacyRes[0]?.kind).toBe('legacy');
  });
});
