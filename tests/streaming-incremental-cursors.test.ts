import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  advanceParagraphBlockCursor,
  createParagraphBlockCursor,
  splitCompletedParagraphBlocks,
} from '../core/reading-markdown.js';
import * as storyUiMarkup from '../packages/story-ui/src/story-ui-markup.js';
import {
  advanceStoryUiScanCursor,
  createStoryUiScanCursor,
  encodeStoryUi,
  scanStoryUi,
} from '#story-ui/scan';
import { thoughtTail } from '../web/features/reader/StreamingResponse.js';

function referenceThoughtTail(thought: string): string {
  const plain = thought.replaceAll('**', '').trim();
  if (plain.length <= 600) return plain;
  const tail = plain.slice(-600);
  const start = tail.search(/\s/u);
  return '…' + tail.slice(start < 0 ? 0 : start).trimStart();
}

describe('incremental paragraph block cursor', () => {
  it('matches splitCompletedParagraphBlocks across chunk-by-chunk streams with fences, inline code, CRLF, and Story UI', () => {
    const sample = [
      '첫 번째 문단입니다.\r\n\r\n',
      '인라인 코드 `<story-ui>`와 `<a2ui>`는 분할을 막지 않습니다.\n\n',
      '```ts\nconst x = 1;\n\nconst y = 2;\n```\n\n',
      '~~~md\n물결 펜스 내부\n\n빈 줄 포함\n~~~\n\n',
      '```inline``` 한 줄 인라인 백틱\n\n',
      '<story-ui style="tactical">\n  <Frame title="브리핑">\n\n    <Text>빈 줄 포함 UI</Text>\n  </Frame>\n</story-ui>\n\n',
      '<a2ui>\nlegacy = Text("구버전")\n\n계속\n</a2ui>\n\n',
      '   \t \n',
      '마지막 진행 중 문단',
    ].join('');

    for (const step of [1, 7, 29]) {
      let cursor = createParagraphBlockCursor();
      for (let end = 0; end <= sample.length; end += step) {
        const prefix = sample.slice(0, end);
        const prevBlocks = cursor.blocks;
        cursor = advanceParagraphBlockCursor(cursor, prefix);
        const expected = splitCompletedParagraphBlocks(prefix);
        expect(cursor.blocks).toEqual(expected.blocks);
        expect(cursor.pending).toBe(expected.pending);
        if (cursor.blocks.length === prevBlocks.length && prevBlocks.length > 0) {
          expect(cursor.blocks).toBe(prevBlocks);
        }
      }
      // Final full string
      cursor = advanceParagraphBlockCursor(cursor, sample);
      const expectedFull = splitCompletedParagraphBlocks(sample);
      expect(cursor.blocks).toEqual(expectedFull.blocks);
      expect(cursor.pending).toBe(expectedFull.pending);
    }
  });

  it('falls back to a full scan when text shrinks or diverges from the prior prefix', () => {
    let cursor = advanceParagraphBlockCursor(null, '첫 문단\n\n둘째 문단\n\n셋째');
    expect(cursor.blocks).toEqual(['첫 문단\n\n', '둘째 문단\n\n']);
    expect(cursor.pending).toBe('셋째');

    // Identical text returns same cursor reference
    const same = advanceParagraphBlockCursor(cursor, cursor.text);
    expect(same).toBe(cursor);

    // Shrink
    cursor = advanceParagraphBlockCursor(cursor, '첫 문단\n\n');
    expect(cursor.blocks).toEqual(['첫 문단\n\n']);
    expect(cursor.pending).toBe('');

    // Non-prefix replacement (same length)
    cursor = advanceParagraphBlockCursor(cursor, '바뀐 문단\n\n');
    expect(cursor.blocks).toEqual(['바뀐 문단\n\n']);
    expect(cursor.pending).toBe('');
  });
});

