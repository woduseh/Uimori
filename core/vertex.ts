import { sha256Hex } from './sha256.js';
import { assertContextBudget } from './context-budget.js';
import { isVertexAdcReference } from './credential-reference.js';
import { buildPrefixFingerprint } from './prefix-fingerprint.js';
import { isGeminiProtocol, validateProviderEndpoint } from './product.js';
import type { ProviderCallFaults } from './provider-call-faults.js';
import { redactDiagnosticJson } from './provider-diagnostic-json.js';
import { ProviderContractError } from './provider-errors.js';
import {
  fetchProviderOnce,
  ProviderTransportError,
  waitForProviderCooldown,
} from './provider-fetch.js';
import {
  rateLimitedCallUsage,
  readProviderHttpDiagnostic,
  type ProviderHttpDiagnostic,
} from './provider-http-error.js';
import { materializeProviderImages } from './provider-images.js';
import { createPublicTextProgress, publicProgressAllowed } from './provider-progress.js';
import { validateConnection, validateRequest } from './provider-request.js';
import type { ProviderConnection, ProviderExecutionOptions, ProviderResult } from './transport.js';
import { consumeSse, startProviderCallTiming } from './provider-sse.js';
import { vertexAccessToken } from './vertex-auth.js';
import {
  isVertexInteractionsLocation,
  parseVertexEndpoint,
  vertexInteractionsEndpoint,
} from './vertex-location.js';
import {
  diagnosticVertexBody,
  encodeVertex,
  normalizeGeminiRefusalCode,
  VertexDecoder,
  VertexProtocolError,
  vertexThoughtEvent,
  vertexThoughtText,
} from './vertex-protocol.js';

const emptyResult = (): ProviderResult => ({
  status: 'error',
  text: '',
  toolCalls: [],
  refusal: null,
  error: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
  opaqueState: null,
});

export async function resolveVertexBearerToken(
  connection: ProviderConnection,
  options: Pick<ProviderExecutionOptions, 'resolveCredential'>,
  signal: AbortSignal
): Promise<string> {
  // https://docs.cloud.google.com/docs/authentication/application-default-credentials#GAC (2026-11-20):
  // GOOGLE_APPLICATION_CREDENTIALS provides the location of a credential JSON file.
  const token = isVertexAdcReference(connection.credentialRef)
    ? await vertexAccessToken(signal)
    : await (options.resolveCredential ?? ((name) => process.env[name]))(
        connection.credentialRef!,
        connection,
        signal
      );
  if (!token || /[\r\n]/u.test(token)) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
  return token;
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
    const requestedTier = request.generation?.serviceTier;
    const tier = requestedTier ?? 'standard';
    if (!vertex && !['standard', 'flex', 'priority'].includes(tier))
      throw new ProviderContractError('INVALID_GEMINI_REQUEST_TIER');
    if (vertex && requestedTier !== undefined && requestedTier !== 'standard')
      throw new ProviderContractError('INVALID_VERTEX_REQUEST_TIER');
    let endpoint: string;
    if (vertex) {
      const parsed = parseVertexEndpoint(connection.endpoint);
      if (!parsed) throw new ProviderContractError('INVALID_VERTEX_ENDPOINT');
      if (!isVertexInteractionsLocation(parsed.location))
        throw new ProviderContractError('VERTEX_INTERACTIONS_LOCATION_UNSUPPORTED');
      endpoint = vertexInteractionsEndpoint(parsed.projectId, parsed.location);
    } else {
      endpoint = `${validateProviderEndpoint(connection.protocol, connection.endpoint)}/interactions`;
    }
    const prepared = encodeVertex(request, connection.protocol, { executionMode: 'realtime' });
    decoder = new VertexDecoder(prepared.context, { thoughtSummary: request.thoughtSummary });
    if (signal.aborted) return failure('CANCELLED');
    const withheldBody = diagnosticVertexBody(prepared.body);
    assertContextBudget(withheldBody, request.contextBudget);
    const wireBody = await materializeProviderImages(prepared.body, request, options, signal);
    const body = JSON.stringify(wireBody);
    if (!vertex && !connection.credentialRef)
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    const token = vertex
      ? await resolveVertexBearerToken(connection, options, signal)
      : await (options.resolveCredential ?? ((name) => process.env[name]))(
          connection.credentialRef!,
          connection,
          signal
        );
    if (!token || /[\r\n]/u.test(token)) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    if (signal.aborted) return failure('CANCELLED');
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
      request,
      prepared.messageMetadata?.wireBlockMap
    );
    const bucketKey = `${connection.id}:${request.modelId}`;
    await waitForProviderCooldown(bucketKey, signal);
    if (signal.aborted) return failure('CANCELLED');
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
        ...diagnosticAuth,
      },
      body: diagnostic,
      bodySha256: sha256Hex(body),
      stablePrefixSha256: sha256Hex(JSON.stringify(request.stable)),
      ...(prefixFingerprint ? { prefixFingerprint } : {}),
    });
    if (signal.aborted) return failure('CANCELLED');
    const callTiming = startProviderCallTiming(body);
    timing = callTiming;
    const response = await fetchProviderOnce(
      endpoint,
      {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...authHeaders,
        },
        signal,
        redirect: 'error',
      },
      bucketKey
    );
    callTiming.headers();
    if (!response.ok) {
      const httpDiagnostic = await readProviderHttpDiagnostic(response, signal, token);
      if (response.status === 400) {
        const refusal = normalizeGeminiRefusalCode(httpDiagnostic.providerCode);
        if (refusal) {
          const result = decoder.snapshot();
          result.timing = callTiming.finish();
          result.status = 'refused';
          result.refusal = refusal;
          result.error = null;
          result.usage = { ...result.usage, inputTokens: 0, outputTokens: 0 };
          return result;
        }
      }
      return failure(`HTTP_${response.status}`, httpDiagnostic);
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
        if (value === '[DONE]') return true;
        if (vertexThoughtEvent(value)) callTiming.thought();
        const update = decoder!.accept(value);
        callTiming.text(update);
        const thought = options.onThought ? vertexThoughtText(value) : '';
        if (thought && !signal.aborted) await options.onThought!(thought);
        await progress?.(update);
        return false;
      },
      signal,
      true,
      callTiming.received
    );
    if (signal.aborted) return failure('CANCELLED');
    const result: ProviderResult = { ...decoder.finish(), timing: callTiming.finish() };
    if (request.webSearch) await progress?.(result.text);
    progress?.finish(result.text);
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
