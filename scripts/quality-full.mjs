import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  startChecks,
  failWithReport,
  formatBreakdown,
  resolveToolCommand,
  runStepAsync,
} from './check-runner.mjs';
import { root } from './lib.mjs';

const { env, totalStarted, results, steps } = await startChecks('quality:full');
steps.push(runStepAsync('build', process.execPath, [path.join(root, 'scripts', 'build.mjs')], env));
const stage1 = await Promise.all(steps);
results.push(...stage1);

const stage1Failed = stage1.filter((result) => result.exitCode !== 0);
if (stage1Failed.length > 0) {
  failWithReport('quality:full', stage1Failed, results, Date.now() - totalStarted);
}

const testStep = await runStepAsync('vitest', resolveToolCommand('vitest'), ['run'], env);
results.push(testStep);

const totalMs = Date.now() - totalStarted;
if (testStep.exitCode !== 0) {
  failWithReport('quality:full', [testStep], results, totalMs);
}

const summaryLine = stripVTControlCharacters(testStep.stdout)
  .split(/\r?\n/u)
  .filter((line) => /^\s*(?:Test Files|Tests)\s+/u.test(line))
  .map((line) => line.trim())
  .join(' | ');

console.log(
  `quality:full PASS in ${(totalMs / 1000).toFixed(2)}s (${formatBreakdown(results)})${summaryLine ? ` — ${summaryLine}` : ''}`
);
