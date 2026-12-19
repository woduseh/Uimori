import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSource, walkAst } from '../tests/fixtures/source-imports.ts';
import { changedFiles, git } from './change-set.mjs';
import { browserSpecs, readFeatureMap } from './feature-map.mjs';
import { root } from './lib.mjs';
import { isMain } from './release-common.mjs';

const usage = 'npm run focus -- <심볼·경로·화면 문구> ...  (인자 생략 시 변경 파일 기준)';
const roots = ['core', 'packages', 'server', 'web', 'scripts', 'tests', 'docs'];
const limits = { 코드: 7, 문서: 4, Vitest: 4, Playwright: 4 };

function group(file) {
  if (file.startsWith('docs/')) return '문서';
  if (file.endsWith('.test.ts')) return 'Vitest';
  if (file.endsWith('.spec.ts')) return 'Playwright';
  return '코드';
}

function excerpt(text, offset = 0) {
  const start = Math.max(0, offset - 35);
  return (
    (start ? '…' : '') +
    text.slice(start, start + 105).trim() +
    (text.length > start + 105 ? '…' : '')
  );
}

function search(file, source, terms) {
  const name = file.toLowerCase();
  const body = source.toLowerCase();
  const hits = terms.filter((term) => name.includes(term) || body.includes(term));
  if (!hits.length) return;
  const filename = hits.some((term) => path.posix.basename(name).includes(term));
  const lines = source.split(/\r?\n/u);
  let first;
  let declaration;
  for (const [index, text] of lines.entries()) {
    const lower = text.toLowerCase();
    const term = hits.find((word) => lower.includes(word));
    if (!term) continue;
    const line = { line: index + 1, snippet: excerpt(text, lower.indexOf(term)) };
    first ??= line;
    if (
      /^\s*(?:export (?:default )?)?(?:async )?(?:function|class|interface|type|const|enum) /u.test(
        text
      ) ||
      /^#{1,4} /u.test(text)
    ) {
      declaration = line;
      break;
    }
  }
  return {
    file,
    ...(declaration ?? first),
    score: hits.length * 10 + (filename ? 4 : 0) + (declaration ? 2 : 0) + (first ? 1 : 0),
  };
}

// A selector or Korean label often only occurs deep inside the test. Use the
// enclosing test declaration for Playwright's :line, never the assertion line.
export function matchingCases(source, file, terms, diff = '') {
  const cases = [];
  let ast;
  try {
    ast = parseSource(source, file);
  } catch {
    return cases; // During an edit the file may not parse yet. Keep the file-level hint.
  }
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.name !== 'test' || !node.arguments.length)
      return;
    const body = source.slice(node.start, node.end).toLowerCase();
    if (terms.length && !terms.some((term) => body.includes(term))) return;
    const title = node.arguments[0];
    cases.push({
      line: node.loc.start.line,
      end: node.loc.end.line,
      title: excerpt(source.slice(title.start, title.end).replace(/\s+/gu, ' ')),
      visual: body.includes('visualreview'),
    });
  });
  if (terms.length) return cases;
  const selected = new Set();
  for (const [, start, count = '1'] of diff.matchAll(/^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/gmu)) {
    // Edits to shared setup, deleted ranges and new untracked specs need the whole file.
    const item = cases.find(({ line, end }) => line <= +start && end >= +start + +count - 1);
    if (!item || count === '0') return [];
    selected.add(item);
  }
  return [...selected];
}

function history(paths, cwd) {
  if (!paths.length) return [];
  return git(
    [
      '--literal-pathspecs',
      'log',
      '-3',
      '--no-renames',
      '--full-diff',
      '--name-only',
      '--format=%x00%h %s',
      '--',
      ...paths,
    ],
    cwd
  )
    .split('\0')
    .filter(Boolean)
    .map((block) => {
      const [subject, ...files] = block.trim().split(/\r?\n/u);
      return { subject, files };
    });
}

