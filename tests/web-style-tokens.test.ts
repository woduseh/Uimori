import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { BUILTIN_THEME_ASSET_FILES } from '../core/builtin-theme-assets.js';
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
  inStartingStyle: boolean;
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

function declarationsFromText(file: string, text: string): Declaration[] {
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
        const inStartingStyle = open.some((frame) => frame.selector.startsWith('@starting-style'));
        found.push({
          file,
          line,
          selector: owner.selector,
          property,
          value,
          inStartingStyle,
          rule: owner.rule,
        });
        const rule = rules.get(owner.rule) ?? new Map<string, string>();
        rule.set(property, value);
        rules.set(owner.rule, rule);
      }
      start = index + 1;
    }
  }
  return found.map((item) => ({ ...item, rule: rules.get(item.rule) ?? new Map() }));
}

function declarations(file: string): Declaration[] {
  return declarationsFromText(file, readFileSync(join(root, file), 'utf8'));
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
    'Use var(--weight-regular|medium|semibold|bold) from web/styles/tokens.css. The shipped serif has one weight, so serif headings stay regular.'
  ).toEqual([]);
});

test('stacking order comes from the --z-* layers', () => {
  expect(
    violations(
      (item) =>
        item.property === 'z-index' &&
        !/^(?:auto|0|(?:calc\()?var\(--z-[a-z]+\).*)$/u.test(item.value)
    ),
    'Pick the layer from the --z-* list in web/styles/tokens.css (or calc() from one) so the stacking order stays in one place.'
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

test('default display fonts resolve to immutable files in the self-hosted bundle', () => {
  const css = readFileSync(join(root, 'web/styles/tokens.css'), 'utf8');
  const hashes = [...css.matchAll(/\/api\/theme-assets\/([a-f0-9]{64})/gu)].map((m) => m[1]);
  for (const file of ['UimoriFolio-Regular.woff2', 'GowunBatang-Regular.woff2']) {
    const bytes = readFileSync(join(root, 'third_party/theme-assets', file));
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(hashes).toContain(hash);
    expect(BUILTIN_THEME_ASSET_FILES).toContainEqual({
      hash,
      file,
      kind: 'font',
      mime: 'font/woff2',
    });
  }
});

test('app chrome respects registered app fonts instead of hardcoding --font-sans or --font-serif', () => {
  expect(
    violations(
      (item) =>
        (item.property === 'font-family' &&
          (item.value === 'var(--font-serif)' ||
            item.value === 'var(--font-sans)' ||
            item.value.includes('--font-ui'))) ||
        (item.property === 'font' &&
          (item.value.includes('--font-ui') ||
            /(?<!,)var\(--font-(?:serif|sans)\)/u.test(item.value)))
    ),
    'Use var(--font-display-family) for editorial display chrome or var(--app-font-family, var(--font-sans)) / inherit so registered app fonts apply everywhere.'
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
    'Use 0, 1, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28 or 32px for spacing up to 32px.'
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

test('full-height and full-screen dialogs come from the page or sheet dialog rules', () => {
  expect(
    violations(
      (item) =>
        item.selector.includes('.app-dialog') &&
        !item.selector.includes('.is-page') &&
        !(item.file === 'web/styles/dialog.css' && item.selector.includes('.is-sheet')) &&
        ((item.property === 'height' && item.value.includes('var(--dialog-max-height)')) ||
          (item.property === 'width' && item.value === '100vw'))
    ),
    'Pass `page` or `sheet` to Dialog (web/ui/Dialog.tsx) for full-height, full-screen, or bottom-sheet mobile dialogs; a local class may set only --dialog-size and --dialog-max-height.'
  ).toEqual([]);
});

test('border radii come from the --radius-* tokens', () => {
  const radii = new Set(declarations('web/styles/tokens.css').map((item) => item.property));
  expect(
    violations((item) =>
      [...item.value.matchAll(/var\((--radius-[\w-]+)\)/gu)].some(([, name]) => !radii.has(name))
    ),
    'Use a defined --radius-* token from web/styles/tokens.css. An unknown radius silently makes a surface square.'
  ).toEqual([]);
  expect(
    violations((item) => {
      if (item.property !== 'border-radius') return false;
      return plainPixels(item.value).some((size) => size > 2 && size !== 999);
    }),
    'Use --radius-small, --radius-control, --radius-panel, --radius-sheet (or 0 / 1-2px micro-bar / 50% / 999px).'
  ).toEqual([]);
});

test('font sizes come from the --font-* or --reading tokens', () => {
  expect(
    violations((item) => {
      if (item.property !== 'font-size') return false;
      if (/monogram|library-item-avatar/u.test(item.selector)) return false;
      return plainPixels(item.value).length > 0;
    }),
    'Use --font-small, --font-body, --font-input-mobile, --font-heading, --font-title, --font-display or --reading.'
  ).toEqual([]);
});

test('disabled and dragging opacities come from the --opacity-* tokens', () => {
  expect(
    violations((item) => {
      if (item.property !== 'opacity') return false;
      if (!/:disabled|data-dragging/u.test(item.selector)) return false;
      if (item.value === '0' || item.value === '1') return false;
      return !/^var\(--opacity-(?:disabled|dragging)\)$/u.test(item.value);
    }),
    'Use var(--opacity-disabled) or var(--opacity-dragging) for disabled and dragged states.'
  ).toEqual([]);
});

const scripts = sourceFiles(root, 'web').filter((file) => !/\.test\.[jt]sx?$/u.test(file));

function sourceViolations(pattern: RegExp, allowed: (match: RegExpExecArray) => boolean): string[] {
  const globalPattern = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  );
  return scripts.flatMap((file) =>
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .flatMap((text, index) =>
        [...text.matchAll(globalPattern)]
          .filter((match) => !allowed(match))
          .map(() => `${file}:${index + 1} ${text.trim().slice(0, 100)}`)
      )
  );
}

test('icons use the shared size steps', () => {
  expect(
    sourceViolations(/\bsize=\{(\d+)\}/u, (match) => iconSizes.has(Number(match[1]))),
    'Icon sizes are 12, 14, 16, 18 or 20 in controls and 24, 28 or 32 for empty states.'
  ).toEqual([]);
});

test('transitions name specific properties instead of transition: all', () => {
  expect(
    violations(
      (item) =>
        (item.property === 'transition' && /(?:^|,)\s*all\b/iu.test(item.value)) ||
        (item.property === 'transition-property' && /\ball\b/iu.test(item.value))
    ),
    'Animate specific compositor-friendly properties (opacity, transform, color, background-color, border-color) instead of transition: all.'
  ).toEqual([]);
});

test('dialogs keep neither transform nor will-change at rest', () => {
  expect(
    violations(
      (item) =>
        !item.inStartingStyle &&
        /(?:^|[\s,>])\.app-dialog(?![\w-])/u.test(item.selector) &&
        !item.selector.includes('::backdrop') &&
        ((item.property === 'transform' && item.value !== 'none') ||
          item.property === 'will-change')
    ),
    'Keep .app-dialog free of transform and will-change at rest (use @starting-style for entrance motion) so fixed/anchored descendants are never trapped.'
  ).toEqual([]);
});

test('backdrop-filter is isolated to ::before or ::after pseudo-elements', () => {
  expect(
    violations((item) => {
      if (item.property !== 'backdrop-filter' && item.property !== '-webkit-backdrop-filter')
        return false;
      if (item.value === 'none') return false;
      return item.selector
        .split(',')
        .some((branch) => !/::(?:before|after)\b/u.test(branch.trim()));
    }),
    'Move backdrop-filter onto a ::before or ::after pseudo-element (with isolation: isolate on the host) so it never becomes a containing block for fixed descendants.'
  ).toEqual([]);
});

test('interface text does not use middle dots (U+00B7)', () => {
  expect(
    sourceViolations(/·/u, () => false),
    'Avoid middle dots (U+00B7) in interface text; use natural Korean conjunctions, commas, or separate elements instead.'
  ).toEqual([]);
});

test('CSS token scanner inspects rules nested inside @layer blocks and split stylesheets', () => {
  const splitStylesheets = readdirSync(join(root, 'web', 'styles'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
    .map((entry) => `web/styles/${entry.name}`)
    .sort();
  expect(splitStylesheets.length).toBeGreaterThan(0);
  for (const file of splitStylesheets) {
    expect(
      styles.some((item) => item.file === file),
      `${file} should be parsed by the CSS token scanner`
    ).toBe(true);
  }

  const layered = declarationsFromText(
    'synthetic.css',
    `
    @layer tokens, base, shell, components;
    @layer components {
      .card { font-weight: 700; z-index: 99; }
      @media (prefers-reduced-motion: no-preference) {
        @starting-style {
          .app-dialog[open] { transform: translateY(8px); }
        }
      }
    }
    `
  );
  expect(
    layered.map((item) => [item.selector, item.property, item.value, item.inStartingStyle])
  ).toEqual([
    ['.card', 'font-weight', '700', false],
    ['.card', 'z-index', '99', false],
    ['.app-dialog[open]', 'transform', 'translateY(8px)', true],
  ]);
});

test('scrollable CSS grids without explicit grid-template-rows declare grid-auto-rows', () => {
  expect(
    violations((item) => {
      if (item.property !== 'display' || item.value !== 'grid') return false;
      const overflow = item.rule.get('overflow-y') ?? item.rule.get('overflow') ?? '';
      if (!/\b(?:auto|scroll)\b/u.test(overflow)) return false;
      if (item.rule.has('grid-template-rows')) return false;
      return !item.rule.has('grid-auto-rows');
    }),
    'Add grid-auto-rows: max-content on scrollable grid containers so implicit tracks never collapse to child min-height (e.g. button --row-h/--control-h) and overlap when constrained by a definite height.'
  ).toEqual([]);
});

test('feature and UI CSS files do not reopen app-wide cascade layers outside web/styles', () => {
  const misplaced = styleFiles('web').filter((file) => {
    if (file === 'web/style.css' || file.startsWith('web/styles/')) return false;
    const css = readFileSync(join(root, file), 'utf8');
    return /@layer\s+(?:tokens|base|shell|components)\b/u.test(css);
  });
  expect(
    misplaced,
    'Only web/style.css and web/styles/*.css may use the app-wide @layer tokens|base|shell|components layers; otherwise Vite bundle order can invert the cascade.'
  ).toEqual([]);
});

test('CSS var(--*) references resolve to defined custom properties', () => {
  const allCssFiles = (directory: string): string[] =>
    readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return allCssFiles(path);
      return entry.name.endsWith('.css') ? [path] : [];
    });
  const defined = new Set<string>();
  for (const file of allCssFiles('web')) {
    const css = readFileSync(join(root, file), 'utf8');
    for (const match of css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/gu)) defined.add(match[1]!);
  }
  for (const file of [...scripts, ...sourceFiles(root, 'core')]) {
    const code = readFileSync(join(root, file), 'utf8');
    for (const match of code.matchAll(/['"](--[a-zA-Z0-9_-]+)['"]/gu)) defined.add(match[1]!);
    for (const match of code.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/gu)) defined.add(match[1]!);
  }
  const unknown = styles
    .filter((item) => item.file !== 'web/features/reader/custom-view-reset.css')
    .flatMap((item) =>
      [...item.value.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/gu)]
        .filter(([, name]) => !defined.has(name!))
        .map(
          ([, name]) =>
            `${item.file}:${item.line} ${item.selector} { ${item.property}: var(${name}) }`
        )
    );
  expect(
    unknown,
    'Use defined tokens from web/styles/tokens.css (e.g. --text, --warning, --success, --error, --font-heading) instead of undefined custom properties.'
  ).toEqual([]);
});
