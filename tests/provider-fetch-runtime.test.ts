import { mkdtempSync, rmSync } from 'node:fs';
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
  providerFetch,
  ProviderTransportError,
  readProviderProxyConfig,
  resetProviderDispatcher,
  transportCauseCode,
} from '../core/provider-fetch.js';
import { executeProvider } from '../core/transport.js';
import { build } from '../scripts/build-runner.mjs';
import { createConnectionTestRunner } from '../server/providers/provider-connection-test.js';
import { Store } from '../server/store.js';
import {
  providerFailureKey,
  transportCauseHint,
} from '../web/features/providers/provider-failure.js';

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
    expect(transportCauseHint('ENOTFOUND')).toContain('DNS');
    expect(transportCauseHint('SELF_SIGNED_CERT_IN_CHAIN')).toContain('TLS');
    expect(transportCauseHint('ECONNREFUSED')).toContain('방화벽');
    expect(transportCauseHint('REDIRECT_BLOCKED')).toContain('리다이렉트');
    expect(transportCauseHint('UND_ERR_INVALID_ARG')).toContain('Node.js');
    expect(providerFailureKey('TRANSPORT_ERROR')).toBe('프로바이더에 연결하지 못했어요.');
    expect(providerFailureKey('TRANSPORT_ERROR', 'ENOTFOUND')).toContain('DNS');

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
});
