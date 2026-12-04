import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createApp, type App } from '../server/app.js';
import { APP_VERSION } from '../server/app-version.js';
import { compareSemver, createUpdateCheckService, parseSemver } from '../server/update-check.js';
import { createDeployedUpdateMonitor } from '../web/lib/app-update.js';
import { createLiveStream, type LiveSource } from '../web/lib/live-stream.js';

const tempDirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('semver comparison', () => {
  test('parses and compares release and prerelease versions accurately', () => {
    expect(parseSemver('v0.41.0')).toEqual({ major: 0, minor: 41, patch: 0, prerelease: [] });
    expect(parseSemver('not-a-version')).toBeNull();
    expect(compareSemver('v0.41.0', '0.40.1')).toBe(1);
    expect(compareSemver('0.40.1', '0.40.1')).toBe(0);
    expect(compareSemver('0.40.0', '0.40.1')).toBe(-1);
    expect(compareSemver('0.41.0', '0.41.0-rc.1')).toBe(1);
    expect(compareSemver('0.41.0-rc.2', '0.41.0-rc.10')).toBe(-1);
    expect(compareSemver('0.41.0', 'bad')).toBeNull();
  });
});

describe('createUpdateCheckService', () => {
  test('returns disabled without issuing network calls when disabled', async () => {
    let calls = 0;
    const service = createUpdateCheckService({
      enabled: false,
      currentVersion: '0.40.1',
      fetchImpl: async () => {
        calls += 1;
        throw new Error('should not fetch');
      },
    });
    const report = await service.read();
    expect(report).toEqual({
      enabled: false,
      status: 'disabled',
      currentVersion: '0.40.1',
      latestVersion: null,
      releaseUrl: null,
      publishedAt: null,
      checkedAt: null,
    });
    expect(await service.checkNow()).toEqual(report);
    expect(calls).toBe(0);
  });

  test('detects newer release, caches within TTL, validates URL origin, and revalidates with ETag 304', async () => {
    let clock = Date.parse('2026-12-04T00:00:00.000Z');
    const seenHeaders: HeadersInit[] = [];
    let mode: 'release' | 'not-modified' = 'release';
    const service = createUpdateCheckService({
      enabled: true,
      currentVersion: '0.40.1',
      now: () => clock,
      cacheTtlMs: 12 * 60 * 60 * 1000,
      manualCooldownMs: 15_000,
      fetchImpl: async (_url, init) => {
        seenHeaders.push(init?.headers ?? {});
        if (mode === 'not-modified') {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            tag_name: 'v0.42.0',
            html_url: 'https://evil.example/hijack',
            published_at: '2026-12-03T12:00:00Z',
            draft: false,
            prerelease: false,
          }),
          { status: 200, headers: { etag: 'W/"rel-42"' } }
        );
      },
    });

    const first = await service.read();
    expect(first.status).toBe('update-available');
    expect(first.latestVersion).toBe('0.42.0');
    expect(first.releaseUrl).toBe('https://github.com/woduseh/Uimori/releases/tag/v0.42.0');
    expect(first.publishedAt).toBe('2026-12-03T12:00:00Z');
    expect(seenHeaders).toHaveLength(1);

    clock += 60 * 60 * 1000;
    const cached = await service.read();
    expect(cached).toEqual(first);
    expect(seenHeaders).toHaveLength(1);

    mode = 'not-modified';
    const revalidated = await service.checkNow();
    expect(seenHeaders).toHaveLength(2);
    expect((seenHeaders[1] as Record<string, string>)['If-None-Match']).toBe('W/"rel-42"');
    expect(revalidated.status).toBe('update-available');
    expect(revalidated.latestVersion).toBe('0.42.0');
    expect(revalidated.checkedAt).toBe(new Date(clock).toISOString());

    clock += 5_000;
    await service.checkNow();
    expect(seenHeaders).toHaveLength(2);
  });

  test('coalesces concurrent reads, rejects drafts/prereleases, and applies error backoff', async () => {
    let clock = Date.parse('2026-12-04T00:00:00.000Z');
    let calls = 0;
    let payload: Record<string, unknown> = {
      tag_name: 'v0.40.1',
      html_url: 'https://github.com/woduseh/Uimori/releases/tag/v0.40.1',
      published_at: '2026-12-01T00:00:00Z',
      draft: false,
      prerelease: false,
    };
    let status = 200;
    const service = createUpdateCheckService({
      enabled: true,
      currentVersion: '0.40.1',
      now: () => clock,
      cacheTtlMs: 60_000,
      errorBackoffMs: 15 * 60 * 1000,
      manualCooldownMs: 1_000,
      fetchImpl: async () => {
        calls += 1;
        await Promise.resolve();
        return new Response(JSON.stringify(payload), { status });
      },
    });

    const [a, b] = await Promise.all([service.read(), service.read()]);
    expect(calls).toBe(1);
    expect(a.status).toBe('up-to-date');
    expect(b).toEqual(a);

    clock += 120_000;
    payload = { tag_name: 'v0.43.0-rc.1', draft: false, prerelease: true };
    const prereleaseResult = await service.read();
    expect(prereleaseResult.status).toBe('error');
    expect(prereleaseResult.latestVersion).toBe('0.40.1');
    expect(calls).toBe(2);

    clock += 60_000;
    const backedOff = await service.read();
    expect(backedOff.status).toBe('error');
    expect(calls).toBe(2);

    status = 500;
    const forcedError = await service.checkNow();
    expect(forcedError.status).toBe('error');
    expect(calls).toBe(3);
  });
});

