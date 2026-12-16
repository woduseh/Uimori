import { sha256Hex } from '../../core/sha256.js';
import { assertContextBudget } from '../../core/context-budget.js';
import { buildPrefixFingerprint } from '../../core/prefix-fingerprint.js';
import { redactDiagnosticJson } from '../../core/provider-diagnostic-json.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import { materializeProviderFiles } from '../../core/provider-files.js';
import { readProviderErrorObjectDiagnostic } from '../../core/provider-http-error.js';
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
  parseVertexEndpoint,
  vertexDeferredInteractionsEndpoint,
} from '../../core/vertex-location.js';
import {
  diagnosticVertexBody,
  encodeVertex,
  normalizeGeminiRefusalCode,
  VertexDecoder,
  VertexProtocolError,
  type VertexTurn,
} from '../../core/vertex-protocol.js';
import { resolveVertexBearerToken } from '../../core/vertex.js';
import {
  batchFailure,
  type BatchProtocolAdapter,
  type ParsedCreateResponse,
  type ParsedPollResponse,
  type PreparedBatchCall,
} from './provider-batch-types.js';

// https://docs.cloud.google.com/gemini-enterprise-agent-platform (2026-12-08):
// Deferred Interactions API requests (background=true, store=true) are limited to 9.75 MiB uncompressed.
export const VERTEX_DEFERRED_MAX_BYTES = Math.floor(9.75 * 1024 * 1024);

const INTERACTION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/u;
const PENDING_STATES = new Set(['queued', 'in_progress']);
const TERMINAL_STATES = new Set([
  'completed',
  'requires_action',
  'incomplete',
  'requires_continuation',
  'budget_exceeded',
  'cancelled',
  'failed',
]);

