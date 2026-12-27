import { spawn } from 'node:child_process';
import type { AcpQuotaBucket, AcpQuotaGroup, AcpQuotaSnapshot } from '../../core/acp.js';
import { buildAcpEnvironment, ensureAcpWorkspace, type AcpPaths } from './acp-environment.js';
import { isAcpAuthError, resolveAcpExecutable } from './acp-process.js';

const DEFAULT_QUOTA_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const PROBE_CLOSE_GRACE_MS = 1_000;

export type AcpQuotaProbeResult = {
  authRequired: boolean;
  quota: AcpQuotaSnapshot | null;
};

export type AgyCommandRunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    return isRecord(direct) ? direct : null;
  } catch {
    // Fall through: CLI wrappers can emit non-JSON prefix lines before the JSON envelope.
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function bucketWindowOrder(window: string): number {
  const normalized = window.trim().toLowerCase();
  if (normalized === '5h' || normalized.includes('5')) return 0;
  if (normalized === 'daily' || normalized === '1d' || normalized === '24h') return 1;
  if (normalized === 'weekly' || normalized === '7d') return 2;
  return 3;
}

export function parseAcpUsageJson(raw: string): AcpQuotaGroup[] | null {
  const envelope = extractJsonObject(raw);
  if (!envelope) return null;
  if (envelope.status !== 'SUCCESS') return null;
  const command = isRecord(envelope.command) ? envelope.command : null;
  if (!command || command.name !== 'usage' || !isRecord(command.data)) return null;
  const rawGroups = command.data.groups;
  if (!Array.isArray(rawGroups)) return null;

  const groups: AcpQuotaGroup[] = [];
  for (const item of rawGroups.slice(0, 16)) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
    const rawBuckets = Array.isArray(item.buckets) ? item.buckets : [];
    const buckets: AcpQuotaBucket[] = [];
    for (const rawBucket of rawBuckets.slice(0, 16)) {
      if (!isRecord(rawBucket)) continue;
      const fraction = rawBucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;
      const id =
        typeof rawBucket.id === 'string' && rawBucket.id.trim()
          ? rawBucket.id.trim().slice(0, 80)
          : `${groups.length}-${buckets.length}`;
      const name =
        typeof rawBucket.name === 'string' && rawBucket.name.trim()
          ? rawBucket.name.trim().slice(0, 120)
          : id;
      const window =
        typeof rawBucket.window === 'string' && rawBucket.window.trim()
          ? rawBucket.window.trim().slice(0, 40)
          : '';
      let resetTime: string | null = null;
      if (typeof rawBucket.reset_time === 'string' && rawBucket.reset_time.trim()) {
        const parsed = Date.parse(rawBucket.reset_time.trim());
        if (!Number.isNaN(parsed)) resetTime = new Date(parsed).toISOString();
      }
      buckets.push({
        id,
        name,
        window,
        remainingFraction: Math.min(1, Math.max(0, fraction)),
        resetTime,
      });
    }
    buckets.sort((a, b) => bucketWindowOrder(a.window) - bucketWindowOrder(b.window));
    if (!buckets.length) continue;
    groups.push({
      name: item.name.trim().slice(0, 120),
      description:
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim().slice(0, 400)
          : null,
      buckets,
    });
  }
  return groups;
}

export function parseAcpCreditsJson(raw: string): { remaining: number } | null {
  const envelope = extractJsonObject(raw);
  if (!envelope) return null;
  if (envelope.status !== 'SUCCESS') return null;
  const command = isRecord(envelope.command) ? envelope.command : null;
  if (!command || command.name !== 'credits' || !isRecord(command.data)) return null;
  const remaining = command.data.remaining_credits;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) return null;
  return { remaining };
}

export function runNonInteractiveAgy(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    useShell: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<AgyCommandRunResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ code: null, stdout: '', stderr: '' });
  }
  return new Promise((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: options.useShell,
      windowsHide: true,
    });
    const killChild = (signal: NodeJS.Signals) => {
      try {
        child.kill(signal);
      } catch {
        // The child may already be exiting.
      }
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      resolveRun({ code: cancelled ? null : code, stdout, stderr });
    };
    const cancel = () => {
      if (cancelled || settled) return;
      cancelled = true;
      clearTimeout(timer);
      // A kill request can return while Windows still holds the working directory.
      // Wait for close, bounding both termination and any inherited output pipes.
      timer = setTimeout(() => {
        timer = setTimeout(() => finish(null), PROBE_CLOSE_GRACE_MS).unref();
        killChild('SIGKILL');
      }, PROBE_CLOSE_GRACE_MS).unref();
      killChild('SIGTERM');
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    let timer = setTimeout(cancel, options.timeoutMs).unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_BYTES)
        stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES)
        stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
    });
    child.on('error', (err) => {
      stderr = `${stderr}\n${err.message}`.trim();
      if (child.pid === undefined) finish(null);
    });
    child.once('close', finish);
  });
}

export async function probeAcpQuota(
  executable: string,
  paths: AcpPaths,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    runCommand?: (
      command: string,
      args: string[],
      cwd: string,
      env: NodeJS.ProcessEnv
    ) => Promise<AgyCommandRunResult>;
  }
): Promise<AcpQuotaProbeResult> {
  if (options?.signal?.aborted) return { authRequired: false, quota: null };
  const resolved = resolveAcpExecutable(executable);
  if (!resolved.found) return { authRequired: false, quota: null };
  ensureAcpWorkspace(paths);
  const env = buildAcpEnvironment(paths);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
  const run = options?.runCommand
    ? (args: string[]) => options.runCommand!(resolved.command, args, paths.workDir, env)
    : (args: string[]) =>
        runNonInteractiveAgy(resolved.command, args, {
          cwd: paths.workDir,
          env,
          useShell: resolved.useShell,
          timeoutMs,
          signal: options?.signal,
        });

  const [usageRes, creditsRes] = await Promise.all([
    run(['usage', '--json']),
    run(['-p', '/credits', '--output-format', 'json']),
  ]);

  const groups = usageRes.code === 0 ? parseAcpUsageJson(usageRes.stdout) : null;
  const credits = creditsRes.code === 0 ? parseAcpCreditsJson(creditsRes.stdout) : null;

  if (!groups && !credits) {
    const combinedError = `${usageRes.stderr}\n${usageRes.stdout}\n${creditsRes.stderr}`.trim();
    return {
      authRequired: isAcpAuthError(combinedError),
      quota: null,
    };
  }

  return {
    authRequired: false,
    quota: {
      groups: groups ?? [],
      credits,
      checkedAt: new Date().toISOString(),
    },
  };
}
