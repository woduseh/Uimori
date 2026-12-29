import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AgentCliUpdateStatus } from '#contracts';
import type { AcpStatus } from '../core/acp.js';
import {
  parseAcpCreditsJson,
  parseAcpUsageJson,
  probeAcpQuota,
  runNonInteractiveAgy,
} from '../server/acp/acp-quota.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import {
  AgentCliUpdateService,
  agyManifestPlatform,
  validateAgyVersion,
  validateCodexVersion,
} from '../server/agent-cli-updater.js';
import { createApp, type App } from '../server/app.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Antigravity quota and credits parsing', () => {
  test('parses real agy usage --json envelope and orders 5h before weekly', () => {
    const raw = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.54726,
                  reset_time: '2026-12-12T23:00:32Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.9305,
                  reset_time: '2026-12-08T23:34:58Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Models within this group: Claude Opus 5.5',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1.2,
                  reset_time: '2026-12-15T17:56:06Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: -0.1,
                  reset_time: 'not-a-date',
                },
              ],
            },
          ],
        },
      },
    });

    const groups = parseAcpUsageJson(`some notice line\n${raw}`);
    expect(groups).toHaveLength(2);
    expect(groups![0]!.name).toBe('Gemini Models');
    expect(groups![0]!.buckets.map((b) => b.window)).toEqual(['5h', 'weekly']);
    expect(groups![0]!.buckets[0]!.remainingFraction).toBeCloseTo(0.9305, 4);
    expect(groups![0]!.buckets[0]!.resetTime).toBe('2026-12-08T23:34:58.000Z');
    // Values outside [0, 1] are clamped and invalid reset times normalize to null.
    expect(groups![1]!.buckets[0]!.remainingFraction).toBe(0);
    expect(groups![1]!.buckets[0]!.resetTime).toBeNull();
    expect(groups![1]!.buckets[1]!.remainingFraction).toBe(1);
  });

  test('parses agy -p /credits --output-format json and rejects invalid payloads', () => {
    expect(
      parseAcpCreditsJson(
        JSON.stringify({
          status: 'SUCCESS',
          command: { name: 'credits', data: { remaining_credits: 420 } },
        })
      )
    ).toEqual({ remaining: 420 });
    expect(
      parseAcpCreditsJson(
        JSON.stringify({
          status: 'SUCCESS',
          command: { name: 'credits', data: { remaining_credits: 0 } },
        })
      )
    ).toEqual({ remaining: 0 });
    expect(
      parseAcpCreditsJson(
        JSON.stringify({
          status: 'ERROR',
          command: { name: 'credits', data: { remaining_credits: 10 } },
        })
      )
    ).toBeNull();
    expect(
      parseAcpCreditsJson(
        JSON.stringify({
          status: 'SUCCESS',
          command: { name: 'credits', data: { remaining_credits: -5 } },
        })
      )
    ).toBeNull();
  });

  test.each(['abort', 'timeout'])(
    'an agy probe releases its working directory before resolving on %s',
    async (trigger) => {
      const kill = vi.spyOn(ChildProcess.prototype, 'kill');
      const controller = new AbortController();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runNonInteractiveAgy(process.execPath, ['--version'], {
          cwd: makeTempDir('uimori-probe-'),
          env: process.env,
          useShell: false,
          timeoutMs: 100,
          signal: controller.signal,
        });
        if (trigger === 'abort') controller.abort();
        else vi.advanceTimersByTime(100);
        const child = kill.mock.contexts[0] as ChildProcess;
        const closed = vi.fn();
        child.once('close', closed);
        expect((await pending).code).toBeNull();
        expect(closed).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        kill.mockRestore();
      }
    }
  );

  test('probeAcpQuota combines usage and credits and detects auth errors', async () => {
    const dir = makeTempDir('uimori-acp-quota-');
    const paths = resolveAcpPaths(join(dir, 'app.sqlite'));
    const ok = await probeAcpQuota(process.execPath, paths, {
      runCommand: async (_cmd, args) => {
        if (args[0] === 'usage') {
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      buckets: [
                        {
                          id: 'gemini-5h',
                          name: 'Five Hour Limit Remaining',
                          window: '5h',
                          remaining_fraction: 0.85,
                          reset_time: '2026-12-08T23:34:58Z',
                        },
                      ],
                    },
                  ],
                },
              },
            }),
          };
        }
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: { name: 'credits', data: { remaining_credits: 75 } },
          }),
        };
      },
    });
    expect(ok.authRequired).toBe(false);
    expect(ok.quota?.groups).toHaveLength(1);
    expect(ok.quota?.credits).toEqual({ remaining: 75 });

    const authErr = await probeAcpQuota(process.execPath, paths, {
      runCommand: async () => ({
        code: 1,
        stdout: '',
        stderr: 'Error: not authenticated. Please sign in first.',
      }),
    });
    expect(authErr.authRequired).toBe(true);
    expect(authErr.quota).toBeNull();
  });

  test('GET /api/acp/status skips quota, ?quota=1 refreshes in background, and POST /api/acp/quota/refresh forces fresh read', async () => {
    const dir = makeTempDir('uimori-acp-quota-route-');
    let calls = 0;
    let releaseFirstQuota!: () => void;
    const firstQuotaGate = new Promise<void>((resolve) => {
      releaseFirstQuota = resolve;
    });
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-build',
      testMode: true,
      acp: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        quotaProbe: async () => {
          calls += 1;
          const currentCall = calls;
          if (currentCall === 1) await firstQuotaGate;
          return {
            authRequired: false,
            quota: {
              groups: [
                {
                  name: 'Gemini Models',
                  description: null,
                  buckets: [
                    {
                      id: 'gemini-5h',
                      name: 'Five Hour Limit Remaining',
                      window: '5h',
                      remainingFraction: currentCall === 1 ? 0.9 : 0.75,
                      resetTime: '2026-12-08T23:34:58.000Z',
                    },
                  ],
                },
              ],
              credits: { remaining: currentCall === 1 ? 10 : 25 },
              checkedAt: new Date().toISOString(),
            },
          };
        },
      },
    });
    apps.push(app);

    const invalidated = vi.spyOn(app.store, 'invalidated');
    try {
      // Helper panel status read never triggers or waits on quota probes.
      const helperStatus = (
        await app.inject({ method: 'GET', url: '/api/acp/status' })
      ).json() as AcpStatus;
      expect(helperStatus.state).toBe('idle');
      expect(helperStatus.quota).toBeNull();
      expect(helperStatus.quotaPending).toBeUndefined();
      expect(calls).toBe(0);

      // Settings status read (?quota=1) returns immediately with quotaPending while probing in background.
      const pending = (
        await app.inject({ method: 'GET', url: '/api/acp/status?quota=1' })
      ).json() as AcpStatus;
      expect(pending.quota).toBeNull();
      expect(pending.quotaPending).toBe(true);
      expect(calls).toBe(1);

      releaseFirstQuota();
      await vi.waitFor(() => {
        expect(invalidated).toHaveBeenCalledWith('acp-status');
      });

      // Subsequent GET within 30s TTL hits cache immediately.
      const cached = (
        await app.inject({ method: 'GET', url: '/api/acp/status?quota=1' })
      ).json() as AcpStatus;
      expect(cached.quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.9);
      expect(cached.quota?.credits).toEqual({ remaining: 10 });
      expect(cached.quotaPending).toBeUndefined();
      expect(calls).toBe(1);

      // Explicit refresh waits and bypasses cache.
      const refreshed = (
        await app.inject({ method: 'POST', url: '/api/acp/quota/refresh', payload: {} })
      ).json() as AcpStatus;
      expect(refreshed.quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.75);
      expect(refreshed.quota?.credits).toEqual({ remaining: 25 });
      expect(refreshed.quotaPending).toBeUndefined();
      expect(calls).toBe(2);
    } finally {
      invalidated.mockRestore();
    }
  });
});

