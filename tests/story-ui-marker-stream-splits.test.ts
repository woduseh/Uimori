import { describe, expect, test } from 'vitest';
import { createStoryUiMarkerStreamFilter } from '#story-ui';

const PREFIX = 'UIMORI_UI_TRANSLATION';
const CUSTOM = `${PREFIX}_X`;

const samples: { name: string; prefix: string; text: string }[] = [
  {
    name: 'two markers between prose with a literal "<"',
    prefix: PREFIX,
    text: `미라 <${PREFIX}_0>["상태","준비"]</${PREFIX}_0> x < y <${PREFIX}_12>["벨"]</${PREFIX}_12> 끝<`,
  },
  {
    name: 'lookalike tags, a stray close tag and a truncated tag at the end',
    prefix: PREFIX,
    text: `<b>굵게</b> <${PREFIX}_x> </${PREFIX}_3> <${PREFIX}_7]> 꼬리 <${PREFIX.slice(0, 12)}`,
  },
  {
    name: 'a custom prefix next to a default-prefix tag that is ordinary text for it',
    prefix: CUSTOM,
    text: `앞 <${PREFIX}_0>보임</${PREFIX}_0> <${CUSTOM}_1>["숨김"]</${CUSTOM}_1> 뒤`,
  },
  {
    name: 'a marker left open at the end of the response',
    prefix: CUSTOM,
    text: `본문 🙂 <${CUSTOM}_0>["비밀`,
  },
];

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function publicProjection(text: string, prefix: string) {
  const name = `${escapeRegExp(prefix)}_\\d+`;
  return text
    .replace(new RegExp(`<(${name})>[\\s\\S]*?(?:</\\1>|$)`, 'gu'), '')
    .replace(new RegExp(`</?${name}>`, 'gu'), '');
}

function couldStillBecomeTag(withheld: string, prefix: string) {
  if (!withheld) return true;
  return [`<${prefix}_`, `</${prefix}_`].some((head) =>
    withheld.length <= head.length
      ? head.startsWith(withheld)
      : withheld.startsWith(head) && /^\d+$/u.test(withheld.slice(head.length))
  );
}

function streamThrough(text: string, prefix: string, cuts: number[]) {
  const filter = createStoryUiMarkerStreamFilter(prefix);
  const boundaries = [0, ...cuts, text.length];
  let emitted = '';
  const accept = (next: { text: string; offset: number } | null, consumed: string) => {
    if (next) {
      expect(next.text, 'an emitted delta is never empty').not.toBe('');
      expect(next.offset, 'offsets are contiguous').toBe(emitted.length + next.text.length);
      emitted += next.text;
    }
    const seen = publicProjection(consumed, prefix);
    expect(
      seen.startsWith(emitted),
      `emitted ${JSON.stringify(emitted)} must be a prefix of the public text ${JSON.stringify(seen)}`
    ).toBe(true);
    expect(
      couldStillBecomeTag(seen.slice(emitted.length), prefix),
      `only a possible marker tag may be withheld, not ${JSON.stringify(seen.slice(emitted.length))}`
    ).toBe(true);
  };
  for (let index = 1; index < boundaries.length; index++) {
    const delta = text.slice(boundaries[index - 1], boundaries[index]);
    accept(filter.push(delta), text.slice(0, boundaries[index]));
  }
  const tail = filter.flush();
  if (tail) {
    expect(tail.offset).toBe(emitted.length + tail.text.length);
    emitted += tail.text;
  }
  expect(emitted, 'after flush the reader has the whole public text').toBe(
    publicProjection(text, prefix)
  );
}

describe.each(samples)('Story UI marker stream filter: $name', ({ text, prefix }) => {
  test('one split at every position', () => {
    for (let cut = 1; cut < text.length; cut++) streamThrough(text, prefix, [cut]);
  });

  test('two splits at every pair of positions', () => {
    for (let first = 1; first < text.length; first++)
      for (let second = first + 1; second < text.length; second++)
        streamThrough(text, prefix, [first, second]);
  });

  test('every character its own delta', () => {
    streamThrough(
      text,
      prefix,
      Array.from({ length: text.length - 1 }, (_, index) => index + 1)
    );
  });
});
