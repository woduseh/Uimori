import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { splitSource } from '../core/auxiliary.js';
import { parseStoryboard } from '../core/illustration-storyboard.js';
import {
  extractStoryboardSegments,
  isNonNarrativeBlock,
  splitBlockIntoSubSegments,
} from '../core/prose-segments.js';

function makeSource(text: string) {
  return {
    id: 'scene-seg',
    chatId: 'chat-seg',
    runId: 'run-seg',
    parentRevision: null,
    text,
    hash: createHash('sha256').update(text).digest('hex'),
  };
}

describe('core/prose-segments', () => {
  test('filters non-narrative blocks while keeping narrative paragraphs', () => {
    expect(isNonNarrativeBlock('<style>.card { color: red; }</style>')).toBe(true);
    expect(isNonNarrativeBlock('<thinking>plan next turn</thinking>')).toBe(true);
    expect(isNonNarrativeBlock('<status>HP 100 / MP 50</status>')).toBe(true);
    expect(isNonNarrativeBlock('{{img::mira_happy.webp}}')).toBe(true);
    expect(isNonNarrativeBlock('---')).toBe(true);
    expect(
      isNonNarrativeBlock(
        '```uimori-ui\n{"version":1,"expression":"<a2ui>root=Text(\\"x\\")</a2ui>","messages":[]}\n```'
      )
    ).toBe(true);
    expect(isNonNarrativeBlock('미라는 비가 그친 뒤 창문을 열었다.')).toBe(false);
  });

  test('splits blank-line-free HTML blocks into sub-segments with distinct endExcerpts', () => {
    const html = [
      '<div class="novel-scene">',
      '<p>첫 번째 문단에서 미라는 항구의 젖은 난간에 기대어 서 있었다.</p>',
      '<p>두 번째 문단에서 등대의 푸른 불빛이 안개를 가르며 천천히 돌아갔다.</p>',
      '<p>세 번째 문단에서 유나가 계단을 올라와 미라의 어깨에 코트를 걸쳐 주었다.</p>',
      '</div>',
    ].join('\n');
    const source = makeSource(html);
    const blocks = splitSource(source);
    expect(blocks).toHaveLength(1);

    const segments = extractStoryboardSegments(source);
    expect(segments).toHaveLength(3);
    expect(segments.every((seg) => seg.blockAnchor === blocks[0]!.anchor && seg.isSubBlock)).toBe(
      true
    );
    expect(segments[0]!.endExcerpt).toContain('항구의 젖은 난간에 기대어 서 있었다.');
    expect(segments[1]!.endExcerpt).toContain('안개를 가르며 천천히 돌아갔다.');
    expect(segments[2]!.endExcerpt).toContain('미라의 어깨에 코트를 걸쳐 주었다.');
  });

  test('merges short speaker-label HTML divs with the following dialogue bubble', () => {
    const html =
      '<div class="card"><div class="avatar">미라</div><div class="bubble">안녕, 오늘 밤 바다가 참 조용하지?</div></div>\n<div class="card"><div class="avatar">유나</div><div class="bubble">응, 등대 불빛도 유난히 선명해.</div></div>';
    const parts = splitBlockIntoSubSegments(html);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain('미라');
    expect(parts[0]).toContain('조용하지');
    expect(parts[1]).toContain('유나');
    expect(parts[1]).toContain('선명해');
  });

  test('splits <br><br> separated prose inside one container and preserves code fences / tables', () => {
    const brProse =
      '<div class="box">첫 번째 장면이 조용히 시작된다.<br><br>두 번째 장면에서 창문이 활짝 열린다.<br><br>세 번째 장면에서 별빛이 쏟아진다.</div>';
    expect(splitBlockIntoSubSegments(brProse)).toHaveLength(3);

    const code = '```ts\nconst a = 1;\nconst b = 2;\n```';
    expect(splitBlockIntoSubSegments(code)).toEqual([code]);
  });

  test('parseStoryboard accepts multiple cuts inside one dense HTML block via distinct endExcerpt', () => {
    const html =
      '<div class="scene"><p>미라는 창문을 열고 차가운 새벽 공기를 마셨다.</p>\n<p>유나가 따뜻한 찻잔을 건네며 미소 지었다.</p>\n<p>두 사람은 함께 붉어지는 하늘을 바라보았다.</p></div>';
    const source = makeSource(html);
    const blocks = splitSource(source);
    expect(blocks).toHaveLength(1);

    const parsed = parseStoryboard(
      JSON.stringify({
        heroIndex: 0,
        targets: [
          {
            startAnchor: 's0',
            endAnchor: 's0',
            focus: '창문을 여는 미라',
            visualBrief: 'Mira opening the window at dawn',
            prompt: { prompt: '1girl, window, dawn', caption: '창문을 여는 미라' },
          },
          {
            startAnchor: 's2',
            endAnchor: 's2',
            focus: '붉은 하늘을 보는 두 사람',
            visualBrief: 'Two girls watching sunrise together',
            prompt: { prompt: '2girls, sunrise', caption: '붉은 하늘을 보는 두 사람' },
          },
        ],
      }),
      blocks,
      3,
      'codex',
      false
    );

    expect(parsed.targets).toHaveLength(2);
    expect(parsed.targets[0]!.endAnchor).toBe(blocks[0]!.anchor);
    expect(parsed.targets[1]!.endAnchor).toBe(blocks[0]!.anchor);
    expect(parsed.targets[0]!.endExcerpt).toContain('새벽 공기를 마셨다.');
    expect(parsed.targets[1]!.endExcerpt).toContain('하늘을 바라보았다.');
  });
});
