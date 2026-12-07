import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  cleanCheckEnv,
  failWithReport,
  formatBreakdown,
  resolveLocalBin,
  runStepAsync,
} from './check-runner.mjs';
import { buildFingerprint, root } from './lib.mjs';

const BUILT_PROCESS_TEST = 'tests/server-process.test.ts';

async function isBuildFresh() {
  const identityPath = path.join(root, 'dist', 'build-identity.json');
  if (!existsSync(identityPath)) return false;
  try {
    const manifest = JSON.parse(readFileSync(identityPath, 'utf8'));
    return (await buildFingerprint()).hash === manifest.sourceHash;
  } catch {
    return false;
  }
}

function changedCodeFiles() {
  const gitDiff = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  const untracked = gitDiff(['ls-files', '--others', '--exclude-standard']);
  let files = [
    ...new Set([...gitDiff(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']), ...untracked]),
  ];
  if (!files.length) {
    const branch = gitDiff(['rev-parse', '--abbrev-ref', 'HEAD'])[0];
    if (branch && branch !== 'main') {
      files = gitDiff(['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD']);
    }
  }
  return files.filter(
    (file) =>
      /^(?:core|server|web|packages|scripts|tests)\//u.test(file) &&
      /\.(?:[cm]?[jt]sx?)$/u.test(file) &&
      !/\.spec\.ts$/u.test(file) &&
      existsSync(path.join(root, file))
  );
}

function warnOversizedFiles(files) {
  for (const file of files) {
    if (
      !/^(?:core|server|web)\//u.test(file) ||
      !/\.(?:ts|tsx)$/u.test(file) ||
      file === 'web/features/reader/story-ui-catalog.tsx'
    ) {
      continue;
    }
    const lines = readFileSync(path.join(root, file), 'utf8').split(/\r?\n/u).length;
    if (lines > 1000) {
      console.warn(
        `[size-warning] ${file} has ${lines} lines (> 1000); consider splitting by responsibility.`
      );
    }
  }
}

const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const autoFix = args.has('--fix');
for (const arg of rawArgs) {
  if (arg !== '--fix') {
    console.error(`Unknown option for check:fast: ${arg}\nUsage: npm run check:fast -- [--fix]`);
    process.exit(2);
  }
}

const totalStarted = Date.now();
const env = cleanCheckEnv();
const cacheDir = path.join(root, 'output', 'cache');
mkdirSync(cacheDir, { recursive: true });

const results = [];
if (autoFix) {
  const fixStep = await runStepAsync(
    'biome(fix)',
    resolveLocalBin('biome'),
    ['check', '--write', '.', '--error-on-warnings'],
    env
  );
  results.push(fixStep);
  if (fixStep.exitCode !== 0) {
    failWithReport('check:fast', [fixStep], results, Date.now() - totalStarted);
  }
}

const changed = changedCodeFiles();
warnOversizedFiles(changed);

const steps = [
  ...(autoFix
    ? []
    : [
        runStepAsync('biome', resolveLocalBin('biome'), ['check', '.', '--error-on-warnings'], env),
      ]),
  runStepAsync(
    'tsc(incremental)',
    resolveLocalBin('tsc'),
    [
      '--incremental',
      '--tsBuildInfoFile',
      path.join('output', 'cache', 'tsconfig.tsbuildinfo'),
      '--noEmit',
    ],
    env
  ),
];

let skippedBuiltProcessTest = false;
if (changed.length > 0) {
  const fresh = await isBuildFresh();
  const vitestArgs = ['related', ...changed, '--run', '--passWithNoTests'];
  if (!fresh && !changed.includes(BUILT_PROCESS_TEST)) {
    vitestArgs.push('--exclude', BUILT_PROCESS_TEST);
    skippedBuiltProcessTest = true;
  }
  steps.push(
    runStepAsync(`vitest-related(${changed.length})`, resolveLocalBin('vitest'), vitestArgs, env)
  );
}

results.push(...(await Promise.all(steps)));
const failed = results.filter((result) => result.exitCode !== 0);
const totalMs = Date.now() - totalStarted;

if (failed.length > 0) {
  failWithReport('check:fast', failed, results, totalMs);
}

if (skippedBuiltProcessTest) {
  console.log(
    `[check:fast] skipped ${BUILT_PROCESS_TEST} (dist is stale; run npm run quality:full before shipping)`
  );
}
console.log(`check:fast PASS in ${(totalMs / 1000).toFixed(2)}s (${formatBreakdown(results)})`);