describe('AgentCliUpdateService', () => {
  function stagedUpdate() {
    const dir = makeTempDir('uimori-cli-stage-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);
    const priorDir = join(toolsDir, 'agy', 'versions', '1.5.20');
    const prior = join(priorDir, 'agy.exe');
    const pointer = join(toolsDir, 'agy', 'current.json');
    mkdirSync(priorDir, { recursive: true });
    writeFileSync(prior, 'old');
    writeFileSync(
      pointer,
      JSON.stringify({ version: '1.5.20', executable: prior, installedAt: '2026-01-01' })
    );
    const binary = Buffer.from('synthetic CLI');
    const manifest = {
      version: '1.6.0',
      url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.0',
      sha512: createHash('sha512').update(binary).digest('hex'),
    };
    const canRun = vi.fn(() => true);
    const probe = vi.fn(() => '1.6.0');
    const apply = vi.fn(async () => 'applied' as const);
    const requests: string[] = [];
    const service = new AgentCliUpdateService({
      store,
      dbPath,
      toolsDir,
      platform: 'win32',
      arch: 'x64',
      codexEnabled: true,
      canRun,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href === manifest.url) {
          requests.push('download');
          return new Response(binary);
        }
        if (href.endsWith('windows_amd64.json')) {
          requests.push('agy');
          return Response.json(manifest);
        }
        requests.push('codex');
        return Response.json({ version: '0.181.0' });
      },
      probeVersion: async (tool, executable) =>
        tool === 'codex' ? '0.180.0' : executable.startsWith(toolsDir) ? probe() : '1.5.0',
      installCodexIntoDir: async () => {
        throw new Error('Unexpected Codex installation');
      },
    });
    service.attachRuntime('agy', { applyUpdatedExecutable: apply });
    return { service, toolsDir, prior, pointer, probe, canRun, apply, requests };
  }

  test.each(['shutdown', 'maintenance', 'version mismatch'])(
    'keeps the prior agy selection after %s during the staged probe',
    async (reason) => {
      const { service, toolsDir, prior, pointer, probe, canRun, apply } = stagedUpdate();
      const original = readFileSync(pointer, 'utf8');
      probe.mockImplementationOnce(() => {
        if (reason === 'shutdown') service.close();
        if (reason === 'maintenance') canRun.mockReturnValue(false);
        return reason === 'version mismatch' ? '1.5.99' : '1.6.0';
      });
      const result = await service.checkAndUpdate({ tool: 'agy', apply: true });
      expect(probe).toHaveBeenCalledOnce();
      expect(result.tools.agy.state).toBe('error');
      expect(service.resolveExecutable('agy')).toBe(prior);
      expect(readFileSync(pointer, 'utf8')).toBe(original);
      expect(readdirSync(join(toolsDir, 'staging'))).toEqual([]);
      expect(readdirSync(join(toolsDir, 'agy', 'versions'))).toEqual(['1.5.20']);
      expect(apply).not.toHaveBeenCalled();
      service.close();
    }
  );

  test('overlapping checks only share work that covers the requested tools and installation', async () => {
    const { service, requests, apply } = stagedUpdate();
    const checking = service.checkAndUpdate({ tool: 'agy', apply: false });
    const both = service.checkAndUpdate({ apply: false });
    const install = service.checkAndUpdate({ tool: 'agy', apply: true });
    const duplicate = service.checkAndUpdate({ tool: 'agy', apply: true });
    expect((await checking).tools.agy.state).toBe('update-available');
    expect((await both).tools.codex.latestVersion).toBe('0.181.0');
    expect((await install).tools.agy.state).toBe('updated');
    expect((await duplicate).tools.agy.currentVersion).toBe('1.6.0');
    expect(requests).toEqual(['agy', 'codex', 'agy', 'download']);
    expect(apply).toHaveBeenCalledOnce();
    expect(service.status().running).toBe(false);
    service.close();
  });

  test('validates platform mapping and versions', () => {
    expect(agyManifestPlatform('linux', 'arm64')).toBe('linux_arm64');
    expect(agyManifestPlatform('linux', 'x64')).toBe('linux_amd64');
    expect(agyManifestPlatform('darwin', 'arm64')).toBe('darwin_arm64');
    expect(agyManifestPlatform('win32', 'x64')).toBe('windows_amd64');
    expect(agyManifestPlatform('win32', 'arm64')).toBe('windows_arm64');
    expect(agyManifestPlatform('freebsd', 'x64')).toBeNull();
    expect(validateAgyVersion('1.5.26')).toBe('1.5.26');
    expect(validateAgyVersion('bad')).toBeNull();
    expect(validateCodexVersion('0.180.0')).toBe('0.180.0');
    expect(validateCodexVersion('0.179.9')).toBeNull();
  });

  test('downloads, SHA-512 verifies, and atomically switches agy and codex binaries', async () => {
    const dir = makeTempDir('uimori-cli-upd-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);

    const agyBinaryContent = Buffer.from('#!/bin/sh\necho 1.6.0\n', 'utf8');
    const agySha512 = createHash('sha512').update(agyBinaryContent).digest('hex');

    const agyApply = vi.fn<() => Promise<'applied' | 'pending-restart'>>(async () => 'applied');
    const codexApply = vi.fn<() => Promise<'applied' | 'pending-restart'>>(
      async () => 'pending-restart'
    );

    const service = new AgentCliUpdateService({
      store,
      dbPath,
      toolsDir,
      platform: 'linux',
      arch: 'arm64',
      codexEnabled: true,
      agyManifestUrl: 'https://antigravity.google/manifests/linux_arm64.json',
      codexRegistryUrl: 'https://registry.npmjs.org/@openai%2fcodex/latest',
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('linux_arm64.json')) {
          return new Response(
            JSON.stringify({
              version: '1.6.0',
              url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.0',
              sha512: agySha512,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (href.endsWith('agy-1.6.0')) {
          return new Response(agyBinaryContent, { status: 200 });
        }
        if (href.includes('@openai%2fcodex/latest')) {
          return new Response(JSON.stringify({ version: '0.181.0' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
      probeVersion: async (tool, executable) => {
        if (tool === 'agy') return executable.includes('1.6.0') ? '1.6.0' : '1.5.26';
        return executable.includes('0.181.0') ? '0.181.0' : '0.180.0';
      },
      installCodexIntoDir: async (stagingDir, version) => {
        const binDir = join(stagingDir, 'bin');
        mkdirSync(binDir, { recursive: true });
        const binPath = join(binDir, `codex-${version}`);
        writeFileSync(binPath, `codex-cli ${version}\n`, 'utf8');
        return binPath;
      },
    });
    service.attachRuntime('agy', { applyUpdatedExecutable: agyApply });
    service.attachRuntime('codex', { applyUpdatedExecutable: codexApply });

    await service.init();
    const result = await service.checkAndUpdate({ apply: true });

    expect(result.tools.agy.state).toBe('updated');
    expect(result.tools.agy.source).toBe('managed');
    expect(result.tools.agy.currentVersion).toBe('1.6.0');
    expect(result.tools.agy.latestVersion).toBe('1.6.0');
    expect(agyApply).toHaveBeenCalledTimes(1);

    expect(result.tools.codex.state).toBe('pending-restart');
    expect(result.tools.codex.source).toBe('managed');
    expect(result.tools.codex.currentVersion).toBe('0.181.0');
    expect(codexApply).toHaveBeenCalledTimes(1);

    const resolvedAgy = service.resolveExecutable('agy');
    const resolvedCodex = service.resolveExecutable('codex');
    expect(resolvedAgy).toBeTruthy();
    expect(existsSync(resolvedAgy!)).toBe(true);
    expect(resolvedCodex).toBeTruthy();
    expect(existsSync(resolvedCodex!)).toBe(true);

    // Persisted pointers survive a fresh service instance.
    const pointer = JSON.parse(readFileSync(join(toolsDir, 'agy', 'current.json'), 'utf8'));
    expect(pointer.version).toBe('1.6.0');
    service.close();
  });

  test('rejects agy download when SHA-512 checksum mismatches and preserves prior state', async () => {
    const dir = makeTempDir('uimori-cli-badsha-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);

    const service = new AgentCliUpdateService({
      store,
      dbPath,
      toolsDir,
      platform: 'linux',
      arch: 'arm64',
      codexEnabled: false,
      agyManifestUrl: 'https://antigravity.google/manifests/linux_arm64.json',
      fetchImpl: async (url) => {
        if (String(url).endsWith('linux_arm64.json')) {
          return new Response(
            JSON.stringify({
              version: '1.6.1',
              url: 'https://storage.googleapis.com/antigravity-public/agy-1.6.1',
              sha512: '0'.repeat(128),
            }),
            { status: 200 }
          );
        }
        return new Response(Buffer.from('corrupted-bytes'), { status: 200 });
      },
      probeVersion: async () => '1.5.26',
    });

    await service.init();
    const res = await service.checkAndUpdate({ apply: true, tool: 'agy' });
    expect(res.tools.agy.state).toBe('error');
    expect(res.tools.agy.error).toContain('SHA-512');
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(false);
    service.close();
  });

  test('prefers newer system binary over stale managed binary and exposes HTTP endpoints', async () => {
    const dir = makeTempDir('uimori-cli-http-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');

    // Pre-seed a stale managed agy binary (1.5.20).
    const staleDir = join(toolsDir, 'agy', 'versions', '1.5.20');
    mkdirSync(staleDir, { recursive: true });
    const staleBin = join(staleDir, 'agy');
    writeFileSync(staleBin, 'stale', 'utf8');
    writeFileSync(
      join(toolsDir, 'agy', 'current.json'),
      JSON.stringify({
        version: '1.5.20',
        executable: staleBin,
        installedAt: '2026-12-01T00:00:00.000Z',
      }),
      'utf8'
    );

    let updater!: AgentCliUpdateService;
    const app = await createApp({
      dbPath,
      buildId: 'test-build',
      testMode: true,
      createCliUpdater: (store) => {
        updater = new AgentCliUpdateService({
          store,
          dbPath,
          toolsDir,
          platform: 'linux',
          arch: 'arm64',
          codexEnabled: false,
          agyManifestUrl: 'https://antigravity.google/manifests/linux_arm64.json',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                version: '1.5.26',
                url: 'https://storage.googleapis.com/antigravity-public/agy-1.5.26',
                sha512: 'a'.repeat(128),
              }),
              { status: 200 }
            ),
          // System binary reports 1.5.26 (> stale managed 1.5.20).
          probeVersion: async (_tool, executable) =>
            executable === staleBin ? '1.5.20' : '1.5.26',
        });
        return updater;
      },
    });
    apps.push(app);

    const initial = (
      await app.inject({ method: 'GET', url: '/api/agent-runtimes/cli-updates' })
    ).json() as AgentCliUpdateStatus;
    expect(initial.autoUpdateEnabled).toBe(true);
    expect(initial.tools.codex.enabled).toBe(false);
    // If a system agy exists on this host, 1.5.26 beats stale managed 1.5.20.
    if (initial.tools.agy.source === 'system') {
      expect(updater.resolveExecutable('agy')).not.toBe(staleBin);
    }

    const toggled = (
      await app.inject({
        method: 'PUT',
        url: '/api/agent-runtimes/cli-updates/settings',
        payload: { autoUpdateEnabled: false },
      })
    ).json() as AgentCliUpdateStatus;
    expect(toggled.autoUpdateEnabled).toBe(false);

    const checked = (
      await app.inject({
        method: 'POST',
        url: '/api/agent-runtimes/cli-updates/check',
        payload: { tool: 'agy' },
      })
    ).json() as AgentCliUpdateStatus;
    expect(checked.lastCheckedAt).toBeTruthy();
    expect(['up-to-date', 'update-available']).toContain(checked.tools.agy.state);
  });
});
