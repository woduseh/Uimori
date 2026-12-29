import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { browserSourceDomains, readFeatureMap } from './feature-map.mjs';
import { root } from './lib.mjs';

const execFileAsync = promisify(execFile);

const PR_LIST_FIELDS = [
  'number',
  'title',
  'author',
  'headRefName',
  'baseRefName',
  'baseRefOid',
  'headRefOid',
  'mergeable',
  'mergeStateStatus',
  'additions',
  'deletions',
  'changedFiles',
  'createdAt',
  'updatedAt',
  'files',
  'statusCheckRollup',
  'body',
].join(',');

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

export function parseDiffHunks(diffText) {
  const hunks = new Map();
  let currentFile = null;
  for (const line of String(diffText ?? '').split(/\r?\n/u)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
    } else if (line.startsWith('@@ ') && currentFile) {
      const match = HUNK_HEADER.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const length = match[2] !== undefined ? Number(match[2]) : 1;
      const end = start + Math.max(length, 1) - 1;
      const list = hunks.get(currentFile) ?? [];
      list.push([start, end]);
      hunks.set(currentFile, list);
    }
  }
  return hunks;
}

export function detectHunkOverlaps(prHunksByNumber, margin = 3) {
  const byFile = new Map();
  for (const [prNumber, fileMap] of prHunksByNumber.entries()) {
    for (const [file, ranges] of fileMap.entries()) {
      const list = byFile.get(file) ?? [];
      list.push({ pr: prNumber, ranges });
      byFile.set(file, list);
    }
  }
  const overlaps = [];
  for (const [file, entries] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (entries.length < 2) continue;
    entries.sort((a, b) => a.pr - b.pr);
    const pairs = [];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const left = entries[i];
        const right = entries[j];
        let conflicting = false;
        let minGap = Number.POSITIVE_INFINITY;
        for (const [a1, b1] of left.ranges) {
          for (const [a2, b2] of right.ranges) {
            if (a1 <= b2 + margin && a2 <= b1 + margin) {
              conflicting = true;
              minGap = 0;
            } else {
              const gap = Math.min(Math.abs(a1 - b2), Math.abs(a2 - b1));
              if (gap < minGap) minGap = gap;
            }
          }
        }
        pairs.push({
          left: left.pr,
          right: right.pr,
          conflicting,
          gap: Number.isFinite(minGap) ? minGap : 0,
        });
      }
    }
    overlaps.push({ file, prs: entries.map((e) => e.pr), pairs });
  }
  return overlaps;
}

export function summarizeChecks(rollup) {
  const checks = Array.isArray(rollup) ? rollup : [];
  const nameOf = (item) => String(item?.name || item?.context || '?');
  const duplicate = checks.filter((item) => nameOf(item) === 'quality').length > 1;
  let quality = duplicate ? 'fail' : 'missing';
  const failed = duplicate ? ['quality:DUPLICATE'] : [];
  const pending = [];
  const passed = [];
  for (const item of checks) {
    const name = nameOf(item);
    if (name === 'quality' && duplicate) continue;
    const conclusion = String(item?.conclusion || item?.state || '').toUpperCase();
    const status = String(item?.status || '').toUpperCase();
    const isCompleted = !status || status === 'COMPLETED';
    let bucket = 'pending';
    if (!isCompleted || !conclusion || conclusion === 'PENDING' || conclusion === 'EXPECTED') {
      bucket = 'pending';
      pending.push(name);
    } else if (name === 'quality' && (status !== 'COMPLETED' || conclusion !== 'SUCCESS')) {
      bucket = 'fail';
      failed.push(`${name}:${conclusion === 'SUCCESS' ? 'MISSING_STATUS' : conclusion}`);
    } else if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') {
      bucket = conclusion === 'SKIPPED' ? 'skipped' : 'pass';
      if (bucket === 'pass') passed.push(name);
    } else {
      bucket = 'fail';
      failed.push(`${name}:${conclusion}`);
    }
    if (name === 'quality') quality = bucket;
  }
  return { quality, passed, pending, failed };
}

export function mapUnrunBrowserDomains(files, featureMap, rollup) {
  // The smoke matrix in quality.yml is conditional. Never infer success from the path alone.
  const checks = Array.isArray(rollup) ? rollup : [];
  const smokePassed = ['browser-smoke (1/2)', 'browser-smoke (2/2)'].every((name) => {
    const matches = checks.filter((check) => check?.name === name);
    return (
      matches.length === 1 &&
      matches[0].status === 'COMPLETED' &&
      matches[0].conclusion === 'SUCCESS'
    );
  });
  const smokeSpecs = new Set(featureMap?.presets?.['browser-smoke']?.specs ?? []);
  const specToDomain = new Map();
  for (const [domain, info] of Object.entries(featureMap?.domains ?? {})) {
    for (const spec of info.specs ?? []) specToDomain.set(spec.file, domain);
  }
  const domains = new Set(browserSourceDomains(files ?? [], featureMap));
  for (const file of files ?? []) {
    if (!file.endsWith('.spec.ts') || (smokePassed && smokeSpecs.has(file))) continue;
    domains.add(specToDomain.get(file) ?? file);
  }
  return [...domains].sort();
}

