import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { BUILTIN_PALETTES, DEFAULT_PALETTE_COLORS, contrastRatio } from '../core/theme-palettes.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const WCAG_AA_NON_TEXT = 3.0;
const WCAG_AA_TEXT = 4.5;

type TokenMap = Record<string, string>;

function parseCssTokenBlock(css: string, selector: string): TokenMap {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(css);
  if (!match) {
    throw new Error(`Missing token block for selector: ${selector}`);
  }
  const tokens: TokenMap = {};
  for (const [, key, value] of match[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/gu)) {
    tokens[key] = value.trim();
  }
  return tokens;
}

function mixSrgb(foreground: string, percent: number, background: string): string {
  const weight = percent / 100;
  const channels = [1, 3, 5].map((offset) => {
    const fg = Number.parseInt(foreground.slice(offset, offset + 2), 16);
    const bg = Number.parseInt(background.slice(offset, offset + 2), 16);
    return Math.round(fg * weight + bg * (1 - weight))
      .toString(16)
      .padStart(2, '0');
  });
  return `#${channels.join('')}`;
}

function loadAllBuiltInModes(): Array<{ name: string; colors: TokenMap }> {
  const tokensCss = readFileSync(join(root, 'web/styles/tokens.css'), 'utf8');
  const cssLight = parseCssTokenBlock(tokensCss, ':root, [data-preview-theme="light"]');
  const cssDark = parseCssTokenBlock(
    tokensCss,
    ':root[data-theme="dark"], [data-preview-theme="dark"]'
  );

  return [
    { name: 'tokens.css (light)', colors: cssLight },
    { name: 'tokens.css (dark)', colors: cssDark },
    ...BUILTIN_PALETTES.flatMap((palette) => [
      { name: `${palette.id} (light)`, colors: palette.colors.light },
      { name: `${palette.id} (dark)`, colors: palette.colors.dark },
    ]),
  ];
}

test('tokens.css default light and dark tokens stay synchronized with DEFAULT_PALETTE_COLORS', () => {
  const tokensCss = readFileSync(join(root, 'web/styles/tokens.css'), 'utf8');
  const cssLight = parseCssTokenBlock(tokensCss, ':root, [data-preview-theme="light"]');
  const cssDark = parseCssTokenBlock(
    tokensCss,
    ':root[data-theme="dark"], [data-preview-theme="dark"]'
  );

  for (const [key, value] of Object.entries(DEFAULT_PALETTE_COLORS.light)) {
    expect(
      cssLight[key],
      `tokens.css light --${key} should match DEFAULT_PALETTE_COLORS.light`
    ).toBe(value);
  }
  for (const [key, value] of Object.entries(DEFAULT_PALETTE_COLORS.dark)) {
    expect(cssDark[key], `tokens.css dark --${key} should match DEFAULT_PALETTE_COLORS.dark`).toBe(
      value
    );
  }
});

test('all 16 built-in palette modes meet WCAG 2.2 AA non-text contrast (>= 3.0:1) for interactive borders', () => {
  const modes = loadAllBuiltInModes();
  expect(modes).toHaveLength(16);

  const surfaces = ['surface-raised', 'panel', 'bg'] as const;
  const borderTokens = ['input-border', 'border-hover', 'accent-line'] as const;
  const failures: string[] = [];

  for (const { name, colors } of modes) {
    for (const border of borderTokens) {
      for (const surface of surfaces) {
        const ratio = contrastRatio(colors[border], colors[surface]);
        if (ratio < WCAG_AA_NON_TEXT) {
          failures.push(
            `${name}: --${border} (${colors[border]}) on --${surface} (${colors[surface]}) = ${ratio.toFixed(2)}:1 < 3.0:1`
          );
        }
      }
    }
  }

  expect(failures).toEqual([]);
});

test('all 16 built-in palette modes meet WCAG 2.2 AA text contrast (>= 4.5:1) for primary, secondary, faint, and error text', () => {
  const modes = loadAllBuiltInModes();
  expect(modes).toHaveLength(16);

  const surfaces = ['bg', 'panel', 'surface-raised', 'surface'] as const;
  const textTokens = ['text', 'muted', 'faint', 'error'] as const;
  const failures: string[] = [];

  for (const { name, colors } of modes) {
    for (const token of textTokens) {
      for (const surface of surfaces) {
        const ratio = contrastRatio(colors[token], colors[surface]);
        if (ratio < WCAG_AA_TEXT) {
          failures.push(
            `${name}: --${token} (${colors[token]}) on --${surface} (${colors[surface]}) = ${ratio.toFixed(2)}:1 < 4.5:1`
          );
        }
      }
    }

    const errorBgRatio = contrastRatio(colors.error, colors['error-bg']);
    if (errorBgRatio < WCAG_AA_TEXT) {
      failures.push(
        `${name}: --error (${colors.error}) on --error-bg (${colors['error-bg']}) = ${errorBgRatio.toFixed(2)}:1 < 4.5:1`
      );
    }

    // Matches .acp-turn-error background: color-mix(in srgb, var(--error) 8%, var(--surface))
    const errorTint = mixSrgb(colors.error, 8, colors.surface);
    const errorTintRatio = contrastRatio(colors.error, errorTint);
    if (errorTintRatio < WCAG_AA_TEXT) {
      failures.push(
        `${name}: --error (${colors.error}) on 8% error tint (${errorTint}) = ${errorTintRatio.toFixed(2)}:1 < 4.5:1`
      );
    }
  }

  expect(failures).toEqual([]);
});

test('base inputs, buttons, shared chips, and composer frames use --input-border directly', () => {
  const baseCss = readFileSync(join(root, 'web/styles/base.css'), 'utf8');
  const controlsCss = readFileSync(join(root, 'web/styles/controls.css'), 'utf8');
  const composerCss = readFileSync(join(root, 'web/styles/composer.css'), 'utf8');

  expect(baseCss).not.toContain('color-mix(in srgb, var(--input-border)');
  expect(baseCss).toMatch(
    /button\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );
  expect(baseCss).toMatch(
    /input,\s*textarea,\s*select\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );
  expect(baseCss).toMatch(
    /input\[type="file"\]::file-selector-button\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );

  expect(controlsCss).toMatch(
    /\.file-picker-button\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );
  expect(controlsCss).toMatch(/\.secondary\s*\{[^}]*border-color:\s*var\(--input-border\);/u);
  expect(controlsCss).toMatch(
    /\.model-chip\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );
  expect(controlsCss).toMatch(
    /\.world-status-chip\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );

  expect(composerCss).toMatch(
    /\.composer,\s*\.composer-surface\s*\{[^}]*border:\s*var\(--hairline\)\s+solid\s+var\(--input-border\);/u
  );
});
