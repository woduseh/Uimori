import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import {
  importedSource,
  parseSource,
  repositorySources,
  sourceFiles,
  sourceImports,
  walkAst,
  type AstNode,
  type ModuleSources,
} from './fixtures/source-imports.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const repoSources = repositorySources(root);
const allWebFiles = sourceFiles(root, 'web');
const nodeOnlyModules = new Set(['core/local-tokenizers.ts']);

function isNodeOnly(module: string): boolean {
  return module.startsWith('node:') || module.startsWith('server/') || nodeOnlyModules.has(module);
}

function runtimeImports(sources: ModuleSources, file: string): string[] {
  return sourceImports(sources.read(file), file)
    .filter((item) => item.runtime)
    .flatMap(({ specifier }) => {
      if (specifier.startsWith('node:')) return [specifier];
      const resolved = importedSource(sources, file, specifier);
      return resolved ? [resolved] : [];
    });
}

function nodeOnlyChains(entries: string[], sources: ModuleSources): string[] {
  const parent = new Map<string, string | undefined>(entries.map((entry) => [entry, undefined]));
  const queue = [...entries];
  const reached: string[] = [];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (isNodeOnly(next)) {
      reached.push(next);
      continue;
    }
    for (const imported of runtimeImports(sources, next)) {
      if (parent.has(imported)) continue;
      parent.set(imported, next);
      queue.push(imported);
    }
  }
  return reached.sort().map((module) => {
    const chain = [module];
    for (let step = parent.get(module); step !== undefined; step = parent.get(step))
      chain.unshift(step);
    return chain.join(' -> ');
  });
}

function eagerZodChains(entries: string[], sources: ModuleSources): string[] {
  const parent = new Map<string, string | undefined>(entries.map((entry) => [entry, undefined]));
  const queue = [...entries];
  const reached: string[] = [];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const { specifier } of sourceImports(sources.read(next), next).filter(
      (item) => item.runtime && item.eager
    )) {
      if (/^zod(?:\/|$)/u.test(specifier)) {
        const chain = [specifier, next];
        for (let step = parent.get(next); step !== undefined; step = parent.get(step))
          chain.push(step);
        reached.push(chain.reverse().join(' -> '));
        continue;
      }
      const resolved = importedSource(sources, next, specifier);
      if (!resolved || parent.has(resolved)) continue;
      parent.set(resolved, next);
      queue.push(resolved);
    }
  }
  return reached.sort();
}

test('#contracts and the web startup graph never load zod eagerly', () => {
  const chains = eagerZodChains(['packages/contracts/src/index.ts', 'web/main.tsx'], repoSources);
  expect(
    chains,
    [
      'zod is reached through static value imports from #contracts or web/main.tsx:',
      ...chains.map((chain) => `  ${chain}`),
      'Schemas live in packages/contracts/src/domains/<domain>/operations.ts behind #contracts/operations;',
      'endpoints.ts and index.ts import them with `import type` / `export type *` only.',
    ].join('\n')
  ).toEqual([]);
});

test('a zod value import reached through #contracts is reported, and type-only and lazy imports are not', () => {
  const files: Record<string, string> = {
    'web/main.tsx': "import { fontEndpoints } from '#contracts';\nvoid import('./lazy.js');",
    'web/lazy.ts': "import { z } from 'zod/v4';",
    'packages/contracts/src/index.ts':
      "export * from './endpoints.js';\nexport type * from './operations.js';",
    'packages/contracts/src/endpoints.ts':
      "import type { ops } from './operations.js';\nimport { schema } from './leak.js';",
    'packages/contracts/src/operations.ts': "import { z } from 'zod/v4';",
    'packages/contracts/src/leak.ts': "export { z as schema } from 'zod';",
  };
  const sources: ModuleSources = {
    read: (file) => files[file]!,
    exists: (file) => file in files,
    imports: { '#contracts': './packages/contracts/src/index.js' },
  };
  expect(eagerZodChains(['web/main.tsx'], sources)).toEqual([
    'web/main.tsx -> packages/contracts/src/index.ts -> packages/contracts/src/endpoints.ts -> packages/contracts/src/leak.ts -> zod',
  ]);
});

