import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { importedSource, sourceImports } from '../tests/fixtures/source-imports.ts';
import { relatedSymbols } from './focus-symbols.mjs';

const moduleFile = (file) => /\.(?:tsx?|mjs)$/u.test(file);
const isTest = (file) => file.startsWith('tests/');
const nameOf = (file) => path.posix.parse(file).name;
const byScore = (a, b) => b.score - a.score || a.file.localeCompare(b.file);

// Match whole words in camelCase and kebab-case names. For a UI label, infer
// the vocabulary from repeated words in the matching component filenames.
function words(text) {
  return (
    text
      .replace(/([a-z])([A-Z])/gu, '$1 $2')
      .toLowerCase()
      .match(/[a-z]{4,}/gu) ?? []
  );
}

function topics(terms, seeds) {
  const explicit = new Set(terms.flatMap(words));
  if (explicit.size) return explicit;
  const seen = new Set();
  for (const file of seeds)
    for (const word of new Set(words(nameOf(file)))) {
      if (seen.has(word)) explicit.add(word);
      seen.add(word);
    }
  return explicit;
}

// A stylesheet may change a component without importing it. Report literal class
// matches separately: these are clues, not proof that the rule wins the cascade.
function styleLinks(files, available, read, shown, topic) {
  const classes = new Set();
  for (const file of files.filter((name) => name.endsWith('.tsx'))) {
    const source = read(file);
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
  const counts = new Map();
  for (const file of available) {
    if (!file.endsWith('.css') || shown.has(file)) continue;
    const css = read(file).replace(/\/\*[\s\S]*?\*\//gu, '');
    const matches = (css.match(/\.[a-zA-Z_][-\w]*/gu) ?? []).filter((name) => classes.has(name));
    const hits = [...new Set(matches)];
    if (!hits.length) continue;
    for (const name of hits) counts.set(name, (counts.get(name) ?? 0) + 1);
    rows.push({ file, hits, uses: matches.length });
  }
  for (const row of rows) {
    row.hits.sort((a, b) => counts.get(a) - counts.get(b));
    row.score =
      row.hits.reduce((sum, name) => sum + 1 / counts.get(name), 0) +
      Math.log2(row.uses) +
      3 * Number(words(nameOf(row.file)).some((word) => topic.has(word)));
  }
  rows.sort(byScore);
  return rows.length
    ? [
        '\n같은 CSS 클래스 후보 (' + rows.length + ')',
        ...rows
          .slice(0, 4)
          .map(({ file, hits }) => '  ' + file + '  ' + hits.slice(0, 3).join(', ')),
      ]
    : [];
}

// Literal paths are a cheap reverse index and a measure of how ubiquitous a
// dependency is. Only AST-confirmed edges may appear in the report.
function modules(available, read, cwd) {
  const manifest = path.join(cwd, 'package.json');
  const imports = existsSync(manifest)
    ? (JSON.parse(readFileSync(manifest, 'utf8')).imports ?? {})
    : {};
  const sources = { imports, exists: (file) => available.has(file) };
  const resolve = (file, specifier) =>
    specifier.startsWith('#') && typeof imports[specifier] !== 'string'
      ? undefined
      : importedSource(sources, file, specifier);
  const users = new Map(),
    bodies = new Map(),
    parsed = new Map(),
    skipped = [];
  for (const file of available) {
    if (!moduleFile(file)) continue;
    const source = read(file);
    bodies.set(file, source);
    for (const [, spec] of source.matchAll(/['"]([.#][^'"\r\n]+)['"]/gu)) {
      const to = resolve(file, spec);
      if (!to || to === file) continue;
      if (!users.has(to)) users.set(to, new Set());
      users.get(to).add(file);
    }
  }
  function dependencies(file) {
    if (parsed.has(file)) return parsed.get(file);
    const refs = new Map();
    parsed.set(file, refs);
    try {
      for (const { specifier, runtime } of sourceImports(bodies.get(file), file)) {
        const to = resolve(file, specifier);
        if (to && to !== file) refs.set(to, Boolean(runtime || refs.get(to)));
      }
    } catch {
      skipped.push(file);
    }
    return refs;
  }
  return { bodies, users, dependencies, skipped };
}

export function impactLines(files, available, cwd, terms = [], shown = new Set(files)) {
  const seeds = files.filter(moduleFile);
  if (!seeds.length) return [];
  const read = (file) => readFileSync(path.join(cwd, file), 'utf8');
  const { bodies, users, dependencies, skipped } = modules(available, read, cwd);
  const topic = topics(terms, seeds);
  const lines = styleLinks(
    seeds,
    available,
    (file) => bodies.get(file) ?? read(file),
    shown,
    topic
  );
  const fanIn = (file) => [...(users.get(file) ?? [])].filter((f) => !isTest(f)).length;
  const phrases = [...new Set(terms.flatMap((t) => t.match(/[가-힣]{2,}/gu) ?? []))];
  const contexts = new Map();
  for (const file of seeds) {
    const rows = bodies.get(file).split('\n');
    const snippets = [];
    rows.forEach((line, i) => {
      if (terms.some((t) => line.includes(t)))
        snippets.push(rows.slice(Math.max(0, i - 10), i + 11).join('\n'));
    });
    contexts.set(file, snippets.join('\n'));
  }
  const direct = new Map(),
    indirect = new Map();
  // Ranking only, never a test-selection rule. Prefer complete UI phrases and
  // nearby uses over scattered word matches. Dampen shared utilities and tests
  // (the latter have a separate section). A matching name across directories
  // on the second hop is useful evidence of a counterpart in another layer.
  function add(group, file, via, incoming, runtime, boost = 0) {
    if (shown.has(file) || !bodies.has(file)) return;
    const sameFolder = path.posix.dirname(file) === path.posix.dirname(via);
    const name = nameOf(file);
    const overlap = words(name).some((word) => topic.has(word));
    const body = bodies.get(file);
    const lower = body.toLowerCase();
    const related = Math.max(0, ...[...topic].map((word) => lower.split(word).length - 1));
    const localUse = !incoming && name.length > 5 && contexts.get(via)?.includes(name);
    const labelMatch = phrases.length > 1 && phrases.every((part) => body.includes(part));
    const shared = words(name).filter((word) => words(nameOf(via)).includes(word)).length;
    const across = group === indirect && shared > 0 && !sameFolder;
    // Text matches below the first seven are useful corroboration without
    // expanding another full branch of the graph for each one.
    const usersCount = fanIn(file);
    const otherHits =
      group === direct && !incoming
        ? [...(users.get(file) ?? [])].filter(
            (from) => !isTest(from) && shown.has(from) && !seeds.includes(from)
          ).length
        : 0;
    const corroboration = Math.min(4, 2 * otherHits) * (usersCount > 6 ? 6 / usersCount : 1);
    const score =
      boost +
      Number(runtime) +
      Number(sameFolder) +
      2 * Number(overlap) +
      corroboration +
      Math.log2(1 + Math.min(40, related)) +
      4 * Number(Boolean(localUse)) +
      9 * Number(labelMatch) +
      Math.min(3, 2 * shared) +
      2 * Number(across) -
      Math.log2(1 + usersCount) -
      6 * Number(isTest(file));
    const prev = group.get(file);
    const viaCount = (prev?.viaCount ?? 0) + 1;
    if (!prev || score > prev.score)
      group.set(file, { file, via, incoming, runtime, score, viaCount });
    else prev.viaCount = viaCount;
  }
  function expand(file, group, boost) {
    for (const [to, runtime] of dependencies(file)) add(group, to, file, false, runtime, boost);
    for (const from of users.get(file) ?? []) {
      if (shown.has(from) || (group === indirect && isTest(from))) continue;
      const refs = dependencies(from);
      if (refs.has(file)) add(group, from, file, true, refs.get(file), boost);
    }
  }
  for (const [index, file] of seeds.entries()) expand(file, direct, 3 / (index + 1));
  const rank = (group) =>
    [...group.values()]
      .map((row) => ({ ...row, score: row.score + Math.min(3, row.viaCount - 1) }))
      .sort(byScore);
  function display(title, rows, limit) {
    if (!rows.length) return;
    lines.push('\n' + title + ' (' + rows.length + ')');
    for (const { file, via, incoming, runtime } of rows.slice(0, limit)) {
      lines.push(
        '  ' +
          file +
          (incoming ? ' → ' : ' ← ') +
          path.posix.basename(via) +
          (runtime ? '' : ' (타입)')
      );
      shown.add(file);
    }
    if (rows.length > limit) lines.push('  외 ' + (rows.length - limit) + '개');
  }
  const ranked = rank(direct);
  // Reserve part of the list for each direction, then share the remaining slots.
  const priority = new Set(
    [true, false].flatMap((incoming) =>
      ranked.filter((row) => row.incoming === incoming).slice(0, 6)
    )
  );
  ranked.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
  display('직접 연결', ranked, Math.min(18, 14 + seeds.length));
  // Never expand via tests or shared hubs. Only follow a handful of
  // already-displayed modules, so every second hop can be traced back.
  for (const row of ranked
    .filter((row) => shown.has(row.file) && !isTest(row.file) && fanIn(row.file) <= 12)
    .slice(0, 12)) {
    expand(row.file, indirect, row.score * 0.5);
  }
  display('두 단계 연결', rank(indirect), Math.min(12, 6 + seeds.length));
  lines.push(...relatedSymbols(seeds, terms, topic, bodies, shown));
  if (skipped.length) lines.push('파싱 제외 ' + skipped.join(', '));
  return lines;
}