export function buildTrainPrBody(entries) {
  const lines = [
    'Batch integration train combining verified pull requests in a single CI run.',
    '',
    '### Included PRs',
    ...entries.map((entry) => `- Closes #${entry.number}: ${entry.title}`),
    '',
  ];
  return lines.join('\n');
}

async function runAsync(command, args, { cwd = root, input } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
    });
    return { ok: true, code: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
    };
  }
}

function runSync(command, args, { cwd = root, input } = {}) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    ...(input !== undefined ? { input } : {}),
  });
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function parseFlagArgs(argv) {
  const positional = [];
  const flags = new Map();
  const valueFlags = new Set([
    '--dump',
    '--limit',
    '--timeout',
    '--comment',
    '--comments-file',
    '--base',
    '--title',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.has(arg)) {
      flags.set(arg, argv[++i] ?? '');
    } else if (arg.startsWith('--')) {
      flags.set(arg, true);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function commandAudit(argv) {
  const { flags } = parseFlagArgs(argv);
  const limit = String(flags.get('--limit') || '50');
  const dumpDir = flags.get('--dump') ? path.resolve(String(flags.get('--dump'))) : null;
  const asJson = Boolean(flags.get('--json'));

  const list = await runAsync('gh', [
    'pr',
    'list',
    '--state',
    'open',
    '--limit',
    limit,
    '--json',
    PR_LIST_FIELDS,
  ]);
  if (!list.ok) throw new Error(`gh pr list failed: ${list.stderr}`);
  const prs = JSON.parse(list.stdout).sort((a, b) => a.number - b.number);
  const featureMap = readFeatureMap();

  if (dumpDir) {
    mkdirSync(dumpDir, { recursive: true });
    writeFileSync(path.join(dumpDir, 'prs.json'), `${JSON.stringify(prs, null, 2)}\n`, 'utf8');
  }

  const prHunks = new Map();
  const audited = await mapPool(prs, 6, async (pr) => {
    const diffRes = await runAsync('gh', ['pr', 'diff', String(pr.number)]);
    const diffText = diffRes.ok ? diffRes.stdout : '';
    if (dumpDir) {
      writeFileSync(
        path.join(dumpDir, `pr-${pr.number}.diff`),
        diffRes.ok ? diffText : `DIFF ERROR: ${diffRes.stderr}\n`,
        'utf8'
      );
    }
    prHunks.set(pr.number, parseDiffHunks(diffText));
    let appliesCleanly = false;
    if (diffRes.ok && diffText.trim()) {
      try {
        runSync('git', ['apply', '--check', '-'], { input: diffText });
        appliesCleanly = true;
      } catch {
        appliesCleanly = false;
      }
    }
    const files = (pr.files ?? []).map((f) => f.path);
    const checks = summarizeChecks(pr.statusCheckRollup);
    const unrunDomains = mapUnrunBrowserDomains(files, featureMap, pr.statusCheckRollup);
    return {
      number: pr.number,
      title: pr.title,
      author: pr.author?.login ?? '?',
      headRefName: pr.headRefName,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changedFiles ?? files.length,
      mergeable: pr.mergeable,
      mergeStateStatus: pr.mergeStateStatus,
      quality: checks.quality,
      failedChecks: checks.failed,
      pendingChecks: checks.pending,
      appliesCleanly,
      unrunDomains,
      files,
    };
  });

  const overlaps = detectHunkOverlaps(prHunks);
  const head = runSync('git', ['rev-parse', '--short', 'HEAD']).trim();
  const payload = { head, count: audited.length, prs: audited, overlaps };

  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`HEAD: ${head} | Open PRs: ${audited.length}`);
  for (const pr of audited) {
    const unrun = pr.unrunDomains.length ? ` | unrun-e2e:[${pr.unrunDomains.join(',')}]` : '';
    const applyFlag = pr.appliesCleanly ? 'apply:ok' : 'apply:CONFLICT';
    console.log(
      `#${pr.number} [${pr.author}] (+${pr.additions}/-${pr.deletions}, ${pr.changedFiles}f) ` +
        `${pr.mergeable}/${pr.mergeStateStatus} quality:${pr.quality} ${applyFlag}${unrun} :: ${pr.title}`
    );
  }
  console.log('\n=== HUNK OVERLAPS ===');
  if (overlaps.length === 0) {
    console.log('None');
  } else {
    for (const item of overlaps) {
      const desc = item.pairs
        .map(
          (p) => `#${p.left}<->#${p.right}(${p.conflicting ? 'CONFLICT/ADJ' : `ok,gap=${p.gap}L`})`
        )
        .join(', ');
      console.log(`  ${item.file}: ${desc}`);
    }
  }
}

async function fetchPrState(number) {
  const res = await runAsync('gh', [
    'pr',
    'view',
    String(number),
    '--json',
    'number,state,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,title',
  ]);
  if (!res.ok) throw new Error(`Failed to inspect PR #${number}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

export function planWaveMerge(pr) {
  const checks = summarizeChecks(pr.statusCheckRollup);
  if (checks.quality === 'fail') return { error: `quality failed (${checks.failed.join(', ')})` };
  if (checks.quality !== 'pass' || pr.mergeable !== 'MERGEABLE') return {};
  if (!pr.headRefOid) return { error: '검사한 PR의 커밋을 확인할 수 없어요.' };
  return {
    args: [
      'pr',
      'merge',
      String(pr.number),
      '--squash',
      '--match-head-commit',
      pr.headRefOid,
      '--delete-branch',
    ],
  };
}

async function commandMerge(argv) {
  const { positional, flags } = parseFlagArgs(argv);
  const numbers = positional.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);
  if (numbers.length === 0) {
    throw new Error('Usage: npm run pr:wave -- merge <pr...> [--wait] [--timeout 600] [--no-sync]');
  }
  const wait = Boolean(flags.get('--wait'));
  const noSync = Boolean(flags.get('--no-sync'));
  const timeoutSec = Number(flags.get('--timeout') || 600);
  const deadline = Date.now() + timeoutSec * 1000;

  const remaining = new Set(numbers);
  const merged = [];
  const failed = [];

  while (remaining.size > 0) {
    const states = await mapPool([...remaining], 6, (num) => fetchPrState(num));
    let madeProgress = false;

    for (const pr of states) {
      if (pr.state === 'MERGED') {
        remaining.delete(pr.number);
        merged.push(pr.number);
        continue;
      }
      if (pr.state !== 'OPEN') {
        remaining.delete(pr.number);
        failed.push({ number: pr.number, reason: `state=${pr.state}` });
        continue;
      }
      if (pr.mergeable === 'CONFLICTING') {
        remaining.delete(pr.number);
        failed.push({ number: pr.number, reason: 'CONFLICTING' });
        continue;
      }
      const plan = planWaveMerge(pr);
      if (plan.error) {
        remaining.delete(pr.number);
        failed.push({ number: pr.number, reason: plan.error });
        continue;
      }
      if (plan.args) {
        const res = await runAsync('gh', plan.args);
        if (res.ok) {
          console.log(`MERGED #${pr.number} :: ${pr.title}`);
          remaining.delete(pr.number);
          merged.push(pr.number);
          madeProgress = true;
        } else if (res.stderr.toLowerCase().includes('not up to date')) {
          console.log(
            `UPDATING #${pr.number} (strict branch protection requires update-branch)...`
          );
          const upd = await runAsync('gh', ['pr', 'update-branch', String(pr.number)]);
          if (!upd.ok) {
            remaining.delete(pr.number);
            failed.push({
              number: pr.number,
              reason: `update-branch failed: ${upd.stderr.trim()}`,
            });
          } else {
            madeProgress = true;
          }
        } else {
          remaining.delete(pr.number);
          failed.push({ number: pr.number, reason: res.stderr.trim() || 'merge failed' });
        }
      }
    }

    if (remaining.size === 0) break;
    if (!wait && !madeProgress) {
      for (const num of remaining) {
        failed.push({ number: num, reason: 'checks still pending (re-run with --wait)' });
      }
      break;
    }
    if (!madeProgress) {
      if (Date.now() > deadline) {
        for (const num of remaining) failed.push({ number: num, reason: 'timeout waiting for CI' });
        break;
      }
      console.log(
        `Waiting in parallel for CI on: ${[...remaining].map((n) => `#${n}`).join(', ')}`
      );
      await new Promise((resolve) => setTimeout(resolve, 8000));
    }
  }

  if (!noSync && merged.length > 0) {
    const branch = runSync('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const dirty = runSync('git', ['status', '--porcelain']).trim();
    if (branch === 'main' && !dirty) {
      runSync('git', ['fetch', '--prune', 'origin', 'main']);
      runSync('git', ['merge', '--ff-only', 'origin/main']);
      const head = runSync('git', ['rev-parse', '--short', 'HEAD']).trim();
      console.log(`Synced local main to ${head}`);
    }
  }

  console.log(JSON.stringify({ merged, failed }, null, 2));
  if (failed.length > 0) process.exit(1);
}

