import { ProviderContractError } from './provider-errors.js';
import { overNetwork } from './provider-fetch.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import type { ProviderCallTiming } from './transport.js';

const roundMs = (value: number) => Math.round(value * 10) / 10;

export function startProviderCallTiming(body: string) {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  let firstByte: number | undefined;
  let firstText: number | undefined;
  let firstThought: number | undefined;
  let responseBytes: number | undefined;
  return {
    headers() {
      firstByte ??= elapsed();
    },
    received(bytes: number) {
      responseBytes = (responseBytes ?? 0) + bytes;
    },
    text(update: ProviderTextUpdate) {
      if (
        firstText === undefined &&
        update !== undefined &&
        /\S/u.test(typeof update === 'string' ? update : update.text)
      )
        firstText = elapsed();
    },
    thought() {
      firstThought ??= elapsed();
    },
    finish(): ProviderCallTiming {
      return {
        requestBytes: Buffer.byteLength(body, 'utf8'),
        ...(firstByte !== undefined
          ? { firstByteMs: roundMs(firstByte), streamMs: roundMs(elapsed() - firstByte) }
          : {}),
        ...(firstText !== undefined ? { firstTextMs: roundMs(firstText) } : {}),
        ...(firstThought !== undefined ? { firstThoughtMs: roundMs(firstThought) } : {}),
        ...(responseBytes !== undefined ? { responseBytes } : {}),
      };
    },
  };
}

export async function consumeSse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onData: (value: unknown) => boolean | Promise<boolean>,
  signal: AbortSignal,
  allowDone = false,
  onBytes?: (bytes: number) => void
): Promise<void> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let lineBuffer = '';
  let pendingLf = false;
  let data: string[] = [];
  let dataBytes = 0;
  let totalBytes = 0;
  const dispatch = async (): Promise<boolean> => {
    if (!data.length) return false;
    const payload = data.join('\n');
    data = [];
    dataBytes = 0;
    let value: unknown;
    try {
      value = allowDone && payload === '[DONE]' ? payload : JSON.parse(payload);
    } catch {
      throw new ProviderContractError('INVALID_EVENT');
    }
    return await onData(value);
  };
  const line = async (raw: string): Promise<boolean> => {
    if (!raw) return dispatch();
    if (raw.startsWith('data:')) {
      const part = raw.slice(5).replace(/^ /u, '');
      data.push(part);
      dataBytes += part.length;
      if (dataBytes > 1_000_000) throw new ProviderContractError('EVENT_TOO_LARGE');
    }
    return false;
  };
  const text = async (value: string): Promise<boolean> => {
    for (const character of value) {
      if (pendingLf) {
        pendingLf = false;
        if (character === '\n') continue;
      }
      if (character === '\r' || character === '\n') {
        const shouldStop = await line(lineBuffer);
        lineBuffer = '';
        if (shouldStop) return true;
        if (character === '\r') pendingLf = true;
      } else {
        lineBuffer += character;
        if (lineBuffer.length > 1_000_000) throw new ProviderContractError('EVENT_TOO_LARGE');
      }
    }
    return false;
  };
  const abortReader = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', abortReader, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await overNetwork(reader.read());
      signal.throwIfAborted();
      if (next.done) {
        let rest: string;
        try {
          rest = decoder.decode();
        } catch {
          throw new ProviderContractError('INVALID_UTF8');
        }
        if (await text(rest)) return;
        if (lineBuffer.length) {
          if (await line(lineBuffer)) return;
          lineBuffer = '';
        }
        if (await dispatch()) return;
        return;
      }
      totalBytes += next.value.byteLength;
      onBytes?.(next.value.byteLength);
      if (totalBytes > 8_000_000) throw new ProviderContractError('RESPONSE_TOO_LARGE');
      let decoded: string;
      try {
        decoded = decoder.decode(next.value, { stream: true });
      } catch {
        throw new ProviderContractError('INVALID_UTF8');
      }
      if (await text(decoded)) {
        void reader.cancel().catch(() => undefined);
        return;
      }
    }
  } finally {
    signal.removeEventListener('abort', abortReader);
  }
}
