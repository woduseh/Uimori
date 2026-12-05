import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, EnvHttpProxyAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerConnectionTest } from '#contracts/operations';
import {
  assertSupportedNode,
  requiredNode,
  supportedNode,
  unsupportedNodeMessage,
} from '../core/node-runtime.js';
import {
  createProviderDispatcher,
  formatProviderErrorCode,
  overNetwork,
  providerFetch,
  ProviderTransportError,
  readProviderProxyConfig,
  resetProviderDispatcher,
  transportCauseCode,
} from '../core/provider-fetch.js';
import { executeProvider } from '../core/transport.js';
import { GoogleTokenClient } from '../core/vertex-auth.js';
import { build } from '../scripts/build-runner.mjs';
import * as scriptNodeRuntime from '../scripts/node-runtime.mjs';
import { createConnectionTestRunner } from '../server/providers/provider-connection-test.js';
import { Store } from '../server/store.js';
import {
  parseTransportCause,
  providerFailureKey,
  transportCauseHint,
} from '../web/features/providers/provider-failure.js';
import { resolveActivityDiagnostic } from '../web/features/workspace/activity-diagnostics.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetProviderDispatcher();
});

describe('Node runtime version gate', () => {
  it('accepts supported Node 26.13+ versions and rejects older or newer majors', () => {
    expect(supportedNode('26.13.0', '>=26.13.0 <27')).toBe(true);
    expect(supportedNode('v26.13.1', '>=26.13.0 <27')).toBe(true);
    expect(supportedNode('26.20.0', '>=26.13.0 <27')).toBe(true);
    expect(supportedNode('24.11.0', '>=26.13.0 <27')).toBe(false);
    expect(supportedNode('25.9.0', '>=26.13.0 <27')).toBe(false);
    expect(supportedNode('26.12.9', '>=26.13.0 <27')).toBe(false);
    expect(supportedNode('27.0.0', '>=26.13.0 <27')).toBe(false);
    expect(supportedNode('not-a-version', '>=26.13.0 <27')).toBe(false);
  });

  it('produces an actionable Korean error message for unsupported Node versions', () => {
    const message = unsupportedNodeMessage('24.11.0');
    expect(message).toContain(requiredNode);
    expect(message).toContain('v24.11.0');
    expect(message).toContain('TRANSPORT_ERROR');
    expect(() => assertSupportedNode('24.11.0')).toThrow(/v24\.11\.0/u);
    expect(() => assertSupportedNode(process.versions.node)).not.toThrow();
    expect(scriptNodeRuntime.requiredNode).toBe(requiredNode);
    expect(scriptNodeRuntime.supportedNode('24.11.0')).toBe(supportedNode('24.11.0'));
    expect(scriptNodeRuntime.unsupportedNodeMessage('24.11.0')).toBe(message);
  });

  it('fails build immediately when invoked with an unsupported Node version', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const run = vi.fn();
    const result = await build({ nodeVersion: '24.11.0', run });
    expect(result.status).toBe('FAIL');
    expect(run).not.toHaveBeenCalled();
    expect(result.failures[0]).toContain('v24.11.0');
    expect(stderr).toHaveBeenCalled();
  });

  it('keeps every local script imported by scripts/build.mjs whitelisted in .dockerignore', () => {
    const dockerignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim());
    const visited = new Set<string>();
    const queue = ['build.mjs'];
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (visited.has(name)) continue;
      visited.add(name);
      const source = readFileSync(new URL(`../scripts/${name}`, import.meta.url), 'utf8');
      for (const match of source.matchAll(/from\s+['"]\.\/([^'"]+\.mjs)['"]/gu)) {
        queue.push(match[1]!);
      }
    }
    for (const script of visited) {
      expect(dockerignore).toContain(`!scripts/${script}`);
    }
  });
});

