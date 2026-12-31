// Use the same FormData implementation as providerFetch. Node's built-in
// FormData is otherwise serialized as the literal "[object FormData]" by undici.
import { FormData as UndiciFormData } from 'undici';
import { assertContextBudget } from '../../core/context-budget.js';
import { decodeOpenAIBatchBody, encodeOpenAIBatch } from '../../core/openai-batch-protocol.js';
import { openAIProtocol, type OpenAITurn } from '../../core/openai-protocol.js';
import { buildPrefixFingerprint } from '../../core/prefix-fingerprint.js';
import { isOpenAIProtocol, validateProviderEndpoint } from '../../core/product.js';
import { providerCacheBoundaries } from '../../core/provider-cache-diagnostics.js';
import { redactDiagnosticJson } from '../../core/provider-diagnostic-json.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import { readProviderErrorObjectDiagnostic } from '../../core/provider-http-error.js';
import { materializeProviderImages } from '../../core/provider-images.js';
import { sha256Hex } from '../../core/sha256.js';
import type { ProviderResult } from '../../core/transport.js';
import {
  batchFailure,
  type BatchProtocolAdapter,
  type ParsedPollResponse,
} from './provider-batch-types.js';

const { object, diagnostic } = openAIProtocol;
const OFFICIAL_OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const OPENAI_BATCH_MAX_INPUT_BYTES = 200_000_000;
const isOfficialOpenAIEndpoint = (endpoint: string) =>
  endpoint.replace(/\/+$/u, '') === OFFICIAL_OPENAI_ENDPOINT;
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(id);
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const batchPath = (id: string) => {
  if (!validId(id)) throw new ProviderContractError('OPENAI_BATCH_INVALID_RESPONSE');
  return '/batches/' + id;
};

// https://developers.openai.com/api/docs/guides/batch
// Expired/cancelled batches can still have billable, completed output.
function parseBatch(value: unknown, batchId: string, customId: string): ParsedPollResponse {
  if (!object(value) || value.id !== batchId || typeof value.status !== 'string')
    return { kind: 'invalid' };
  const status = value.status;
  if (['validating', 'in_progress', 'finalizing', 'cancelling'].includes(status))
    return { kind: 'pending', status };
  if (!['completed', 'failed', 'expired', 'cancelled'].includes(status)) return { kind: 'invalid' };
  const resultPaths: string[] = [];
  for (const id of [value.output_file_id, value.error_file_id]) {
    if (id == null || id === '') continue;
    if (!validId(id)) return { kind: 'invalid' };
    resultPaths.push(`/files/${id}/content`);
  }
  const errors = object(value.errors) && Array.isArray(value.errors.data) ? value.errors.data : [];
  const fallbackStoredResult =
    status === 'completed' && !errors.length
      ? undefined
      : {
          custom_id: customId,
          error:
            status === 'expired' || status === 'cancelled'
              ? { code: 'batch_' + status }
              : (errors[0] ?? { code: 'batch_failed' }),
        };
  if (resultPaths.length) {
    return {
      kind: 'done',
      status,
      resultPaths,
      ...(fallbackStoredResult !== undefined ? { storedResult: fallbackStoredResult } : {}),
    };
  }
  if (fallbackStoredResult === undefined) return { kind: 'done', status };
  return {
    kind: 'done',
    status,
    storedResult: fallbackStoredResult,
  };
}

// A Responses body can echo instructions, tools and metadata. Retain only
// decoder inputs. Treat error payloads as diagnostics, never the manuscript or
// opaque continuation state (a short proxy key can occur in ordinary prose).
function recoveryResult(value: unknown, secret: string) {
  if (!object(value)) return {};
  const { custom_id, response, error } = value;
  if (object(error)) {
    if (error.code === 'batch_expired' || error.code === 'batch_cancelled')
      return { custom_id, error: { code: error.code } };
    return { custom_id, error: redactDiagnosticJson(error, secret) };
  }
  if (!object(response) || !object(response.body)) return { custom_id };
  const { status_code, body } = response;
  if (status_code !== 200)
    return { custom_id, response: { status_code, body: redactDiagnosticJson(body, secret) } };
  const fields = [
    'id',
    'status',
    'output',
    'choices',
    'usage',
    'service_tier',
    'incomplete_details',
  ];
  const retained = Object.fromEntries(Object.entries(body).filter(([key]) => fields.includes(key)));
  return {
    custom_id,
    response: {
      status_code,
      body: {
        ...retained,
        ...(body.error ? { error: redactDiagnosticJson(body.error, secret) } : {}),
      },
    },
  };
}

function decode(
  value: unknown,
  customId: string,
  context: OpenAITurn,
  secret: string
): ProviderResult {
  if (!object(value) || value.custom_id !== customId)
    return batchFailure('OPENAI_BATCH_RESULT_MISMATCH');
  if (object(value.error)) {
    if (value.error.code === 'batch_expired') return batchFailure('OPENAI_BATCH_EXPIRED');
    if (value.error.code === 'batch_cancelled') return batchFailure('CANCELLED', 'cancelled');
    return batchFailure(
      'OPENAI_BATCH_ERRORED',
      'error',
      readProviderErrorObjectDiagnostic(value.error, 400, secret)
    );
  }
  const response = value.response;
  if (
    !object(response) ||
    !object(response.body) ||
    typeof response.status_code !== 'number' ||
    !Number.isInteger(response.status_code) ||
    response.status_code < 200 ||
    response.status_code > 599
  )
    return batchFailure('OPENAI_BATCH_INVALID_RESULT');
  const body = response.body;
  if (response.status_code >= 300 || (body.error && body.status !== 'failed'))
    return batchFailure(
      'OPENAI_BATCH_ERRORED',
      'error',
      readProviderErrorObjectDiagnostic(body, response.status_code, secret)
    );
  const result = decodeOpenAIBatchBody(body, context);
  if (result.error?.code === 'PROVIDER_ERROR' && body.error) {
    result.error = {
      code: 'OPENAI_BATCH_ERRORED',
      diagnostic: readProviderErrorObjectDiagnostic(body.error, 500, secret),
    };
  }
  return result;
}