const DEFERRED_STARTUP_MODULES = new Set([
  'core/narrative-themes.ts',
  'core/text-diff.ts',
  'core/bulk-replace.ts',
  'web/features/reader/SceneTextEditor.tsx',
  'web/ui/TextDiffView.tsx',
  'web/ui/SaveConflictDialog.tsx',
  'web/features/reader/SelectionRevision.tsx',
  'web/features/reader/SourceVersions.tsx',
  'web/features/reader/SceneDialogs.tsx',
  'web/features/reader/RisuInteractionDialog.tsx',
  'web/features/workspace/StoryWorkspaceHeader.tsx',
  'web/features/workspace/StoryReaderStage.tsx',
  'web/features/workspace/StoryComposerDock.tsx',
  'web/features/reader/SceneInspector.tsx',
  'web/features/library/ContentPicker.tsx',
  'web/features/story/InputTranslation.tsx',
  'web/features/library/PackageStartPicker.tsx',
  'web/features/reader/Bookmarks.tsx',
  'web/features/reader/SceneTitleEditor.tsx',
  'web/features/reader/RisuMessageSurface.tsx',
  'web/features/reader/risu-message.ts',
  'dompurify',
]);

function eagerModuleChains(
  entries: string[],
  forbidden: ReadonlySet<string>,
  sources: ModuleSources
): string[] {
  const parent = new Map<string, string | undefined>(entries.map((entry) => [entry, undefined]));
  const queue = [...entries];
  const reached: string[] = [];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const { specifier } of sourceImports(sources.read(next), next).filter(
      (item) => item.runtime && item.eager
    )) {
      if (forbidden.has(specifier)) {
        const chain = [specifier, next];
        for (let step = parent.get(next); step !== undefined; step = parent.get(step))
          chain.push(step);
        reached.push(chain.reverse().join(' -> '));
        continue;
      }
      const resolved = importedSource(sources, next, specifier);
      if (!resolved) continue;
      if (forbidden.has(resolved)) {
        const chain = [resolved, next];
        for (let step = parent.get(next); step !== undefined; step = parent.get(step))
          chain.push(step);
        reached.push(chain.reverse().join(' -> '));
        continue;
      }
      if (parent.has(resolved)) continue;
      parent.set(resolved, next);
      queue.push(resolved);
    }
  }
  return reached.sort();
}

test('web/main.tsx never statically imports deferred scene editors, dialogs, or narrative themes', () => {
  const chains = eagerModuleChains(['web/main.tsx'], DEFERRED_STARTUP_MODULES, repoSources);
  expect(
    chains,
    [
      'Deferred editor/dialog or built-in narrative theme modules are statically reachable from web/main.tsx:',
      ...chains.map((chain) => `  ${chain}`),
      'Keep scene editors and dialogs behind deferredPanel() and keep core/narrative-themes.ts server-only behind core/builtin-themes.ts.',
    ].join('\n')
  ).toEqual([]);
});

test('eager startup check reports static imports of core/narrative-themes.ts or core/text-diff.ts while allowing lazy and type-only imports', () => {
  const files: Record<string, string> = {
    'web/main.tsx': [
      "import type { Diff } from '../core/text-diff.js';",
      "import { theme } from './theme.js';",
      "void import('../core/text-diff.js');",
      'export const x: Diff | unknown = theme;',
    ].join('\n'),
    'web/theme.ts': "export { cinematicTheme as theme } from '../core/narrative-themes.js';",
    'core/narrative-themes.ts': 'export const cinematicTheme = {};',
    'core/text-diff.ts': 'export type Diff = string; export const diffText = () => "";',
  };
  const sources: ModuleSources = {
    read: (file) => files[file]!,
    exists: (file) => file in files,
    imports: {},
  };
  expect(
    eagerModuleChains(
      ['web/main.tsx'],
      new Set(['core/narrative-themes.ts', 'core/text-diff.ts']),
      sources
    )
  ).toEqual(['web/main.tsx -> web/theme.ts -> core/narrative-themes.ts']);
});

test('web modules never load Node-only modules at runtime', () => {
  const chains = nodeOnlyChains(allWebFiles, repoSources);
  expect(
    chains,
    [
      'The browser bundle reaches Node-only code (node:* builtins, core/local-tokenizers.ts, server/):',
      ...chains.map((chain) => `  ${chain}`),
      'Move the values web/ needs into packages/contracts (wire shapes shared with the server) or a',
      'small browser-safe core/ module such as core/illustration-cuts.ts. Use `import type` for types only.',
    ].join('\n')
  ).toEqual([]);
});

test('a Node builtin reached through a package.json subpath import is reported', () => {
  const files: Record<string, string> = {
    'web/banner.ts': "import { MAINTENANCE_CLOSED } from '#contracts';",
    'packages/contracts/src/index.ts': "export * from './maintenance.js';",
    'packages/contracts/src/maintenance.ts':
      "import { readFileSync } from 'node:fs';\nexport const MAINTENANCE_CLOSED = readFileSync;",
  };
  const sources: ModuleSources = {
    read: (file) => files[file]!,
    exists: (file) => file in files,
    imports: { '#contracts': './packages/contracts/src/index.js' },
  };
  expect(nodeOnlyChains(['web/banner.ts'], sources)).toEqual([
    'web/banner.ts -> packages/contracts/src/index.ts -> packages/contracts/src/maintenance.ts -> node:fs',
  ]);
});

