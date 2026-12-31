import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { HelperToolError } from '../app-errors.js';
import type { AcpPaths } from './acp-environment.js';
import { isUimoriMcpServerName } from './pretool-allowlist-hook.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/u;
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60_000;
const MAX_CODE_CHARS = 200_000;
const MAX_INPUT_JSON_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BYTES = 128 * 1024;
const MAX_LISTED_SCRATCH_FILES = 100;
const INTERNAL_TEMP_PREFIX = '.uimori-tmp-';

export type AcpScriptLanguage = 'ts' | 'js' | 'cjs';

export type AcpScriptRunInput = {
  code: string;
  language?: AcpScriptLanguage;
  timeoutMs?: number;
  input?: unknown;
};

export type AcpScriptRunResult = {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  sessionBrainDir: string;
  scratchDir: string;
  scratchFiles: { name: string; bytes: number }[];
};

function assertSafeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!SAFE_SESSION_ID.test(trimmed)) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Invalid ACP session ID');
  }
  return trimmed;
}

function extensionFor(language: AcpScriptLanguage): string {
  if (language === 'cjs') return '.cjs';
  if (language === 'js') return '.mjs';
  return '.mts';
}

function collectAllowedReadDirs(
  paths: AcpPaths,
  sessionId: string,
  brainSessionDir: string
): string[] {
  const dirs: string[] = [brainSessionDir];
  const stagedSessionDir = join(paths.stagedImagesDir, sessionId);
  if (existsSync(stagedSessionDir)) {
    try {
      dirs.push(realpathSync(stagedSessionDir));
    } catch {
      // ignore unreadable staged directory
    }
  }
  if (existsSync(paths.mcpDir)) {
    try {
      for (const entry of readdirSync(paths.mcpDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isUimoriMcpServerName(entry.name)) continue;
        dirs.push(realpathSync(join(paths.mcpDir, entry.name)));
      }
    } catch {
      // ignore unreadable mcp cache directory
    }
  }
  return dirs;
}