export function browserHints(file, entry, { terms = [], base, via, cwd = root } = {}) {
  if (!entry) return [file + '  (feature-map 미등록)'];
  if (entry.launch?.privateMaterials) return [file + '  (비공개 샘플 전용)'];
  const runner = entry.launch?.runner;
  const command = 'npm run verify -- ';
  if (runner && runner !== 'browser-harness') return [command + runner];
  const diff =
    base && !terms.length && !via
      ? git(
          ['--literal-pathspecs', 'diff', '-U0', '--no-color', '--no-ext-diff', base, '--', file],
          cwd
        )
      : '';
  const source = readFileSync(path.join(cwd, file), 'utf8');
  const cases = via ? [] : matchingCases(source, file, terms, diff);
  if (!terms.length || !cases.length) {
    const targets = cases.length ? cases.map(({ line }) => file + ':' + line).join(' ') : file;
    const visual = source.includes('visualReview') ? ' --visual' : '';
    return [command + targets + visual + (via ? '  # 함께 변경 ' + via : '')];
  }
  const lines = cases
    .slice(0, 5)
    .map(
      ({ line, visual, title }) =>
        command + file + ':' + line + (visual ? ' --visual' : '') + '  # ' + title
    );
  if (cases.length > lines.length) lines.push('외 ' + (cases.length - lines.length) + '건');
  return lines;
}

export function focus(args, cwd = root) {
  const terms = args.map((arg) => arg.trim().toLowerCase().replaceAll('\\', '/')).filter(Boolean);
  if (args.length && !terms.length) throw new Error(usage);
  const changes = changedFiles(cwd);
  const current = new Set(changes.files);
  const specs = browserSpecs(readFeatureMap(cwd));
  const output = [
    git(['log', '-1', '--format=%h %s'], cwd).trim(),
    `${changes.files.length}개 변경 (${changes.base}) · ${terms.length ? args.join(' | ') : '변경 파일'}`,
  ];
  const paths = git(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...roots],
    cwd
  )
    .split('\0')
    .filter(
      (file) => /\.(?:tsx?|mjs|css|md|json)$/u.test(file) && !file.startsWith('docs/releases/')
    );
  const available = new Set(
    paths.filter((file) => lstatSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile())
  );
  const read = (file) => readFileSync(path.join(cwd, file), 'utf8');
  const matches = [];
  for (const file of available) {
    const hit = terms.length
      ? search(file, read(file), terms)
      : current.has(file) && { file, score: 1 };
    if (hit) matches.push(hit);
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const code = matches.filter(({ file }) => group(file) === '코드');
  const candidates = code.length ? code : matches;
  const anchors = candidates
    .filter(({ score }) => score === candidates[0].score)
    .slice(0, 3)
    .map(({ file }) => file);
  const commits = history(anchors, cwd);
  const seen = new Set(matches.map(({ file }) => file));
  for (const { subject, files } of commits) {
    // Broad migrations and repo-wide formatting rarely identify a useful nearby test.
    if (anchors.length > 1 && anchors.filter((file) => files.includes(file)).length < 2) continue;
    const nearby = files.filter((file) => available.has(file) && group(file) !== '코드');
    for (const file of nearby) {
      if (
        !seen.has(file) &&
        nearby.filter((other) => group(other) === group(file)).length <= limits[group(file)]
      ) {
        matches.push({ file, via: subject.split(' ')[0] });
        seen.add(file);
      }
    }
  }
  if (!matches.length) return [...output, '대상 파일 없음', usage].join('\n');
  for (const [label, limit] of Object.entries(limits)) {
    const rows = matches.filter(({ file }) => group(file) === label);
    if (!rows.length) continue;
    output.push('\n' + label + ' (' + rows.length + ')');
    for (const { file, line, snippet, via } of rows.slice(0, limit)) {
      const hint = via ? '  ↳ 함께 변경 ' + via : line ? ':' + line + '  ' + snippet : '';
      if (label === 'Playwright') {
        const rows = browserHints(file, specs.get(file), { terms, base: changes.base, via, cwd });
        for (const row of rows) output.push('  ' + row);
      } else if (label === 'Vitest') {
        output.push('  npm test -- ' + file + (hint ? '  # ' + hint.trim() : ''));
      } else {
        output.push((current.has(file) ? '* ' : '  ') + file + hint);
      }
    }
  }
  if (commits.length)
    output.push(
      '\n최근 이력 (' + anchors.map((file) => path.posix.basename(file)).join(', ') + ')',
      ...commits.map(({ subject }) => '  ' + subject.slice(0, 160))
    );
  return output.join('\n');
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  console.log(args.includes('--help') ? usage : focus(args));
}