type VertexDeferredStoredResult = {
  kind: 'interaction';
  customId: string;
  interaction: Json;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bearerHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function cancelBearerHeaders(token: string): Record<string, string> {
  return {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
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
  if (
    !row ||
    row.kind !== 'interaction' ||
    typeof row.customId !== 'string' ||
    !asRecord(row.interaction)
  )
    return batchFailure('VERTEX_DEFERRED_INVALID_RESULT');
  if (row.customId !== customId) return batchFailure('VERTEX_DEFERRED_RESULT_MISMATCH');
  const interaction = row.interaction as Record<string, unknown>;
  try {
    const decoder = new VertexDecoder(context, { thoughtSummary });
    decoder.acceptInteraction(interaction);
    const result = decoder.finish();
    if (
      result.status === 'error' &&
      interaction.status === 'failed' &&
      Array.isArray(interaction.errors) &&
      interaction.errors.length > 0 &&
      !normalizeGeminiRefusalCode(asRecord(interaction.errors[0])?.code)
    ) {
      const diagnostic = readProviderErrorObjectDiagnostic(interaction.errors[0], 500, secret);
      return {
        ...result,
        error: {
          code: result.error?.code ?? 'VERTEX_DEFERRED_FAILED',
          diagnostic,
        },
      };
    }
    return result;
  } catch (error) {
    if (error instanceof VertexProtocolError) return batchFailure(error.code);
    throw error;
  }
}

export const vertexDeferredAdapter: BatchProtocolAdapter = {
  protocol: 'vertex-gemini-v1',
  errorPrefix: 'VERTEX_DEFERRED',

  async prepare(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ): Promise<PreparedBatchCall> {
    if (connection.protocol !== 'vertex-gemini-v1')
      throw new ProviderContractError('VERTEX_DEFERRED_PROTOCOL_REQUIRED');
    const parsedEndpoint = parseVertexEndpoint(connection.endpoint);
    if (!parsedEndpoint) throw new ProviderContractError('INVALID_VERTEX_ENDPOINT');
    let createUrl: string;
    try {
      createUrl = vertexDeferredInteractionsEndpoint(
        parsedEndpoint.projectId,
        parsedEndpoint.location
      );
    } catch (error) {
      throw new ProviderContractError(
        error instanceof Error ? error.message : 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED'
      );
    }
    const prepared = encodeVertex(request, 'vertex-gemini-v1', { executionMode: 'batch' });
    const withheldBody = diagnosticVertexBody(prepared.body);
    assertContextBudget(withheldBody, request.contextBudget);
    const imageBody = await materializeProviderImages(
      prepared.body,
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
    const requestBody = JSON.stringify(transmitted);
    if (Buffer.byteLength(requestBody, 'utf8') > VERTEX_DEFERRED_MAX_BYTES)
      throw new ProviderContractError('VERTEX_DEFERRED_TOO_LARGE');

    const initialToken = await resolveVertexBearerToken(connection, options, options.signal);
    const headers = bearerHeaders(initialToken);
    const requestSha256 = sha256Hex(requestBody);
    const diagnostic = redactDiagnosticJson(withheldBody, initialToken);
    const prefixFingerprint = buildPrefixFingerprint(
      connection.protocol,
      request.modelId,
      diagnostic,
      request,
      prepared.messageMetadata?.wireBlockMap
    );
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
        authorization: '[REDACTED]',
      },
      body: diagnostic,
      bodySha256: requestSha256,
      stablePrefixSha256: sha256Hex(JSON.stringify(request.stable)),
      ...(prefixFingerprint ? { prefixFingerprint } : {}),
      executionMode: 'batch',
    };
    return {
      protocol: 'vertex-gemini-v1',
      endpoint: createUrl,
      secret: initialToken,
      headers,
      resolveRequestAuth: async (signal) => {
        const token = await resolveVertexBearerToken(connection, options, signal);
        return { secret: token, headers: bearerHeaders(token) };
      },
      resolveCancelAuth: async (signal) => {
        const token = await resolveVertexBearerToken(connection, options, signal);
        return { secret: token, headers: cancelBearerHeaders(token) };
      },
      createUrl,
      createBody: () => requestBody,
      wire,
      requestSha256,
      decode: (storedResult, customId) =>
        decodeStoredResult(
          storedResult,
          customId,
          prepared.context,
          request.thoughtSummary,
          initialToken
        ),
    };
  },

  parseCreateResponse(value: unknown, customId: string): ParsedCreateResponse {
    const body = asRecord(value);
    if (
      !body ||
      typeof body.id !== 'string' ||
      !INTERACTION_ID_RE.test(body.id) ||
      typeof body.status !== 'string'
    )
      return { kind: 'invalid' };
    if (PENDING_STATES.has(body.status)) {
      return { kind: 'ok', batchId: body.id, status: body.status, done: false };
    }
    if (TERMINAL_STATES.has(body.status)) {
      return {
        kind: 'ok',
        batchId: body.id,
        status: body.status,
        done: true,
        storedResult: {
          kind: 'interaction',
          customId,
          interaction: body as Json,
        } satisfies VertexDeferredStoredResult,
      };
    }
    return { kind: 'invalid' };
  },

  pollUrl(endpoint: string, batchId: string) {
    if (!INTERACTION_ID_RE.test(batchId))
      throw new ProviderContractError('VERTEX_DEFERRED_INVALID_RESPONSE');
    return `${endpoint}/${encodeURIComponent(batchId)}`;
  },

  parsePollResponse(value: unknown, batchId: string, customId: string): ParsedPollResponse {
    const body = asRecord(value);
    if (!body || body.id !== batchId || typeof body.status !== 'string') return { kind: 'invalid' };
    if (PENDING_STATES.has(body.status)) {
      return { kind: 'pending', status: body.status };
    }
    if (TERMINAL_STATES.has(body.status)) {
      return {
        kind: 'done',
        status: body.status,
        storedResult: {
          kind: 'interaction',
          customId,
          interaction: body as Json,
        } satisfies VertexDeferredStoredResult,
      };
    }
    return { kind: 'invalid' };
  },

  // @google/genai 3.7.0 interactionsCancel: POST /{api_version}/interactions/{interactionsId}/cancel
  cancelUrl(endpoint: string, batchId: string) {
    if (!INTERACTION_ID_RE.test(batchId))
      throw new ProviderContractError('VERTEX_DEFERRED_INVALID_RESPONSE');
    return `${endpoint}/${encodeURIComponent(batchId)}/cancel`;
  },

  cancelHeaders(secret: string) {
    return cancelBearerHeaders(secret);
  },
};
