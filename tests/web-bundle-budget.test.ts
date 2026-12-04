import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  importedSource,
  type ModuleSources,
  parseSource,
  repositorySources,
  sourceImports,
  walkAst,
} from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const distWeb = join(root, 'dist', 'web');
const distAssets = join(distWeb, 'assets');
const KiB = 1024;

function eagerReachableChains(
  entry: string,
  forbidden: readonly string[],
  sources: ModuleSources
): string[] {
  const forbiddenSet = new Set(forbidden);
  const parent = new Map<string, string | undefined>([[entry, undefined]]);
  const queue = [entry];
  const hits: string[] = [];

  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    for (const item of sourceImports(sources.read(current), current)) {
      if (!item.runtime || !item.eager) continue;
      const target = importedSource(sources, current, item.specifier);
      if (!target || parent.has(target)) continue;
      parent.set(target, current);
      if (forbiddenSet.has(target)) {
        const chain = [target];
        for (let step: string | undefined = current; step !== undefined; step = parent.get(step))
          chain.unshift(step);
        hits.push(chain.join(' -> '));
        continue;
      }
      queue.push(target);
    }
  }
  return hits.sort();
}

function builtChunkStaticImports(filePath: string): string[] {
  const code = readFileSync(filePath, 'utf8');
  const ast = parseSource(code, 'chunk.js');
  const imports = new Set<string>();
  walkAst(ast.program, (node) => {
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration'
    ) {
      const source = node.source as { type?: string; value?: string } | undefined;
      if (source?.type === 'StringLiteral' && typeof source.value === 'string') {
        imports.add(source.value);
      }
    }
  });
  return [...imports];
}

