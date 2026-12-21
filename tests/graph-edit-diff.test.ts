import { describe, expect, test } from 'vitest';
import {
  adoptNonDirtyServerFields,
  makeUniqueSlug,
} from '../web/features/library/graph-edit-diff.js';

describe('makeUniqueSlug', () => {
  test('returns base slug directly when not taken', () => {
    expect(makeUniqueSlug('seoha', new Set(['yujin']))).toBe('seoha');
  });

  test('appends incrementing numeric suffix when base slug is taken', () => {
    expect(makeUniqueSlug('seoha', new Set(['seoha']))).toBe('seoha-2');
    expect(makeUniqueSlug('seoha', new Set(['seoha', 'seoha-2']))).toBe('seoha-3');
  });

  test('truncates long base slugs to 94 characters before appending numeric suffix', () => {
    const longBase = 'a'.repeat(100);
    const result = makeUniqueSlug(longBase, new Set([longBase]));
    expect(result).toBe(`${'a'.repeat(94)}-2`);
    expect(result.length).toBeLessThanOrEqual(100);
  });

  test('falls back to random UUID suffix when suffixes 2..999 are all taken', () => {
    const taken = new Set<string>(['dup']);
    for (let i = 2; i < 1000; i++) {
      taken.add(`dup-${i}`);
    }
    const result = makeUniqueSlug('dup', taken);
    expect(result).toMatch(/^dup-[0-9a-f]{8}$/u);
    expect(taken.has(result)).toBe(false);
  });
});

describe('adoptNonDirtyServerFields', () => {
  type SampleDraft = {
    id: string;
    name: string;
    summaryMd: string;
    notes: string;
    meta: { a?: string; b?: string };
  };
  type SampleServer = {
    id: string;
    name: string;
    summaryMd: string;
    notes: string;
    meta: { a?: string; b?: string };
  };
  type Field = 'name' | 'summaryMd' | 'notes' | 'meta';

  function applyField(draft: SampleDraft, field: Field, source: SampleServer): SampleDraft {
    switch (field) {
      case 'name':
        return { ...draft, name: source.name };
      case 'summaryMd':
        return { ...draft, summaryMd: source.summaryMd };
      case 'notes':
        return { ...draft, notes: source.notes };
      case 'meta':
        return { ...draft, meta: { ...source.meta } };
    }
  }

  test('adopts server values for non-dirty fields while keeping dirty local fields', () => {
    const currentDraft: SampleDraft = {
      id: 'e1',
      name: '로컬 이름',
      summaryMd: '기존 요약',
      notes: '로컬 메모',
      meta: { a: '1' },
    };
    const latest: SampleServer = {
      id: 'e1',
      name: '서버 이름',
      summaryMd: '서버 최신 요약',
      notes: '서버 최신 메모',
      meta: { a: '1', b: '2' },
    };

    const merged = adoptNonDirtyServerFields({
      currentDraft,
      fields: ['name', 'summaryMd', 'notes', 'meta'] as const,
      dirtyFields: new Set(['name', 'notes']),
      latest,
      applyField,
    });

    expect(merged).toEqual({
      id: 'e1',
      name: '로컬 이름',
      summaryMd: '서버 최신 요약',
      notes: '로컬 메모',
      meta: { a: '1', b: '2' },
    });
    // Does not mutate currentDraft
    expect(currentDraft.summaryMd).toBe('기존 요약');
  });

  test('supports mergeSpecialField override and falls back when returning undefined', () => {
    const currentDraft: SampleDraft = {
      id: 'e1',
      name: '로컬 이름',
      summaryMd: '기존 요약',
      notes: '기존 메모',
      meta: { a: 'local-a' },
    };
    const latest: SampleServer = {
      id: 'e1',
      name: '서버 이름',
      summaryMd: '서버 요약',
      notes: '서버 메모',
      meta: { a: 'server-a', b: 'server-b' },
    };

    const merged = adoptNonDirtyServerFields({
      currentDraft,
      fields: ['name', 'summaryMd', 'notes', 'meta'] as const,
      dirtyFields: new Set(['name', 'meta']),
      latest,
      applyField,
      mergeSpecialField: (draft, field, dirtyFields, serverLatest) => {
        if (field !== 'meta') return undefined;
        return {
          ...draft,
          meta: dirtyFields.has('meta')
            ? { ...serverLatest.meta, ...draft.meta }
            : { ...serverLatest.meta },
        };
      },
    });

    expect(merged).toEqual({
      id: 'e1',
      name: '로컬 이름',
      summaryMd: '서버 요약',
      notes: '서버 메모',
      meta: { a: 'local-a', b: 'server-b' },
    });
  });
});
