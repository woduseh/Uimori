import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSupportedNode } from './node-runtime.mjs';

try {
  assertSupportedNode();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const serverEntry = path.join(root, 'dist', 'server', 'index.js');

function syncDocsToDist() {
  const srcDocs = path.join(root, 'docs');
  const distDocs = path.join(root, 'dist', 'docs');
  mkdirSync(distDocs, { recursive: true });
  for (const entry of readdirSync(srcDocs, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      cpSync(path.join(srcDocs, entry.name), path.join(distDocs, entry.name));
    }
  }
  const skillsDir = path.join(srcDocs, 'skills');
  if (existsSync(skillsDir)) {
    cpSync(skillsDir, path.join(distDocs, 'skills'), { recursive: true });
  }
}

console.log('[dev:hmr] Compiling server TypeScript...');
const initialCompile = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.server.json'], {
  cwd: root,
  stdio: 'inherit',
});
if (initialCompile.status !== 0) {
  process.exit(initialCompile.status ?? 1);
}
syncDocsToDist();

const children = [];
let shuttingDown = false;

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
    }
  }
  process.exitCode = exitCode;
}

function start(name, args) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  children.push(child);
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    if (code && code !== 0) {
      console.error(`[dev:hmr] ${name} exited with code ${code}`);
      shutdown(code);
    } else if (signal) {
      shutdown(0);
    }
  });
  return child;
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('[dev:hmr] Starting tsc --watch, node --watch server, and Vite HMR (port 5173)...');
start('tsc-watch', [tscBin, '-p', 'tsconfig.server.json', '--watch', '--preserveWatchOutput']);
start('server', ['--watch', serverEntry]);
start('vite', [viteBin]);
