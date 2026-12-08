import type { LookupAddress, LookupAllOptions, LookupOneOptions } from 'node:dns';
import { createRequire } from 'node:module';
import type { Dispatcher, RequestInit as UndiciRequestInit } from 'undici';
import {
  isBlockedCloudMetadataAddress,
  isBlockedCloudMetadataHostname,
} from './outbound-policy.js';

const require = createRequire(import.meta.url);
const nativeGlobalFetch = globalThis.fetch;
const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';

type ProxyConfig = {
  key: string;
  enabled: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
};

let providerDispatcher: { key: string; instance: Dispatcher } | undefined;

export function readProviderProxyConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const httpProxy = (env.HTTP_PROXY || env.http_proxy || '').trim();
  const httpsProxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy;
  const noProxy =
    rawNoProxy !== undefined && rawNoProxy.trim() !== '' ? rawNoProxy.trim() : DEFAULT_NO_PROXY;
  const enabled = Boolean(httpProxy || httpsProxy);
  return {
    key: enabled ? `${httpProxy}\0${httpsProxy}\0${noProxy}` : 'direct',
    enabled,
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    noProxy,
  };
}

function validateProxyUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error('Invalid proxy URL'), { code: 'PROXY_CONFIG_INVALID' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Unsupported proxy protocol'), { code: 'PROXY_CONFIG_INVALID' });
  }
  return raw;
}

function blockedMetadataError(): Error & { code: string } {
  return Object.assign(new Error('Blocked cloud metadata endpoint'), {
    code: 'BLOCKED_METADATA_ENDPOINT',
  });
}

function createSafeLookup() {
  const { lookup } = require('node:dns') as typeof import('node:dns');
  return (
    hostname: string,
    options: LookupOneOptions | LookupAllOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ) => {
    if (isBlockedCloudMetadataHostname(hostname)) {
      callback(blockedMetadataError(), '');
      return;
    }
    if (options.all) {
      lookup(hostname, options, (err, addresses) => {
        if (err) {
          callback(err, []);
          return;
        }
        if (addresses.some((entry) => isBlockedCloudMetadataAddress(entry.address))) {
          callback(blockedMetadataError(), []);
          return;
        }
        callback(null, addresses);
      });
      return;
    }
    lookup(hostname, options, (err, address, family) => {
      if (err) {
        callback(err, '', family);
        return;
      }
      if (isBlockedCloudMetadataAddress(address)) {
        callback(blockedMetadataError(), '', family);
        return;
      }
      callback(null, address, family);
    });
  };
}

export function createProviderDispatcher(env: NodeJS.ProcessEnv = process.env): Dispatcher {
  // https://github.com/nodejs/undici/blob/416f9e3224ddb448390afbeaf31a0d73739c7a0b/docs/docs/api/Agent.md#class-agent (2026-11-20):
  // Agent is the default dispatcher for fetch when none is supplied.
  // https://github.com/nodejs/undici/blob/416f9e3224ddb448390afbeaf31a0d73739c7a0b/docs/docs/api/Client.md#new-clienturl-options (2026-11-20):
  // headersTimeout and bodyTimeout default to 300e3 ms, and 0 disables them.
  const { Agent: UndiciAgent, EnvHttpProxyAgent } = require('undici') as typeof import('undici');
  const safeLookup = createSafeLookup();
  const proxy = readProviderProxyConfig(env);
  if (proxy.enabled) {
    const httpProxy = proxy.httpProxy ? validateProxyUrl(proxy.httpProxy) : undefined;
    const httpsProxy = proxy.httpsProxy ? validateProxyUrl(proxy.httpsProxy) : undefined;
    return new EnvHttpProxyAgent({
      headersTimeout: 0,
      bodyTimeout: 0,
      connect: { lookup: safeLookup },
      ...(httpProxy ? { httpProxy } : {}),
      ...(httpsProxy ? { httpsProxy } : {}),
      noProxy: proxy.noProxy,
    });
  }
  return new UndiciAgent({ headersTimeout: 0, bodyTimeout: 0, connect: { lookup: safeLookup } });
}

