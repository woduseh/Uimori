import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { importedSource, sourceImports } from '../tests/fixtures/source-imports.ts';

const moduleFile = (file) => /\.(?:tsx?|mjs)$/u.test(file);

// A stylesheet may change a component without importing it. Report literal class
// matches separately: these are clues, not proof that the rule wins the cascade.
function styleLinks(files, available, cwd) {
  const classes = new Set();
  for (const file of files.filter((name) => name.endsWith('.tsx'))) {
    const source = readFileSync(path.join(cwd, file), 'utf8');
    for (const [, names] of source.matchAll(/\bclassName="([-\w ]+)"/gu)) {
      for (const name of names.split(' ')) if (name.includes('-')) classes.add('.' + name);
    }
    for (const [, name] of source.matchAll(
      /(?:querySelector(?:All)?|closest)(?:<[^>]+>)?\(['"](\.[-\w]+)['"]/gu
    ))
      classes.add(name);
  }
  if (!classes.size) return [];
  const rows = [];
  for (const file of available) {
    if (!file.endsWith('.css')) continue;
    const css = readFileSync(path.join(cwd, file), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
    const hits = (css.match(/\.[a-zA-Z_][-\w]*/gu) ?? []).filter((name) => classes.has(name));
    if (hits.length) rows.push({ file, hits });
  }
  rows.sort((a, b) => b.hits.length - a.hits.length);
  return rows.length
    ? [
        '\n같은 CSS 클래스 후보 (' + rows.length + ')',
        ...rows
          .slice(0, 8)
          .map(({ file, hits }) => '  ' + file + '  ' + [...new Set(hits)].slice(0, 3).join(', ')),
      ]
    : [];
}

// Look one import away in either direction. Parsing only the seed files and
// possible importers avoids loading an AST for every module in the application.
export function impactLines(files, available, cwd) {
  const seeds = new Set(files.filter(moduleFile));
  if (!seeds.size) return [];
  const manifest = path.join(cwd, 'package.json');
  const imports = existsSync(manifest)
    ? (JSON.parse(readFileSync(manifest, 'utf8')).imports ?? {})
    : {};
  const sources = { imports, exists: (file) => available.has(file) };
  const needles = [...seeds].map((file) => '/' + path.posix.parse(file).name);
  for (const [alias, target] of Object.entries(imports)) {
    if (
      typeof target === 'string' &&
      !alias.includes('*') &&
      seeds.has(importedSource(sources, '', alias))
    )
      needles.push(alias);
  }
  const users = new Map(),
    dependencies = new Map();
  const add = (group, file, via, runtime) => {
    if (!group.has(file)) group.set(file, new Map());
    const links = group.get(file);
    links.set(via, runtime || links.get(via));
  };
  const skipped = [];
  for (const file of available) {
    if (!moduleFile(file)) continue;
    const source = readFileSync(path.join(cwd, file), 'utf8');
    if (!seeds.has(file) && !needles.some((needle) => source.includes(needle))) continue;
    let references;
    try {
      references = sourceImports(source, file);
    } catch {
      skipped.push(file);
      continue;
    }
    for (const { specifier, runtime } of references) {
      if (specifier.startsWith('#') && typeof imports[specifier] !== 'string') continue;
      const to = importedSource(sources, file, specifier);
      if (!to || !available.has(to)) continue;
      if (seeds.has(to) && file !== to) add(users, file, to, runtime);
      if (seeds.has(file) && !seeds.has(to)) add(dependencies, to, file, runtime);
    }
  }
  const lines = styleLinks(files, available, cwd);
  for (const [label, links, arrow] of [
    ['이 파일들을 가져오는 곳', users, '→'],
    ['이 파일들이 가져오는 모듈', dependencies, '←'],
  ]) {
    if (!links.size) continue;
    lines.push('\n' + label + ' (' + links.size + ')');
    const rows = [...links].sort(([a, x], [b, y]) => y.size - x.size || a.localeCompare(b));
    for (const [file, via] of rows.slice(0, 20)) {
      const names = [...via].map(
        ([other, runtime]) => path.posix.basename(other) + (runtime ? '' : ' (타입)')
      );
      lines.push('  ' + file + ' ' + arrow + ' ' + names.join(', '));
    }
    if (links.size > 20) lines.push('  외 ' + (links.size - 20) + '개');
  }
  if (skipped.length) lines.push('파싱 제외 ' + skipped.join(', '));
  return lines;
}
