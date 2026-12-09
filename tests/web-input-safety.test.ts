import { describe, expect, test } from 'vitest';
import { isSceneFindReplaceShortcut } from '../web/features/reader/SceneTextEditor.js';
import {
  normalizeDelimitedItems,
  parseDelimitedList,
  resolveDelimitedDisplayValue,
} from '../web/ui/DelimitedListInput.js';

describe('DelimitedListInput helpers', () => {
  test('parses Korean spaced phrases across comma, fullwidth comma, and slash separators', () => {
    expect(parseDelimitedList('큰 언니, 린，  작은 형 ', /[,，]/u)).toEqual([
      '큰 언니',
      '린',
      '작은 형',
    ]);
    expect(parseDelimitedList('그건 좀 아니지 / 설마 / ', '/')).toEqual(['그건 좀 아니지', '설마']);
    expect(parseDelimitedList(' , , ', /[,，]/u)).toEqual([]);
  });

  test('preserves trailing spaces and delimiters while typing and resets when value changes externally', () => {
    const typingSpace = { text: '큰 ', parsed: parseDelimitedList('큰 ') };
    expect(resolveDelimitedDisplayValue(['큰'], typingSpace)).toBe('큰 ');

    const typingDelimiter = { text: '큰 언니, ', parsed: parseDelimitedList('큰 언니, ') };
    expect(resolveDelimitedDisplayValue(['큰 언니'], typingDelimiter)).toBe('큰 언니, ');

    const typingSlash = {
      text: '그건 좀 아니지 / ',
      parsed: parseDelimitedList('그건 좀 아니지 / ', '/'),
    };
    expect(resolveDelimitedDisplayValue(['그건 좀 아니지'], typingSlash, ' / ')).toBe(
      '그건 좀 아니지 / '
    );

    // External update (e.g., server refresh or reset) drops stale local draft.
    expect(resolveDelimitedDisplayValue(['새 별칭'], typingDelimiter)).toBe('새 별칭');
    expect(resolveDelimitedDisplayValue(['큰 언니', '린'], null)).toBe('큰 언니, 린');
    expect(normalizeDelimitedItems(undefined)).toEqual([]);
  });
});

describe('isSceneFindReplaceShortcut', () => {
  const base = {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    code: 'KeyH',
    key: 'h',
  };

  test('matches Ctrl+H and Cmd+H even under Korean IME layout where key is ㅗ or Process', () => {
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, key: 'ㅗ' })).toBe(true);
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, key: 'Process' })).toBe(true);
    expect(isSceneFindReplaceShortcut({ ...base, metaKey: true, key: 'H' })).toBe(true);
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, code: '', key: 'h' })).toBe(true);
  });

  test('ignores unmodified H, Alt/Shift combinations, and other keys', () => {
    expect(isSceneFindReplaceShortcut(base)).toBe(false);
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, altKey: true })).toBe(false);
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isSceneFindReplaceShortcut({ ...base, ctrlKey: true, code: 'KeyF', key: 'f' })).toBe(
      false
    );
  });
});
