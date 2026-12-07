import { parse } from '@babel/parser';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';

export type ModuleSources = {
  read(file: string): string;
  exists(file: string): boolean;
  imports: Record<string, unknown>;
};

export function repositorySources(root: string): ModuleSources {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    imports?: Record<string, unknown>;
  };
  const readCache = new Map<string, string>();
  const existsCache = new Map<string, boolean>();
  return {
    read: (file) => {
      let content = readCache.get(file);
      if (content === undefined) {
        content = readFileSync(join(root, file), 'utf8');
        readCache.set(file, content);
      }
      return content;
    },
    exists: (file) => {
      let present = existsCache.get(file);
      if (present === undefined) {
        present = existsSync(join(root, file));
        existsCache.set(file, present);
      }
      return present;
    },
    imports: manifest.imports ?? {},
  };
}

export function importedSource(
  sources: ModuleSources,
  file: string,
  specifier: string
): string | undefined {
  let base: string;
  if (specifier.startsWith('#')) {
    const target = sources.imports[specifier];
    if (typeof target !== 'string')
      throw new Error(
        `${file} imports ${specifier}, which package.json "imports" does not map to a single file`
      );
    base = posix.normalize(target);
  } else if (specifier.startsWith('.')) base = posix.join(posix.dirname(file), specifier);
  else return undefined;
  const stem = base.replace(/\.js$/u, '');
  return [base, `${stem}.ts`, `${stem}.tsx`].find(
    (candidate) => /\.[cm]?[jt]sx?$/u.test(candidate) && sources.exists(candidate)
  );
}

export function sourceFiles(root: string, directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory()
      ? sourceFiles(root, path)
      : /\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)
        ? [path]
        : [];
  });
}

export type AstNode = Record<string, unknown> & {
  type: string;
  loc?: { start?: { line?: number } };
};

type ParsedFile = ReturnType<typeof parse>;
type SourceImport = { specifier: string; runtime: boolean; eager: boolean };

const parsedCache = new Map<string, { source: string; ast: ParsedFile }>();
const importsCache = new Map<string, { source: string; imports: readonly SourceImport[] }>();

export function parseSource(source: string, file = 'input.ts'): ParsedFile {
  const cached = parsedCache.get(file);
  if (cached && cached.source === source) return cached.ast;
  const ast = parse(source, {
    sourceType: 'unambiguous',
    createImportExpressions: true,
    plugins: [
      'typescript',
      ...(file.endsWith('tsx') || file.endsWith('jsx') ? ['jsx' as const] : []),
    ],
  });
  if (parsedCache.size > 4000) parsedCache.clear();
  parsedCache.set(file, { source, ast });
  return ast;
}

export function walkAst(value: unknown, visit: (node: AstNode) => void): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, visit);
    return;
  }
  const node = value as Record<string, unknown>;
  if (typeof node.type === 'string') visit(node as AstNode);
  for (const [key, child] of Object.entries(node)) {
    if (!['loc', 'comments', 'tokens', 'errors', 'extra'].includes(key)) walkAst(child, visit);
  }
}

export function sourceImports(source: string, file = 'input.ts'): SourceImport[] {
  const cached = importsCache.get(file);
  if (cached && cached.source === source) return [...cached.imports];
  const result: SourceImport[] = [];
  const ast = parseSource(source, file);
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      result.push({
        specifier: node.source.value,
        eager: true,
        runtime:
          node.importKind !== 'type' &&
          (node.specifiers.length === 0 ||
            node.specifiers.some(
              (item) => item.type !== 'ImportSpecifier' || item.importKind !== 'type'
            )),
      });
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      result.push({
        specifier: node.source.value,
        eager: true,
        runtime:
          node.exportKind !== 'type' &&
          (node.specifiers.length === 0 ||
            node.specifiers.some(
              (item) => item.type !== 'ExportSpecifier' || item.exportKind !== 'type'
            )),
      });
    } else if (node.type === 'ExportAllDeclaration') {
      result.push({
        specifier: node.source.value,
        eager: true,
        runtime: node.exportKind !== 'type',
      });
    } else if (
      node.type === 'TSImportEqualsDeclaration' &&
      node.moduleReference.type === 'TSExternalModuleReference'
    ) {
      result.push({
        specifier: node.moduleReference.expression.value,
        eager: true,
        runtime: node.importKind !== 'type',
      });
    }
  }
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as Record<string, unknown>;
    const source = (
      node.type === 'ImportExpression' || node.type === 'TSImportType' ? node.source : undefined
    ) as { type?: string; value?: string } | undefined;
    if (source?.type === 'StringLiteral' && typeof source.value === 'string')
      result.push({ specifier: source.value, runtime: node.type !== 'TSImportType', eager: false });
    for (const [key, child] of Object.entries(node))
      if (!['loc', 'comments', 'tokens', 'errors'].includes(key)) visit(child);
  };
  visit(ast.program);
  if (importsCache.size > 4000) importsCache.clear();
  importsCache.set(file, { source, imports: result });
  return [...result];
}
