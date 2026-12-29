import { describe, expect, it, vi } from 'vitest';
import {
  inspectPageLayout,
  parseSnapArgs,
  parseViewportSpec,
  summarizeSnapDiagnostics,
  VIEWPORT_PRESETS,
} from '../scripts/ui-snap.mjs';

describe('ui-snap diagnostics', () => {
  const clean = {
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    overflows: [],
    brokenImages: [],
  };
  it('warns about individual diagnostics and still fails on a page exception', () => {
    expect(summarizeSnapDiagnostics(clean).status).toBe('PASS');
    for (const field of ['consoleErrors', 'failedRequests', 'overflows', 'brokenImages']) {
      expect(summarizeSnapDiagnostics({ ...clean, [field]: ['issue'] }).status).toBe('WARN');
    }
    expect(
      summarizeSnapDiagnostics({ ...clean, pageErrors: ['exception'], failedRequests: ['404'] })
        .status
    ).toBe('FAIL');
  });

  it('counts affected screenshots and ignores pending images and empty placeholders', async () => {
    const image = {
      complete: true,
      naturalWidth: 0,
      currentSrc: '/missing.webp',
      getAttribute: () => null,
    };
    vi.stubGlobal('window', { innerWidth: 360, innerHeight: 780 });
    vi.stubGlobal('document', {
      documentElement: { scrollWidth: 620 },
      querySelectorAll: (selector: string) =>
        selector === 'img'
          ? [
              image,
              { ...image, complete: false },
              { ...image, currentSrc: '' },
              { ...image, naturalWidth: 100 },
            ]
          : [],
    });
    try {
      const layout = await inspectPageLayout({ evaluate: (run: () => unknown) => run() });
      expect(layout.horizontalOverflow).toBe(true);
      expect(layout.brokenImages).toEqual([{ src: '/missing.webp', alt: '' }]);
      expect(
        summarizeSnapDiagnostics({
          ...clean,
          overflows: [layout],
          brokenImages: [{ images: layout.brokenImages }],
        })
      ).toMatchObject({
        status: 'WARN',
        counts: { overflowScreenshots: 1, brokenImageScreenshots: 1, pageErrors: 0 },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ui-snap CLI argument and viewport parsing', () => {
  it('parses preset and WxH viewport specs and rejects malformed values', () => {
    expect(parseViewportSpec('desktop')).toEqual(VIEWPORT_PRESETS.desktop);
    expect(parseViewportSpec('mobile')).toEqual(VIEWPORT_PRESETS.mobile);
    expect(parseViewportSpec('1440x900')).toEqual({ name: '1440x900', width: 1440, height: 900 });
    expect(() => parseViewportSpec('invalid')).toThrow(/Invalid viewport/u);
    expect(() => parseViewportSpec('10x10')).toThrow(/Invalid viewport/u);
  });

  it('parses default and explicit CLI options cleanly', () => {
    const defaults = parseSnapArgs([]);
    expect(defaults.seed).toBe('basic');
    expect(defaults.settingsSection).toBeNull();
    expect(defaults.viewports).toEqual([VIEWPORT_PRESETS.desktop, VIEWPORT_PRESETS.mobile]);
    expect(defaults.autoBuild).toBe(true);
    expect(defaults.prodUi).toBe(false);
    expect(defaults.failOnError).toBe(true);
    expect(defaults.fullPage).toBe(false);

    const parsed = parseSnapArgs([
      '--seed',
      'risu',
      '--path',
      'settings',
      '--settings',
      '프로바이더와 모델',
      '--viewports',
      'desktop,375x812',
      '--click-text',
      '모델 프리셋',
      '--wait-for',
      '[data-testid=connection-editor]',
      '--full-page',
      '--prod-ui',
      '--no-build',
      '--no-fail-on-error',
      '--keep-runtime',
    ]);
    expect(parsed.seed).toBe('risu');
    expect(parsed.path).toBe('/settings');
    expect(parsed.settingsSection).toBe('프로바이더와 모델');
    expect(parsed.viewports).toEqual([
      VIEWPORT_PRESETS.desktop,
      { name: '375x812', width: 375, height: 812 },
    ]);
    expect(parsed.clickTexts).toEqual(['모델 프리셋']);
    expect(parsed.waitFor).toBe('[data-testid=connection-editor]');
    expect(parsed.fullPage).toBe(true);
    expect(parsed.prodUi).toBe(true);
    expect(parsed.autoBuild).toBe(false);
    expect(parsed.failOnError).toBe(false);
    expect(parsed.keepRuntime).toBe(true);
  });

  it('rejects unknown flags and invalid seed names', () => {
    expect(() => parseSnapArgs(['--seed', 'bogus'])).toThrow(/Invalid --seed/u);
    expect(() => parseSnapArgs(['--nope'])).toThrow(/Unknown option/u);
  });
});
