import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (relativePath: string) => readFileSync(join(root, relativePath), 'utf8');

test('typography and dialog header tokens use rem units', () => {
  const tokens = read('web/styles/tokens.css');
  expect(tokens).toContain('--reading: 1.125rem;');
  expect(tokens).toContain('--dialog-header-h: 3.5rem;');
  expect(tokens).toContain('--font-small: 0.8125rem;');
  expect(tokens).toContain('--font-body: 0.9375rem;');
  expect(tokens).toContain('--font-input-mobile: 1rem;');
  expect(tokens).toContain('--font-heading: 1.125rem;');
  expect(tokens).toContain('--font-title: 1.25rem;');
  expect(tokens).toContain('--font-display: clamp(1.375rem, 1rem + 0.8vw, 1.625rem);');
});

test('reading preferences write --reading in rem and surface fallbacks use rem', () => {
  const hook = read('web/features/reader/useReadingPreferences.ts');
  expect(hook).toMatch(/root\.style\.setProperty\('--reading', `\$\{fontSize \/ 16\}rem`\);/u);
  expect(hook).not.toMatch(/root\.style\.setProperty\('--reading', `\$\{fontSize\}px`\);/u);

  const surface = read('web/features/reader/risu-message-surface.css');
  expect(surface).toContain('var(--reading, 1.125rem)');
  expect(surface).not.toContain('var(--reading, 18px)');
});

test('workspace brand and login wordmark use unitless line-height token', () => {
  const shell = read('web/styles/workspace-shell.css');
  expect(shell).not.toMatch(/line-height:\s*32px;/u);
  expect(shell).toMatch(/\.brand\s*\{[^}]*line-height:\s*var\(--leading-relaxed\);/su);
  expect(shell).toMatch(
    /\.login\s*>\s*\.wordmark\s*\{[^}]*line-height:\s*var\(--leading-relaxed\);/su
  );
});

test('mobile dialog header expands vertically and theme descriptions are unclamped', () => {
  const dialog = read('web/styles/dialog.css');
  expect(dialog).not.toMatch(/(?<!min-)height:\s*var\(--dialog-header-h\);/u);
  expect(dialog).toMatch(
    /@media \(max-width: 760px\)[\s\S]*\.dialog-header\s*\{\s*height:\s*auto;\s*min-height:\s*var\(--dialog-header-h\);/u
  );

  const themes = read('web/features/settings/themes.css');
  const descRule = /\.theme-story-ui-card \.theme-story-ui-desc\s*\{([^}]*)\}/su.exec(themes)?.[1];
  expect(descRule).toBeTruthy();
  expect(descRule).not.toContain('-webkit-line-clamp');
  expect(descRule).not.toContain('-webkit-box');
  expect(descRule).not.toContain('overflow: hidden');
});

test('intra-line diff marks provide non-color cues and forced-colors borders', () => {
  const diffCss = read('web/ui/text-diff.css');
  expect(diffCss).toMatch(
    /\.helper-diff-line\[data-op="delete"\] \.text-diff-emphasis\s*\{[^}]*border:\s*1px dashed var\(--error\);[^}]*text-decoration-line:\s*line-through;/su
  );
  expect(diffCss).toMatch(
    /\.helper-diff-line\[data-op="insert"\] \.text-diff-emphasis\s*\{[^}]*border-bottom:\s*2px solid var\(--success\);[^}]*text-decoration-line:\s*underline;/su
  );
  expect(diffCss).toContain('@media (forced-colors: active)');
});

test('context breakdown pairs color tones with patterns, 0.75rem sizing, and forced-colors borders', () => {
  const css = read('web/features/story/context-breakdown.css');
  expect(css).toMatch(/\.context-breakdown-bar\s*\{[^}]*height:\s*0\.75rem;/su);
  expect(css).toMatch(
    /\.context-breakdown-key\s*\{[^}]*width:\s*0\.75rem;\s*height:\s*0\.75rem;/su
  );
  expect(css).toContain('background-image: var(--usage-pattern, none);');
  expect(css).toContain('@media (forced-colors: active)');
  for (const tone of [
    'instructions',
    'app',
    'tools',
    'history',
    'summary',
    'reference',
    'request',
    'results',
    'note',
    'description',
    'persona',
    'guide',
  ]) {
    expect(css).toMatch(new RegExp(`\\[data-tone="${tone}"\\]\\s*\\{[^}]*--usage-pattern:`, 'su'));
  }
});
