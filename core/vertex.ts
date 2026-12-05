import { buildPrefixFingerprint } from './prefix-fingerprint.js';
import { redactDiagnosticJson } from './provider-diagnostic-json.js';
import {
  rateLimitedCallUsage,
  readProviderHttpDiagnostic,
  type ProviderHttpDiagnostic,
} from './provider-http-error.js';
import { createHash } from 'node:crypto';
import { isVertexAdcReference } from './credential-reference.js';
import { fetchWithTransientRetry, overNetwork, ProviderTransportError } from './provider-fetch.js';
import type { ProviderCallFaults } from './provider-call-faults.js';
import { isGeminiProtocol, validateProviderEndpoint, validateVertexEndpoint } from './product.js';
import { assertContextBudget } from './context-budget.js';
import { createPublicTextProgress, publicProgressAllowed } from './provider-progress.js';
import { vertexAccessToken } from './vertex-auth.js';
import {
  encodeVertex,
  diagnosticVertexBody,
  VertexDecoder,
  VertexProtocolError,
  vertexThoughtText,
} from './vertex-protocol.js';
import { ProviderContractError } from './provider-errors.js';
import { validateConnection, validateRequest } from './provider-request.js';
import { materializeProviderImages } from './provider-images.js';
import { materializeProviderFiles } from './provider-files.js';
import type {
  ProviderCallTiming,
  ProviderConnection,
  ProviderExecutionOptions,
  ProviderResult,
} from './transport.js';
import type { ProviderTextUpdate } from './provider-progress.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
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

function vertexThoughtEvent(value: unknown): boolean {
  const candidates = (value as { candidates?: unknown } | null)?.candidates;
  return (
    Array.isArray(candidates) &&
    candidates.some((candidate) => {
      const parts = (candidate as { content?: { parts?: unknown } } | null)?.content?.parts;
      return (
        Array.isArray(parts) &&
        parts.some((part) => (part as { thought?: unknown } | null)?.thought === true)
      );
    })
  );
}
const emptyResult = (): ProviderResult => ({
  status: 'error',
  text: '',
  toolCalls: [],
  refusal: null,
  error: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
  opaqueState: null,
});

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