async function commandClose(argv) {
  const { positional, flags } = parseFlagArgs(argv);
  const keepBranch = Boolean(flags.get('--keep-branch'));
  const singleComment = flags.get('--comment') ? String(flags.get('--comment')) : null;
  const commentsFile = flags.get('--comments-file')
    ? JSON.parse(readFileSync(path.resolve(String(flags.get('--comments-file'))), 'utf8'))
    : null;

  const targets = commentsFile
    ? Object.entries(commentsFile).map(([num, comment]) => ({
        number: Number(num),
        comment: String(comment),
      }))
    : positional.map((num) => ({ number: Number(num), comment: singleComment }));

  if (targets.length === 0) {
    throw new Error(
      'Usage: npm run pr:wave -- close <pr...> [--comment "..."] | --comments-file <map.json>'
    );
  }

  const results = await mapPool(targets, 4, async ({ number, comment }) => {
    const args = ['pr', 'close', String(number)];
    if (!keepBranch) args.push('--delete-branch');
    if (comment) args.push('--comment', comment);
    const res = await runAsync('gh', args);
    console.log(`CLOSE #${number}: ${res.ok ? 'OK' : `FAIL (${res.stderr.trim()})`}`);
    return { number, ok: res.ok, error: res.ok ? null : res.stderr.trim() };
  });

  if (results.some((r) => !r.ok)) process.exit(1);
}

