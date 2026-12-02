import { createRequire } from 'node:module';
import type { Agent } from 'undici';

const require = createRequire(import.meta.url);
let providerDispatcher: Agent | undefined;

function getProviderDispatcher(): Agent {
  if (!providerDispatcher) {
    // https://github.com/nodejs/undici/blob/416f9e3224ddb448390afbeaf31a0d73739c7a0b/docs/docs/api/Agent.md#class-agent (2026-11-20):
    // Agent is the default dispatcher for fetch when none is supplied.
    // https://github.com/nodejs/undici/blob/416f9e3224ddb448390afbeaf31a0d73739c7a0b/docs/docs/api/Client.md#new-clienturl-options (2026-11-20):
    // headersTimeout and bodyTimeout default to 300e3 ms, and 0 disables them.
    const { Agent: UndiciAgent } = require('undici') as typeof import('undici');
    providerDispatcher = new UndiciAgent({ headersTimeout: 0, bodyTimeout: 0 });
  }
  return providerDispatcher;
}

export function providerFetchOptions(
  init: RequestInit & { signal: AbortSignal }
): RequestInit & { dispatcher: Agent } {
  return { ...init, dispatcher: getProviderDispatcher() };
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
    const response = await fetch(url, providerFetchOptions(init));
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

export function transportFailureCode(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  try {
    for (
      let depth = 0;
      depth < 6 && current && typeof current === 'object' && !seen.has(current);
      depth++
    ) {
      seen.add(current);
      const candidate = current as { code?: unknown; cause?: unknown };
      if (typeof candidate.code === 'string' && transportCodes.has(candidate.code))
        return candidate.code;
      current = candidate.cause;
    }
  } catch {}
  return 'TRANSPORT_ERROR';
}

export class ProviderTransportError extends Error {
  readonly code: string;
  constructor(cause: unknown) {
    const code = transportFailureCode(cause);
    super(code, { cause });
    this.name = 'ProviderTransportError';
    this.code = code;
  }
}

export async function overNetwork<T>(pending: T): Promise<Awaited<T>> {
  try {
    return await pending;
  } catch (cause) {
    throw new ProviderTransportError(cause);
  }
}