export async function executeGeminiProvider(
  connectionValue: ProviderConnection,
  requestValue: unknown,
  options: ProviderExecutionOptions,
  faults: ProviderCallFaults
): Promise<ProviderResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000)
    throw new ProviderContractError('INVALID_TIMEOUT');
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, timeout]);
  let decoder: VertexDecoder | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timing: ReturnType<typeof startProviderCallTiming> | undefined;
  const failure = (code: string, diagnostic?: ProviderHttpDiagnostic, transportCause?: string) => {
    const resolvedCode = options.signal.aborted ? 'CANCELLED' : timeout.aborted ? 'TIMEOUT' : code;
    const result = decoder?.snapshot() ?? emptyResult();
    if (timing) result.timing = timing.finish();
    result.status = options.signal.aborted
      ? 'cancelled'
      : result.refusal
        ? 'refused'
        : result.text || result.toolCalls.length
          ? 'partial'
          : 'error';
    result.error = {
      code: resolvedCode,
      ...(transportCause && resolvedCode === code ? { transportCause } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    };
    result.usage = rateLimitedCallUsage(result);
    return result;
  };
  try {
    const connection = validateConnection(connectionValue);
    if (!isGeminiProtocol(connection.protocol))
      throw new ProviderContractError('UNSUPPORTED_PROTOCOL');
    const vertex = connection.protocol === 'vertex-gemini-v1';
    const request = validateRequest(requestValue);
    const prepared = encodeVertex(request, connection.protocol);
    const requestedTier = request.generation?.serviceTier;
    const tier = (vertex ? options.vertexRequestTier : undefined) ?? requestedTier ?? 'standard';
    if (
      !(vertex ? ['standard', 'flex'] : ['standard', 'flex', 'priority']).includes(tier) ||
      (vertex &&
        options.vertexRequestTier !== undefined &&
        requestedTier !== undefined &&
        options.vertexRequestTier !== requestedTier)
    )
      throw new ProviderContractError(
        vertex ? 'INVALID_VERTEX_REQUEST_TIER' : 'INVALID_GEMINI_REQUEST_TIER'
      );
    decoder = new VertexDecoder(prepared.context, { thoughtSummary: request.thoughtSummary });
    if (signal.aborted) return failure('CANCELLED');
    const withheldBody = diagnosticVertexBody(prepared.body);
    assertContextBudget(withheldBody, request.contextBudget);
    const imageBody = await materializeProviderImages(prepared.body, request, options, signal);
    const wireBody = await materializeProviderFiles(
      imageBody,
      request,
      options,
      connection.protocol,
      signal
    );
    const body = JSON.stringify(wireBody);
    if (!vertex && !connection.credentialRef)
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    // https://docs.cloud.google.com/docs/authentication/application-default-credentials#GAC (2026-11-20):
    // GOOGLE_APPLICATION_CREDENTIALS provides the location of a credential JSON file.
    const token =
      vertex && isVertexAdcReference(connection.credentialRef)
        ? await vertexAccessToken(signal)
        : await (options.resolveCredential ?? ((name) => process.env[name]))(
            connection.credentialRef!,
            connection,
            signal
          );
    if (!token || /[\r\n]/u.test(token)) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    if (signal.aborted) return failure('CANCELLED');
    const modelId = vertex ? request.modelId : request.modelId.replace(/^models\//u, '');
    if (!vertex && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(modelId))
      throw new ProviderContractError('INVALID_GEMINI_MODEL_ID');
    const endpoint = vertex
      ? `${validateVertexEndpoint(connection.endpoint)}/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
      : `${validateProviderEndpoint(connection.protocol, connection.endpoint)}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
    const tierHeaders: Record<string, string> =
      vertex && tier === 'flex'
        ? {
            'x-vertex-ai-llm-request-type': 'shared',
            'x-vertex-ai-llm-shared-request-type': 'flex',
            'x-server-timeout': String(Math.ceil(timeoutMs / 1000)),
          }
        : {};
    const authHeaders: Record<string, string> = vertex
      ? { authorization: `Bearer ${token}` }
      : { 'x-goog-api-key': token };
    const diagnosticAuth: Record<string, string> = vertex
      ? { authorization: '[REDACTED]' }
      : { 'x-goog-api-key': '[REDACTED]' };
    const diagnostic = redactDiagnosticJson(withheldBody, token);
    const prefixFingerprint = buildPrefixFingerprint(
      connection.protocol,
      request.modelId,
      diagnostic,
      request
    );
    await options.onWire?.({
      connectionId: connection.id,
      protocol: connection.protocol,
      role: request.role,
      modelId: request.modelId,
      method: 'POST',
      url: endpoint,
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...tierHeaders,
        ...diagnosticAuth,
      },
      body: diagnostic,
      bodySha256: sha(body),
      stablePrefixSha256: sha(JSON.stringify(request.stable)),
      ...(prefixFingerprint ? { prefixFingerprint } : {}),
    });
    if (signal.aborted) return failure('CANCELLED');
    const callTiming = startProviderCallTiming(body);
    timing = callTiming;
    const retryConfig =
      timeoutMs >= 2000
        ? {
            bucketKey: request.modelId ? `${connection.id}:${request.modelId}` : connection.id,
            ...(options.transientRetries && tier !== 'flex'
              ? { maxRetries: options.transientRetries, baseDelayMs: options.transientRetryBaseMs }
              : {}),
          }
        : undefined;
    const response = await overNetwork(
      fetchWithTransientRetry(
        endpoint,
        {
          method: 'POST',
          body,
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            ...tierHeaders,
            ...authHeaders,
          },
          signal,
          redirect: 'error',
        },
        retryConfig
      )
    );
    callTiming.headers();
    if (!response.ok) {
      const diagnostic = await readProviderHttpDiagnostic(response, signal, token);
      return failure(`HTTP_${response.status}`, diagnostic);
    }
    if (
      !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') ||
      !response.body
    ) {
      void response.body?.cancel().catch(() => undefined);
      return failure('INVALID_CONTENT_TYPE');
    }
    reader = response.body.getReader();
    const progress =
      options.onProgress && publicProgressAllowed(request, connection.protocol)
        ? createPublicTextProgress(request, connection.protocol, { ...options, signal })
        : undefined;
    await consumeSse(
      reader,
      async (value) => {
        if (vertexThoughtEvent(value)) callTiming.thought();
        const update = decoder!.accept(value);
        callTiming.text(update);
        const thought = options.onThought ? vertexThoughtText(value) : '';
        if (thought && !signal.aborted) await options.onThought!(thought);
        await progress?.(update);
        return false;
      },
      signal,
      false,
      callTiming.received
    );
    if (signal.aborted) return failure('CANCELLED');
    const result: ProviderResult = { ...decoder.finish(), timing: callTiming.finish() };
    if (request.webSearch) await progress?.(result.text);
    progress?.finish(result.text);
    const raw = result.usage.raw;
    if (
      vertex &&
      tier === 'flex' &&
      ['completed', 'tool_calls'].includes(result.status) &&
      (!raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        raw.trafficType !== 'ON_DEMAND_FLEX')
    )
      return {
        ...result,
        usage: {
          ...result.usage,
          raw: {
            ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
            flexWarning: 'FLEX_NOT_CONFIRMED',
          },
        },
      };
    return result;
  } catch (error) {
    return failure(
      error instanceof VertexProtocolError ? error.code : faults.failureCode(error, signal),
      undefined,
      error instanceof ProviderTransportError ? error.causeCode : undefined
    );
  } finally {
    void reader?.cancel().catch(() => undefined);
  }
}