test('web/ keeps only entry files at the root and places all modules under ui/, lib/, or features/<domain>/', () => {
  const webEntries = readdirSync(join(root, 'web'), { withFileTypes: true });
  const rootFiles = webEntries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const rootDirs = webEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(
    rootFiles,
    'Only entry files belong directly under web/. Place shared components under web/ui/, browser utilities under web/lib/, and domain code under web/features/<domain>/.'
  ).toEqual(['index.html', 'main.tsx', 'style.css']);
  expect(
    rootDirs,
    'Unexpected top-level directory under web/. Keep directories restricted to features/, lib/, public/, styles/, and ui/.'
  ).toEqual(['features', 'lib', 'public', 'styles', 'ui']);

  const styleEntries = readdirSync(join(root, 'web', 'styles'), { withFileTypes: true });
  const invalidStyleEntries = styleEntries
    .filter((entry) => !entry.isFile() || !entry.name.endsWith('.css'))
    .map((entry) => entry.name)
    .sort();
  expect(
    invalidStyleEntries,
    'Keep web/styles/ restricted to stylesheet files (.css) imported by web/style.css.'
  ).toEqual([]);

  const featureEntries = readdirSync(join(root, 'web', 'features'), { withFileTypes: true });
  const featureFiles = featureEntries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const featureDirs = featureEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(
    featureFiles,
    'Place feature modules inside a domain directory under web/features/<domain>/ rather than directly in web/features/.'
  ).toEqual([]);
  expect(featureDirs).toEqual([
    'helper',
    'illustration',
    'library',
    'providers',
    'reader',
    'settings',
    'story',
    'workspace',
  ]);
});

const EXPECTED_LAYER_ORDER = '@layer tokens, base, shell, components;';

function inspectStyleEntry(source: string, diskFiles: readonly string[]): string[] {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//gu, '');
  const violations: string[] = [];
  const layerMatch = /@layer\s+tokens\s*,\s*base\s*,\s*shell\s*,\s*components\s*;/u.exec(
    withoutComments
  );
  if (!layerMatch) {
    violations.push(`missing "${EXPECTED_LAYER_ORDER}" declaration`);
  }

  const imports = [...withoutComments.matchAll(/@import\s+([^;]+);/gu)];
  if (imports.length === 0) {
    violations.push('no @import statements found');
  }
  if (layerMatch && imports.some((match) => match.index < layerMatch.index)) {
    violations.push(`"${EXPECTED_LAYER_ORDER}" must precede all @import statements`);
  }

  const importedFiles: string[] = [];
  const seen = new Set<string>();
  for (const match of imports) {
    const target = match[1].trim();
    const specMatch = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)')\s*\)?$/u.exec(target);
    const specifier = specMatch?.[1] ?? specMatch?.[2] ?? '';
    const fileMatch = /^\.\/styles\/([^/\\]+\.css)$/u.exec(specifier);
    if (!fileMatch) {
      violations.push(`unexpected @import target: ${target}`);
      continue;
    }
    const name = fileMatch[1];
    if (seen.has(name)) {
      violations.push(`duplicate @import for ./styles/${name}`);
      continue;
    }
    seen.add(name);
    importedFiles.push(name);
  }

  const diskSet = new Set(diskFiles);
  for (const name of importedFiles) {
    if (!diskSet.has(name)) {
      violations.push(`stale @import "./styles/${name}" has no matching file in web/styles/`);
    }
  }
  for (const name of [...diskFiles].sort()) {
    if (!seen.has(name)) {
      violations.push(`orphan stylesheet web/styles/${name} is not imported by web/style.css`);
    }
  }
  return violations;
}

