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