describe('providerFetch undici pairing and proxy support', () => {
  it('selects direct Agent or EnvHttpProxyAgent with loopback NO_PROXY default', async () => {
    const directConfig = readProviderProxyConfig({});
    expect(directConfig.enabled).toBe(false);
    const direct = createProviderDispatcher({});
    expect(direct).toBeInstanceOf(Agent);
    await direct.close();

    const proxyConfig = readProviderProxyConfig({ HTTPS_PROXY: 'http://proxy.internal:8080' });
    expect(proxyConfig.enabled).toBe(true);
    expect(proxyConfig.httpsProxy).toBe('http://proxy.internal:8080');
    expect(proxyConfig.noProxy).toBe('localhost,127.0.0.1,::1');
    const proxied = createProviderDispatcher({ HTTPS_PROXY: 'http://proxy.internal:8080' });
    expect(proxied).toBeInstanceOf(EnvHttpProxyAgent);
    await proxied.close();

    const customNoProxy = readProviderProxyConfig({
      http_proxy: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,.corp.local',
    });
    expect(customNoProxy.noProxy).toBe('localhost,.corp.local');

    expect(() => createProviderDispatcher({ HTTPS_PROXY: '127.0.0.1:7890' })).toThrow();
    try {
      createProviderDispatcher({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' });
    } catch (error) {
      expect((error as { code?: string }).code).toBe('PROXY_CONFIG_INVALID');
    }
  });

  it('rejects asynchronously with PROXY_CONFIG_INVALID and bypasses loopback with default NO_PROXY', async () => {
    const previousHttp = process.env.HTTP_PROXY;
    const previousHttps = process.env.HTTPS_PROXY;
    const previousNoProxy = process.env.NO_PROXY;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('direct-loopback');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      process.env.HTTP_PROXY = 'http://127.0.0.1:1';
      process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
      delete process.env.NO_PROXY;
      resetProviderDispatcher();
      const bypassed = await providerFetch(`http://127.0.0.1:${port}/ok`, { method: 'GET' });
      expect(bypassed.status).toBe(200);
      expect(await bypassed.text()).toBe('direct-loopback');

      process.env.HTTPS_PROXY = 'proxy.local:8080';
      resetProviderDispatcher();
      await expect(
        overNetwork(providerFetch('https://example.invalid/test'))
      ).rejects.toMatchObject({
        code: 'TRANSPORT_ERROR',
        causeCode: 'PROXY_CONFIG_INVALID',
      });
    } finally {
      if (previousHttp === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = previousHttp;
      if (previousHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previousHttps;
      if (previousNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = previousNoProxy;
      resetProviderDispatcher();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('completes real HTTP requests through undici and delegates when globalThis.fetch is spied', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const live = await providerFetch(`http://127.0.0.1:${port}/ping`, { method: 'GET' });
      expect(live.status).toBe(200);
      expect(await live.text()).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('mocked', { status: 200 }));
    const mocked = await providerFetch('https://example.invalid/test', { method: 'GET' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await mocked.text()).toBe('mocked');
  });
});

describe('TRANSPORT_ERROR cause diagnostics and UI hints', () => {
  it('extracts safe cause codes from nested causes, AggregateError, and redirect errors', () => {
    const dns = new ProviderTransportError(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND aiplatform.googleapis.com'), {
          code: 'ENOTFOUND',
        }),
      })
    );
    expect(dns.code).toBe('TRANSPORT_ERROR');
    expect(dns.causeCode).toBe('ENOTFOUND');

    const happyEyeballs = new ProviderTransportError(
      new TypeError('fetch failed', {
        cause: new AggregateError([
          Object.assign(new Error('connect ECONNREFUSED ::1:443'), { code: 'ECONNREFUSED' }),
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
        ]),
      })
    );
    expect(happyEyeballs.code).toBe('TRANSPORT_ERROR');
    expect(happyEyeballs.causeCode).toBe('ECONNREFUSED');

    const socketReset = new ProviderTransportError(
      Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      })
    );
    expect(socketReset.code).toBe('UND_ERR_SOCKET');
    expect(socketReset.causeCode).toBe('ECONNRESET');

    const redirect = new ProviderTransportError(
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') })
    );
    expect(redirect.code).toBe('TRANSPORT_ERROR');
    expect(redirect.causeCode).toBe('REDIRECT_BLOCKED');

    expect(
      transportCauseCode(Object.assign(new Error('bad'), { code: 'Bearer secret-token' }))
    ).toBeUndefined();
  });

  it('propagates transportCause and logs secret-free PROVIDER_TRANSPORT_FAILED in executeProvider', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('invalid onRequestStart method'), {
          code: 'UND_ERR_INVALID_ARG',
        }),
      })
    );

    const result = await executeProvider(
      {
        id: 'conn-1',
        protocol: 'vertex-gemini-v1',
        endpoint:
          'https://aiplatform.googleapis.com/v1/projects/my-project-1/locations/global/publishers/google/models',
        credentialRef: 'UIMORI_PROVIDER_VERTEX_FILE_0123456789ABCDEF0123456789ABCDEF',
      },
      {
        role: 'helper',
        modelId: 'gemini-4-argon',
        stable: { contract: 'Reply OK', tools: [] },
        input: { task: 'Reply OK', controls: {} },
      },
      {
        signal: AbortSignal.timeout(5000),
        resolveCredential: async () => 'secret-oauth-token-value',
      }
    );

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('TRANSPORT_ERROR');
    expect(result.error?.transportCause).toBe('UND_ERR_INVALID_ARG');
    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain(
      'PROVIDER_TRANSPORT_FAILED vertex-gemini-v1 helper TRANSPORT_ERROR cause=UND_ERR_INVALID_ARG'
    );
    expect(logged).not.toContain('secret-oauth-token-value');
    expect(logged).not.toContain('my-project-1');
  });

  it('maps transport causes to specific Korean hints and preserves contract backwards compatibility', () => {
    expect(transportCauseHint('PROXY_CONFIG_INVALID')).toContain('HTTP_PROXY');
    expect(transportCauseHint('ENOTFOUND')).toContain('DNS');
    expect(transportCauseHint('SELF_SIGNED_CERT_IN_CHAIN')).toContain('TLS');
    expect(transportCauseHint('ECONNREFUSED')).toContain('방화벽');
    expect(transportCauseHint('REDIRECT_BLOCKED')).toContain('리다이렉트');
    expect(transportCauseHint('UND_ERR_INVALID_ARG')).toContain('Node.js');
    expect(formatProviderErrorCode({ code: 'TRANSPORT_ERROR', transportCause: 'ENOTFOUND' })).toBe(
      'TRANSPORT_ERROR:ENOTFOUND'
    );
    expect(formatProviderErrorCode({ code: 'HTTP_403' })).toBe('HTTP_403');
    expect(parseTransportCause('TRANSPORT_ERROR:ENOTFOUND')).toBe('ENOTFOUND');
    expect(providerFailureKey('TRANSPORT_ERROR')).toBe('프로바이더에 연결하지 못했어요.');
    expect(providerFailureKey('TRANSPORT_ERROR', 'ENOTFOUND')).toContain('DNS');
    expect(providerFailureKey('TRANSPORT_ERROR:PROXY_CONFIG_INVALID')).toContain('HTTP_PROXY');

    const activity = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'TRANSPORT_ERROR:ENOTFOUND',
    });
    expect(activity?.code).toBe('TRANSPORT_ERROR:ENOTFOUND');
    expect(activity?.summary).toContain('DNS');
    expect(activity?.settingsTarget).toMatchObject({ scope: 'app', tab: 'connections' });

    const base = {
      id: 't1',
      modelId: 'm1',
      modelRevision: 1,
      providerModelId: 'gemini-4-argon',
      connectionId: 'c1',
      createdAt: '2026-12-05T00:00:00.000Z',
      finishedAt: '2026-12-05T00:00:01.000Z',
      status: 'error' as const,
      text: '',
      truncated: false,
      latencyMs: 50,
      error: 'TRANSPORT_ERROR',
      usage: { inputTokens: null, outputTokens: null, costUsd: null },
    };
    expect(providerConnectionTest.parse(base).transportCause).toBeUndefined();
    expect(
      providerConnectionTest.parse({ ...base, transportCause: 'ENOTFOUND' }).transportCause
    ).toBe('ENOTFOUND');
  });

  it('persists transportCause on connection test results for Vertex location checks', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND aiplatform.googleapis.com'), {
          code: 'ENOTFOUND',
        }),
      })
    );
    const dir = mkdtempSync(join(tmpdir(), 'uimori-transport-test-'));
    const store = new Store(join(dir, 'test.sqlite'));
    try {
      const connection = store.product.save('connection', {
        title: 'Vertex',
        protocol: 'vertex-gemini-v1',
        endpoint:
          'https://aiplatform.googleapis.com/v1/projects/demo-project-1/locations/global/publishers/google/models',
        credentialRef: 'UIMORI_PROVIDER_VERTEX_FILE_0123456789ABCDEF0123456789ABCDEF',
        enabled: true,
        catalog: [],
        catalogError: null,
        catalogUpdatedAt: null,
      });
      const model = store.product.save('model', {
        title: 'Gemini',
        connectionId: connection.id,
        modelId: 'gemini-4-argon',
        maxOutputTokens: 2048,
        temperature: 0.7,
        enabled: true,
      });
      const runner = createConnectionTestRunner(store, {
        signal: new AbortController().signal,
        track: () => undefined,
        resolveCredential: async () => 'oauth-token',
      });
      const started = runner.start(
        {
          id: model.id,
          expectedRevision: model.revision,
          idempotencyKey: 'vertex-transport-cause-test',
          location: 'us-central1',
        },
        () => undefined
      );
      await started.done;
      const finished = providerConnectionTest.parse(runner.get(started.view.id));
      expect(finished.status).toBe('error');
      expect(finished.error).toBe('TRANSPORT_ERROR');
      expect(finished.transportCause).toBe('ENOTFOUND');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs secret-free PROVIDER_AUTH_FAILED reasons on Vertex token exchange errors', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const client = new GoogleTokenClient(
      {
        type: 'service_account',
        client_email: 'secret-sa@demo-project.iam.gserviceaccount.com',
        private_key: pem,
      },
      {
        fetch: async () => new Response('{"error":"invalid_grant"}', { status: 400 }),
      }
    );
    await expect(client.getAccessToken()).rejects.toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });
    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain('PROVIDER_AUTH_FAILED vertex-gemini-v1 HTTP_400');
    expect(logged).not.toContain('secret-sa@');
    expect(logged).not.toContain('PRIVATE KEY');
  });
});
