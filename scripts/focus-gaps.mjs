import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parseSource, walkAst } from '../tests/fixtures/source-imports.ts';
import { git } from './change-set.mjs';

const implementation = (file) => /^(?:web|server|core|packages)\/.*\.tsx?$/u.test(file);

// A repeated removal suggests a migration. A new label table can expose
// missed controls even when each control originally had a different label.
function inventory(source, file) {
  const calls = new Map(),
    labels = new Map(),
    catalog = new Map(),
    uses = new Set();
  walkAst(parseSource(source, file), (node) => {
    const line = node.loc.start.line;
    if (
      node.type === 'JSXOpeningElement' &&
      node.name.type === 'JSXIdentifier' &&
      /^[A-Z]/u.test(node.name.name)
    )
      calls.set('<' + node.name.name, line);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier')
      calls.set(node.callee.name + '(', line);
    if (node.type === 'ObjectExpression') {
      const fields = node.properties.filter(
        (prop) =>
          prop.type === 'ObjectProperty' &&
          prop.key.type === 'Identifier' &&
          prop.value.type === 'ArrayExpression' &&
          prop.value.elements[0]?.type === 'StringLiteral'
      );
      if (fields.length >= 2)
        for (const prop of fields) catalog.set(prop.key.name, prop.value.elements[0].value);
    }
    if (
      node.type === 'JSXAttribute' &&
      node.name.type === 'JSXIdentifier' &&
      node.value?.type === 'StringLiteral' &&
      (node.name.name === 'name' || node.name.name.startsWith('data-'))
    ) {
      uses.add(node.value.value);
    }
    if (
      node.type === 'MemberExpression' &&
      node.computed &&
      node.property.value === 0 &&
      node.object.type === 'MemberExpression' &&
      !node.object.computed
    )
      uses.add(node.object.property.name);
    if (
      node.type === 'JSXExpressionContainer' &&
      node.expression.type === 'CallExpression' &&
      node.expression.arguments[0]?.type === 'StringLiteral'
    )
      uses.add(node.expression.arguments[0].value);
    if (
      node.type === 'JSXElement' &&
      node.openingElement.name.type === 'JSXIdentifier' &&
      /^[a-z]/u.test(node.openingElement.name.name)
    ) {
      for (const child of node.children) {
        if (child.type === 'JSXText' && child.value.trim())
          labels.set(child.value.trim(), child.loc.start.line);
        if (child.type === 'JSXExpressionContainer' && child.expression.type === 'StringLiteral')
          labels.set(child.expression.value, child.loc.start.line);
      }
    }
    if (
      node.type === 'ObjectProperty' &&
      node.key.name === 'label' &&
      node.value.type === 'StringLiteral'
    )
      labels.set(node.value.value, line);
  });
  return { calls, labels, catalog, uses };
}

// One Git process for the whole comparison. With -Z, even a filename
// containing a newline is a single request and a missing blob means a new file.
function baseline(files, base, cwd) {
  const raw = execFileSync('git', ['cat-file', '--batch', '-Z'], {
    cwd,
    input: files.map((file) => base + ':' + file + '\0').join(''),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  let offset = 0;
  return files.map(() => {
    const end = raw.indexOf(0, offset);
    const header = raw.toString('utf8', offset, end);
    offset = end + 1;
    if (header.endsWith(' missing')) return '';
    const match = / blob (\d+)$/u.exec(header);
    if (!match) throw new Error('Unexpected git cat-file response');
    const size = Number(match[1]);
    const content = raw.toString('utf8', offset, offset + size);
    offset += size + 1;
    return content;
  });
}

export function gapLines(changes, available, cwd, scopes) {
  const changed = changes.files.filter(
    (file) =>
      implementation(file) && (!scopes.length || scopes.some((scope) => file.startsWith(scope)))
  );
  if (!changed.length) return ['검사할 구현 변경 없음'];
  const base =
    changes.base === 'origin/main...HEAD'
      ? git(['merge-base', 'origin/main', 'HEAD'], cwd).trim()
      : changes.base;
  const sources = baseline(changed, base, cwd);
  const read = (file) => readFileSync(path.join(cwd, file), 'utf8');
  const removed = new Map(),
    keys = new Map(),
    uses = new Set(),
    skipped = new Set();
  function inspect(source, file) {
    try {
      return inventory(source, file);
    } catch {
      skipped.add(file);
      return null;
    }
  }
  for (const [index, file] of changed.entries()) {
    const before = inspect(sources[index], file);
    const after = inspect(available.has(file) ? read(file) : '', file);
    if (!before || !after) continue;
    for (const name of before.calls.keys())
      if (!after.calls.has(name)) removed.set(name, (removed.get(name) ?? 0) + 1);
    for (const [key, label] of after.catalog)
      if (before.catalog.get(key) !== label) keys.set(key, label);
    for (const key of after.uses) uses.add(key);
  }
  const added = new Set([...keys].filter(([key]) => !uses.has(key)).map(([, label]) => label));
  const names = [...removed].filter(([, count]) => count >= 2).map(([name]) => name);
  const lines = [
    '반복 수정 누락 후보 · 호출/태그 ' +
      names.length +
      '개 · 사용처 미확인 문구 ' +
      added.size +
      '개',
  ];
  const rows = [];
  const needles = [
    ...names.map((name) => (name.startsWith('<') ? name : name.slice(0, -1))),
    ...added,
  ];
  if (names.length || added.size)
    for (const file of available) {
      if (!implementation(file)) continue;
      const source = read(file);
      if (!needles.some((needle) => source.includes(needle))) continue;
      const current = inspect(source, file);
      if (!current) continue;
      const hits = [...current.calls].filter(([name]) => names.includes(name));
      for (const [label, line] of current.labels)
        if (added.has(label)) hits.push([JSON.stringify(label), line]);
      if (hits.length) rows.push({ file, hits });
    }
  rows.sort((a, b) => b.hits.length - a.hits.length || a.file.localeCompare(b.file));
  for (const { file, hits } of rows.slice(0, 24)) {
    lines.push(
      '  ' +
        file +
        ':' +
        hits[0][1] +
        '  ' +
        hits
          .slice(0, 3)
          .map(([name]) => name)
          .join(', ') +
        (hits.length > 3 ? ' 외 ' + (hits.length - 3) + '개' : '')
    );
  }
  if (rows.length > 24) lines.push('  외 ' + (rows.length - 24) + '개 · --in');
  if (!rows.length) lines.push('  일치 후보 없음');
  if (skipped.size) lines.push('파싱 제외 ' + [...skipped].join(', '));
  return lines;
}
