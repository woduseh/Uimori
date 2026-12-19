import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { browserHints } from './browser-targets.mjs';
import { changedFiles, git } from './change-set.mjs';
import { browserSpecs, readFeatureMap } from './feature-map.mjs';
import { impactLines } from './focus-impact.mjs';
import { gapLines } from './focus-gaps.mjs';
import { root } from './lib.mjs';
import { isMain } from './release-common.mjs';

const usage =
  'npm run focus -- [검색어 ...] [--in 디렉터리] [--impact]  (검색어 생략 시 변경 파일 기준)\n' +
  'npm run focus -- --gaps [--in 디렉터리]  (반복 수정 누락 후보)';
const roots = ['core', 'packages', 'server', 'web', 'scripts', 'tests', 'docs'];
const extensions = ['ts', 'tsx', 'mjs', 'css', 'md', 'json'];
const limits = { 코드: 7, 문서: 4, Vitest: 4, Playwright: 4 };

function parseArgs(args) {
  const terms = new Set(),
    scopes = new Set();
  let impact = false;
  let gaps = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i].trim().replaceAll('\\', '/');
    if (value === '--impact') impact = true;
    else if (value === '--gaps') gaps = true;
    else if (value === '--in') {
      const scope = args[++i]?.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
      if (
        !scope ||
        !roots.includes(scope.split('/')[0]) ||
        scope.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new Error(usage);
      scopes.add(scope + '/');
    } else if (!value || value.startsWith('--')) throw new Error(usage);
    else terms.add(value);
  }
  if (gaps && (terms.size || impact)) throw new Error(usage);
  return { terms: [...terms], scopes: [...scopes], impact, gaps };
}

function group(file) {
  if (file.startsWith('docs/')) return '문서';
  if (file.endsWith('.test.ts')) return 'Vitest';
  if (file.endsWith('.spec.ts')) return 'Playwright';
  return '코드';
}

function excerpt(text, offset) {
  const start = Math.max(0, offset - 35);
  return (
    (start ? '…' : '') +
    text.slice(start, start + 105).trim() +
    (text.length > start + 105 ? '…' : '')
  );
}

// rg is an optional prefilter. Git still controls the candidate paths, and
// without rg (or on an incomplete scan) we search the same files in Node.
function contentHits(terms, scopes, cwd) {
  const dirs = (scopes.length ? scopes : roots).filter((dir) =>
    lstatSync(path.join(cwd, dir), { throwIfNoEntry: false })?.isDirectory()
  );
  if (!dirs.length) return new Set();
  const result = spawnSync(
    'rg',
    [
      '--no-config',
      '--hidden',
      '--no-ignore-dot',
      '--threads=4',
      '--path-separator',
      '/',
      '-il0',
      '-F',
      '-g',
      '*.{' + extensions.join(',') + '}',
      '-g',
      '!docs/releases/**',
      ...terms.flatMap((word) => ['-e', word]),
      '--',
      ...dirs,
    ],
    { cwd, encoding: 'utf8', windowsHide: true }
  );
  if (result.error || (result.status !== 0 && result.status !== 1)) return null;
  return new Set(result.stdout.split('\0'));
}

