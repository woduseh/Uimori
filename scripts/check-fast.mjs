import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  startChecks,
  failWithReport,
  formatBreakdown,
  resolveToolCommand,
  runStepAsync,
} from './check-runner.mjs';
import { assertBuild, root } from './lib.mjs';

const BUILT_PROCESS_TEST = 'tests/server-process.test.ts';

async function isBuildFresh() {
  try {
    await assertBuild();
    return true;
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

const { env, totalStarted, results, steps } = await startChecks('check:fast');
const changed = changedCodeFiles();
warnOversizedFiles(changed);

let skippedBuiltProcessTest = false;
if (changed.length > 0) {
  steps.push(
    (async () => {
      const vitestArgs = ['related', ...changed, '--run', '--passWithNoTests'];
      if (!changed.includes(BUILT_PROCESS_TEST) && !(await isBuildFresh())) {
        vitestArgs.push('--exclude', BUILT_PROCESS_TEST);
        skippedBuiltProcessTest = true;
      }
      return runStepAsync(
        `vitest-related(${changed.length})`,
        resolveToolCommand('vitest'),
        vitestArgs,
        env
      );
    })()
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
