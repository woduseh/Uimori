import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AgentCliUpdateStatus } from '#contracts';
import type { AcpStatus } from '../core/acp.js';
import { parseAcpCreditsJson, parseAcpUsageJson, probeAcpQuota } from '../server/acp/acp-quota.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import {
  AgentCliUpdateService,
  agyManifestPlatform,
  validateAgyVersion,
  validateCodexVersion,
  validateClaudeVersion,
} from '../server/agent-cli-updater.js';
import { claudePlatform, parseClaudeVersion } from '../server/acp/claude-installation.js';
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

  test('GET /api/acp/status caches quota and POST /api/acp/quota/refresh forces fresh read', async () => {
    const dir = makeTempDir('uimori-acp-quota-route-');
    let calls = 0;
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-build',
      testMode: true,
      acp: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        quotaProbe: async () => {
          calls += 1;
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
                      remainingFraction: calls === 1 ? 0.9 : 0.75,
                      resetTime: '2026-12-08T23:34:58.000Z',
                    },
                  ],
                },
              ],
              credits: { remaining: calls === 1 ? 10 : 25 },
              checkedAt: new Date().toISOString(),
            },
          };
        },
      },
    });
    apps.push(app);

    const first = (await app.inject({ method: 'GET', url: '/api/acp/status' })).json() as AcpStatus;
    expect(first.quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.9);
    expect(first.quota?.credits).toEqual({ remaining: 10 });
    expect(calls).toBe(1);

    // Second GET within 30s TTL hits cache.
    const cached = (
      await app.inject({ method: 'GET', url: '/api/acp/status' })
    ).json() as AcpStatus;
    expect(cached.quota?.credits).toEqual({ remaining: 10 });
    expect(calls).toBe(1);

    // Explicit refresh bypasses cache.
    const refreshed = (
      await app.inject({ method: 'POST', url: '/api/acp/quota/refresh', payload: {} })
    ).json() as AcpStatus;
    expect(refreshed.quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.75);
    expect(refreshed.quota?.credits).toEqual({ remaining: 25 });
    expect(calls).toBe(2);
  });
});

