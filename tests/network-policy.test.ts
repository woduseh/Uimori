import { fixtureBotInput } from './fixtures/chat.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createApp, type App } from '../server/app.js';
import { deniedBrowserRequest, listenAddress, networkPolicy } from '../server/network-policy.js';

const publicOrigin = 'https://story.example.test';
const accessToken = 'synthetic-self-host-access-token-0123456789';
const policy = networkPolicy({ publicOrigin, accessToken });
const owned: { directory: string; app?: App }[] = [];
afterEach(async () => {
  for (const item of owned.splice(0).reverse()) {
    await item.app?.close();
    const target = resolve(item.directory),
      within = relative(resolve(tmpdir()), target);
    if (
      isAbsolute(within) ||
      within.startsWith('..') ||
      !basename(target).startsWith('uimori-network-')
    )
      throw new Error('Unsafe test cleanup');
    await rm(target, { recursive: true, force: true });
  }
});
async function fixture(remote = true, webRoot?: string) {
  const item = {
    directory: await mkdtemp(join(tmpdir(), 'uimori-network-')),
    app: undefined as App | undefined,
  };
  owned.push(item);
  item.app = await createApp({
    dbPath: join(item.directory, 'test.sqlite'),
    acp: { executable: join(item.directory, 'missing-agy') },
    buildId: 'network-synthetic',
    ...(webRoot ? { webRoot } : {}),
    ...(remote ? { publicOrigin, accessToken } : {}),
  });
  return item.app;
}