describe('incremental Story UI scan cursor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches stateless scanStoryUi across chunk-by-chunk streams with fences, backticks, <story-ui>, <a2ui>, and v2 fences', () => {
    const encodedV2 = encodeStoryUi('<story-ui><Badge>저장됨</Badge></story-ui>', {
      hero: '/api/assets/hero_1',
    });
    const sample = [
      '도입 문단입니다.\n\n',
      '<story-ui style="tactical">\n  <Frame title="상태">\n    <Text>진행 중</Text>\n  </Frame>\n</story-ui>\n\n',
      '중간 서술과 `인라인 <story-ui><Text>무시</Text></story-ui> 코드` 그리고 \\`<story-ui><Text>이스케이프 뒤 실제 UI</Text></story-ui>\n\n',
      '```md\n펜스 안의 <story-ui><Text>코드</Text></story-ui>\n\n빈 줄 뒤에도 펜스 안\n```\n\n',
      '~~~txt\n물결 펜스 <story-ui><Text>무시</Text></story-ui>\n~~~\n\n',
      '<a2ui attr="v1">\nold block\n</a2ui>\n\n',
      `${encodedV2}\n\n`,
      '마지막 문단.',
    ].join('');

    for (const step of [1, 11, 37]) {
      let cursor = createStoryUiScanCursor();
      for (let end = 0; end <= sample.length; end += step) {
        const prefix = sample.slice(0, end);
        cursor = advanceStoryUiScanCursor(cursor, prefix, { streaming: true });
        const expected = scanStoryUi(prefix, { streaming: true });
        expect(cursor.segments).toEqual(expected);
      }
      // Transition from streaming: true to streaming: false
      const settledCursor = advanceStoryUiScanCursor(cursor, sample, { streaming: false });
      expect(settledCursor.segments).toEqual(scanStoryUi(sample, { streaming: false }));
    }
  });

  it('handles an inline backtick span or multi-line <a2ui> closing after earlier chunks', () => {
    // 1) Unclosed backtick before <story-ui> that later closes on the same paragraph
    const backtickSteps = [
      '앞 문단\n\n`코드 시작 ',
      '앞 문단\n\n`코드 시작 <story-ui><Text>임시</Text></story-ui>',
      '앞 문단\n\n`코드 시작 <story-ui><Text>임시</Text></story-ui> 끝`',
      '앞 문단\n\n`코드 시작 <story-ui><Text>임시</Text></story-ui> 끝`\n\n<story-ui><Text>진짜</Text></story-ui>',
    ];
    let cursor = createStoryUiScanCursor();
    for (const step of backtickSteps) {
      cursor = advanceStoryUiScanCursor(cursor, step, { streaming: true });
      expect(cursor.segments).toEqual(scanStoryUi(step, { streaming: true }));
    }

    // 2) Multi-line <a2ui attr=\n\n> whose closing > arrives after a blank line
    const a2uiSteps = [
      '서문\n\n<a2ui attr="1"\n\n',
      '서문\n\n<a2ui attr="1"\n\n>body</a2ui>\n\n후문',
    ];
    cursor = createStoryUiScanCursor();
    for (const step of a2uiSteps) {
      cursor = advanceStoryUiScanCursor(cursor, step, { streaming: true });
      expect(cursor.segments).toEqual(scanStoryUi(step, { streaming: true }));
    }
  });

  it('preserves committed segment references across trailing prose appends and falls back on prefix replacement', () => {
    const initial =
      '서문.\n\n<story-ui><Frame title="카드"><Text>내용</Text></Frame></story-ui>\n\n이어지는 문단';
    let cursor = advanceStoryUiScanCursor(null, initial, { streaming: true });
    const firstProse = cursor.segments[0];
    const firstUi = cursor.segments[1];
    expect(firstUi?.kind).toBe('ui');
    if (firstUi?.kind === 'ui') {
      expect(firstUi.streaming).toBe(true);
    }

    const appended = `${initial} 추가 문장.\n\n새 문단`;
    cursor = advanceStoryUiScanCursor(cursor, appended, { streaming: true });
    expect(cursor.segments[0]).toBe(firstProse);
    expect(cursor.segments[1]).toBe(firstUi);
    expect(cursor.segments).toEqual(scanStoryUi(appended, { streaming: true }));

    // Non-prefix replacement falls back cleanly
    const replaced = appended.replace('서문.', '수정.');
    cursor = advanceStoryUiScanCursor(cursor, replaced, { streaming: true });
    expect(cursor.segments).toEqual(scanStoryUi(replaced, { streaming: true }));
    expect(cursor.segments[0]).not.toBe(firstProse);
  });

  it('hits parsedBlockCache for closed <story-ui> blocks during streaming and does not reparse on trailing appends', () => {
    const uniqueId = `cache-regression-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const closedBlock = `<story-ui><Frame title="${uniqueId}"><Text>완료된 카드</Text></Frame></story-ui>`;
    const parseSpy = vi.spyOn(storyUiMarkup, 'parseStoryUiMarkup');

    // 1) Stateless scanStoryUi with streaming: true parses the closed block once, then hits parsedBlockCache
    const first = scanStoryUi(`서문\n\n${closedBlock}\n\n초기 본문`, { streaming: true });
    expect(first[1]?.kind).toBe('ui');
    if (first[1]?.kind === 'ui') {
      expect(first[1].streaming).toBe(true);
    }
    expect(parseSpy).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 10; i++) {
      const next = scanStoryUi(`서문\n\n${closedBlock}\n\n초기 본문 ${i}`, { streaming: true });
      expect(next[1]?.kind).toBe('ui');
      if (next[1]?.kind === 'ui') {
        expect(next[1].streaming).toBe(true);
        if (first[1]?.kind === 'ui') {
          expect(next[1].doc).toBe(first[1].doc);
        }
      }
    }
    // Still parsed only once — all subsequent streaming frames hit parsedBlockCache
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // Transition to finished (streaming: false) also hits parsedBlockCache without reparsing
    const settled = scanStoryUi(`서문\n\n${closedBlock}\n\n초기 본문 10`, { streaming: false });
    expect(settled[1]?.kind).toBe('ui');
    if (settled[1]?.kind === 'ui') {
      expect(settled[1].streaming).toBeUndefined();
    }
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('thoughtTail', () => {
  it('matches full-string reference output while bounding scans on long reasoning strings', () => {
    const cases = [
      '',
      '짧은 **생각** 요약',
      '   **강조**만 있는 문장   ',
      `${'긴 생각 문장입니다. '.repeat(200)}**결론** 부분입니다.`,
      `${'**'.repeat(1500)}짧은 꼬리`,
      `${'앞부분 '.repeat(600)}${'**강조된 단어** '.repeat(80)}   `,
    ];
    for (const input of cases) {
      expect(thoughtTail(input)).toBe(referenceThoughtTail(input));
    }
  });
});
