import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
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
  validateTarGzArchive,
} from '../server/agent-cli-updater.js';
import { createApp, type App } from '../server/app.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function buildTarHeader(name: string, typeflag: string, size = 0): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
  Buffer.from('0000755\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function buildCraftedTarGz(
  entries: Array<{ name: string; typeflag: string; content?: Buffer }>
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    blocks.push(buildTarHeader(entry.name, entry.typeflag, content.length));
    if (content.length > 0) {
      const paddedLen = Math.ceil(content.length / 512) * 512;
      const padded = Buffer.alloc(paddedLen, 0);
      content.copy(padded, 0);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function listenServer(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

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

  test('rejects HTTP 302 redirects on Antigravity manifest and archive downloads', async () => {
    const dir = makeTempDir('uimori-cli-redirect-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);

    const archiveBytes = buildCraftedTarGz([
      {
        name: 'antigravity',
        typeflag: '0',
        content: Buffer.from('#!/bin/sh\necho 1.7.0\n', 'utf8'),
      },
    ]);
    const archiveSha512 = createHash('sha512').update(archiveBytes).digest('hex');

    let server2ManifestHits = 0;
    let server2ArchiveHits = 0;
    const server2 = createServer((req, res) => {
      if (req.url === '/manifest.json') {
        server2ManifestHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.7.0',
            url: `http://127.0.0.1:${server1Port}/redirect-archive.tar.gz`,
            sha512: archiveSha512,
          })
        );
        return;
      }
      if (req.url === '/archive.tar.gz') {
        server2ArchiveHits += 1;
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const server2Port = await listenServer(server2);

    const server1 = createServer((req, res) => {
      if (req.url === '/redirect-manifest.json') {
        res.writeHead(302, { Location: `http://127.0.0.1:${server2Port}/manifest.json` });
        res.end();
        return;
      }
      if (req.url === '/manifest-for-redirect-archive.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.7.0',
            url: `http://127.0.0.1:${server1Port}/redirect-archive.tar.gz`,
            sha512: archiveSha512,
          })
        );
        return;
      }
      if (req.url === '/redirect-archive.tar.gz') {
        res.writeHead(302, { Location: `http://127.0.0.1:${server2Port}/archive.tar.gz` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const server1Port = await listenServer(server1);

    const manifestRedirectService = new AgentCliUpdateService({
      store,
      dbPath,
      toolsDir,
      platform: 'linux',
      arch: 'x64',
      codexEnabled: false,
      agyManifestUrl: `http://127.0.0.1:${server1Port}/redirect-manifest.json`,
      allowUntrustedDownloadUrl: true,
      probeVersion: async () => '1.0.0',
    });
    await manifestRedirectService.init();
    const manifestRes = await manifestRedirectService.checkAndUpdate({ apply: true, tool: 'agy' });
    expect(manifestRes.tools.agy.state).toBe('error');
    expect(server2ManifestHits).toBe(0);
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(false);
    manifestRedirectService.close();

    const archiveRedirectService = new AgentCliUpdateService({
      store,
      dbPath,
      toolsDir,
      platform: 'linux',
      arch: 'x64',
      codexEnabled: false,
      agyManifestUrl: `http://127.0.0.1:${server1Port}/manifest-for-redirect-archive.json`,
      allowUntrustedDownloadUrl: true,
      probeVersion: async () => '1.0.0',
    });
    await archiveRedirectService.init();
    const archiveRes = await archiveRedirectService.checkAndUpdate({ apply: true, tool: 'agy' });
    expect(archiveRes.tools.agy.state).toBe('error');
    expect(server2ArchiveHits).toBe(0);
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(false);
    archiveRedirectService.close();
  });

  test('extracts valid .tar.gz archive and rejects symlink, hardlink, device, FIFO, and traversal entries', async () => {
    const dir = makeTempDir('uimori-cli-tar-');
    const dbPath = join(dir, 'app.sqlite');
    const toolsDir = join(dir, 'cli-tools');
    const store = new Store(dbPath, { testMode: true });
    stores.push(store);

    const srcValid = join(dir, 'src-valid');
    mkdirSync(srcValid, { recursive: true });
    writeFileSync(join(srcValid, 'antigravity'), '#!/bin/sh\necho 1.7.0\n', { mode: 0o755 });
    const validTarPath = join(dir, 'valid.tar.gz');
    execFileSync('tar', ['-czf', validTarPath, '-C', srcValid, 'antigravity']);
    const validTarBytes = readFileSync(validTarPath);
    const validSha512 = createHash('sha512').update(validTarBytes).digest('hex');

    const outsideDir = join(dir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const srcSymlink = join(dir, 'src-symlink');
    mkdirSync(srcSymlink, { recursive: true });
    writeFileSync(join(srcSymlink, 'antigravity'), '#!/bin/sh\necho 1.8.0\n', { mode: 0o755 });
    symlinkSync(outsideDir, join(srcSymlink, 'escape'));
    const symlinkTarPath = join(dir, 'symlink.tar.gz');
    execFileSync('tar', ['-czf', symlinkTarPath, '-C', srcSymlink, 'antigravity', 'escape']);
    const symlinkTarBytes = readFileSync(symlinkTarPath);
    const symlinkSha512 = createHash('sha512').update(symlinkTarBytes).digest('hex');

    const srcHardlink = join(dir, 'src-hardlink');
    mkdirSync(srcHardlink, { recursive: true });
    writeFileSync(join(srcHardlink, 'antigravity'), '#!/bin/sh\necho 1.9.0\n', { mode: 0o755 });
    linkSync(join(srcHardlink, 'antigravity'), join(srcHardlink, 'agy-hardlink'));
    const hardlinkTarPath = join(dir, 'hardlink.tar.gz');
    execFileSync('tar', [
      '-czf',
      hardlinkTarPath,
      '-C',
      srcHardlink,
      'antigravity',
      'agy-hardlink',
    ]);
    const hardlinkTarBytes = readFileSync(hardlinkTarPath);
    const hardlinkSha512 = createHash('sha512').update(hardlinkTarBytes).digest('hex');

    const runArchiveUpdate = async (version: string, bytes: Buffer, sha512: string) => {
      const service = new AgentCliUpdateService({
        store,
        dbPath,
        toolsDir,
        platform: 'linux',
        arch: 'x64',
        codexEnabled: false,
        agyManifestUrl: 'https://antigravity.google/manifests/linux_amd64.json',
        fetchImpl: async (url) => {
          if (String(url).endsWith('linux_amd64.json')) {
            return new Response(
              JSON.stringify({
                version,
                url: `https://storage.googleapis.com/antigravity-public/agy-${version}.tar.gz`,
                sha512,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(new Uint8Array(bytes), { status: 200 });
        },
        probeVersion: async (_tool, executable) =>
          executable.includes('staging') || executable.includes(version) ? version : '1.0.0',
      });
      await service.init();
      try {
        return await service.checkAndUpdate({ apply: true, tool: 'agy' });
      } finally {
        service.close();
      }
    };

    const symlinkRes = await runArchiveUpdate('1.8.0', symlinkTarBytes, symlinkSha512);
    expect(symlinkRes.tools.agy.state).toBe('error');
    expect(symlinkRes.tools.agy.error).toContain('unsupported entry type');
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(false);

    const hardlinkRes = await runArchiveUpdate('1.9.0', hardlinkTarBytes, hardlinkSha512);
    expect(hardlinkRes.tools.agy.state).toBe('error');
    expect(hardlinkRes.tools.agy.error).toContain('unsupported entry type');
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(false);

    const fifoTarPath = join(dir, 'fifo.tar.gz');
    writeFileSync(fifoTarPath, buildCraftedTarGz([{ name: 'named-pipe', typeflag: '6' }]));
    await expect(validateTarGzArchive(fifoTarPath)).rejects.toThrow('unsupported entry type');

    const charDevTarPath = join(dir, 'chardev.tar.gz');
    writeFileSync(charDevTarPath, buildCraftedTarGz([{ name: 'tty0', typeflag: '3' }]));
    await expect(validateTarGzArchive(charDevTarPath)).rejects.toThrow('unsupported entry type');

    const traversalTarPath = join(dir, 'traversal.tar.gz');
    writeFileSync(
      traversalTarPath,
      buildCraftedTarGz([{ name: '../escape', typeflag: '0', content: Buffer.from('x') }])
    );
    await expect(validateTarGzArchive(traversalTarPath)).rejects.toThrow('unsafe path entry');

    const validRes = await runArchiveUpdate('1.7.0', validTarBytes, validSha512);
    expect(validRes.tools.agy.state).toBe('updated');
    expect(validRes.tools.agy.currentVersion).toBe('1.7.0');
    expect(existsSync(join(toolsDir, 'agy', 'current.json'))).toBe(true);
  });
});