function search(file, source, terms) {
  const name = file.toLowerCase();
  const body = source.toLowerCase();
  const hits = terms.filter((term) => name.includes(term.folded) || body.includes(term.folded));
  if (!hits.length) return;
  const filename = hits.some(({ folded }) => path.posix.basename(name).includes(folded));
  const exact = hits.filter(({ word }) => file.includes(word) || source.includes(word)).length;
  let best;
  let count = 0;
  for (const [index, text] of source.split(/\r?\n/u).entries()) {
    const lower = text.toLowerCase();
    const term =
      hits.find(({ word }) => text.includes(word)) ??
      hits.find(({ folded }) => lower.includes(folded));
    if (!term) continue;
    count++;
    const declaration =
      /^\s*(?:export (?:default )?)?(?:async )?(?:function|class|interface|type|const|enum) ([\w$]+)/u.exec(
        text
      );
    const definition = declaration?.[1].toLowerCase() === term.folded;
    const priority =
      (text.includes(term.word) ? 8 : 0) +
      (definition ? 4 : declaration || /^#{1,4} /u.test(text) ? 2 : 0);
    if (!best || priority > best.priority)
      best = { line: index + 1, snippet: excerpt(text, lower.indexOf(term.folded)), priority };
  }
  return {
    file,
    ...best,
    score:
      hits.length * 100 +
      exact * 20 +
      (filename ? 16 : 0) +
      (best?.priority ?? 0) +
      Math.min(count, 5),
  };
}

function history(paths, cwd) {
  if (!paths.length) return [];
  return git(
    [
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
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

function coChanges(commits, anchors, isAvailable, seen) {
  const hints = [];
  for (const { subject, files } of commits) {
    if (anchors.length > 1 && anchors.filter((file) => files.includes(file)).length < 2) continue;
    for (const label of ['문서', 'Vitest', 'Playwright']) {
      const nearby = files.filter((file) => group(file) === label && isAvailable(file));
      if (nearby.length > limits[label]) continue;
      for (const file of nearby) {
        if (seen.has(file)) continue;
        hints.push({ file, via: subject.split(' ')[0] });
        seen.add(file);
      }
    }
  }
  return hints;
}

export function focus(args, cwd = root) {
  const { terms, scopes, impact, gaps } = parseArgs(args);
  const changes = changedFiles(cwd);
  const current = new Set(changes.files);
  const output = [
    git(['log', '-1', '--format=%h %s'], cwd).trim(),
    changes.files.length +
      '개 변경 (' +
      changes.base +
      ') · ' +
      (terms.length ? terms.join(' | ') : '변경 파일') +
      (scopes.length ? ' · ' + scopes.join(', ') : ''),
  ];
  const paths = git(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...roots],
    cwd
  ).split('\0');
  const listed = new Set(
    paths.filter(
      (file) =>
        extensions.includes(path.extname(file).slice(1)) &&
        !file.startsWith('docs/releases/') &&
        (!scopes.length || scopes.some((prefix) => file.startsWith(prefix)))
    )
  );
  const isAvailable = (file) =>
    listed.has(file) && lstatSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile();
  const available = () => new Set([...listed].filter(isAvailable));
  if (gaps) return [...output, ...gapLines(changes, available(), cwd, scopes)].join('\n');
  const specs = browserSpecs(readFeatureMap(cwd));
  const matches = [];
  const words = terms.map((word) => ({ word, folded: word.toLowerCase() }));
  const content = terms.length ? contentHits(terms, scopes, cwd) : null;
  for (const file of listed) {
    if (!terms.length) {
      if (current.has(file) && isAvailable(file)) matches.push({ file, score: 1 });
      continue;
    }
    if (
      content &&
      !content.has(file) &&
      !words.some(({ folded }) => file.toLowerCase().includes(folded))
    )
      continue;
    if (!isAvailable(file)) continue;
    const hit = search(file, readFileSync(path.join(cwd, file), 'utf8'), words);
    if (hit) matches.push(hit);
  }
  if (!matches.length) return [...output, '대상 파일 없음', usage].join('\n');
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const code = matches.filter(({ file }) => group(file) === '코드');
  const candidates = code.length ? code : matches;
  const anchors = candidates
    .filter(({ score }) => score === candidates[0].score)
    .slice(0, 3)
    .map(({ file }) => file);
  const commits = history(anchors, cwd);
  const nearby = code.length
    ? coChanges(
        commits,
        code.slice(0, limits.코드).map(({ file }) => file),
        isAvailable,
        new Set(matches.map(({ file }) => file))
      )
    : [];
  for (const [label, limit] of Object.entries(limits)) {
    const rows = matches.filter(({ file }) => group(file) === label);
    if (!rows.length) continue;
    const displayed = rows.slice(0, terms.length ? limit : undefined);
    output.push('\n' + label + ' (' + rows.length + ')');
    if (label === 'Playwright') {
      for (const hint of browserHints(
        displayed.map(({ file }) => file),
        specs,
        { terms, base: changes.base, cwd }
      ))
        output.push('  ' + hint);
    } else {
      if (label === 'Vitest')
        output.push('  npm test -- ' + displayed.map(({ file }) => file).join(' '));
      for (const { file, line, snippet } of displayed) {
        if (label === 'Vitest' && !line) continue;
        const name = label === 'Vitest' ? path.posix.basename(file) : file;
        output.push(
          (current.has(file) ? '* ' : '  ') + name + (line ? ':' + line + '  ' + snippet : '')
        );
      }
    }
    if (rows.length > displayed.length) {
      if (impact) {
        for (const { file, line } of rows.slice(limit, limit + 40))
          output.push('  ' + file + (line ? ':' + line : ''));
      }
      const extra = rows.length - limit - (impact ? 40 : 0);
      if (extra > 0) output.push('  외 ' + extra + '개 · ' + (impact ? '--in' : '--impact'));
    }
  }
  if (impact)
    output.push(
      ...impactLines(
        code.slice(0, limits.코드).map(({ file }) => file),
        available(),
        cwd,
        terms,
        new Set(matches.map(({ file }) => file))
      )
    );
  const suggestions = [];
  for (const label of ['문서', 'Vitest', 'Playwright']) {
    const direct = matches.filter(({ file }) => group(file) === label).length;
    if (direct >= limits[label]) continue;
    const rows = nearby
      .filter(({ file }) => group(file) === label)
      .slice(0, Math.min(limits[label] - direct, 2));
    for (const { file, via } of rows) suggestions.push('  ' + file + '  ↳ 함께 변경 ' + via);
    if (direct || !rows.length) continue;
    if (label === 'Playwright') {
      for (const hint of browserHints(
        rows.map(({ file }) => file),
        specs,
        { cwd }
      ))
        suggestions.push('  ' + hint);
    } else if (label === 'Vitest')
      suggestions.push('  npm test -- ' + rows.map(({ file }) => file).join(' '));
  }
  if (suggestions.length) output.push('\n함께 변경 (이력에서 추정)', ...suggestions);
  if (commits.length)
    output.push(
      '\n최근 이력 (' + anchors.map((file) => path.posix.basename(file)).join(', ') + ')',
      ...commits.map(({ subject }) => '  ' + subject.slice(0, 160))
    );
  return output.join('\n');
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    console.log(args.includes('--help') ? usage : focus(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