function getProviderDispatcher(env: NodeJS.ProcessEnv = process.env): Dispatcher {
  const proxy = readProviderProxyConfig(env);
  if (providerDispatcher && providerDispatcher.key === proxy.key) {
    return providerDispatcher.instance;
  }
  const previous = providerDispatcher?.instance;
  const instance = createProviderDispatcher(env);
  providerDispatcher = { key: proxy.key, instance };
  if (previous) void previous.close().catch(() => undefined);
  return instance;
}

export function resetProviderDispatcher(): void {
  const previous = providerDispatcher?.instance;
  providerDispatcher = undefined;
  if (previous) void previous.close().catch(() => undefined);
}

export async function providerFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  try {
    const parsed = url instanceof URL ? url : new URL(url);
    if (isBlockedCloudMetadataHostname(parsed.hostname)) {
      throw blockedMetadataError();
    }
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'BLOCKED_METADATA_ENDPOINT') throw error;
  }
  if (globalThis.fetch !== nativeGlobalFetch) {
    return await globalThis.fetch(url, init);
  }
  const { fetch: undiciFetch } = require('undici') as typeof import('undici');
  const options: UndiciRequestInit = {
    ...(init as unknown as UndiciRequestInit),
    dispatcher: getProviderDispatcher(),
  };
  return (await undiciFetch(url, options)) as unknown as Response;
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 10_000;
const cooldownUntilByBucket = new Map<string, number>();

export function recordProviderCooldown(bucketKey: string, delayMs: number, now = Date.now()): void {
  if (!bucketKey || !Number.isFinite(delayMs) || delayMs <= 0) return;
  if (cooldownUntilByBucket.size > 64) {
    for (const [key, expiry] of cooldownUntilByBucket) {
      if (expiry <= now) cooldownUntilByBucket.delete(key);
    }
  }
  const bounded = Math.min(MAX_RETRY_AFTER_MS, Math.round(delayMs));
  const until = now + bounded;
  const previous = cooldownUntilByBucket.get(bucketKey) ?? 0;
  if (until > previous) cooldownUntilByBucket.set(bucketKey, until);
}

export async function waitForProviderCooldown(
  bucketKey: string,
  signal: AbortSignal,
  now?: number
): Promise<void> {
  if (!bucketKey || signal.aborted) return;
  const until = cooldownUntilByBucket.get(bucketKey);
  if (until === undefined) return;
  const current = now ?? Date.now();
  const remaining = until - current;
  if (remaining <= 0) {
    cooldownUntilByBucket.delete(bucketKey);
    return;
  }
  const jitterMs = now === undefined ? Math.floor(Math.random() * 200) : 0;
  await waitAbortable(remaining + jitterMs, signal);
}

export function resetProviderCooldowns(): void {
  cooldownUntilByBucket.clear();
}