async function commandTrain(argv) {
  const { positional, flags } = parseFlagArgs(argv);
  const [branch, ...rawNumbers] = positional;
  const numbers = rawNumbers.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);
  if (!branch || numbers.length === 0) {
    throw new Error(
      'Usage: npm run pr:wave -- train <branch> <pr...> [--base main] [--title "..."] [--push] [--draft]'
    );
  }
  const base = String(flags.get('--base') || 'main');
  const dirty = runSync('git', ['status', '--porcelain']).trim();
  if (dirty) throw new Error('Working tree must be clean before starting a PR train.');

  runSync('git', ['fetch', 'origin', base]);
  runSync('git', ['checkout', '-b', branch, `origin/${base}`]);

  const entries = [];
  for (const num of numbers) {
    const meta = await fetchPrState(num);
    const diffRes = await runAsync('gh', ['pr', 'diff', String(num)]);
    if (!diffRes.ok) throw new Error(`Failed to fetch diff for #${num}: ${diffRes.stderr}`);
    try {
      runSync('git', ['apply', '--3way', '-'], { input: diffRes.stdout });
    } catch (error) {
      throw new Error(
        `Conflict applying PR #${num} onto ${branch}. Resolve manually or exclude #${num}.\n${error.message}`
      );
    }
    runSync('git', ['add', '-A']);
    runSync('git', ['commit', '-m', `${meta.title} (#${num})`]);
    entries.push({ number: num, title: meta.title });
    console.log(`APPLIED #${num} :: ${meta.title}`);
  }

  const body = buildTrainPrBody(entries);
  if (flags.get('--push')) {
    runSync('git', ['push', '-u', 'origin', branch]);
    const title =
      String(flags.get('--title') || '') ||
      `chore(wave): integrate ${entries.map((e) => `#${e.number}`).join(', ')}`;
    const createArgs = [
      'pr',
      'create',
      '--base',
      base,
      '--head',
      branch,
      '--title',
      title,
      '--body',
      body,
    ];
    if (flags.get('--draft')) createArgs.push('--draft');
    const created = runSync('gh', createArgs).trim();
    console.log(`TRAIN PR CREATED: ${created}`);
  } else {
    console.log(`\nTrain branch '${branch}' ready with ${entries.length} PRs.\n\n${body}`);
  }
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (subcommand === 'audit') return commandAudit(rest);
  if (subcommand === 'merge') return commandMerge(rest);
  if (subcommand === 'close') return commandClose(rest);
  if (subcommand === 'train') return commandTrain(rest);
  console.error(
    'Usage: npm run pr:wave -- <audit|merge|close|train> [args...]\n' +
      '  audit [--dump <dir>] [--json] [--limit <n>]\n' +
      '  merge <pr...> [--wait] [--timeout <sec>] [--no-sync]\n' +
      '  close <pr...> [--comment "..."] [--comments-file <json>] [--keep-branch]\n' +
      '  train <branch> <pr...> [--base main] [--title "..."] [--push] [--draft]'
  );
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
