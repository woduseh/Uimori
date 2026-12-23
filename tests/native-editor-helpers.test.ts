import { describe, expect, test } from 'vitest';
import type { NativeVisualDefinition } from '../core/native-work.js';
import { uniqueMediaSlug } from '../core/package-media.js';
import {
  cleanVisualsRecord,
  nextDocumentId,
  withOptionalTextField,
} from '../web/features/library/native-editor-helpers.js';

describe('uniqueMediaSlug', () => {
  test('returns candidate unchanged when not in existing set', () => {
    expect(uniqueMediaSlug(new Set(), 'theme-bgm')).toBe('theme-bgm');
    expect(uniqueMediaSlug(new Set(['other']), 'theme-bgm')).toBe('theme-bgm');
  });

  test('appends incrementing numeric suffix starting at -2 on collisions', () => {
    expect(uniqueMediaSlug(new Set(['prop']), 'prop')).toBe('prop-2');
    expect(uniqueMediaSlug(new Set(['prop', 'prop-2', 'prop-3']), 'prop')).toBe('prop-4');
  });

  test('fills the first available suffix gap when higher suffixes exist', () => {
    expect(uniqueMediaSlug(new Set(['card', 'card-2', 'card-4']), 'card')).toBe('card-3');
  });
});

describe('cleanVisualsRecord', () => {
  test('returns undefined for undefined or empty visual definitions', () => {
    expect(cleanVisualsRecord(undefined)).toBeUndefined();
    expect(cleanVisualsRecord({})).toBeUndefined();
    expect(
      cleanVisualsRecord({
        guideMd: '   \n\t  ',
        assets: {},
        expressionAliases: {},
        presets: {},
        variants: [],
      })
    ).toBeUndefined();
  });

  test('prunes empty fields while keeping populated fields intact', () => {
    const input: NativeVisualDefinition = {
      guideMd: '  연출 가이드  ',
      defaultDensity: 'subtle',
      assets: {
        hero: { role: 'portrait' },
      },
      expressionAliases: {
        smile: ['미소'],
      },
      presets: {
        night: {
          backdropImageId: 'bg-night',
        },
      },
      variants: [
        {
          when: { field: 'time', equals: 'night' },
          defaultDensity: 'vn',
        },
      ],
    };
    expect(cleanVisualsRecord(input)).toEqual(input);

    const partial = cleanVisualsRecord({
      guideMd: '   ',
      defaultDensity: 'expressive',
      assets: {},
      expressionAliases: {},
      presets: {},
      variants: [],
    });
    expect(partial).toEqual({ defaultDensity: 'expressive' });
  });
});

describe('nextDocumentId', () => {
  test('generates doc_1 for empty list and increments from existing.length + 1', () => {
    expect(nextDocumentId([])).toBe('doc_1');
    expect(nextDocumentId([{ id: 'doc_1' }])).toBe('doc_2');
    expect(nextDocumentId([{ id: 'doc_1' }, { id: 'doc_2' }])).toBe('doc_3');
  });

  test('handles gaps and collisions by starting at existing.length + 1 and skipping taken IDs', () => {
    expect(nextDocumentId([{ id: 'doc_2' }])).toBe('doc_3');
    expect(nextDocumentId([{ id: 'doc_1' }, { id: 'doc_3' }])).toBe('doc_4');
    expect(nextDocumentId([{ id: 'custom' }, { id: 'doc_3' }, { id: 'doc_4' }])).toBe('doc_5');
  });
});

describe('withOptionalTextField', () => {
  test('sets non-empty text without mutating the source record', () => {
    const original: { welcomeMd?: string; proseCraftMd?: string } = {
      proseCraftMd: '문체 원칙',
    };
    const updated = withOptionalTextField(original, 'welcomeMd', '서문');
    expect(updated).toEqual({ proseCraftMd: '문체 원칙', welcomeMd: '서문' });
    expect(original).toEqual({ proseCraftMd: '문체 원칙' });
  });

  test('preserves whitespace-only drafts while typing', () => {
    const original: { welcomeMd?: string } = {};
    const updated = withOptionalTextField(original, 'welcomeMd', '   ');
    expect(updated).toEqual({ welcomeMd: '   ' });
  });

  test('deletes the key when given an empty string', () => {
    const original: { welcomeMd?: string; proseCraftMd?: string } = {
      welcomeMd: '서문',
      proseCraftMd: '문체 원칙',
    };
    const updated = withOptionalTextField(original, 'welcomeMd', '');
    expect(updated).toEqual({ proseCraftMd: '문체 원칙' });
    expect('welcomeMd' in updated).toBe(false);
    expect(original.welcomeMd).toBe('서문');
  });
});