export function parseRetryAfterMs(
  header: string | null,
  maxMs = MAX_RETRY_AFTER_MS
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(maxMs, Math.round(seconds * 1000));
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.min(maxMs, Math.max(0, at - Date.now()));
  return null;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithTransientRetry(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  retry?: { maxRetries?: number; baseDelayMs?: number; bucketKey?: string }
): Promise<Response> {
  const maxRetries = Math.min(3, Math.max(0, Math.trunc(retry?.maxRetries ?? 0)));
  const baseDelayMs = Math.max(1, Math.trunc(retry?.baseDelayMs ?? 500));
  const bucketKey = retry?.bucketKey;
  let attempt = 0;
  while (true) {
    if (init.signal.aborted) init.signal.throwIfAborted();
    if (bucketKey) {
      await waitForProviderCooldown(bucketKey, init.signal);
      if (init.signal.aborted) init.signal.throwIfAborted();
    }
    const response = await providerFetch(url, init);
    const retryDelayMs =
      response.status === 429 || TRANSIENT_HTTP_STATUSES.has(response.status)
        ? (parseRetryAfterMs(response.headers.get('retry-after')) ??
          Math.min(MAX_RETRY_AFTER_MS, baseDelayMs * 3 ** attempt))
        : 0;
    if (bucketKey && response.status === 429 && retryDelayMs > 0) {
      recordProviderCooldown(bucketKey, retryDelayMs);
    }
    if (
      response.ok ||
      attempt >= maxRetries ||
      !TRANSIENT_HTTP_STATUSES.has(response.status) ||
      init.signal.aborted
    )
      return response;
    void response.body?.cancel().catch(() => undefined);
    attempt++;
    await waitAbortable(retryDelayMs, init.signal);
    if (init.signal.aborted) init.signal.throwIfAborted();
  }
}

export class ProviderBodyLimitError extends Error {}

export async function readProviderBody(
  response: Response,
  signal: AbortSignal,
  maximum = Infinity
): Promise<Buffer> {
  if (signal.aborted) {
    void response.body?.cancel(signal.reason).catch(() => undefined);
    signal.throwIfAborted();
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const abortReader = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', abortReader, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) return Buffer.concat(chunks, size);
      size += part.value.byteLength;
      if (size > maximum) throw new ProviderBodyLimitError();
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener('abort', abortReader);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const transportCodes = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const SAFE_CAUSE_CODE = /^[A-Z][A-Z0-9_]{1,79}$/u;

function collectErrorNodes(error: unknown): unknown[] {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: { value: unknown; depth: number }[] = [{ value: error, depth: 0 }];
  try {
    while (queue.length > 0 && nodes.length < 24) {
      const next = queue.shift()!;
      const current = next.value;
      if (!current || typeof current !== 'object' || seen.has(current) || next.depth >= 6) continue;
      seen.add(current);
      nodes.push(current);
      const candidate = current as { cause?: unknown; errors?: unknown };
      if (candidate.cause !== undefined) {
        queue.push({ value: candidate.cause, depth: next.depth + 1 });
      }
      if (Array.isArray(candidate.errors)) {
        for (const item of candidate.errors.slice(0, 6)) {
          queue.push({ value: item, depth: next.depth + 1 });
        }
      }
    }
  } catch {}
  return nodes;
}

export function transportFailureCode(error: unknown): string {
  for (const node of collectErrorNodes(error)) {
    const code = (node as { code?: unknown }).code;
    if (typeof code === 'string' && transportCodes.has(code)) return code;
  }
  return 'TRANSPORT_ERROR';
}

export function transportCauseCode(error: unknown): string | undefined {
  const nodes = collectErrorNodes(error);
  let fallback: string | undefined;
  let redirectDetected = false;
  for (const node of nodes) {
    const candidate = node as { code?: unknown; message?: unknown };
    if (typeof candidate.code === 'string' && SAFE_CAUSE_CODE.test(candidate.code)) {
      if (!transportCodes.has(candidate.code)) return candidate.code;
      fallback ??= candidate.code;
    }
    if (
      !redirectDetected &&
      typeof candidate.message === 'string' &&
      /\bredirect\b/iu.test(candidate.message)
    ) {
      redirectDetected = true;
    }
  }
  if (fallback) return fallback;
  if (redirectDetected) return 'REDIRECT_BLOCKED';
  return undefined;
}

export function reportTransportFailure(
  call: { protocol: string; role: string },
  error: ProviderTransportError
): void {
  const cause = error.causeCode ? ` cause=${error.causeCode}` : '';
  process.stderr.write(
    `PROVIDER_TRANSPORT_FAILED ${call.protocol} ${call.role} ${error.code}${cause}\n`
  );
}

export function formatProviderErrorCode(
  error: { code: string; transportCause?: string } | null | undefined
): string | null {
  if (!error?.code) return null;
  if (error.transportCause && error.transportCause !== error.code) {
    return `${error.code}:${error.transportCause}`;
  }
  return error.code;
}

export class ProviderTransportError extends Error {
  readonly code: string;
  readonly causeCode?: string;
  constructor(cause: unknown) {
    const code = transportFailureCode(cause);
    super(code, { cause });
    this.name = 'ProviderTransportError';
    this.code = code;
    const causeCode = transportCauseCode(cause);
    if (causeCode && causeCode !== code) this.causeCode = causeCode;
  }
}

export async function overNetwork<T>(pending: T): Promise<Awaited<T>> {
  try {
    return await pending;
  } catch (cause) {
    throw new ProviderTransportError(cause);
  }
}
