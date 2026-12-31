import { describe, expect, test } from 'vitest';
import { readFeatureMap, suggestedBrowserChecks } from '../scripts/feature-map.mjs';
import {
  buildTrainPrBody,
  detectHunkOverlaps,
  mapUnrunBrowserDomains,
  parseDiffHunks,
  planWaveMerge,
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

  test('a wave merge needs a unique successful quality check and pins its inspected head', () => {
    const ok = { name: 'quality', status: 'COMPLETED', conclusion: 'SUCCESS' };
    const failed = { ...ok, conclusion: 'FAILURE' };
    const pr = {
      number: 42,
      headRefOid: 'a'.repeat(40),
      mergeable: 'MERGEABLE',
      statusCheckRollup: [ok],
    };
    expect(planWaveMerge(pr)).toEqual({
      args: [
        'pr',
        'merge',
        '42',
        '--squash',
        '--match-head-commit',
        pr.headRefOid,
        '--delete-branch',
      ],
    });
    for (const checks of [
      [ok, failed],
      [failed, ok],
      [ok, ok],
      [{ ...ok, conclusion: 'NEUTRAL' }],
      [{ ...ok, conclusion: 'SKIPPED' }],
      [{ ...ok, status: undefined }],
    ]) {
      expect(summarizeChecks(checks).quality).toBe('fail');
      expect(planWaveMerge({ ...pr, statusCheckRollup: checks })).not.toHaveProperty('args');
    }
    expect(planWaveMerge({ ...pr, headRefOid: undefined })).not.toHaveProperty('args');
    expect(planWaveMerge({ ...pr, statusCheckRollup: [] })).toEqual({});
    expect(planWaveMerge({ ...pr, statusCheckRollup: [{ ...ok, status: 'IN_PROGRESS' }] })).toEqual(
      {}
    );
  });

  test('only a complete smoke matrix covers explicitly changed smoke specs', () => {
    const smoke = ['1/2', '2/2'].map((shard) => ({
      name: `browser-smoke (${shard})`,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    }));
    const featureMap = {
      presets: { 'browser-smoke': { specs: ['tests/browser.spec.ts'] } },
      domains: {
        chat: { specs: [{ file: 'tests/browser.spec.ts' }] },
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
          'web/features/illustration/useIllustrationLayout.ts',
          'server/risu/risu-import.ts',
        ],
        featureMap,
        smoke
      )
    ).toEqual(['illustration', 'providers', 'risu']);
    for (const checks of [
      [],
      smoke.slice(1),
      smoke.map((item) => ({ ...item, conclusion: 'SKIPPED' })),
    ]) {
      expect(mapUnrunBrowserDomains(['tests/browser.spec.ts'], featureMap, checks)).toEqual([
        'chat',
      ]);
    }
  });

  test('audit and fast checks share source hints while keeping private and HTTPS suites separate', () => {
    const map = readFeatureMap();
    for (const file of ['server/push-service.ts', 'web/public/sw.js', 'web/lib/pwa.ts']) {
      expect(mapUnrunBrowserDomains([file], map)).toEqual(['push']);
      const spec = 'tests/push-browser.spec.ts';
      const { runnable, selfHost } = suggestedBrowserChecks([file], [spec], map);
      expect(runnable).toContain(spec);
      expect(new Set(runnable).size).toBe(runnable.length);
      expect(selfHost).toBe(false);
    }
    for (const [file, spec] of [
      ['server/execution/input-suggestion.ts', 'tests/input-suggestion-browser.spec.ts'],
      ['web/features/story/useInputSuggestion.ts', 'tests/input-suggestion-browser.spec.ts'],
      ['web/features/workspace/user-preferences-sync.ts', 'tests/user-preferences-browser.spec.ts'],
      ['server/user-preferences.ts', 'tests/user-preferences-browser.spec.ts'],
      ['web/features/settings/AppSettingsPanel.tsx', 'tests/settings-flow-browser.spec.ts'],
    ]) {
      expect(mapUnrunBrowserDomains([file], map)).toContain('chat');
      expect(suggestedBrowserChecks([file], [], map).runnable).toContain(spec);
    }
    const { runnable, selfHost } = suggestedBrowserChecks(
      ['server/risu/risu-import.ts', 'server/network-policy.ts'],
      ['tests/risu-native-samples-browser.spec.ts'],
      map
    );
    expect(runnable).toContain('tests/risu-import-browser.spec.ts');
    expect(runnable).not.toContain('tests/risu-native-samples-browser.spec.ts');
    expect(runnable).not.toContain('tests/self-host-browser.spec.ts');
    expect(selfHost).toBe(true);
    expect(suggestedBrowserChecks(['README.md', 'docs/RISU.md'], [], map)).toEqual({
      runnable: [],
      selfHost: false,
    });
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