export const openAIBatchAdapter: BatchProtocolAdapter = {
  errorPrefix: 'OPENAI_BATCH',
  async prepare(connection, request, options) {
    const protocol = connection.protocol;
    if (!isOpenAIProtocol(protocol))
      throw new ProviderContractError('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL');
    const endpoint = validateProviderEndpoint(protocol, connection.endpoint);
    const encoded = encodeOpenAIBatch(request, protocol);
    assertContextBudget(encoded.body, request.contextBudget);
    const secret = connection.credentialRef
      ? await (options.resolveCredential ?? ((name) => process.env[name]))(
          connection.credentialRef,
          connection,
          options.signal
        )
      : undefined;
    if (!secret || /[\r\n]/u.test(secret))
      throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    const body = await materializeProviderImages(encoded.body, request, options, options.signal);
    const serializedBody = JSON.stringify(body);
    const wrapperBytes = Buffer.byteLength(
      JSON.stringify({ custom_id: '', method: 'POST', url: encoded.path }) + '\n',
      'utf8'
    );
    if (Buffer.byteLength(serializedBody, 'utf8') + wrapperBytes > OPENAI_BATCH_MAX_INPUT_BYTES)
      throw new ProviderContractError('OPENAI_BATCH_INPUT_TOO_LARGE');
    const requestSha256 = sha256Hex(serializedBody);
    const safeBody = redactDiagnosticJson(diagnostic(encoded.body), secret);
    const prefixFingerprint = buildPrefixFingerprint(
      protocol,
      request.modelId,
      safeBody,
      request,
      encoded.messageMetadata?.wireBlockMap
    );
    const cacheBoundaries = providerCacheBoundaries(protocol, body);
    const createUrl = endpoint + '/batches';
    const officialOpenAI = isOfficialOpenAIEndpoint(endpoint);
    const headers = {
      ...bearer(secret),
      'content-type': 'application/json',
      accept: 'application/json',
    };
    const pollHeaders = {
      ...bearer(secret),
      accept: 'application/json',
    };
    return {
      protocol,
      endpoint,
      secret,
      headers,
      pollHeaders,
      resultHeaders: bearer(secret),
      inputFile: {
        url: endpoint + '/files',
        headers: bearer(secret),
        form(customId) {
          const line =
            JSON.stringify({ custom_id: customId, method: 'POST', url: encoded.path, body }) + '\n';
          if (Buffer.byteLength(line, 'utf8') > OPENAI_BATCH_MAX_INPUT_BYTES)
            throw new ProviderContractError('OPENAI_BATCH_INPUT_TOO_LARGE');
          const form = new UndiciFormData();
          form.set('purpose', 'batch');
          if (officialOpenAI) {
            // Leave margin beyond the 24h completion window, including for orphan uploads.
            form.set('expires_after[anchor]', 'created_at');
            form.set('expires_after[seconds]', String(48 * 3600));
          }
          form.set('file', new Blob([line], { type: 'application/jsonl' }), 'uimori.jsonl');
          return form as unknown as FormData;
        },
        parseId: (value) =>
          object(value) && value.status !== 'error' && validId(value.id) ? value.id : undefined,
      },
      createUrl,
      createBody: (_customId, inputFileId) =>
        JSON.stringify({
          input_file_id: inputFileId,
          endpoint: encoded.path,
          completion_window: '24h',
          ...(officialOpenAI
            ? { output_expires_after: { anchor: 'created_at', seconds: 7 * 24 * 3600 } }
            : {}),
        }),
      wire: {
        connectionId: connection.id,
        protocol,
        role: request.role,
        modelId: request.modelId,
        method: 'POST',
        url: createUrl,
        headers: { ...headers, authorization: '[REDACTED]' },
        body: safeBody,
        bodySha256: requestSha256,
        stablePrefixSha256: sha256Hex(JSON.stringify(request.stable)),
        ...(cacheBoundaries.length ? { cacheBoundaries } : {}),
        ...(prefixFingerprint ? { prefixFingerprint } : {}),
        executionMode: 'batch',
      },
      requestSha256,
      prepareStoredResult: (value) => recoveryResult(value, secret),
      decode: (value, id) => decode(value, id, encoded.context, secret),
    };
  },
  parseCreateResponse(value, customId) {
    if (!object(value) || !validId(value.id)) return { kind: 'invalid' };
    const parsed = parseBatch(value, value.id, customId);
    if (parsed.kind !== 'pending' && parsed.kind !== 'done') return { kind: 'invalid' };
    return { ...parsed, kind: 'ok', batchId: value.id, done: parsed.kind === 'done' };
  },
  pollUrl: (endpoint, id) => endpoint + batchPath(id),
  parsePollResponse: parseBatch,
  cancelUrl: (endpoint, id) => endpoint + batchPath(id) + '/cancel',
  cancelHeaders: bearer,
};
