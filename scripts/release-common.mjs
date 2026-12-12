import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killOwned, root } from './lib.mjs';

export const isMain = (url) =>
  Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(url));

export function parseOptions(args, { values = [], flags = [] } = {}) {
  const result = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (Object.hasOwn(result, key)) throw new Error(`Duplicate option: ${arg}`);
    if (flags.includes(key)) result[key] = true;
    else if (values.includes(key) && args[index + 1] && !args[index + 1].startsWith('--'))
      result[key] = args[++index];
    else throw new Error(`Unknown option or missing value: ${arg}`);
  }
  return result;
}

export function shellQuote(value) {
  if (typeof value !== 'string' || /[\0\r\n]/u.test(value))
    throw new Error('Invalid remote argument');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function readJson(file, missingValue) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) return missingValue;
    throw error;
  }
}

export async function runExternal(
  executable,
  args,
  {
    cwd = root,
    log,
    timeoutMs = 120_000,
    signal,
    redact = (value) => value,
    env = {},
    progress,
    spawnChild = spawn,
    terminateChild = killOwned,
    stopTimeoutMs = 5000,
  } = {}
) {
  if (signal?.aborted) throw new Error('Release cancelled');
  const startedAt = new Date().toISOString();
  const child = spawnChild(executable, args, {
    cwd,
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '',
    timedOut = false,
    cancelled = false;
  let pending = '';
  const append = (chunk) => {
    const text = chunk.toString();
    output += text;
    if (progress) {
      pending += text;
      const lines = pending.split(/\r?\n/u);
      pending = lines.pop();
      for (const line of lines) progress(redact(line));
      if (pending.length > 65536) pending = '';
    }
    if (output.length > 8_000_000) output = output.slice(-8_000_000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  let cleanup;
  let finish, fallback;
  const stop = () => {
    cleanup ??= terminateChild(child).catch((error) => append(`\nCLEANUP: ${error.message}`));
    fallback ??= setTimeout(() => finish?.(-1), stopTimeoutMs);
  };
  const abort = () => {
    cancelled = true;
    stop();
  };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  const code = await new Promise((resolve) => {
    finish = resolve;
    child.once('error', (error) => {
      append(error.message);
      resolve(-1);
    });
    child.once('close', (value) => resolve(value ?? -1));
  });
  clearTimeout(timer);
  clearTimeout(fallback);
  signal?.removeEventListener('abort', abort);
  if (cleanup) {
    let cleanupTimer;
    await Promise.race([
      cleanup,
      new Promise((resolve) => {
        cleanupTimer = setTimeout(resolve, stopTimeoutMs);
      }),
    ]);
    clearTimeout(cleanupTimer);
  }
  output = redact(output);
  if (log) {
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, output);
  }
  const finishedAt = new Date().toISOString();
  return {
    code,
    timedOut,
    cancelled,
    startedAt,
    finishedAt,
    elapsedMs: Date.parse(finishedAt) - Date.parse(startedAt),
    output,
    ...(log ? { log } : {}),
  };
}

export function requireSuccess(result, label) {
  if (result.cancelled) throw new Error(`${label}: cancelled`);
  if (result.timedOut)
    throw new Error(`${label}: timeout; inspect the recorded state before retrying`);
  if (result.code !== 0)
    throw new Error(`${label}: exit ${result.code}\n${result.output.slice(-1600)}`);
  return result;
}
