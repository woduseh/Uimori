import { sha256Hex } from '../../core/sha256.js';
import {
  AnthropicProtocolError,
  decodeAnthropicMessage,
  diagnosticAnthropicBody,
  encodeAnthropic,
} from '../../core/anthropic-protocol.js';
import { assertContextBudget } from '../../core/context-budget.js';
import { buildPrefixFingerprint } from '../../core/prefix-fingerprint.js';
import { validateProviderEndpoint } from '../../core/product.js';
import { providerCacheBoundaries } from '../../core/provider-cache-diagnostics.js';
import { redactDiagnosticJson } from '../../core/provider-diagnostic-json.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import {
  fetchProviderOnce,
  waitForProviderCooldown,
  overNetwork,
  ProviderTransportError,
  readProviderBody,
} from '../../core/provider-fetch.js';
import {
  readProviderErrorObjectDiagnostic,
  readProviderHttpDiagnostic,
} from '../../core/provider-http-error.js';
import { requestImages } from '../../core/provider-image-reference.js';
import {
  ANTHROPIC_REQUEST_MAX_BYTES,
  materializeProviderImages,
} from '../../core/provider-images.js';
import type {
  Json,
  ProviderConnection,
  ProviderExecutionOptions,
  ProviderRequest,
  ProviderResult,
  WireRecord,
} from '../../core/transport.js';
import {
  BatchHttpTimeoutError,
  batchFailure,
  withBatchHttpTimeout,
  type BatchProtocolAdapter,
  type BatchResultFetchContext,
  type BatchResultFetchOutcome,
  type PreparedBatchCall,
} from './provider-batch-types.js';

function batchResult(value: unknown): { customId: string; result: Record<string, unknown> } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.custom_id !== 'string' || !row.result || typeof row.result !== 'object')
    return null;
  return { customId: row.custom_id, result: row.result as Record<string, unknown> };
}

const ANTHROPIC_ERROR_HTTP_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  overloaded_error: 529,
};

function anthropicErrorHttpStatus(error: unknown): number {
  const root =
    error !== null && typeof error === 'object' && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : undefined;
  const inner =
    root?.error !== null && typeof root?.error === 'object' && !Array.isArray(root?.error)
      ? (root.error as Record<string, unknown>)
      : root;
  if (typeof inner?.type === 'string' && inner.type in ANTHROPIC_ERROR_HTTP_STATUS)
    return ANTHROPIC_ERROR_HTTP_STATUS[inner.type]!;
  return 500;
}

function decodeResult(
  value: unknown,
  customId: string,
  context: ReturnType<typeof encodeAnthropic>['context'],
  secret?: string
): ProviderResult {
  const entry = batchResult(value);
  if (!entry || entry.customId !== customId) return batchFailure('ANTHROPIC_BATCH_RESULT_MISMATCH');
  const type = entry.result.type;
  if (type === 'succeeded') {
    if (!('message' in entry.result)) return batchFailure('ANTHROPIC_BATCH_INVALID_RESULT');
    return decodeAnthropicMessage(entry.result.message, context);
  }
  if (type === 'canceled') return batchFailure('CANCELLED', 'cancelled');
  if (type === 'expired') return batchFailure('ANTHROPIC_BATCH_EXPIRED');
  if (type === 'errored') {
    const diagnostic = readProviderErrorObjectDiagnostic(
      entry.result.error,
      anthropicErrorHttpStatus(entry.result.error),
      secret
    );
    return batchFailure('ANTHROPIC_BATCH_ERRORED', 'error', diagnostic);
  }
  return batchFailure('ANTHROPIC_BATCH_INVALID_RESULT');
}

function anthropicHeaders(secret: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': '2023-06-01',
    'x-api-key': secret,
  };
}

