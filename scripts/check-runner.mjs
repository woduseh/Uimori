import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { root } from './lib.mjs';

export function testSummary(stdout) {
  return stripVTControlCharacters(stdout)
    .split(/\r?\n/u)
    .filter((line) => /^\s*(?:Test Files|Tests)\s+|^No (?:affected )?test files found/iu.test(line))
    .map((line) => line.trim())
    .join(' | ');
}

const AMBIENT_AUTH_VARS = ['UIMORI_ACCESS_TOKEN', 'UIMORI_MCP_TOKEN', 'UIMORI_PUBLIC_ORIGIN'];

const DIRECT_NODE_ENTRIES = {
  biome: path.join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome'),
  tsc: path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
  vitest: path.join(root, 'node_modules', 'vitest', 'vitest.mjs'),
};

function cleanCheckEnv() {
  const env = { ...process.env };
  if (env.UIMORI_ALLOW_AMBIENT_AUTH !== '1') {
    for (const key of AMBIENT_AUTH_VARS) delete env[key];
  }
  return env;
}

export async function startChecks(name) {
  const flags = new Set(process.argv.slice(2));
  const allowed = name === 'quality:full' ? ['--fix', '--no-cache'] : ['--fix'];
  for (const flag of flags) {
    if (!allowed.includes(flag)) {
      const usage = allowed.map((option) => `[${option}]`).join(' ');
      console.error(`Unknown option for ${name}: ${flag}\nUsage: npm run ${name} -- ${usage}`);
      process.exit(2);
    }
  }

  const totalStarted = Date.now();
  const env = cleanCheckEnv();
  const results = [];
  const steps = [];
  mkdirSync(path.join(root, 'output', 'cache'), { recursive: true });

  const biome = resolveToolCommand('biome');
  if (flags.has('--fix')) {
    const fix = await runStepAsync(
      'biome(fix)',
      biome,
      ['check', '--write', '.', '--error-on-warnings'],
      env
    );
    results.push(fix);
    if (fix.exitCode !== 0) failWithReport(name, [fix], results, Date.now() - totalStarted);
  } else {
    steps.push(runStepAsync('biome', biome, ['check', '.', '--error-on-warnings'], env));
  }

  const cached = !flags.has('--no-cache');
  const args = cached
    ? [
        '--incremental',
        '--tsBuildInfoFile',
        path.join('output', 'cache', 'tsconfig.tsbuildinfo'),
        '--noEmit',
      ]
    : ['--noEmit'];
  steps.push(
    runStepAsync(cached ? 'tsc(incremental)' : 'tsc', resolveToolCommand('tsc'), args, env)
  );
  return { env, totalStarted, results, steps };
}

export function resolveToolCommand(name) {
  const directEntry = DIRECT_NODE_ENTRIES[name];
  if (directEntry && existsSync(directEntry)) {
    return { command: process.execPath, prefixArgs: [directEntry] };
  }
  const candidate = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? `${name}.cmd` : name
  );
  if (existsSync(candidate)) return { command: candidate, prefixArgs: [] };
  return { command: process.platform === 'win32' ? `${name}.cmd` : name, prefixArgs: [] };
}

export function runStepAsync(label, commandOrTool, args, env) {
  const { command, prefixArgs } =
    typeof commandOrTool === 'string' ? { command: commandOrTool, prefixArgs: [] } : commandOrTool;
  const fullArgs = [...prefixArgs, ...args];
  return new Promise((resolve) => {
    const started = Date.now();
    const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command);
    const child = isCmd
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command, ...fullArgs], {
          cwd: root,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn(command, fullArgs, {
          cwd: root,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({
        label,
        elapsedMs: Date.now() - started,
        exitCode: 1,
        stdout,
        stderr: stderr ? `${stderr}\n${error.message}` : error.message,
      });
    });
    child.on('close', (code) => {
      resolve({
        label,
        elapsedMs: Date.now() - started,
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

export function formatBreakdown(results) {
  return results
    .map((r) => `${r.label}: ${(r.elapsedMs / 1000).toFixed(2)}s${r.exitCode ? ' [FAIL]' : ''}`)
    .join(' · ');
}

export function failWithReport(prefix, failed, allResults, totalMs) {
  for (const result of failed) {
    console.error(`\n=== ${result.label} failed (exit ${result.exitCode}) ===`);
    if (result.stdout.trim()) process.stdout.write(result.stdout);
    if (result.stderr.trim()) process.stderr.write(result.stderr);
  }
  console.error(
    `${prefix} FAIL in ${(totalMs / 1000).toFixed(2)}s (${formatBreakdown(allResults)})`
  );
  process.exit(failed[0].exitCode || 1);
}
