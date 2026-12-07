import { assertContextBudget } from '../../core/context-budget.js';
import { buildPrefixFingerprint } from '../../core/prefix-fingerprint.js';
import { validateProviderEndpoint } from '../../core/product.js';
import { redactDiagnosticJson } from '../../core/provider-diagnostic-json.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import { readProviderErrorObjectDiagnostic } from '../../core/provider-http-error.js';
import { materializeProviderFiles } from '../../core/provider-files.js';
import { materializeProviderImages } from '../../core/provider-images.js';
import type {
  Json,
  ProviderConnection,
  ProviderExecutionOptions,
  ProviderRequest,
  ProviderResult,
  WireRecord,
} from '../../core/transport.js';
import {
  diagnosticVertexBody,
  encodeVertex,
  VertexDecoder,
  VertexProtocolError,
  type VertexTurn,
} from '../../core/vertex-protocol.js';
import {
  batchFailure,
  sha,
  type BatchProtocolAdapter,
  type ParsedCreateResponse,
  type ParsedPollResponse,
  type PreparedBatchCall,
} from './provider-batch-types.js';

// https://ai.google.dev/gemini-api/docs/batch-api (2026-12-07): inline batch requests are limited to 20 MB total payload.
export const GEMINI_BATCH_INLINE_MAX_BYTES = 20 * 1024 * 1024;

const GEMINI_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;
const GEMINI_BATCH_NAME_RE = /^batches\/[A-Za-z0-9._-]+$/u;
const PENDING_STATES = new Set([
  'BATCH_STATE_UNSPECIFIED',
  'BATCH_STATE_PENDING',
  'BATCH_STATE_RUNNING',
]);
const TERMINAL_STATES = new Set([
  'BATCH_STATE_SUCCEEDED',
  'BATCH_STATE_FAILED',
  'BATCH_STATE_CANCELLED',
  'BATCH_STATE_EXPIRED',
]);

type GeminiStoredResult =
  | { kind: 'succeeded'; customId: string; response: Json }
  | { kind: 'item_error'; customId: string; error: unknown }
  | { kind: 'failed'; customId: string; error: unknown }
  | { kind: 'cancelled'; customId: string }
  | { kind: 'expired'; customId: string };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const GRPC_HTTP_STATUS: Record<number, number> = {
  3: 400,
  4: 504,
  5: 404,
  7: 403,
  8: 429,
  9: 400,
  11: 400,
  12: 501,
  13: 500,
  14: 503,
  16: 401,
};
const GRPC_STATUS_NAME_HTTP: Record<string, number> = {
  INVALID_ARGUMENT: 400,
  DEADLINE_EXCEEDED: 504,
  NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  RESOURCE_EXHAUSTED: 429,
  FAILED_PRECONDITION: 400,
  OUT_OF_RANGE: 400,
  UNIMPLEMENTED: 501,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  UNAUTHENTICATED: 401,
};

function geminiErrorHttpStatus(error: unknown): number {
  const row = asRecord(error);
  if (!row) return 500;
  const inner = asRecord(row.error) ?? row;
  if (typeof inner.code === 'number' && Number.isInteger(inner.code)) {
    if (inner.code >= 400 && inner.code <= 599) return inner.code;
    if (inner.code in GRPC_HTTP_STATUS) return GRPC_HTTP_STATUS[inner.code]!;
  }
  if (typeof inner.status === 'string' && inner.status in GRPC_STATUS_NAME_HTTP)
    return GRPC_STATUS_NAME_HTTP[inner.status]!;
  return 500;
}

function isCancelledStatusError(error: unknown): boolean {
  const row = asRecord(error);
  if (!row) return false;
  return row.code === 499 || row.code === 1 || row.status === 'CANCELLED';
}

function buildCreatePayload(transmitted: Json, customId: string): string {
  return JSON.stringify({
    batch: {
      displayName: `uimori-${customId}`,
      inputConfig: {
        requests: {
          requests: [
            {
              request: transmitted,
              metadata: { key: customId },
            },
          ],
        },
      },
    },
  });
}

