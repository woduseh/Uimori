import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  alignBlocksToDomRuns,
  alignExcerptToDomRuns,
  normalizeProseForAlignment,
  type DomTextRun,
} from '../core/anchor-alignment.js';
import { splitSource } from '../core/auxiliary.js';

function blocksFrom(text: string) {
  return splitSource({
    id: 'scene-align',
    chatId: 'chat-align',
    text,
    hash: createHash('sha256').update(text).digest('hex'),
  });
}

function runsFrom(parts: string[]): DomTextRun[] {
  return parts.map((text, index) => ({
    id: index,
    text,
    blockBreakBefore: index > 0,
  }));
}

describe('core/anchor-alignment', () => {
  test('aligns paragraphs across CBS substitution, markdown removal, quote styling, and HTML wrappers', () => {
    const raw = [
      '{{char}} quietly opened the frosted window while {{user}} watched.',
      '**“Wait,”** she whispered, touching the *silver lantern* on the sill.',
      '{{img::lantern_glow.webp}}',
      'Rain drummed steadily against the stone courtyard below.',
    ].join('\n\n');
    const blocks = blocksFrom(raw);
    const domRuns = runsFrom([
      'Mira quietly opened the frosted window while Jaeyeon watched.',
      'Mira:',
      '「Wait...」 she whispered, touching the silver lantern on the sill.',
      'Rain drummed steadily against the stone courtyard below.',
    ]);

    const matches = alignBlocksToDomRuns(blocks, domRuns, {
      charName: 'Mira',
      userName: 'Jaeyeon',
    });

    expect(matches[0]).toMatchObject({
      anchor: blocks[0]!.anchor,
      status: 'matched',
      endRunId: 0,
    });
    expect(matches[1]).toMatchObject({
      anchor: blocks[1]!.anchor,
      status: 'matched',
      endRunId: 2,
    });
    expect(matches[2]).toEqual({
      anchor: blocks[2]!.anchor,
      status: 'unmatched',
      reason: 'empty-block',
    });
    expect(matches[3]).toMatchObject({
      anchor: blocks[3]!.anchor,
      status: 'matched',
      endRunId: 3,
    });
  });

  test('keeps monotonic order for repeated short lines and ignores @@move_bottom status blocks', () => {
    const raw = [
      '<status>HP 100 / MP 40 / Location: Harbor</status>',
      '미라는 부두 끝 난간에 기대어 검은 바다를 바라보았다.',
      '"응."',
      '멀리서 등대 불빛이 한 번 길게 스쳐 지나갔다.',
      '"응."',
      '그제야 그녀는 코트 주머니에서 낡은 열쇠를 꺼내 보였다.',
    ].join('\n\n');
    const blocks = blocksFrom(raw);
    const domRuns = runsFrom([
      '미라는 부두 끝 난간에 기대어 검은 바다를 바라보았다.',
      '「응.」',
      '멀리서 등대 불빛이 한 번 길게 스쳐 지나갔다.',
      '「응.」',
      '그제야 그녀는 코트 주머니에서 낡은 열쇠를 꺼내 보였다.',
      'HP 100 / MP 40 / Location: Harbor',
    ]);

    const matches = alignBlocksToDomRuns(blocks, domRuns);
    expect(matches[1]).toMatchObject({ status: 'matched', endRunId: 0 });
    expect(matches[2]).toMatchObject({ status: 'matched', endRunId: 1 });
    expect(matches[3]).toMatchObject({ status: 'matched', endRunId: 2 });
    expect(matches[4]).toMatchObject({ status: 'matched', endRunId: 3 });
    expect(matches[5]).toMatchObject({ status: 'matched', endRunId: 4 });
  });

  test('handles CBS conditional blocks and partial editdisplay rewrites with fuzzy tail matching', () => {
    const raw = [
      '{{#if {{equal::{{getvar::mood}}::warm}}}}그녀가 작은 찻잔을 두 손으로 감싸 쥐고 조용히 웃었다.{{/if}}',
      '창밖에서는 눈송이가 가로등 불빛을 받으며 천천히 내려앉고 있었다. [감정:평온]',
    ].join('\n\n');
    const blocks = blocksFrom(raw);
    const domRuns = runsFrom([
      '그녀가 작은 찻잔을 두 손으로 감싸 쥐고 조용히 웃었다.',
      '창밖에서는 눈송이가 가로등 불빛을 받으며 천천히 내려앉고 있었다.',
    ]);

    const matches = alignBlocksToDomRuns(blocks, domRuns);
    expect(matches[0]).toMatchObject({ status: 'matched', endRunId: 0 });
    expect(matches[1]).toMatchObject({ status: 'matched', endRunId: 1 });
  });

  test('reports deleted metadata blocks honestly as not-in-dom without false placement', () => {
    const raw = [
      '<thinking>Internal chain of thought hidden by editdisplay regex.</thinking>',
      '두 사람은 낡은 서점 문을 밀고 안으로 들어섰다.',
    ].join('\n\n');
    const blocks = blocksFrom(raw);
    const domRuns = runsFrom(['두 사람은 낡은 서점 문을 밀고 안으로 들어섰다.']);

    const matches = alignBlocksToDomRuns(blocks, domRuns);
    expect(matches[0]).toEqual({
      anchor: blocks[0]!.anchor,
      status: 'unmatched',
      reason: 'not-in-dom',
    });
    expect(matches[1]).toMatchObject({ status: 'matched', endRunId: 0 });
  });

  test('pinpoints sub-paragraphs via endExcerpt inside a single blank-line-free HTML block', () => {
    const raw =
      '<div class="scene"><p>첫 번째 문단에서 미라는 창문을 열었다.</p>\n<p>두 번째 문단에서 유리 등불이 푸르게 켜졌다.</p>\n<p>세 번째 문단에서 발소리가 계단을 올라왔다.</p></div>';
    const blocks = blocksFrom(raw);
    expect(blocks).toHaveLength(1);

    const domRuns = runsFrom([
      '첫 번째 문단에서 미라는 창문을 열었다.',
      '두 번째 문단에서 유리 등불이 푸르게 켜졌다.',
      '세 번째 문단에서 발소리가 계단을 올라왔다.',
    ]);

    const hit = alignExcerptToDomRuns('두 번째 문단에서 유리 등불이 푸르게 켜졌다.', domRuns);
    expect(hit).not.toBeNull();
    expect(hit!.endRunId).toBe(1);

    const aligned = alignBlocksToDomRuns(
      [{ ...blocks[0]!, endExcerpt: '첫 번째 문단에서 미라는 창문을 열었다.' }],
      domRuns
    );
    expect(aligned[0]).toMatchObject({
      status: 'matched',
      endRunId: 0,
      strategy: 'excerpt',
    });
  });

  test('strips Story UI fenced and a2ui payloads from alignment text', () => {
    const normalized = normalizeProseForAlignment(
      '서사 문장.\n```uimori-ui\n{"version":1,"expression":"<a2ui>root=Text(\\"UI\\")</a2ui>","messages":[]}\n```'
    );
    expect(normalized.compact).toBe('서사문장');
  });
});
