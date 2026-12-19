import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSource, walkAst } from '../tests/fixtures/source-imports.ts';
import { git } from './change-set.mjs';
import { root } from './lib.mjs';

function titleKey(title) {
  return createHash('sha256').update(title).digest('hex').slice(0, 12);
}

// Keep the intervening source, including hooks, describe/loop boundaries and helpers.
// A blank line between adjacent declarations does not start a new group.
function inventory(source, file) {
  const cases = [],
    shared = [];
  let offset = 0;
  let ambiguous = false;
  const names = new Set();
  const lines = new Set();
  try {
    const ast = parseSource(source, file);
    walkAst(ast, (node) => {
      if (node.type !== 'ExpressionStatement') return;
      const call = node.expression;
      if (call.type !== 'CallExpression' || call.callee.name !== 'test' || !call.arguments.length)
        return;
      const arg = call.arguments[0];
      const dynamic = arg.type === 'TemplateLiteral' && arg.expressions.length > 0;
      if (arg.type !== 'StringLiteral' && arg.type !== 'TemplateLiteral') {
        ambiguous = true;
        return;
      }
      const title = dynamic
        ? source.slice(arg.start, arg.end)
        : (arg.value ?? arg.quasis[0].value.cooked);
      const line = call.loc.start.line;
      if (node.start < offset || names.has(title) || lines.has(line)) ambiguous = true;
      names.add(title);
      lines.add(line);
      const gap = source.slice(offset, node.start).trim();
      if (gap) shared.push(gap);
      offset = node.end;
      const body = source.slice(node.start, node.end);
      cases.push({
        line,
        title,
        template: dynamic ? arg.quasis.map((part) => part.value.cooked) : null,
        body,
        group: shared.length,
        target: file + ':' + line + '@' + titleKey(title),
        visual: body.includes('visualReview'),
      });
    });
    const tail = source.slice(offset).trim();
    if (tail) shared.push(tail);
    return { cases, shared, ambiguous };
  } catch {
    return null; // A partial edit must never narrow a run.
  }
}

// Empty selection means verify the entire file. Compare bodies rather than hunks:
// one insertion may contain several tests, and a deletion may have no new lines.
export function matchingCases(source, file, terms, before) {
  const current = inventory(source, file);
  if (!current || current.ambiguous) return [];
  if (terms.length) {
    const words = terms.map((word) => word.toLowerCase());
    return current.cases.filter(({ body }) => {
      const text = body.toLowerCase();
      return words.some((word) => text.includes(word));
    });
  }
  const prior = before && inventory(before, file);
  if (!prior || prior.ambiguous || JSON.stringify(prior.shared) !== JSON.stringify(current.shared))
    return [];
  const previous = new Map(prior.cases.map((item) => [item.title, item]));
  const retained = current.cases.filter((item) => previous.has(item.title));
  if (
    retained.length !== prior.cases.length ||
    retained.some(
      (item, index) =>
        item.title !== prior.cases[index].title || item.group !== prior.cases[index].group
    )
  )
    return [];
  return current.cases.filter((item) => previous.get(item.title)?.body !== item.body);
}

/** @param {{terms?: string[], base?: string, cwd?: string}} [options] */
export function browserHints(files, specs, options = {}) {
  const { terms = [], base, cwd = root } = options;
  const targets = new Set(),
    lines = [],
    notes = [];
  let visual = false;
  let revision = base;
  if (!terms.length && files.length && base === 'origin/main...HEAD') {
    revision = git(['merge-base', 'origin/main', 'HEAD'], cwd).trim();
  }
  for (const file of files) {
    const entry = specs.get(file);
    if (!entry || entry.launch?.privateMaterials) {
      lines.push(file + (entry ? '  (비공개 샘플 전용)' : '  (feature-map 미등록)'));
      continue;
    }
    const runner = entry.launch?.runner;
    if (runner && runner !== 'browser-harness') {
      lines.push('npm run verify -- ' + runner);
      continue;
    }
    const source = readFileSync(path.join(cwd, file), 'utf8');
    let before;
    if (!terms.length && revision) {
      try {
        before = git(['show', revision + ':' + file], cwd);
      } catch {
        // New or renamed specs have no baseline. Run the whole file.
      }
    }
    const cases = matchingCases(source, file, terms, before);
    if (!cases.length || cases.length > 12) {
      targets.add(file);
      visual ||= source.includes('visualReview');
      continue;
    }
    for (const item of cases) {
      targets.add(item.target);
      visual ||= item.visual;
      if (terms.length)
        notes.push(
          '  ' +
            path.posix.basename(file) +
            ':' +
            item.line +
            '  ' +
            item.title.replace(/\s+/gu, ' ').slice(0, 95)
        );
    }
  }
  if (targets.size)
    lines.unshift('npm run verify -- ' + [...targets].join(' ') + (visual ? ' --visual' : ''));
  return [...lines, ...notes.slice(0, 6)];
}

// Interpolations can vary across cases from the same loop. The static parts of
// the title still have to match the actual Playwright report in order.
export function matchesTitle(item, actual) {
  if (!item.template) return actual === item.title;
  if (!actual?.startsWith(item.template[0])) return false;
  let offset = item.template[0].length;
  for (const part of item.template.slice(1, -1)) {
    const start = actual.indexOf(part, offset);
    if (start < 0) return false;
    offset = start + part.length;
  }
  return actual.slice(offset).endsWith(item.template.at(-1));
}

// Only run this after planVerification has checked the registered paths. Generated
// targets pin the full title, while manual file:line selectors remain supported.
/** @param {string[]} targets */
export function resolveTargets(targets, cwd = root) {
  const loaded = new Map();
  const titles = new Map();
  const files = targets.map((target) => {
    const match = /^(.*):([1-9]\d*)@[0-9a-f]{12}$/u.exec(target);
    if (!match) return target;
    const [, file, line] = match;
    if (!loaded.has(file))
      loaded.set(file, inventory(readFileSync(path.join(cwd, file), 'utf8'), file));
    const parsed = loaded.get(file);
    const item = parsed?.cases.find((entry) => entry.target === target);
    if (!item || parsed.ambiguous)
      throw new Error('Stale test target ' + target + '. Run npm run focus again.');
    const location = file + ':' + line;
    titles.set(location, item);
    return location;
  });
  return { files, titles };
}