function extractTerminalOutcome(
  body: Record<string, unknown>,
  rawState: string | undefined,
  customId: string
): ParsedPollResponse {
  if (rawState === 'BATCH_STATE_CANCELLED') {
    return {
      kind: 'done',
      status: rawState,
      storedResult: { kind: 'cancelled', customId } satisfies GeminiStoredResult,
    };
  }
  if (rawState === 'BATCH_STATE_EXPIRED') {
    return {
      kind: 'done',
      status: rawState,
      storedResult: { kind: 'expired', customId } satisfies GeminiStoredResult,
    };
  }
  if (rawState === 'BATCH_STATE_FAILED' || body.error !== undefined) {
    return {
      kind: 'done',
      status: rawState ?? 'BATCH_STATE_FAILED',
      storedResult: {
        kind: 'failed',
        customId,
        error: body.error ?? null,
      } satisfies GeminiStoredResult,
    };
  }
  const metadata = asRecord(body.metadata);
  const output = asRecord(metadata?.output);
  const topResponse = asRecord(body.response);
  const container = asRecord(output?.inlinedResponses) ?? asRecord(topResponse?.inlinedResponses);
  const entries = Array.isArray(container?.inlinedResponses)
    ? (container.inlinedResponses as unknown[])
    : null;
  if (!entries || entries.length === 0) return { kind: 'invalid' };

  let matched: Record<string, unknown> | undefined;
  let unkeyedFallback: Record<string, unknown> | undefined;
  let sawAnyKey = false;
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    if (!entry) return { kind: 'invalid' };
    const entryMeta = asRecord(entry.metadata);
    const key = entryMeta?.key;
    if (key !== undefined) {
      sawAnyKey = true;
      if (key === customId) {
        if (matched !== undefined) return { kind: 'result_mismatch' };
        matched = entry;
      }
    } else if (entries.length === 1) {
      unkeyedFallback = entry;
    }
  }
  const selected = matched ?? (!sawAnyKey ? unkeyedFallback : undefined);
  if (!selected) return { kind: 'result_mismatch' };
  if (selected.error !== undefined) {
    return {
      kind: 'done',
      status: rawState ?? 'BATCH_STATE_SUCCEEDED',
      storedResult: {
        kind: 'item_error',
        customId,
        error: selected.error,
      } satisfies GeminiStoredResult,
    };
  }
  const response = asRecord(selected.response);
  if (!response) return { kind: 'invalid' };
  return {
    kind: 'done',
    status: rawState ?? 'BATCH_STATE_SUCCEEDED',
    storedResult: {
      kind: 'succeeded',
      customId,
      response: response as Json,
    } satisfies GeminiStoredResult,
  };
}

function decodeStoredResult(
  value: unknown,
  customId: string,
  context: VertexTurn,
  thoughtSummary?: boolean,
  secret?: string
): ProviderResult {
  const row = asRecord(value);
  if (!row || typeof row.kind !== 'string' || typeof row.customId !== 'string')
    return batchFailure('GEMINI_BATCH_INVALID_RESULT');
  if (row.customId !== customId) return batchFailure('GEMINI_BATCH_RESULT_MISMATCH');
  if (row.kind === 'cancelled') return batchFailure('CANCELLED', 'cancelled');
  if (row.kind === 'expired') return batchFailure('GEMINI_BATCH_EXPIRED');
  if (row.kind === 'failed' || row.kind === 'item_error') {
    if (isCancelledStatusError(row.error)) return batchFailure('CANCELLED', 'cancelled');
    const diagnostic = readProviderErrorObjectDiagnostic(
      row.error,
      geminiErrorHttpStatus(row.error),
      secret
    );
    return batchFailure('GEMINI_BATCH_ERRORED', 'error', diagnostic);
  }
  if (row.kind !== 'succeeded' || !asRecord(row.response))
    return batchFailure('GEMINI_BATCH_INVALID_RESULT');
  try {
    const decoder = new VertexDecoder(context, { thoughtSummary });
    decoder.accept(row.response);
    return decoder.finish();
  } catch (error) {
    if (error instanceof VertexProtocolError) return batchFailure(error.code);
    throw error;
  }
}

function geminiHeaders(secret: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-goog-api-key': secret,
  };
}