function staticAssetClosure(entries: readonly string[]): Set<string> {
  const visited = new Set<string>();
  const queue = [...entries];
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (!rel.endsWith('.js')) continue;
    const full = join(distWeb, rel);
    if (!existsSync(full)) continue;
    for (const specifier of builtChunkStaticImports(full)) {
      if (!specifier.startsWith('./')) continue;
      const next = `assets/${specifier.slice(2)}`;
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

function parseIndexHtmlAssets(html: string): string[] {
  const refs = new Set<string>();
  for (const match of html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/gu)) {
    refs.add(match[1]!);
  }
  return [...refs];
}

function assetBytes(rel: string): number {
  return statSync(join(distWeb, rel)).size;
}

function assetGzipBytes(rel: string): number {
  const gzPath = join(distWeb, `${rel}.gz`);
  return existsSync(gzPath) ? statSync(gzPath).size : assetBytes(rel);
}

function findChunkByPrefix(assetNames: readonly string[], prefix: string): string | undefined {
  return assetNames.find((name) => name.startsWith(`${prefix}-`) && name.endsWith('.js'));
}

describe('web eager source graph boundaries', () => {
  const sources = repositorySources(root);

  test('web/main.tsx does not eagerly import deferred notification, illustration dialog, preset, or settings modules', () => {
    const forbidden = [
      'web/features/workspace/ActivityNotifications.tsx',
      'web/features/workspace/activity-diagnostics.ts',
      'web/features/illustration/IllustrationCardDialogs.tsx',
      'web/features/illustration/IllustrationCropDialog.tsx',
      'web/features/reader/SceneIllustrationDialog.tsx',
      'core/illustration-presets.ts',
      'web/features/illustration/illustration-preset-ui.ts',
      'web/features/library/builtin-labels.ts',
      'web/features/settings/AppSettingsPanel.tsx',
      'web/features/settings/settings-tab-panels.tsx',
    ];
    const chains = eagerReachableChains('web/main.tsx', forbidden, sources);
    expect(
      chains,
      [
        'Heavy deferred modules were pulled back into the eager web/main.tsx import graph:',
        ...chains.map((chain) => `  ${chain}`),
        'Keep them behind deferredPanel / dynamic import() boundaries.',
      ].join('\n')
    ).toEqual([]);
  });

  test('AppSettingsPanel.tsx does not eagerly import split settings tab implementations', () => {
    const forbiddenTabs = [
      'web/features/settings/GeneralSettingsTab.tsx',
      'web/features/settings/ShortcutSettings.tsx',
      'web/features/settings/ThemeSettings.tsx',
      'web/features/providers/ModelWorkspaceEditor.tsx',
      'web/features/library/PromptWorkspaceEditor.tsx',
      'web/features/providers/ProviderManagement.tsx',
      'web/features/story/LoreContextDefaultsEditor.tsx',
      'web/features/providers/CodexAgentSettings.tsx',
      'web/features/settings/AgentPermissionSettings.tsx',
      'web/features/illustration/IllustrationSettingsEditor.tsx',
      'web/features/providers/UsagePanel.tsx',
      'web/features/providers/SystemDiagnosticsSection.tsx',
      'web/features/settings/ArchivePanel.tsx',
      'web/features/settings/AppAbout.tsx',
    ];
    const chains = eagerReachableChains(
      'web/features/settings/AppSettingsPanel.tsx',
      forbiddenTabs,
      sources
    );
    expect(
      chains,
      [
        'AppSettingsPanel.tsx statically imports split settings tab modules:',
        ...chains.map((chain) => `  ${chain}`),
        'Register settings tabs through web/features/settings/settings-tab-panels.tsx instead.',
      ].join('\n')
    ).toEqual([]);
  });

  test('eagerReachableChains flags static value imports and ignores type-only and dynamic imports', () => {
    const files: Record<string, string> = {
      'web/entry.ts':
        "import type { Heavy } from './heavy.js';\nimport { mid } from './mid.js';\nexport const load = () => import('./lazy.js');\nexport type H = Heavy;\nexport const m = mid;",
      'web/mid.ts': "import { leak } from './leak.js';\nexport const mid = leak;",
      'web/heavy.ts': 'export type Heavy = string;',
      'web/lazy.ts': 'export const lazy = 1;',
      'web/leak.ts': 'export const leak = 2;',
    };
    const synthetic: ModuleSources = {
      read: (file) => files[file]!,
      exists: (file) => file in files,
      imports: {},
    };
    expect(
      eagerReachableChains(
        'web/entry.ts',
        ['web/heavy.ts', 'web/lazy.ts', 'web/leak.ts'],
        synthetic
      )
    ).toEqual(['web/entry.ts -> web/mid.ts -> web/leak.ts']);
  });
});

describe('built dist/web bundle budget and chunk graph invariants', () => {
  test('dist/web/index.html eager assets stay within initial bundle budgets', () => {
    const indexPath = join(distWeb, 'index.html');
    expect(
      existsSync(indexPath),
      'dist/web/index.html is missing; run `npm run build` before running bundle budget tests.'
    ).toBe(true);

    const html = readFileSync(indexPath, 'utf8');
    const htmlAssets = parseIndexHtmlAssets(html);
    expect(htmlAssets.length).toBeGreaterThan(0);

    const eagerAssets = [...staticAssetClosure(htmlAssets)];
    const eagerJs = eagerAssets.filter((rel) => rel.endsWith('.js'));
    const eagerCss = eagerAssets.filter((rel) => rel.endsWith('.css'));

    const totalRaw = eagerAssets.reduce((sum, rel) => sum + assetBytes(rel), 0);
    const totalJsRaw = eagerJs.reduce((sum, rel) => sum + assetBytes(rel), 0);
    const totalCssRaw = eagerCss.reduce((sum, rel) => sum + assetBytes(rel), 0);
    const totalGzip = eagerAssets.reduce((sum, rel) => sum + assetGzipBytes(rel), 0);

    expect(
      totalRaw,
      `Eager JS+CSS raw ${(totalRaw / KiB).toFixed(1)} KiB exceeded budget`
    ).toBeLessThanOrEqual(1390 * KiB);
    expect(
      totalJsRaw,
      `Eager JS raw ${(totalJsRaw / KiB).toFixed(1)} KiB exceeded budget`
    ).toBeLessThanOrEqual(1180 * KiB);
    expect(
      totalCssRaw,
      `Eager CSS raw ${(totalCssRaw / KiB).toFixed(1)} KiB exceeded budget`
    ).toBeLessThanOrEqual(216 * KiB);
    expect(
      totalGzip,
      `Eager gzip ${(totalGzip / KiB).toFixed(1)} KiB exceeded budget`
    ).toBeLessThanOrEqual(410 * KiB);
  });

  test('deferred dialogs, preset chain, and AppSettingsPanel tab chunks stay out of eager entry and AppSettingsPanel stays split', () => {
    const indexPath = join(distWeb, 'index.html');
    expect(
      existsSync(indexPath),
      'dist/web/index.html is missing; run `npm run build` before running bundle budget tests.'
    ).toBe(true);

    const eagerAssets = staticAssetClosure(parseIndexHtmlAssets(readFileSync(indexPath, 'utf8')));
    const assetNames = readdirSync(distAssets);

    const deferredPrefixes = [
      'ActivityNotifications',
      'IllustrationCardDialogs',
      'SceneIllustrationDialog',
      'illustration-preset-ui',
    ];
    for (const prefix of deferredPrefixes) {
      const chunk = findChunkByPrefix(assetNames, prefix);
      expect(chunk, `Expected separate async chunk for ${prefix}`).toBeTruthy();
      expect(eagerAssets.has(`assets/${chunk}`), `${chunk} must not be eagerly loaded`).toBe(false);
    }

    const settingsChunk = findChunkByPrefix(assetNames, 'AppSettingsPanel');
    expect(settingsChunk, 'Expected separate async chunk for AppSettingsPanel').toBeTruthy();
    const settingsRel = `assets/${settingsChunk!}`;
    expect(eagerAssets.has(settingsRel), `${settingsChunk} must not be eagerly loaded`).toBe(false);

    const settingsSelfBytes = assetBytes(settingsRel);
    expect(
      settingsSelfBytes,
      `AppSettingsPanel shell ${(settingsSelfBytes / KiB).toFixed(1)} KiB exceeded split budget`
    ).toBeLessThanOrEqual(40 * KiB);

    const settingsStaticClosure = staticAssetClosure([settingsRel]);
    const settingsExtraJsBytes = [...settingsStaticClosure]
      .filter((rel) => rel.endsWith('.js') && !eagerAssets.has(rel))
      .reduce((sum, rel) => sum + assetBytes(rel), 0);
    expect(
      settingsExtraJsBytes,
      `AppSettingsPanel non-eager static JS closure ${(settingsExtraJsBytes / KiB).toFixed(1)} KiB exceeded budget`
    ).toBeLessThanOrEqual(65 * KiB);

    const splitTabPrefixes = [
      'GeneralSettingsTab',
      'ShortcutSettings',
      'ThemeSettings',
      'ModelWorkspaceEditor',
      'PromptWorkspaceEditor',
      'ProviderManagement',
      'LoreContextDefaultsEditor',
      'CodexAgentSettings',
      'AgentPermissionSettings',
      'IllustrationSettingsEditor',
      'UsagePanel',
      'ArchivePanel',
      'AppAbout',
    ];
    for (const prefix of splitTabPrefixes) {
      const tabChunk = findChunkByPrefix(assetNames, prefix);
      expect(tabChunk, `Expected split settings tab chunk for ${prefix}`).toBeTruthy();
      const tabRel = `assets/${tabChunk!}`;
      expect(eagerAssets.has(tabRel), `${tabChunk} must not be eagerly loaded`).toBe(false);
      expect(
        settingsStaticClosure.has(tabRel),
        `AppSettingsPanel must not statically absorb ${tabChunk}`
      ).toBe(false);
    }
  });
});