describe('self-host network policy', () => {
  it('keeps local defaults and requires an explicit authenticated HTTPS origin for non-loopback binding', () => {
    expect(networkPolicy({})).toEqual({});
    expect(listenAddress({}, {})).toEqual({ host: '127.0.0.1', port: 4310 });
    for (const host of ['0.0.0.0', '::', '192.168.1.2'])
      expect(() => listenAddress({ UIMORI_HOST: host }, {})).toThrow('requires self-host mode');
    expect(listenAddress({ UIMORI_HOST: '0.0.0.0', UIMORI_PORT: '0' }, policy)).toEqual({
      host: '0.0.0.0',
      port: 0,
    });
    expect(listenAddress({ UIMORI_HOST: '::1' }, {})).toEqual({ host: '::1', port: 4310 });
    for (const port of ['', '-1', '65536', '1e3', '43.10', ' 4310'])
      expect(() => listenAddress({ UIMORI_PORT: port }, {})).toThrow('Invalid UIMORI_PORT');
    for (const host of ['', 'story.example.test', '0.0.0.0:4310'])
      expect(() => listenAddress({ UIMORI_HOST: host }, policy)).toThrow('UIMORI_HOST');
  });
  it('rejects malformed public origins', () => {
    for (const value of [
      '',
      'http://story.example.test',
      'https://user:password@story.example.test',
      'https://story.example.test/chat',
      'https://story.example.test/path/..',
      'https://story.example.test?',
      'https://story.example.test#',
      'https://story.example.test:0',
      'https://story.example.test,https://other.test',
      ' https://story.example.test',
      'https://story.example.test\\',
    ])
      expect(() => networkPolicy({ publicOrigin: value, accessToken }), value).toThrow(
        'UIMORI_PUBLIC_ORIGIN'
      );
  });
  it('requires a usable token and denies test routes before creating a database', async () => {
    for (const token of [undefined, '', 'short', ' '.repeat(40), 'a'.repeat(1001)])
      expect(() => networkPolicy({ publicOrigin, accessToken: token })).toThrow(
        'UIMORI_ACCESS_TOKEN'
      );
    expect(() => networkPolicy({ publicOrigin, accessToken, testMode: true })).toThrow(
      'UIMORI_TEST_MODE'
    );
    const item = { directory: await mkdtemp(join(tmpdir(), 'uimori-network-')) };
    owned.push(item);
    const dbPath = join(item.directory, 'must-not-exist.sqlite');
    await expect(createApp({ dbPath, buildId: 'rejected', publicOrigin })).rejects.toThrow(
      'UIMORI_ACCESS_TOKEN'
    );
    expect(existsSync(dbPath)).toBe(false);
  });
  it('canonicalizes the configured host/default port but grants no wildcard or subpath', () => {
    expect(networkPolicy({ publicOrigin: 'https://STORY.example.test:443/', accessToken })).toEqual(
      policy
    );
    expect(networkPolicy({ publicOrigin: 'https://[::1]:443/', accessToken }).publicHost).toBe(
      '[::1]'
    );
    expect(
      deniedBrowserRequest(policy, { method: 'GET', headers: { host: 'STORY.example.test:443' } })
    ).toBeUndefined();
    for (const host of [
      '127.0.0.1',
      'other.test',
      'story.example.test.evil.test',
      'story.example.test:444',
      'story.example.test@evil.test',
      'story.example.test/path',
      'story.example.test#x',
      'story.example.test\\evil',
      'story.example.test,evil.test',
      'story.example.test%2f',
    ]) {
      expect(deniedBrowserRequest(policy, { method: 'GET', headers: { host } })).toBeTruthy();
    }
  });
  it('requires same-origin mutations and denies foreign/null origins and cross-site reads', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const origin of [
        undefined,
        'null',
        'https://evil.test',
        'http://story.example.test',
        publicOrigin + '/',
      ]) {
        expect(
          deniedBrowserRequest(policy, { method, headers: { host: 'story.example.test', origin } })
        ).toBeTruthy();
      }
      expect(
        deniedBrowserRequest(policy, {
          method,
          headers: { host: 'story.example.test', origin: publicOrigin },
        })
      ).toBeUndefined();
    }
    expect(
      deniedBrowserRequest(policy, { method: 'GET', headers: { host: 'story.example.test' } })
    ).toBeUndefined();
    expect(
      deniedBrowserRequest(policy, {
        method: 'GET',
        url: '/',
        headers: { host: 'story.example.test', 'sec-fetch-site': 'cross-site' },
      })
    ).toBeTruthy();
  });
  it('allows cross-site top-level non-API document navigations for PWA/app launches while keeping API and embedded loads blocked', async () => {
    const crossSiteNav = {
      host: 'story.example.test',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    };
    for (const method of ['GET', 'HEAD']) {
      for (const url of ['/', '/?chat=abc&mode=translation', '/story/123', '/chat/abc']) {
        expect(
          deniedBrowserRequest(policy, { method, url, headers: crossSiteNav })
        ).toBeUndefined();
      }
    }
    for (const url of [
      undefined,
      '',
      'api/session',
      '/api',
      '/api/session',
      '/api/export',
      '/api/chats?limit=1',
      '/%61pi/export',
      '//api/export',
      '/x/../api/export',
      '/x/..%2fapi/export',
      '/API/session',
      '/%ZZ',
    ]) {
      expect(
        deniedBrowserRequest(policy, { method: 'GET', url, headers: crossSiteNav }),
        String(url)
      ).toBe('Cross-site access denied');
    }
    expect(
      deniedBrowserRequest(policy, {
        method: 'GET',
        url: '/custom',
        route: '/api/export',
        headers: crossSiteNav,
      })
    ).toBe('Cross-site access denied');
    for (const dest of [undefined, 'iframe', 'object', 'embed', 'script', 'image', 'empty']) {
      expect(
        deniedBrowserRequest(policy, {
          method: 'GET',
          url: '/',
          headers: { ...crossSiteNav, 'sec-fetch-dest': dest },
        }),
        `dest=${String(dest)}`
      ).toBe('Cross-site access denied');
    }
    for (const mode of [undefined, 'cors', 'no-cors', 'same-origin']) {
      expect(
        deniedBrowserRequest(policy, {
          method: 'GET',
          url: '/',
          headers: { ...crossSiteNav, 'sec-fetch-mode': mode },
        }),
        `mode=${String(mode)}`
      ).toBe('Cross-site access denied');
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        deniedBrowserRequest(policy, { method, url: '/', headers: crossSiteNav }),
        method
      ).toBe('Cross-site access denied');
      expect(
        deniedBrowserRequest(policy, {
          method,
          url: '/',
          headers: { ...crossSiteNav, origin: publicOrigin },
        }),
        `${method} with same origin`
      ).toBe('Cross-site access denied');
    }
    expect(
      deniedBrowserRequest(policy, {
        method: 'GET',
        url: '/',
        headers: { ...crossSiteNav, origin: 'https://evil.test' },
      })
    ).toBe('Cross-origin access denied');

    const webRoot = await mkdtemp(join(tmpdir(), 'uimori-network-web-'));
    owned.push({ directory: webRoot });
    await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>Uimori</title>', 'utf8');
    const app = await fixture(true, webRoot);
    const rootRes = await app.inject({ url: '/', headers: crossSiteNav });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.body).toContain('<title>Uimori</title>');
    const deepLinkRes = await app.inject({ url: '/?chat=c1&source=s1', headers: crossSiteNav });
    expect(deepLinkRes.statusCode).toBe(200);
    const spaFallbackRes = await app.inject({ url: '/chat/123', headers: crossSiteNav });
    expect(spaFallbackRes.statusCode).toBe(200);
    expect(spaFallbackRes.body).toContain('<title>Uimori</title>');
    for (const path of ['/api/session', '/api/export', '/%61pi/export', '/api/unknown']) {
      const blocked = await app.inject({ url: path, headers: crossSiteNav });
      expect(blocked.statusCode, path).toBe(403);
      expect(blocked.json()).toEqual({ error: 'Cross-site access denied' });
    }
    expect(
      (
        await app.inject({
          url: '/',
          headers: { ...crossSiteNav, 'sec-fetch-dest': 'iframe' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: '/',
          headers: { ...crossSiteNav, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
        })
      ).statusCode
    ).toBe(403);
  });
  it('enforces policy on actual session/data routes and never trusts forwarded host or protocol', async () => {
    const app = await fixture();
    const headers = { host: 'story.example.test', origin: publicOrigin };
    expect((await app.inject({ url: '/api/session', headers })).json()).toMatchObject({
      required: true,
      authenticated: false,
    });
    for (const path of [
      '/api/chats',
      '/api/library',
      '/api/export',
      '/api/events',
      '/api/assets/unknown',
      '/api/health',
    ]) {
      expect((await app.inject({ url: path, headers })).statusCode).toBe(401);
    }
    for (const badHeaders of [
      {
        host: 'localhost',
        origin: publicOrigin,
        'x-forwarded-host': 'story.example.test',
        'x-forwarded-proto': 'https',
      },
      {
        host: 'story.example.test',
        origin: 'https://evil.test',
        'x-forwarded-host': 'story.example.test',
      },
      { host: 'story.example.test', 'x-forwarded-proto': 'https' },
    ])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/session',
            headers: badHeaders,
            payload: { token: accessToken },
          })
        ).statusCode
      ).toBe(403);
    const login = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers,
      payload: { token: accessToken },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers['set-cookie']).toContain('Secure');
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const authed = { ...headers, cookie };
    const owner = await app.inject({
      method: 'POST',
      url: '/api/content',
      headers: authed,
      payload: fixtureBotInput(),
    });
    expect(owner.statusCode).toBe(200);
    const create = await app.inject({
      method: 'POST',
      url: '/api/chats',
      headers: authed,
      payload: { title: 'Self-host synthetic story', botId: owner.json().id },
    });
    expect(create.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/health', headers: authed })).json().mode).toBe(
      'self-host'
    );
    expect((await app.inject({ url: '/api/chats', headers: authed })).json()).toHaveLength(1);
    expect((await app.inject({ url: '/api/test/control', headers: authed })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/session', headers: authed })).statusCode
    ).toBe(200);
    expect((await app.inject({ url: '/api/chats', headers: authed })).statusCode).toBe(401);
  });
  it('retains same-host local API calls without requiring an Origin header', async () => {
    const app = await fixture(false);
    const owner = await app.inject({
      method: 'POST',
      url: '/api/content',
      headers: { host: '127.0.0.1' },
      payload: fixtureBotInput(),
    });
    expect(owner.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/chats',
          headers: { host: '127.0.0.1' },
          payload: { title: 'Local fixture', botId: owner.json().id },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/chats', headers: { host: 'external.test' } })).statusCode
    ).toBe(403);
  });
  it('blocks cross-site browser API requests in local mode while allowing non-API document navigations and no-header local calls', async () => {
    const localPolicy = networkPolicy({});
    const localHost = '127.0.0.1:4310';
    const crossSiteNav = {
      host: localHost,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    };
    const crossSiteImage = {
      host: localHost,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-dest': 'image',
    };

    for (const method of ['GET', 'HEAD']) {
      for (const url of ['/', '/?chat=abc', '/chat/123']) {
        expect(
          deniedBrowserRequest(localPolicy, { method, url, headers: crossSiteNav }),
          `${method} ${url}`
        ).toBeUndefined();
      }
    }

    for (const url of [
      '/api/health',
      '/api/backup',
      '/api/events',
      '/%61pi/backup',
      '/x/../api/backup',
      '/API/health',
    ]) {
      expect(
        deniedBrowserRequest(localPolicy, { method: 'GET', url, headers: crossSiteNav }),
        `nav ${url}`
      ).toBe('Cross-site access denied');
      expect(
        deniedBrowserRequest(localPolicy, { method: 'GET', url, headers: crossSiteImage }),
        `image ${url}`
      ).toBe('Cross-site access denied');
    }

    expect(
      deniedBrowserRequest(localPolicy, {
        method: 'GET',
        url: '/',
        headers: crossSiteImage,
      })
    ).toBe('Cross-site access denied');

    const webRoot = await mkdtemp(join(tmpdir(), 'uimori-network-local-web-'));
    owned.push({ directory: webRoot });
    await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>Uimori</title>', 'utf8');
    const app = await fixture(false, webRoot);

    const rootNav = await app.inject({ url: '/', headers: crossSiteNav });
    expect(rootNav.statusCode).toBe(200);
    expect(rootNav.body).toContain('<title>Uimori</title>');

    for (const [path, headers] of [
      ['/api/health', crossSiteImage],
      ['/api/health', crossSiteNav],
      ['/api/backup', crossSiteNav],
      ['/api/backup', crossSiteImage],
      ['/api/events', crossSiteNav],
      [
        '/api/events',
        {
          host: localHost,
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        },
      ],
    ] as const) {
      const blocked = await app.inject({ url: path, headers });
      expect(blocked.statusCode, `${path} (${headers['sec-fetch-mode']})`).toBe(403);
      expect(blocked.json()).toEqual({ error: 'Cross-site access denied' });
    }

    const localHealth = await app.inject({ url: '/api/health', headers: { host: localHost } });
    expect(localHealth.statusCode).toBe(200);
    const localBackup = await app.inject({ url: '/api/backup', headers: { host: localHost } });
    expect(localBackup.statusCode).toBe(200);
  });
});