export const geminiBatchAdapter: BatchProtocolAdapter = {
  protocol: 'google-gemini-v1',
  errorPrefix: 'GEMINI_BATCH',

  async prepare(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ): Promise<PreparedBatchCall> {
    if (connection.protocol !== 'google-gemini-v1')
      throw new ProviderContractError('GEMINI_BATCH_PROTOCOL_REQUIRED');
    const prepared = encodeVertex(request, 'google-gemini-v1');
    const rawBody = prepared.body as Record<string, Json>;
    const { service_tier: _serviceTier, serviceTier: _camelServiceTier, ...params } = rawBody;
    const withheldBody = diagnosticVertexBody(params as Json);
    assertContextBudget(withheldBody, request.contextBudget);
    const imageBody = await materializeProviderImages(
      params as Json,
      request,
      options,
      options.signal
    );
    const transmitted = await materializeProviderFiles(
      imageBody,
      request,
      options,
      connection.protocol,
      options.signal
    );
    const samplePayload = buildCreatePayload(transmitted, '0'.repeat(64));
    if (Buffer.byteLength(samplePayload, 'utf8') > GEMINI_BATCH_INLINE_MAX_BYTES)
      throw new ProviderContractError('GEMINI_BATCH_INLINE_TOO_LARGE');

    const endpoint = validateProviderEndpoint(connection.protocol, connection.endpoint);
    const modelId = request.modelId.replace(/^models\//u, '');
    if (!GEMINI_MODEL_ID_RE.test(modelId))
      throw new ProviderContractError('INVALID_GEMINI_MODEL_ID');
    const secret = connection.credentialRef
      ? await (options.resolveCredential ?? ((name) => process.env[name]))(
          connection.credentialRef,
          connection,
          options.signal
        )
      : undefined;
    if (!secret || /[\r\n]/u.test(secret))
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    const headers = geminiHeaders(secret);
    const requestBody = JSON.stringify(transmitted);
    const requestSha256 = sha(requestBody);
    const diagnostic = redactDiagnosticJson(withheldBody, secret);
    const prefixFingerprint = buildPrefixFingerprint(
      connection.protocol,
      request.modelId,
      diagnostic,
      request
    );
    const createUrl = `${endpoint}/models/${encodeURIComponent(modelId)}:batchGenerateContent`;
    const wire: WireRecord = {
      connectionId: connection.id,
      protocol: connection.protocol,
      role: request.role,
      modelId: request.modelId,
      method: 'POST',
      url: createUrl,
      headers: {
        'content-type': headers['content-type'],
        accept: headers.accept,
        'x-goog-api-key': '[REDACTED]',
      },
      body: {
        execution_mode: 'batch',
        request: diagnostic,
      },
      bodySha256: requestSha256,
      stablePrefixSha256: sha(JSON.stringify(request.stable)),
      ...(prefixFingerprint ? { prefixFingerprint } : {}),
      executionMode: 'batch',
    };
    return {
      protocol: 'google-gemini-v1',
      endpoint,
      secret,
      headers,
      createUrl,
      createBody: (customId) => {
        const body = buildCreatePayload(transmitted, customId);
        if (Buffer.byteLength(body, 'utf8') > GEMINI_BATCH_INLINE_MAX_BYTES)
          throw new ProviderContractError('GEMINI_BATCH_INLINE_TOO_LARGE');
        return body;
      },
      wire,
      requestSha256,
      decode: (storedResult, customId) =>
        decodeStoredResult(
          storedResult,
          customId,
          prepared.context,
          request.thoughtSummary,
          secret
        ),
    };
  },

  parseCreateResponse(value: unknown, customId: string): ParsedCreateResponse {
    const body = asRecord(value);
    if (!body || typeof body.name !== 'string' || !GEMINI_BATCH_NAME_RE.test(body.name))
      return { kind: 'invalid' };
    const metadata = asRecord(body.metadata);
    const rawState = typeof metadata?.state === 'string' ? metadata.state : undefined;
    const done = body.done === true;
    if (done || (rawState !== undefined && TERMINAL_STATES.has(rawState))) {
      const outcome = extractTerminalOutcome(body, rawState, customId);
      if (outcome.kind === 'done') {
        return {
          kind: 'ok',
          batchId: body.name,
          status: outcome.status,
          done: true,
          storedResult: outcome.storedResult,
        };
      }
      return { kind: 'invalid' };
    }
    if (rawState !== undefined && PENDING_STATES.has(rawState)) {
      return { kind: 'ok', batchId: body.name, status: rawState, done: false };
    }
    if (
      rawState === undefined &&
      (body.done === false || body.done === undefined) &&
      body.error === undefined &&
      body.response === undefined
    ) {
      return { kind: 'ok', batchId: body.name, status: 'BATCH_STATE_PENDING', done: false };
    }
    return { kind: 'invalid' };
  },

  pollUrl(endpoint: string, batchId: string) {
    if (!GEMINI_BATCH_NAME_RE.test(batchId))
      throw new ProviderContractError('GEMINI_BATCH_INVALID_RESPONSE');
    return `${endpoint}/${batchId}`;
  },

  parsePollResponse(value: unknown, batchId: string, customId: string): ParsedPollResponse {
    const body = asRecord(value);
    if (!body || body.name !== batchId) return { kind: 'invalid' };
    const metadata = asRecord(body.metadata);
    const rawState = typeof metadata?.state === 'string' ? metadata.state : undefined;
    const done = body.done === true;
    if (done || (rawState !== undefined && TERMINAL_STATES.has(rawState))) {
      return extractTerminalOutcome(body, rawState, customId);
    }
    if (rawState !== undefined && PENDING_STATES.has(rawState)) {
      return { kind: 'pending', status: rawState };
    }
    if (
      rawState === undefined &&
      (body.done === false || body.done === undefined) &&
      body.error === undefined &&
      body.response === undefined
    ) {
      return { kind: 'pending', status: 'BATCH_STATE_PENDING' };
    }
    return { kind: 'invalid' };
  },

  cancelUrl(endpoint: string, batchId: string) {
    if (!GEMINI_BATCH_NAME_RE.test(batchId))
      throw new ProviderContractError('GEMINI_BATCH_INVALID_RESPONSE');
    return `${endpoint}/${batchId}:cancel`;
  },

  cancelHeaders(secret: string) {
    return {
      accept: 'application/json',
      'x-goog-api-key': secret,
    };
  },
};