describe('HTTP & SSE update endpoints', () => {
  test('exposes /api/update-status, /api/update-status/check, index.html no-cache, and SSE live buildId', async () => {
    const dir = tempDir('uimori-update-http-');
    const webRoot = join(dir, 'web');
    rmSync(webRoot, { recursive: true, force: true });
    mkdtempSync(join(dir, 'dummy-'));
    const staticDir = tempDir('uimori-update-web-');
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>Uimori</title>');

    const injectedService = createUpdateCheckService({
      enabled: true,
      currentVersion: APP_VERSION,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v99.0.0',
            html_url: 'https://github.com/woduseh/Uimori/releases/tag/v99.0.0',
            published_at: '2026-12-04T00:00:00Z',
            draft: false,
            prerelease: false,
          }),
          { status: 200 }
        ),
    });

    const app = await createApp({
      dbPath: join(dir, 'uimori.sqlite'),
      buildId: 'a'.repeat(64),
      testMode: true,
      webRoot: staticDir,
      updateCheckService: injectedService,
    });
    apps.push(app);

    const statusRes = await app.inject({ method: 'GET', url: '/api/update-status' });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({
      enabled: true,
      status: 'update-available',
      currentVersion: APP_VERSION,
      latestVersion: '99.0.0',
      releaseUrl: 'https://github.com/woduseh/Uimori/releases/tag/v99.0.0',
    });

    const checkRes = await app.inject({ method: 'POST', url: '/api/update-status/check' });
    expect(checkRes.statusCode).toBe(200);
    expect(checkRes.json().latestVersion).toBe('99.0.0');

    const htmlRes = await app.inject({ method: 'GET', url: '/' });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers['cache-control']).toBe('no-cache');

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const sse = await fetch(`${address}/api/events`, { signal: controller.signal });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    expect(buffer).toContain('event: live');
    expect(buffer).toContain(`"buildId":"${'a'.repeat(64)}"`);
    expect(buffer).toContain(`"version":"${APP_VERSION}"`);
  });

  test('disables GitHub update check by default in testMode', async () => {
    const dir = tempDir('uimori-update-disabled-');
    const app = await createApp({
      dbPath: join(dir, 'uimori.sqlite'),
      buildId: 'b'.repeat(64),
      testMode: true,
    });
    apps.push(app);

    const res = await app.inject({ method: 'GET', url: '/api/update-status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      enabled: false,
      status: 'disabled',
      currentVersion: APP_VERSION,
    });
  });
});

describe('client deployed-update monitor and SSE build watching', () => {
  test('tracks build mismatches, dismissals per buildId, and preload errors', () => {
    const devMonitor = createDeployedUpdateMonitor('');
    devMonitor.observeBuild({ buildId: 'new-build', version: '0.41.0' });
    expect(devMonitor.snapshot().available).toBe(false);

    const monitor = createDeployedUpdateMonitor('build-1');
    monitor.observeBuild({ buildId: 'build-1', version: '0.40.1' });
    expect(monitor.snapshot().available).toBe(false);

    monitor.observeBuild({ buildId: 'build-2', version: '0.41.0' });
    expect(monitor.snapshot()).toEqual({
      available: true,
      version: '0.41.0',
      serverBuildId: 'build-2',
      reason: 'build-mismatch',
    });

    monitor.dismiss();
    expect(monitor.snapshot().available).toBe(false);

    monitor.observeBuild({ buildId: 'build-2', version: '0.41.0' });
    expect(monitor.snapshot().available).toBe(false);

    monitor.observeBuild({ buildId: 'build-3', version: '0.41.1' });
    expect(monitor.snapshot()).toMatchObject({
      available: true,
      version: '0.41.1',
      serverBuildId: 'build-3',
      reason: 'build-mismatch',
    });

    monitor.dismiss();
    monitor.reportPreloadError();
    expect(monitor.snapshot()).toMatchObject({
      available: true,
      reason: 'preload-error',
    });
  });

  test('liveStream.watchBuild emits build metadata from live SSE frames', async () => {
    const listeners = new Map<string, (event: MessageEvent) => void>();
    const fakeSource: LiveSource = {
      readyState: 1,
      onopen: null,
      onerror: null,
      onmessage: null,
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      close() {},
    };
    const stream = createLiveStream({
      connect: () => fakeSource,
      hidden: () => false,
      online: () => true,
      listen: () => {},
    });
    await Promise.resolve();

    const observed: Array<{ buildId: string; version: string | null }> = [];
    const unsubscribe = stream.watchBuild((build) => observed.push(build));
    listeners.get('live')?.({
      data: JSON.stringify({
        chatsSeq: 1,
        helperSeq: 0,
        invalidations: 0,
        instanceId: 'inst-1',
        buildId: 'build-9',
        version: '0.42.0',
      }),
    } as MessageEvent);
    expect(observed).toEqual([{ buildId: 'build-9', version: '0.42.0' }]);

    const lateObserved: Array<{ buildId: string; version: string | null }> = [];
    const unsubscribeLate = stream.watchBuild((build) => lateObserved.push(build));
    expect(lateObserved).toEqual([{ buildId: 'build-9', version: '0.42.0' }]);
    unsubscribe();
    unsubscribeLate();
  });
});