export const anthropicBatchAdapter: BatchProtocolAdapter = {
  protocol: 'anthropic-messages-v1',
  errorPrefix: 'ANTHROPIC_BATCH',

  async prepare(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ): Promise<PreparedBatchCall> {
    if (connection.protocol !== 'anthropic-messages-v1')
      throw new ProviderContractError('ANTHROPIC_BATCH_PROTOCOL_REQUIRED');
    const prepared = encodeAnthropic(request);
    const rawBody = prepared.body as Record<string, Json>;
    const { stream: _stream, ...params } = rawBody;
    assertContextBudget(params as Json, request.contextBudget);
    const transmitted = requestImages(request).length
      ? await materializeProviderImages(
          params,
          request,
          options,
          options.signal,
          ANTHROPIC_REQUEST_MAX_BYTES
        )
      : params;
    const endpoint = validateProviderEndpoint(connection.protocol, connection.endpoint);
    const secret = connection.credentialRef
      ? await (options.resolveCredential ?? ((name) => process.env[name]))(
          connection.credentialRef,
          connection,
          options.signal
        )
      : undefined;
    if (!secret || /[\r\n]/u.test(secret))
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    const headers = anthropicHeaders(secret);
    const requestBody = JSON.stringify(transmitted);
    const requestSha256 = sha256Hex(requestBody);
    const cacheBoundaries = providerCacheBoundaries(connection.protocol, transmitted);
    const diagnosticParams = diagnosticAnthropicBody(params as Json);
    const prefixFingerprint = buildPrefixFingerprint(
      connection.protocol,
      request.modelId,
      diagnosticParams,
      request,
      prepared.messageMetadata?.wireBlockMap
    );
    const wire: WireRecord = {
      connectionId: connection.id,
      protocol: connection.protocol,
      role: request.role,
      modelId: request.modelId,
      method: 'POST',
      url: endpoint + '/messages/batches',
      headers: {
        'content-type': headers['content-type'],
        accept: headers.accept,
        'anthropic-version': headers['anthropic-version'],
        'x-api-key': '[REDACTED]',
      },
      body: {
        execution_mode: 'batch',
        request: redactDiagnosticJson(diagnosticParams, secret),
      },
      bodySha256: requestSha256,
      stablePrefixSha256: sha256Hex(JSON.stringify(request.stable)),
      ...(cacheBoundaries.length ? { cacheBoundaries } : {}),
      ...(prefixFingerprint ? { prefixFingerprint } : {}),
      executionMode: 'batch',
    };
    return {
      protocol: 'anthropic-messages-v1',
      endpoint,
      secret,
      headers,
      createUrl: endpoint + '/messages/batches',
      createBody: (customId) =>
        JSON.stringify({
          requests: [{ custom_id: customId, params: transmitted }],
        }),
      wire,
      requestSha256,
      decode: (storedResult, customId) => {
        try {
          return decodeResult(storedResult, customId, prepared.context, secret);
        } catch (error) {
          if (error instanceof AnthropicProtocolError) return batchFailure(error.code);
          throw error;
        }
      },
    };
  },

  parseCreateResponse(value: unknown) {
    const body = value as Record<string, unknown> | undefined;
    if (
      !body ||
      typeof body.id !== 'string' ||
      !body.id ||
      !['in_progress', 'canceling', 'ended'].includes(String(body.processing_status))
    )
      return { kind: 'invalid' };
    const status = String(body.processing_status);
    return {
      kind: 'ok',
      batchId: body.id,
      status,
      done: status === 'ended',
      needsResultFetch: status === 'ended',
    };
  },

  pollUrl(endpoint: string, batchId: string) {
    return `${endpoint}/messages/batches/${encodeURIComponent(batchId)}`;
  },

  parsePollResponse(value: unknown, batchId: string) {
    const body = value as Record<string, unknown> | undefined;
    if (
      !body ||
      body.id !== batchId ||
      !['in_progress', 'canceling', 'ended'].includes(String(body.processing_status))
    )
      return { kind: 'invalid' };
    const status = String(body.processing_status);
    if (status === 'ended') return { kind: 'done', status, needsResultFetch: true };
    return { kind: 'pending', status };
  },

  async fetchResult(
    prepared: PreparedBatchCall,
    batchId: string,
    customId: string,
    context: BatchResultFetchContext
  ): Promise<BatchResultFetchOutcome> {
    let text = '';
    for (let attempt = 0; ; attempt++) {
      if (context.signal.aborted) throw context.signal.reason;
      try {
        await waitForProviderCooldown(context.bucketKey, context.signal);
        const fetched = await withBatchHttpTimeout(
          context.signal,
          context.requestTimeoutMs,
          async (requestSignal) => {
            const resultResponse = await fetchProviderOnce(
              `${prepared.endpoint}/messages/batches/${encodeURIComponent(batchId)}/results`,
              {
                method: 'GET',
                headers: prepared.headers,
                signal: requestSignal,
                redirect: 'error',
              },
              context.bucketKey
            );
            if (!resultResponse.ok) {
              if (
                context.transientStatuses.has(resultResponse.status) &&
                attempt < context.maxTransientFailures
              ) {
                void resultResponse.body?.cancel().catch(() => undefined);
                return {
                  kind: 'retry' as const,
                  retryAfter: resultResponse.headers.get('retry-after'),
                };
              }
              const diagnostic = await readProviderHttpDiagnostic(
                resultResponse,
                requestSignal,
                prepared.secret
              );
              return {
                kind: 'failure' as const,
                result: batchFailure(`HTTP_${resultResponse.status}`, 'error', diagnostic),
              };
            }
            const bodyText = new TextDecoder().decode(
              await overNetwork(readProviderBody(resultResponse, requestSignal))
            );
            return { kind: 'ok' as const, text: bodyText };
          }
        );
        if (fetched.kind === 'retry') {
          await context.wait(
            context.backoffMs(attempt + 1, fetched.retryAfter, context.maxBackoffMs),
            context.signal
          );
          continue;
        }
        if (fetched.kind === 'failure') {
          return { kind: 'failure', result: fetched.result };
        }
        text = fetched.text;
        break;
      } catch (error) {
        if (context.signal.aborted) throw error;
        if (
          (error instanceof ProviderTransportError || error instanceof BatchHttpTimeoutError) &&
          attempt < context.maxTransientFailures
        ) {
          await context.wait(
            context.backoffMs(attempt + 1, null, context.maxBackoffMs),
            context.signal
          );
          continue;
        }
        throw error;
      }
    }
    let match: unknown | undefined;
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return { kind: 'failure', result: batchFailure('ANTHROPIC_BATCH_INVALID_RESULT') };
      }
      const parsed = batchResult(value);
      if (parsed?.customId === customId) {
        if (match !== undefined)
          return { kind: 'failure', result: batchFailure('ANTHROPIC_BATCH_RESULT_MISMATCH') };
        match = value;
      }
    }
    if (match === undefined)
      return { kind: 'failure', result: batchFailure('ANTHROPIC_BATCH_RESULT_MISMATCH') };
    return { kind: 'ok', storedResult: match };
  },

  cancelUrl(endpoint: string, batchId: string) {
    return `${endpoint}/messages/batches/${encodeURIComponent(batchId)}/cancel`;
  },

  cancelHeaders(secret: string) {
    return anthropicHeaders(secret);
  },
};
