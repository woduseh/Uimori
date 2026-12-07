import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  cleanCheckEnv,
  failWithReport,
  formatBreakdown,
  resolveToolCommand,
  runStepAsync,
} from './check-runner.mjs';
import { root } from './lib.mjs';

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs);
const autoFix = flags.has('--fix');
const noCache = flags.has('--no-cache');
for (const arg of rawArgs) {
  if (arg !== '--fix' && arg !== '--no-cache') {
    console.error(
      `Unknown option for quality:full: ${arg}\nUsage: npm run quality:full -- [--fix] [--no-cache]`
    );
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
    resolveToolCommand('biome'),
    ['check', '--write', '.', '--error-on-warnings'],
    env
  );
  results.push(fixStep);
  if (fixStep.exitCode !== 0) {
    failWithReport('quality:full', [fixStep], results, Date.now() - totalStarted);
  }
}

const tscArgs = noCache
  ? ['--noEmit']
  : [
      '--incremental',
      '--tsBuildInfoFile',
      path.join('output', 'cache', 'tsconfig.tsbuildinfo'),
      '--noEmit',
    ];

const stage1 = await Promise.all([
  ...(autoFix
    ? []
    : [
        runStepAsync(
          'biome',
          resolveToolCommand('biome'),
          ['check', '.', '--error-on-warnings'],
          env
        ),
      ]),
  runStepAsync(noCache ? 'tsc' : 'tsc(incremental)', resolveToolCommand('tsc'), tscArgs, env),
  runStepAsync('build', process.execPath, [path.join(root, 'scripts', 'build.mjs')], env),
]);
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
