import { readFileSync } from 'node:fs';
import { changedFiles, checkTargets } from './change-set.mjs';
import { browserSpecs, readFeatureMap } from './feature-map.mjs';
import path from 'node:path';
import {
  startChecks,
  testSummary,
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
const { base, files } = changedFiles();
const { inputs: changed, browser } = checkTargets(files);
console.log(`[check:fast] ${files.length} changed vs ${base} · browser tests not run`);
if (files.filter((file) => /^(?:web|server|core|packages)\/.*\.tsx?$/u.test(file)).length >= 2)
  console.log('  반복 수정 누락 후보 확인 · npm run focus -- --gaps');
if (browser.length) {
  const { browserHints } = await import('./browser-targets.mjs');
  const specs = browserSpecs(readFeatureMap());
  for (const hint of browserHints(browser, specs, { base })) console.log('  ' + hint);
}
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
const vitest = results.find((result) => result.label.startsWith('vitest-related'));
const summary = vitest
  ? testSummary(vitest.stdout) || 'Vitest summary unavailable'
  : 'no Vitest inputs';
console.log(
  `check:fast PASS in ${(totalMs / 1000).toFixed(2)}s (${formatBreakdown(results)}) — ${summary}`
);