function listScratchFiles(scratchDir: string): { name: string; bytes: number }[] {
  if (!existsSync(scratchDir)) return [];
  const entries: { name: string; bytes: number }[] = [];
  try {
    for (const entry of readdirSync(scratchDir, { withFileTypes: true })) {
      if (entry.name.startsWith(INTERNAL_TEMP_PREFIX)) continue;
      if (!entry.isFile()) continue;
      try {
        const stat = statSync(join(scratchDir, entry.name));
        entries.push({ name: entry.name, bytes: stat.size });
      } catch {
        // ignore races
      }
      if (entries.length >= MAX_LISTED_SCRATCH_FILES) break;
    }
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

function buildIsolatedEnv(
  sessionId: string,
  brainSessionDir: string,
  scratchDir: string,
  stagedSessionDir: string,
  inputFile?: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    TZ: process.env.TZ ?? 'UTC',
    SESSION_ID: sessionId,
    SESSION_BRAIN_DIR: brainSessionDir,
    SESSION_SCRATCH_DIR: scratchDir,
    SESSION_STEPS_DIR: join(brainSessionDir, '.system_generated', 'steps'),
    SESSION_STAGED_IMAGES_DIR: stagedSessionDir,
  };
  if (inputFile) env.UIMORI_INPUT_FILE = inputFile;
  if (process.platform === 'win32') {
    const sysRoot = process.env.SYSTEMROOT ?? process.env.SystemRoot;
    if (sysRoot) env.SYSTEMROOT = sysRoot;
  }
  return env;
}

export async function runIsolatedAcpScript(
  paths: AcpPaths,
  sessionId: string,
  input: AcpScriptRunInput,
  signal?: AbortSignal
): Promise<AcpScriptRunResult> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('ABORTED');
  }
  const safeSession = assertSafeSessionId(sessionId);
  if (typeof input.code !== 'string' || !input.code.trim()) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'code must be a non-empty string');
  }
  if (input.code.length > MAX_CODE_CHARS) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `code exceeds maximum length of ${MAX_CODE_CHARS} characters`
    );
  }
  const language: AcpScriptLanguage = input.language ?? 'ts';
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  );

  const rawBrainSessionDir = join(paths.brainDir, safeSession);
  const rawScratchDir = join(rawBrainSessionDir, 'scratch');
  mkdirSync(rawScratchDir, { recursive: true, mode: 0o700 });
  const brainSessionDir = realpathSync(rawBrainSessionDir);
  const scratchDir = realpathSync(rawScratchDir);
  const stagedSessionDir = join(paths.stagedImagesDir, safeSession);

  const runToken = randomUUID();
  const scriptPath = join(
    scratchDir,
    `${INTERNAL_TEMP_PREFIX}script-${runToken}${extensionFor(language)}`
  );
  let inputFile: string | undefined;

  try {
    writeFileSync(scriptPath, input.code, { encoding: 'utf8', mode: 0o600 });
    if (input.input !== undefined) {
      const encoded = JSON.stringify(input.input);
      if (encoded === undefined) {
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'input must be JSON-serializable');
      }
      if (Buffer.byteLength(encoded, 'utf8') > MAX_INPUT_JSON_BYTES) {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          `input exceeds maximum size of ${MAX_INPUT_JSON_BYTES} bytes`
        );
      }
      inputFile = join(scratchDir, `${INTERNAL_TEMP_PREFIX}input-${runToken}.json`);
      writeFileSync(inputFile, encoded, { encoding: 'utf8', mode: 0o600 });
    }

    const readDirs = collectAllowedReadDirs(paths, safeSession, brainSessionDir);
    const nodeArgs = [
      '--permission',
      ...readDirs.map((dir) => `--allow-fs-read=${dir}`),
      `--allow-fs-write=${scratchDir}`,
      '--no-addons',
      '--disable-warning=ExperimentalWarning',
      '--max-old-space-size=256',
      scriptPath,
    ];
    const env = buildIsolatedEnv(
      safeSession,
      brainSessionDir,
      scratchDir,
      stagedSessionDir,
      inputFile
    );

    const startedAt = performance.now();
    return await new Promise<AcpScriptRunResult>((resolveResult, rejectResult) => {
      const child = spawn(process.execPath, nodeArgs, {
        cwd: scratchDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;
      let abortedError: Error | null = null;

      const collect = (
        chunk: Buffer,
        list: Buffer[],
        currentBytes: number
      ): { bytes: number; truncated: boolean } => {
        if (currentBytes >= MAX_STREAM_BYTES) {
          return { bytes: currentBytes, truncated: true };
        }
        const remaining = MAX_STREAM_BYTES - currentBytes;
        if (chunk.length > remaining) {
          list.push(chunk.subarray(0, remaining));
          return { bytes: MAX_STREAM_BYTES, truncated: true };
        }
        list.push(chunk);
        return { bytes: currentBytes + chunk.length, truncated: false };
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const next = collect(chunk, stdoutChunks, stdoutBytes);
        stdoutBytes = next.bytes;
        if (next.truncated) stdoutTruncated = true;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const next = collect(chunk, stderrChunks, stderrBytes);
        stderrBytes = next.bytes;
        if (next.truncated) stderrTruncated = true;
      });

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      const killChild = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore kill races
        }
      };

      const onAbort = () => {
        if (settled) return;
        abortedError = signal?.reason instanceof Error ? signal.reason : new Error('ABORTED');
        cleanup();
        killChild();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChild();
      }, timeoutMs);
      timer.unref();

      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectResult(abortedError ?? error);
      });

      child.once('close', (exitCode, exitSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (abortedError) {
          rejectResult(abortedError);
          return;
        }
        // Remove temporary files before listing scratchFiles so caller sees only user outputs.
        rmSync(scriptPath, { force: true });
        if (inputFile) rmSync(inputFile, { force: true });
        resolveResult({
          ok: exitCode === 0 && !timedOut,
          exitCode,
          signal: exitSignal,
          timedOut,
          durationMs: Math.round(performance.now() - startedAt),
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
          sessionBrainDir: brainSessionDir,
          scratchDir,
          scratchFiles: listScratchFiles(scratchDir),
        });
      });
    });
  } finally {
    rmSync(scriptPath, { force: true });
    if (inputFile) rmSync(inputFile, { force: true });
  }
}