test('web/style.css declares layer order before imports in 1:1 bijection with web/styles/', () => {
  const styleEntry = readFileSync(join(root, 'web', 'style.css'), 'utf8');
  const styleFilesOnDisk = readdirSync(join(root, 'web', 'styles'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.css'))
    .map((entry) => entry.name)
    .sort();
  expect(styleFilesOnDisk.length).toBeGreaterThan(0);
  expect(
    inspectStyleEntry(styleEntry, styleFilesOnDisk),
    'Keep @layer tokens, base, shell, components; before all @import statements and keep web/style.css imports in 1:1 bijection with web/styles/*.css.'
  ).toEqual([]);

  expect(
    inspectStyleEntry('@import "./styles/tokens.css";\n@layer tokens, base, shell, components;', [
      'tokens.css',
    ])
  ).toEqual([`"${EXPECTED_LAYER_ORDER}" must precede all @import statements`]);
  expect(
    inspectStyleEntry(
      `${EXPECTED_LAYER_ORDER}\n@import "./styles/tokens.css";\n@import "./styles/stale.css";\n@import "./styles/tokens.css";`,
      ['tokens.css', 'orphan.css']
    )
  ).toEqual([
    'duplicate @import for ./styles/tokens.css',
    'stale @import "./styles/stale.css" has no matching file in web/styles/',
    'orphan stylesheet web/styles/orphan.css is not imported by web/style.css',
  ]);
});

test('web/lib and web/ui obey a strict unidirectional layer DAG without upward imports', () => {
  const sources = repoSources;
  const violations: string[] = [];
  for (const file of allWebFiles) {
    const isLib = file.startsWith('web/lib/');
    const isUi = file.startsWith('web/ui/');
    for (const { specifier } of sourceImports(sources.read(file), file)) {
      const target = importedSource(sources, file, specifier);
      if (!target || !target.startsWith('web/')) continue;
      if (target === 'web/main.tsx') {
        violations.push(`${file} -> ${target}`);
      } else if (isLib && (target.startsWith('web/ui/') || target.startsWith('web/features/'))) {
        violations.push(`${file} -> ${target}`);
      } else if (isUi && target.startsWith('web/features/')) {
        violations.push(`${file} -> ${target}`);
      }
    }
  }
  expect(
    violations,
    [
      'Upward layer imports found inside web/:',
      ...violations.map((edge) => `  ${edge}`),
      'Keep web/lib/ independent of web/ui/ and web/features/, and web/ui/ independent of web/features/.',
    ].join('\n')
  ).toEqual([]);
});

const webRuntimeSources = allWebFiles.filter((file) => !/\.test\.[jt]sx?$/u.test(file));

function astLine(node: AstNode): number {
  return node.loc?.start?.line ?? 0;
}

function memberPropertyName(node: AstNode): string | null {
  if (node.type !== 'MemberExpression') return null;
  const prop = node.property as AstNode | undefined;
  if (!prop) return null;
  if (!node.computed && prop.type === 'Identifier') return String(prop.name);
  if (node.computed && prop.type === 'StringLiteral') return String(prop.value);
  return null;
}

function isGlobalProperty(node: AstNode | undefined, names: readonly string[]): boolean {
  if (!node) return false;
  if (node.type === 'Identifier') return names.includes(String(node.name));
  if (node.type === 'MemberExpression') {
    const obj = node.object as AstNode | undefined;
    const prop = memberPropertyName(node);
    return (
      obj?.type === 'Identifier' &&
      (obj.name === 'window' || obj.name === 'globalThis') &&
      prop !== null &&
      names.includes(prop)
    );
  }
  return false;
}

function findEventSourceNew(source: string, file: string): string[] {
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (
      node.type === 'NewExpression' &&
      isGlobalProperty(node.callee as AstNode | undefined, ['EventSource'])
    ) {
      hits.push(`${file}:${astLine(node)} new EventSource(...)`);
    }
  });
  return hits;
}

function findRawStorageKeyCalls(source: string, file: string): string[] {
  const methods = new Set(['getItem', 'setItem', 'removeItem']);
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee as AstNode | undefined;
    if (!callee || callee.type !== 'MemberExpression') return;
    const method = memberPropertyName(callee);
    if (!method || !methods.has(method)) return;
    if (!isGlobalProperty(callee.object as AstNode | undefined, ['localStorage', 'sessionStorage']))
      return;
    const firstArg = (node.arguments as AstNode[] | undefined)?.[0];
    if (firstArg && (firstArg.type === 'StringLiteral' || firstArg.type === 'TemplateLiteral')) {
      hits.push(`${file}:${astLine(node)} storage.${method}(<literal>)`);
    }
  });
  return hits;
}

function findRawFetchCalls(source: string, file: string): string[] {
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (
      node.type === 'CallExpression' &&
      isGlobalProperty(node.callee as AstNode | undefined, ['fetch'])
    ) {
      hits.push(`${file}:${astLine(node)} fetch(...)`);
    }
  });
  return hits;
}

