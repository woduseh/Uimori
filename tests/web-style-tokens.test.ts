import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { sourceFiles } from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const rhythm = new Set([0, 1, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32]);
const iconSizes = new Set([12, 14, 16, 18, 20, 24, 28, 32]);

type Declaration = {
  file: string;
  line: number;
  selector: string;
  property: string;
  value: string;
  rule: Map<string, string>;
};

function styleFiles(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.name.startsWith('story-ui')) return [];
    if (entry.isDirectory()) return styleFiles(path);
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

function declarations(file: string): Declaration[] {
  const text = readFileSync(join(root, file), 'utf8');
  const found: (Omit<Declaration, 'rule'> & { rule: number })[] = [];
  const rules = new Map<number, Map<string, string>>();
  const open: { selector: string; rule: number }[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let nextRule = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
    } else if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      const after = end < 0 ? text.length : end + 2;
      if (!text.slice(start, index).trim()) start = after;
      index = after - 1;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (depth === 0 && char === '{') {
      open.push({
        selector: text.slice(start, index).replace(/\s+/gu, ' ').trim(),
        rule: ++nextRule,
      });
      start = index + 1;
    } else if (depth === 0 && char === '}') {
      open.pop();
      start = index + 1;
    } else if (depth === 0 && char === ';') {
      const raw = text.slice(start, index);
      const colon = raw.indexOf(':');
      const owner = open.at(-1);
      if (colon > 0 && owner && !owner.selector.startsWith('@')) {
        const property = raw.slice(0, colon).trim();
        const value = raw
          .slice(colon + 1)
          .replace(/\s+/gu, ' ')
          .trim();
        const offset = start + raw.length - raw.trimStart().length;
        const line = text.slice(0, offset).split('\n').length;
        found.push({ file, line, selector: owner.selector, property, value, rule: owner.rule });
        const rule = rules.get(owner.rule) ?? new Map<string, string>();
        rule.set(property, value);
        rules.set(owner.rule, rule);
      }
      start = index + 1;
    }
  }
  return found.map((item) => ({ ...item, rule: rules.get(item.rule) ?? new Map() }));
}

const styles = styleFiles('web')
  .flatMap(declarations)
  .filter((item) => !item.property.startsWith('--'));

function violations(matches: (item: Declaration) => boolean): string[] {
  return styles
    .filter(matches)
    .map(
      (item) => `${item.file}:${item.line} ${item.selector} { ${item.property}: ${item.value} }`
    );
}

function plainPixels(value: string): number[] {
  const outsideFunctions = value.replace(/[a-z-]+\((?:[^()]|\([^()]*\))*\)/giu, ' ');
  return [...outsideFunctions.matchAll(/(?<![\w.-])-?(\d+(?:\.\d+)?)px/gu)].map((match) =>
    Number(match[1])
  );
}

test('font weights come from the --weight-* scale', () => {
  expect(
    violations(
      (item) =>
        item.property === 'font-weight' && !/^(?:var\(--weight-[a-z]+\)|inherit)$/u.test(item.value)
    ),
    'Use var(--weight-regular|medium|semibold|bold) from web/style.css. The shipped serif has one weight, so serif headings stay regular.'
  ).toEqual([]);
});

