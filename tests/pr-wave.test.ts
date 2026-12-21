import { describe, expect, test } from 'vitest';
import {
  buildTrainPrBody,
  detectHunkOverlaps,
  mapUnrunBrowserDomains,
  parseDiffHunks,
  summarizeChecks,
} from '../scripts/pr-wave.mjs';

describe('pr-wave helpers', () => {
  test('parseDiffHunks extracts per-file line intervals and detectHunkOverlaps distinguishes real collisions from disjoint gaps', () => {
    const diffA = [
      'diff --git a/web/a.ts b/web/a.ts',
      '--- a/web/a.ts',
      '+++ b/web/a.ts',
      '@@ -10,4 +10,6 @@',
      ' line',
      'diff --git a/web/b.ts b/web/b.ts',
      '--- a/web/b.ts',
      '+++ b/web/b.ts',
      '@@ -100,5 +100,5 @@',
      ' line',
    ].join('\n');

    const diffB = [
      'diff --git a/web/a.ts b/web/a.ts',
      '--- a/web/a.ts',
      '+++ b/web/a.ts',
      '@@ -12,3 +12,4 @@',
      ' conflict',
      'diff --git a/web/b.ts b/web/b.ts',
      '--- a/web/b.ts',
      '+++ b/web/b.ts',
      '@@ -140,2 +140,2 @@',
      ' far away',
    ].join('\n');

    const map = new Map([
      [101, parseDiffHunks(diffA)],
      [102, parseDiffHunks(diffB)],
    ]);
    const overlaps = detectHunkOverlaps(map, 3);
    expect(overlaps).toEqual([
      {
        file: 'web/a.ts',
        prs: [101, 102],
        pairs: [{ left: 101, right: 102, conflicting: true, gap: 0 }],
      },
      {
        file: 'web/b.ts',
        prs: [101, 102],
        pairs: [{ left: 101, right: 102, conflicting: false, gap: 36 }],
      },
    ]);
  });

  test('summarizeChecks classifies quality pass, pending, and fail cleanly', () => {
    expect(
      summarizeChecks([
        { name: 'quality', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'browser', status: 'COMPLETED', conclusion: 'SKIPPED' },
      ])
    ).toEqual({ quality: 'pass', passed: ['quality'], pending: [], failed: [] });

    expect(summarizeChecks([{ name: 'quality', status: 'IN_PROGRESS', conclusion: '' }])).toEqual({
      quality: 'pending',
      passed: [],
      pending: ['quality'],
      failed: [],
    });

    expect(
      summarizeChecks([{ name: 'quality', status: 'COMPLETED', conclusion: 'FAILURE' }])
    ).toEqual({ quality: 'fail', passed: [], pending: [], failed: ['quality:FAILURE'] });
  });

  test('mapUnrunBrowserDomains excludes browser-smoke specs and surfaces domain-mapped unrun E2E suites', () => {
    const featureMap = {
      presets: { 'browser-smoke': { specs: ['tests/browser.spec.ts'] } },
      domains: {
        providers: { specs: [{ file: 'tests/provider-management-browser.spec.ts' }] },
        illustration: { specs: [{ file: 'tests/illustration-browser.spec.ts' }] },
        risu: { specs: [{ file: 'tests/risu-import-browser.spec.ts' }] },
      },
    };
    expect(
      mapUnrunBrowserDomains(
        [
          'tests/browser.spec.ts',
          'tests/provider-management-browser.spec.ts',
          'web/features/illustration/IllustrationStrip.tsx',
          'server/risu/risu-import.ts',
        ],
        featureMap
      )
    ).toEqual(['illustration', 'providers', 'risu']);
  });

  test('buildTrainPrBody formats Closes lines for every included PR', () => {
    const body = buildTrainPrBody([
      { number: 565, title: 'SMIL allowlist' },
      { number: 572, title: 'Cancelled prose salvage' },
    ]);
    expect(body).toContain('- Closes #565: SMIL allowlist');
    expect(body).toContain('- Closes #572: Cancelled prose salvage');
  });
});