function findDangerouslySetInnerHtml(source: string, file: string): string[] {
  const hits: string[] = [];
  walkAst(parseSource(source, file).program, (node) => {
    if (
      node.type === 'JSXAttribute' &&
      (node.name as AstNode | undefined)?.name === 'dangerouslySetInnerHTML'
    ) {
      hits.push(`${file}:${astLine(node)} dangerouslySetInnerHTML`);
    } else if (node.type === 'ObjectProperty') {
      const key = node.key as AstNode | undefined;
      const name =
        key?.type === 'Identifier'
          ? String(key.name)
          : key?.type === 'StringLiteral'
            ? String(key.value)
            : null;
      if (name === 'dangerouslySetInnerHTML') {
        hits.push(`${file}:${astLine(node)} dangerouslySetInnerHTML`);
      }
    }
  });
  return hits;
}

function collectWebViolations(
  finder: (source: string, file: string) => string[],
  allowFile: (file: string) => boolean = () => false
): string[] {
  return webRuntimeSources
    .filter((file) => !allowFile(file))
    .flatMap((file) => finder(repoSources.read(file), file));
}

test('only web/lib/live-stream.ts opens EventSource connections', () => {
  expect(
    collectWebViolations(findEventSourceNew, (file) => file === 'web/lib/live-stream.ts'),
    'Keep the tab to a single /api/events EventSource managed by web/lib/live-stream.ts so HTTP/1.1 connection limits are never exhausted.'
  ).toEqual([]);
});

test('browser storage access uses web/lib/storage-keys.ts instead of raw string-literal keys', () => {
  expect(
    collectWebViolations(findRawStorageKeyCalls, (file) => file === 'web/lib/storage-keys.ts'),
    'Register every localStorage/sessionStorage key in web/lib/storage-keys.ts so cleanup on chat/bot deletion and storage caps stay complete.'
  ).toEqual([]);
});

test('direct fetch() in web/ is restricted to web/lib/api.ts and allowlisted binary/download callers', () => {
  const allowed = new Set([
    'web/lib/api.ts',
    'web/features/library/RisuExportButton.tsx',
    'web/features/settings/ArchivePanel.tsx',
    'web/features/settings/archive-download.ts',
    'web/features/settings/theme-assets.ts',
    'web/features/story/ManuscriptExportDialog.tsx',
  ]);
  expect(
    collectWebViolations(findRawFetchCalls, (file) => allowed.has(file)),
    'Use callEndpoint() from web/lib/api.ts for JSON endpoints; reserve direct fetch() strictly for binary/download transfers.'
  ).toEqual([]);
  const stale = [...allowed]
    .filter((file) => findRawFetchCalls(repoSources.read(file), file).length === 0)
    .sort();
  expect(stale, 'Remove stale files from the web/ fetch() allowlist once migrated.').toEqual([]);
});

test('dangerouslySetInnerHTML is restricted to sanitized reader surfaces', () => {
  const allowed = new Set([
    'web/features/reader/Prose.tsx',
    'web/features/reader/story-ui-catalog.tsx',
  ]);
  expect(
    collectWebViolations(findDangerouslySetInnerHtml, (file) => allowed.has(file)),
    'Only sanitized reader surfaces (Prose.tsx, story-ui-catalog.tsx) may use dangerouslySetInnerHTML.'
  ).toEqual([]);
});

test('web AST boundary guards catch real violations and ignore comments', () => {
  const safeComments = `
    // new EventSource('/api/events')
    // fetch('/api/ignored')
    /* localStorage.setItem('raw', '1') dangerouslySetInnerHTML */
    const key = storageKeys.theme;
    localStorage.getItem(key);
    query.refetch();
  `;
  expect(findEventSourceNew(safeComments, 'safe.tsx')).toEqual([]);
  expect(findRawStorageKeyCalls(safeComments, 'safe.tsx')).toEqual([]);
  expect(findRawFetchCalls(safeComments, 'safe.tsx')).toEqual([]);
  expect(findDangerouslySetInnerHtml(safeComments, 'safe.tsx')).toEqual([]);

  const badCode = `
    const s = new window.EventSource('/api/events');
    void fetch('/api/sneak');
    void globalThis.fetch('/api/sneak-2');
    sessionStorage.setItem(
      'unregistered-key',
      '1'
    );
    const view = <div dangerouslySetInnerHTML={{ __html: 'x' }} />;
  `;
  expect(findEventSourceNew(badCode, 'bad.tsx')).toHaveLength(1);
  expect(findRawStorageKeyCalls(badCode, 'bad.tsx')).toHaveLength(1);
  expect(findRawFetchCalls(badCode, 'bad.tsx')).toHaveLength(2);
  expect(findDangerouslySetInnerHtml(badCode, 'bad.tsx')).toHaveLength(1);
});