describe('AgentCliUpdateService', () => {
  test('validates platform mapping and versions', () => {
    expect(agyManifestPlatform('linux', 'arm64')).toBe('linux_arm64');
    expect(agyManifestPlatform('linux', 'x64')).toBe('linux_amd64');
    expect(agyManifestPlatform('darwin', 'arm64')).toBe('darwin_arm64');
    expect(agyManifestPlatform('win32', 'x64')).toBeNull();
    expect(validateAgyVersion('1.5.26')).toBe('1.5.26');
    expect(validateAgyVersion('bad')).toBeNull();
    expect(validateCodexVersion('0.174.0')).toBe('0.174.0');
    expect(validateCodexVersion('0.152.9')).toBeNull();
    expect(validateClaudeVersion('2.1.267')).toBeNull();
    expect(validateClaudeVersion('2.1.268')).toBe('2.1.268');
    expect(validateClaudeVersion('2.1.332-beta')).toBeNull();
    expect(parseClaudeVersion('2.1.332 (Claude Code)\n')).toBe('2.1.332');
    expect(parseClaudeVersion('2.1.332 (other)')).toBeNull();
    expect(claudePlatform('linux', 'arm64')).toMatch(/^linux-arm64(?:-musl)?$/u);
    expect(claudePlatform('win32', 'x64')).toBe('win32-x64');
    expect(claudePlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(claudePlatform('linux', 'ia32')).toBeNull();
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
          return new Response(JSON.stringify({ version: '0.180.0' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
      probeVersion: async (tool, executable) => {
        if (tool === 'agy') return executable.includes('1.6.0') ? '1.6.0' : '1.5.26';
        return executable.includes('0.180.0') ? '0.180.0' : '0.174.0';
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
    expect(result.tools.codex.currentVersion).toBe('0.180.0');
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

describe('Claude Code stable updates', () => {
  function setup(
    options: {
      custom?: boolean;
      broken?: 'checksum' | 'version' | 'manifest';
      installed?: string;
    } = {}
  ) {
    const dir = makeTempDir('uimori-claude-updater-');
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);
    const home = join(dir, 'helper-home');
    const bin = join(home, 'claude', '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    const executable = join(bin, process.platform === 'win32' ? 'claude.exe' : 'claude');
    writeFileSync(executable, 'original');
    const bytes = Buffer.from('verified Claude Code binary');
    const calls: string[] = [];
    const platform = claudePlatform('linux', 'arm64')!;
    const base = 'https://downloads.claude.ai/claude-code-releases';
    const probeVersion = vi.fn(async (tool: string, path: string) => {
      if (tool !== 'claude') return null;
      if (path === executable) return options.installed ?? '2.1.320';
      return options.broken === 'version' ? '2.1.331' : '2.1.332';
    });
    const create = () =>
      new AgentCliUpdateService({
        store,
        dbPath,
        acpHomeDir: home,
        claudeExecutable: options.custom ? executable : undefined,
        platform: 'linux',
        arch: 'arm64',
        probeVersion,
        fetchImpl: async (url, init) => {
          const href = String(url);
          if (!href.startsWith(base)) return new Response('', { status: 404 });
          calls.push(href);
          expect(init?.redirect).toBe('error');
          if (href === base + '/stable') return new Response('2.1.332\n');
          if (href === base + '/2.1.332/manifest.json')
            return Response.json({
              version: '2.1.332',
              platforms: {
                [platform]: {
                  binary: options.broken === 'manifest' ? '../other' : 'claude',
                  size: bytes.length,
                  checksum:
                    options.broken === 'checksum'
                      ? '0'.repeat(64)
                      : createHash('sha256').update(bytes).digest('hex'),
                },
              },
            });
          if (href === base + '/2.1.332/' + platform + '/claude') return new Response(bytes);
          throw new Error('unexpected release URL');
        },
      });
    return { create, executable, bytes, calls, probeVersion, dir };
  }

  test('a normal automatic check waits for all active Claude turns before switching, then survives restart', async () => {
    const { create, executable, calls, bytes } = setup();
    const service = create();
    let busy = true;
    service.attachRuntime('claude', { isBusy: () => busy });
    await service.init();
    const checked = await service.checkAndUpdate();
    expect(checked.running).toBe(false);
    expect(checked.tools.claude).toMatchObject({
      state: 'pending-restart',
      currentVersion: '2.1.320',
      latestVersion: '2.1.332',
    });
    expect(service.resolveExecutable('claude')).toBe(executable);
    service.applyPendingClaudeUpdate();
    expect(service.resolveExecutable('claude')).toBe(executable);
    busy = false;
    service.applyPendingClaudeUpdate();
    const managed = service.resolveExecutable('claude')!;
    expect(service.status().tools.claude).toMatchObject({
      source: 'managed',
      state: 'updated',
      currentVersion: '2.1.332',
    });
    expect(readFileSync(managed)).toEqual(bytes);
    expect(readFileSync(executable, 'utf8')).toBe('original');
    expect(calls).toHaveLength(3);
    service.close();
    const restart = create();
    await restart.init();
    expect(restart.resolveExecutable('claude')).toBe(managed);
    expect((await restart.checkAndUpdate({ tool: 'claude' })).tools.claude.state).toBe(
      'up-to-date'
    );
    expect(calls).toHaveLength(4);
    restart.close();
  });
  test.each(['version', 'checksum', 'manifest'] as const)(
    'rejects a bad %s before swapping executables',
    async (broken) => {
      const { create, executable, dir, probeVersion } = setup({ broken });
      const service = create();
      await service.init();
      const result = await service.checkAndUpdate({ tool: 'claude', apply: true });
      expect(result.tools.claude.state).toBe('error');
      expect(service.resolveExecutable('claude')).toBe(executable);
      if (broken !== 'version')
        expect(
          probeVersion.mock.calls.filter(([tool, path]) => tool === 'claude' && path !== executable)
        ).toHaveLength(0);
      expect(existsSync(join(dir, 'cli-tools', 'claude', 'current.json'))).toBe(false);
      service.close();
    }
  );
  test('check without automatic installation, explicit apply and a pinned executable', async () => {
    const { create, calls } = setup();
    const service = create();
    await service.init();
    service.updateSettings(false);
    const preview = await service.checkAndUpdate({ tool: 'claude' });
    expect(preview.tools.claude.state).toBe('update-available');
    expect(calls).toHaveLength(1);
    const updated = await service.checkAndUpdate({ tool: 'claude', apply: true });
    expect(updated.tools.claude.state).toBe('updated');
    service.close();
    const pinned = setup({ custom: true });
    const fixed = pinned.create();
    await fixed.init();
    expect(
      (await fixed.checkAndUpdate({ tool: 'claude', apply: true })).tools.claude
    ).toMatchObject({ source: 'custom', canAutoUpdate: false });
    expect(pinned.calls).toHaveLength(0);
    fixed.close();
  });
  test('does not downgrade a newer installation to an older stable build', async () => {
    const { create, calls } = setup({ installed: '2.1.345' });
    const service = create();
    await service.init();
    const status = await service.checkAndUpdate({ tool: 'claude', apply: true });
    expect(status.tools.claude).toMatchObject({ state: 'up-to-date', currentVersion: '2.1.345' });
    expect(calls).toHaveLength(1);
    service.close();
  });
});