test('stacking order comes from the --z-* layers', () => {
  expect(
    violations(
      (item) =>
        item.property === 'z-index' &&
        !/^(?:auto|0|(?:calc\()?var\(--z-[a-z]+\).*)$/u.test(item.value)
    ),
    'Pick the layer from the --z-* list in web/style.css (or calc() from one) so the stacking order stays in one place.'
  ).toEqual([]);
});

test('monospace text uses --font-mono', () => {
  expect(
    violations(
      (item) =>
        item.property === 'font-family' &&
        /mono|consolas|menlo|courier/iu.test(item.value) &&
        item.value !== 'var(--font-mono)'
    ),
    'Use var(--font-mono) instead of a local monospace stack.'
  ).toEqual([]);
});

test('line heights come from the --leading-* scale', () => {
  expect(
    violations((item) => item.property === 'line-height' && /^\d*\.\d+$/u.test(item.value)),
    'Use var(--leading-tight|snug|normal|relaxed|loose). Reading prose keeps --reading-line-height.'
  ).toEqual([]);
});

test('control and row heights come from the --control-h-* and --row-h-* steps', () => {
  expect(
    violations((item) => {
      if (item.property !== 'min-height' && item.property !== 'height') return false;
      const match = /^(\d+)px$/u.exec(item.value);
      if (!match) return false;
      const size = Number(match[1]);
      if (size < 24 || size > 54) return false;
      const fixedBox = item.rule.has('width') || item.rule.has('aspect-ratio');
      return !fixedBox && !/textarea/u.test(item.selector);
    }),
    'Use --control-h (44), -compact (36), -dense (32), -mini (28), -inline (24), --row-h (52) or --row-h-compact (48). A box that also fixes its width is treated as a picture, not a control.'
  ).toEqual([]);
});

test('gaps, padding and margins up to 32px follow the spacing rhythm', () => {
  expect(
    violations(
      (item) =>
        /^(?:gap|row-gap|column-gap|padding|margin)(?:-(?:top|right|bottom|left|inline|block)(?:-start|-end)?)?$/u.test(
          item.property
        ) && plainPixels(item.value).some((size) => size <= 32 && !rhythm.has(size))
    ),
    'Use 0, 1, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28 or 32px (docs/dev/UI-PRINCIPLES.md).'
  ).toEqual([]);
});

test('drop shadows come from the --shadow-* tokens', () => {
  expect(
    violations((item) => item.property === 'box-shadow' && item.value.includes('var(--shade)')),
    'Use --shadow-card, --shadow-selected, --shadow-float or --shadow-dialog. Rings and inset lines may stay local.'
  ).toEqual([]);
});

test('segmented tracks and empty states come from the shared primitives', () => {
  expect(
    violations(
      (item) =>
        item.value.includes('var(--shadow-selected)') && item.file !== 'web/ui/segmented.css'
    ),
    'The raised selected segment belongs to web/ui/segmented.css. Render SegmentedControl, SegmentedTabs or SegmentedButtons instead of styling a local track.'
  ).toEqual([]);
  expect(
    violations(
      (item) =>
        item.property === 'text-align' &&
        item.value === 'center' &&
        /-(?:empty|welcome)(?![\w-])/u.test(item.selector) &&
        item.file !== 'web/ui/empty-state.css'
    ),
    'Render EmptyState (web/ui/EmptyState.tsx) for a centered empty block; a local class may add only placement such as min-height.'
  ).toEqual([]);
});

test('full-height and full-screen dialogs come from the page dialog rule', () => {
  expect(
    violations(
      (item) =>
        item.selector.includes('.app-dialog') &&
        !item.selector.includes('.is-page') &&
        ((item.property === 'height' && item.value.includes('var(--dialog-max-height)')) ||
          (item.property === 'width' && item.value === '100vw'))
    ),
    'Pass `page` to Dialog (web/ui/Dialog.tsx) for a dialog that keeps its full height and fills the screen on phones; a local class may set only --dialog-size and --dialog-max-height.'
  ).toEqual([]);
});

const scripts = sourceFiles(root, 'web').filter((file) => !/\.test\.[jt]sx?$/u.test(file));

function sourceViolations(pattern: RegExp, allowed: (match: RegExpExecArray) => boolean): string[] {
  return scripts.flatMap((file) =>
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .flatMap((text, index) => {
        const match = pattern.exec(text);
        return match && !allowed(match)
          ? [`${file}:${index + 1} ${text.trim().slice(0, 100)}`]
          : [];
      })
  );
}

test('icons use the shared size steps', () => {
  expect(
    sourceViolations(/\bsize=\{(\d+)\}/u, (match) => iconSizes.has(Number(match[1]))),
    'Icon sizes are 12, 14, 16, 18 or 20 in controls and 24, 28 or 32 for empty states.'
  ).toEqual([]);
});

test('interface text does not use spaced middle dots as separators', () => {
  expect(
    sourceViolations(/ · /u, () => false),
    'Show related items as separate elements, or use ordinary punctuation where one string is required (docs/dev/UI-PRINCIPLES.md).'
  ).toEqual([]);
});
