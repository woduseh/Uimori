import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { root } from './lib.mjs';

const AMBIENT_AUTH_VARS = ['UIMORI_ACCESS_TOKEN', 'UIMORI_MCP_TOKEN', 'UIMORI_PUBLIC_ORIGIN'];

function cleanEnv() {
  const env = { ...process.env };
  if (env.UIMORI_ALLOW_AMBIENT_AUTH !== '1') {
    for (const key of AMBIENT_AUTH_VARS) delete env[key];
  }
  return env;
}

function resolveBin(name) {
  const candidate = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? `${name}.cmd` : name
  );
  if (existsSync(candidate)) return candidate;
  return process.platform === 'win32' ? `${name}.cmd` : name;
}

function runStep(label, command, args, env) {
  const started = Date.now();
  const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command);
  if (isCmd) {
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command, ...args], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
  } else {
    execFileSync(command, args, { cwd: root, env, stdio: 'inherit' });
  }
  const elapsedMs = Date.now() - started;
  return { label, elapsedMs };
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
      /^(?:core|server|web|packages|tests)\//u.test(file) &&
      /\.(?:[cm]?[jt]sx?)$/u.test(file) &&
      !/\.spec\.ts$/u.test(file) &&
      existsSync(path.join(root, file))
  );
}

const totalStarted = Date.now();
const env = cleanEnv();
const cacheDir = path.join(root, 'output', 'cache');
mkdirSync(cacheDir, { recursive: true });

const timings = [];
timings.push(runStep('biome', resolveBin('biome'), ['check', '.', '--error-on-warnings'], env));
timings.push(
  runStep(
    'tsc(incremental)',
    resolveBin('tsc'),
    [
      '--incremental',
      '--tsBuildInfoFile',
      path.join('output', 'cache', 'tsconfig.tsbuildinfo'),
      '--noEmit',
    ],
    env
  )
);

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

const changed = changedCodeFiles();
warnOversizedFiles(changed);
if (changed.length > 0) {
  timings.push(
    runStep(
      `vitest-related(${changed.length})`,
      resolveBin('vitest'),
      ['related', ...changed, '--run', '--passWithNoTests'],
      env
    )
  );
}

const totalMs = Date.now() - totalStarted;
const breakdown = timings.map((t) => `${t.label}: ${(t.elapsedMs / 1000).toFixed(2)}s`).join(' · ');
console.log(`check:fast PASS in ${(totalMs / 1000).toFixed(2)}s (${breakdown})`);
