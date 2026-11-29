import { expect, test } from 'vitest';
import { diffText, intralineDiff, type TextDiff } from '../core/text-diff.js';

function reconstructAfter(before: string, diff: Extract<TextDiff, { hunks: unknown }>): string {
  let cursor = 0;
  let result = '';
  for (const hunk of diff.hunks) {
    result += before.slice(cursor, hunk.beforeOffset);
    let consumed = hunk.beforeOffset;
    for (const seg of hunk.segments) {
      if (seg.op === 'equal') {
        expect(before.slice(consumed, consumed + seg.text.length)).toBe(seg.text);
        consumed += seg.text.length;
        result += seg.text;
      } else if (seg.op === 'delete') {
        expect(before.slice(consumed, consumed + seg.text.length)).toBe(seg.text);
        consumed += seg.text.length;
      } else {
        result += seg.text;
      }
    }
    cursor = consumed;
  }
  result += before.slice(cursor);
  return result;
}

test('diffText reconstructs edited prose and code accurately across insertions, deletions and moves', () => {
  const beforeProse = [
    '고서관의 아침은 언제나 종이 냄새로 시작된다.\n',
    '재영은 서가 사이를 천천히 걸으며 먼지를 털어냈다.\n',
    '오래된 양피지 사이에서 붉은 리본이 떨어졌다.\n',
    '창밖에서는 트리니티의 종소리가 울려 퍼졌다.\n',
  ].join('');
  const afterProse = [
    '고서관의 아침은 언제나 종이 냄새로 시작된다.\n',
    '재연은 서가 사이를 천천히 걸으며 먼지를 털어냈다.\n',
    '창밖에서는 트리니티의 종소리가 울려 퍼졌다.\n',
    '우이는 조용히 새 책갈피를 끼워 넣었다.\n',
  ].join('');

  const prose = diffText(beforeProse, afterProse, 'prose');
  expect('omitted' in prose).toBe(false);
  if ('omitted' in prose) return;
  expect(reconstructAfter(beforeProse, prose)).toBe(afterProse);

  const beforeCode = Array.from({ length: 120 }, (_, i) => `const line_${i} = ${i};`).join('\n');
  const afterCode = Array.from({ length: 120 }, (_, i) =>
    i % 17 === 0 ? `const line_${i} = ${i * 10};` : `const line_${i} = ${i};`
  ).join('\n');
  const code = diffText(beforeCode, afterCode, 'code');
  expect('omitted' in code).toBe(false);
  if ('omitted' in code) return;
  expect(reconstructAfter(beforeCode, code)).toBe(afterCode);
});

test('diffText handles 250k-char manuscript with 300 scattered replacements within 50ms without omission', () => {
  const paragraphCount = 4_000;
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  for (let i = 0; i < paragraphCount; i++) {
    const base = `제${i + 1}장 기록: 고서관의 등불 아래에서 사서는 빛바랜 원고를 넘기며 각 구절의 호흡과 여백을 차분히 가다듬었다.`;
    if (i % 13 === 0 && i < 3_900) {
      beforeLines.push(`${base} 재영이 말했다.\n`);
      afterLines.push(`${base} 재연이 말했다.\n`);
    } else {
      beforeLines.push(`${base}\n`);
      afterLines.push(`${base}\n`);
    }
  }
  const before = beforeLines.join('');
  const after = afterLines.join('');
  expect(before.length).toBeGreaterThan(250_000);

  const started = performance.now();
  const result = diffText(before, after, 'prose', {
    maxInputLength: 400_000,
    maxEdits: 2_000,
    maxOutputLength: 100_000,
    timeoutMs: 50,
  });
  const elapsed = performance.now() - started;

  expect('omitted' in result).toBe(false);
  if ('omitted' in result) return;
  expect(result.added).toBe(300);
  expect(result.removed).toBe(300);
  expect(elapsed).toBeLessThan(50);
  expect(reconstructAfter(before, result)).toBe(after);
});

test('intralineDiff preserves surrogate pairs cleanly', () => {
  const diff = intralineDiff('안녕 📚 고서관에서 만나요', '안녕 📖 고서관에서 만나요');
  expect(diff).not.toBeNull();
  if (!diff) return;
  expect(diff.before.map((s) => s.text).join('')).toBe('안녕 📚 고서관에서 만나요');
  expect(diff.after.map((s) => s.text).join('')).toBe('안녕 📖 고서관에서 만나요');
});
