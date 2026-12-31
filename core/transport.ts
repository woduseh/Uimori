import { sha256Hex } from './sha256.js';
import { redactDiagnosticJson } from './provider-diagnostic-json.js';
import { rateLimitedCallUsage, type ProviderHttpDiagnostic } from './provider-http-error.js';
import { validateModelOptions } from './model-capabilities.js';
import type {
  ModelExecutionMode,
  ModelGeneration,
  ModelRole,
  ProviderProtocol,
} from './product.js';
import { executeGeminiProvider } from './vertex.js';
import { isGeminiProtocol, supportsBatchExecution } from './product.js';
import { executeNativeProvider } from './provider-http.js';
import type { ResolvedProviderPrompt } from './provider-prompt.js';
import {
  keys,
  numeric,
  object,
  reject,
  string,
  validateConnection,
  validateRequest,
} from './provider-request.js';
import { assertContextBudget, type ContextBudget } from './context-budget.js';
import { validatePricingSnapshot } from './model-pricing.js';
import type { PricingSnapshot } from './pricing-types.js';
import { createPublicTextProgress, type ProviderProgress } from './provider-progress.js';
import {
  createProviderCallFaults,
  type ProviderCallFault,
  type ProviderCallFaults,
} from './provider-call-faults.js';
import { overNetwork, providerFetch, ProviderTransportError } from './provider-fetch.js';
import type { ProviderOptions } from './provider-options.js';
import type { ProviderCacheBoundary } from './provider-cache-diagnostics.js';
import {
  helperWebSearchCapability,
  webSearchAllowed,
  type ProviderWebSearch,
} from './helper-web-search.js';
export type { ProviderProgress } from './provider-progress.js';
export { INTERNAL_FAULT, type ProviderCallFault } from './provider-call-faults.js';
export { ProviderContractError } from './provider-errors.js';
export {
  parseCatalog,
  validateConnection,
  validateRequest,
} from './provider-request.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ProviderRole = ModelRole;
export type ProviderConnection = {
  id: string;
  protocol: ProviderProtocol;
  endpoint: string;
  credentialRef?: string;
};
export function transportConnection(connection: ProviderConnection): ProviderConnection {
  return {
    id: connection.id,
    protocol: connection.protocol,
    endpoint: connection.endpoint,
    ...(connection.credentialRef ? { credentialRef: connection.credentialRef } : {}),
  };
}
export type ProviderTool = { name: string; description: string; inputSchema: Json };
export type ProviderRequest = {
  webSearch?: true;
  pricingSnapshot?: PricingSnapshot;
  role: ProviderRole;
  modelId: string;
  stable: { contract: string; tools: ProviderTool[] };
  generation?: ModelGeneration;
  contextBudget?: ContextBudget;
  providerOptions?: ProviderOptions;
  prompt?: ResolvedProviderPrompt;
  toolImages?: { callId: string; images: import('./request-images.js').RequestImage[] }[];
  bootstrap?: {
    callId: string;
    name: string;
    args: Record<string, Json>;
    result: Json;
    denied: boolean;
  }[];
  toolChoice?: string;
  input: {
    task: string;
    controls: Record<string, string | number | boolean | null>;
    source?: Json;
    catalog?: Json;
    matchingReferences?: Json;
    results?: Json;
    history?: Json;
  };
  opaqueState?: Json;
  continuationInput?: string;
  thoughtSummary?: true;
};
export type ProviderUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  raw: Json;
  priceRevision: string | null;
};
export type ProviderToolCall = {
  id: string;
  name: string;
  arguments: Record<string, Json>;
};
export type ProviderToolArgumentDiagnostic = {
  kind: 'tool-arguments';
  toolName: string | null;
  stage: 'tool_start_shape' | 'tool_json_parse' | 'tool_json_shape';
  blockIndex: number;
  argumentChars: number | null;
  hasJsonDelta: boolean;
  parseOffset: number | null;
};
export type ProviderCallTiming = {
  firstByteMs?: number;
  firstTextMs?: number;
  firstThoughtMs?: number;
  streamMs?: number;
  requestBytes?: number;
  responseBytes?: number;
};
export type ProviderResult = {
  webSearch?: ProviderWebSearch;
  continuation?: 'web-search-pause';
  status: 'completed' | 'tool_calls' | 'refused' | 'partial' | 'error' | 'cancelled';
  text: string;
  toolCalls: ProviderToolCall[];
  refusal: string | null;
  error: {
    code: string;
    transportCause?: string;
    diagnostic?: ProviderHttpDiagnostic;
    toolArgumentDiagnostic?: ProviderToolArgumentDiagnostic;
  } | null;
  usage: ProviderUsage;
  opaqueState: Json;
  timing?: ProviderCallTiming;
  faults?: ProviderCallFault[];
};
export type WireRecord = {
  webSearch?: true;
  requestReceipt?: import('./scene-usage.js').ContextReceipt;
  requestContext?: import('./scene-usage.js').RequestContext;
  requestLore?: import('./request-lore.js').RequestLore;
  nativeScript?: {
    method: 'LLM' | 'axLLM' | 'simpleLLM';
    event: string;
    mode?: 'otherAx' | 'memory' | 'translate' | 'submodel' | 'emotion';
  };
  judgment?: {
    kind:
      | 'lore-selection'
      | 'codex-content-preflight'
      | 'translation-refusal'
      | 'main-refusal'
      | 'illustration-content'
      | 'illustration-placement';
    inputHash: string;
  };
  pricingSnapshot?: PricingSnapshot;
  pricingStartedAt?: string;
  executionMode?: ModelExecutionMode;
  agentId?: string;
  connectionId: string;
  protocol: ProviderConnection['protocol'] | import('./judgment-settings.js').JudgmentProtocol;
  role: ProviderRole;
  modelId: string;
  method: 'POST' | 'RPC';
  url: string;
  headers: Record<string, string>;
  body: Json;
  bodySha256: string;
  stablePrefixSha256: string;
  cacheBoundaries?: ProviderCacheBoundary[];
  prefixFingerprint?: import('./prefix-fingerprint.js').PrefixFingerprint;
};
export type CatalogModel = {
  id: string;
  label: string;
  capabilities: { tools: boolean | null; structuredOutput: boolean | null };
  pricing: {
    inputUsdPerMillion: number | null;
    outputUsdPerMillion: number | null;
    revision: string | null;
  };
  origin: 'catalog' | 'manual';
};

export type ProviderExecutionOptions = {
  resolveImage?: (
    image: import('./request-images.js').RequestImage,
    signal?: AbortSignal
  ) =>
    | import('./request-images.js').ResolvedRequestImage
    | Promise<import('./request-images.js').ResolvedRequestImage>;
  peekRecordedBatch?: () =>
    | { protocol: string; batchId: string | null; status: string }
    | undefined;
  executeBatch?: (
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ) => Promise<ProviderResult>;
  executeCodex?: (
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ) => Promise<ProviderResult>;

  signal: AbortSignal;
  timeoutMs?: number;
  executionMode?: ModelExecutionMode;
  cancelRemoteOnAbort?: () => boolean;
  resolveCredential?: (
    envReference: string,
    connection?: ProviderConnection,
    signal?: AbortSignal
  ) => string | undefined | Promise<string | undefined>;
  beforeTurn?: () => unknown;
  onWire?: (record: WireRecord, resumeAttemptId?: string) => unknown | Promise<unknown>;
  onProgress?: (progress: ProviderProgress) => void | Promise<void>;
  onProgressEnd?: () => void | Promise<void>;
  onThought?: (text: string) => void | Promise<void>;
};
const errorResult = (code: string): ProviderResult => ({
  status: 'error',
  text: '',
  toolCalls: [],
  refusal: null,
  error: { code },
  usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
  opaqueState: null,
});

export async function executeProvider(
  connectionValue: ProviderConnection,
  requestValue: ProviderRequest,
  options: ProviderExecutionOptions
): Promise<ProviderResult> {
  const faults = createProviderCallFaults({
    role: requestValue.role,
    protocol: connectionValue.protocol,
  });
  const hosted = { ...options, ...faults.host(options) };
  const result = await dispatchProvider(connectionValue, requestValue, hosted, faults);
  if (result.status === 'refused' && result.error)
    return faults.stamp({ ...result, status: result.text ? 'partial' : 'error', refusal: null });
  if (result.status === 'completed') await hosted.onProgressEnd?.();
  return faults.stamp(result);
}

async function dispatchProvider(
  connectionValue: ProviderConnection,
  requestValue: ProviderRequest,
  options: ProviderExecutionOptions,
  faults: ProviderCallFaults
): Promise<ProviderResult> {
  if (requestValue.webSearch !== undefined) {
    if (requestValue.webSearch !== true || !webSearchAllowed(requestValue))
      reject('INVALID_WEB_SEARCH');
    const capability = helperWebSearchCapability(connectionValue.protocol, requestValue.modelId);
    if (!capability.supported) reject('WEB_SEARCH_UNSUPPORTED');
    const onWire = options.onWire;
    if (onWire) {
      options = {
        ...options,
        onWire: (wire, resumeAttemptId) => onWire({ ...wire, webSearch: true }, resumeAttemptId),
      };
    }
  }
  if (
    requestValue.providerOptions !== undefined &&
    (connectionValue.protocol === 'codex-app-server-v1' ||
      connectionValue.protocol === 'fixture-sse-v1')
  )
    reject('UNSUPPORTED_PROVIDER_OPTIONS');
  if (requestValue.pricingSnapshot) {
    let pricingSnapshot: ReturnType<typeof validatePricingSnapshot> | undefined =
      validatePricingSnapshot(requestValue.pricingSnapshot);
    if (
      pricingSnapshot.protocol !== connectionValue.protocol ||
      pricingSnapshot.modelId !== requestValue.modelId
    )
      reject('PRICING_SNAPSHOT_MISMATCH');
    if (
      (pricingSnapshot.serviceTier === 'batch' || pricingSnapshot.serviceTier === 'deferred') &&
      options.executionMode !== 'batch'
    ) {
      const realtimeTier = requestValue.generation?.serviceTier;
      if (realtimeTier === 'flex') {
        if (pricingSnapshot.flexRates) {
          const { longContext: _batchLongContext, ...rest } = pricingSnapshot;
          pricingSnapshot = {
            ...rest,
            serviceTier: 'flex',
            rates: pricingSnapshot.flexRates,
            ...(pricingSnapshot.flexLongContext
              ? { longContext: pricingSnapshot.flexLongContext }
              : {}),
          };
        } else {
          pricingSnapshot = undefined;
        }
      } else if (
        realtimeTier !== undefined &&
        !['auto', 'default', 'standard', 'standard_only'].includes(realtimeTier)
      ) {
        pricingSnapshot = undefined;
      } else if (pricingSnapshot.standardRates) {
        const { longContext: _batchLongContext, ...rest } = pricingSnapshot;
        pricingSnapshot = {
          ...rest,
          serviceTier: 'standard',
          rates: pricingSnapshot.standardRates,
          ...(pricingSnapshot.standardLongContext
            ? { longContext: pricingSnapshot.standardLongContext }
            : {}),
        };
      } else {
        pricingSnapshot = undefined;
      }
    }
    if (pricingSnapshot) {
      const resolvedPricing = pricingSnapshot;
      const onWire = options.onWire;
      options = {
        ...options,
        onWire: (wire, resumeAttemptId) =>
          onWire?.(
            {
              ...wire,
              pricingSnapshot: resolvedPricing,
              pricingStartedAt: new Date().toISOString(),
            },
            resumeAttemptId
          ),
      };
    }
  }
  if (options.executionMode === 'batch') {
    const connection = validateConnection(connectionValue);
    if (
      !supportsBatchExecution(connection) &&
      options.peekRecordedBatch?.()?.protocol !== connection.protocol
    )
      reject('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL');
    const request = validateRequest(requestValue);
    if (request.generation) validateModelOptions(request.generation, connection.protocol);
    if (!options.executeBatch) return errorResult('BATCH_EXECUTION_UNAVAILABLE');
    try {
      return await options.executeBatch(connection, request, {
        ...options,
        onProgress: undefined,
      });
    } catch (error) {
      return errorResult(faults.failureCode(error, options.signal));
    }
  }
  if (connectionValue.protocol === 'codex-app-server-v1') {
    const connection = validateConnection(connectionValue),
      request = validateRequest(requestValue);
    if (request.generation) validateModelOptions(request.generation, connection.protocol);
    if (options.executeCodex)
      return options.executeCodex(connection, request, { ...options, onProgress: undefined });
    return errorResult('CODEX_UNAVAILABLE');
  }
  if (isGeminiProtocol(connectionValue.protocol))
    return executeGeminiProvider(connectionValue, requestValue, options, faults);
  if (connectionValue.protocol !== 'fixture-sse-v1')
    return executeNativeProvider(connectionValue, requestValue, options, faults);
  const result: ProviderResult = {
    status: 'error',
    text: '',
    toolCalls: [],
    refusal: null,
    error: null,
    usage: { inputTokens: null, outputTokens: null, costUsd: null, raw: null, priceRevision: null },
    opaqueState: null,
  };
  const fragments = new Map<number, { id: string; name: string; args: string }>();
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
    reject('INVALID_TIMEOUT');
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, timeout]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let secret: string | undefined;
  const failure = (code: string, transportCause?: string) => {
    const resolvedCode = options.signal.aborted ? 'CANCELLED' : timeout.aborted ? 'TIMEOUT' : code;
    result.status = options.signal.aborted
      ? 'cancelled'
      : result.refusal
        ? 'refused'
        : result.text || fragments.size
          ? 'partial'
          : 'error';
    result.error = {
      code: resolvedCode,
      ...(transportCause && resolvedCode === code ? { transportCause } : {}),
    };
    result.usage = rateLimitedCallUsage(result);
    return result;
  };
  try {
    const connection = validateConnection(connectionValue);
    const request = validateRequest(requestValue);
    const progress = createPublicTextProgress(request, connection.protocol, { ...options, signal });
    if (signal.aborted) return failure('CANCELLED');
    const stablePrefix = JSON.stringify({
      protocol: connection.protocol,
      role: request.role,
      stable: request.stable,
    });
    const bodyValue = {
      protocol: connection.protocol,
      role: request.role,
      stable: request.stable,
      modelId: request.modelId,
      ...(request.generation ? { generation: request.generation } : {}),
      ...(request.bootstrap ? { bootstrap: request.bootstrap } : {}),
      ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
      input: request.input,
      ...(request.prompt ? { prompt: request.prompt } : {}),
      ...(request.opaqueState !== undefined ? { opaqueState: request.opaqueState } : {}),
      ...(request.continuationInput !== undefined
        ? { continuationInput: request.continuationInput }
        : {}),
    };
    assertContextBudget(bodyValue, request.contextBudget);
    const body = JSON.stringify(bodyValue);
    if (connection.credentialRef) {
      secret = await (options.resolveCredential ?? ((name) => process.env[name]))(
        connection.credentialRef,
        connection,
        signal
      );
      if (!secret || /[\r\n]/u.test(secret)) reject('CREDENTIAL_UNAVAILABLE');
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
    };
    await options.onWire?.({
      connectionId: connection.id,
      protocol: connection.protocol,
      role: request.role,
      modelId: request.modelId,
      method: 'POST',
      url: connection.endpoint,
      headers: { ...headers, ...(secret ? { authorization: '[REDACTED]' } : {}) },
      body: redactDiagnosticJson(JSON.parse(body) as Json, secret),
      bodySha256: sha256Hex(body),
      stablePrefixSha256: sha256Hex(stablePrefix),
    });
    if (signal.aborted) return failure('CANCELLED');
    const response = await overNetwork(
      providerFetch(connection.endpoint, {
        method: 'POST',
        headers,
        body,
        signal,
        redirect: 'error',
      })
    );
    if (!response.ok) {
      await overNetwork(response.body?.cancel());
      return failure(`HTTP_${response.status}`);
    }
    if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
      await overNetwork(response.body?.cancel());
      return failure('INVALID_CONTENT_TYPE');
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decode = (bytes?: Uint8Array) => {
      try {
        return decoder.decode(bytes, { stream: bytes !== undefined });
      } catch {
        return reject('INVALID_UTF8');
      }
    };
    let buffer = '';
    let data: string[] = [];
    let dataLength = 0;
    let total = 0;
    const dispatch = async (): Promise<boolean> => {
      if (!data.length) return false;
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(data.join('\n'));
        if (!object(parsed)) reject('INVALID_EVENT');
        event = parsed;
      } catch {
        return reject('INVALID_EVENT');
      }
      data = [];
      dataLength = 0;
      switch (event.type) {
        case 'text_delta':
          if (typeof event.delta !== 'string') reject('INVALID_EVENT');
          result.text += event.delta;
          await progress(result.text);
          break;
        case 'tool_delta': {
          if (
            !Number.isSafeInteger(event.index) ||
            (event.index as number) < 0 ||
            (event.index as number) > 31
          )
            reject('INVALID_TOOL_DELTA');
          const index = event.index as number;
          const fragment = fragments.get(index) ?? { id: '', name: '', args: '' };
          if (event.id !== undefined) {
            string(event.id);
            if (fragment.id && fragment.id !== event.id) reject('TOOL_ID_CHANGED');
            fragment.id = event.id;
          }
          if (event.name !== undefined) {
            string(event.name);
            if (fragment.name && fragment.name !== event.name) reject('TOOL_NAME_CHANGED');
            fragment.name = event.name;
          }
          if (event.argumentsDelta !== undefined) {
            if (typeof event.argumentsDelta !== 'string') reject('INVALID_TOOL_DELTA');
            fragment.args += event.argumentsDelta;
          }
          fragments.set(index, fragment);
          break;
        }
        case 'usage': {
          keys(event, ['type', 'inputTokens', 'outputTokens', 'costUsd', 'raw', 'priceRevision']);
          if (event.priceRevision !== undefined && event.priceRevision !== null)
            string(event.priceRevision);
          result.usage = {
            inputTokens: numeric(event.inputTokens, true),
            outputTokens: numeric(event.outputTokens, true),
            costUsd: numeric(event.costUsd),
            raw: redactDiagnosticJson((event.raw ?? null) as Json, secret),
            priceRevision: (event.priceRevision ?? null) as string | null,
          };
          break;
        }
        case 'opaque_state':
          result.opaqueState = (event.state ?? null) as Json;
          break;
        case 'refusal':
          string(event.message, 10_000);
          result.refusal = event.message;
          break;
        case 'error':
          failure('PROVIDER_ERROR');
          return true;
        case 'done': {
          if (!['stop', 'tool_calls', 'refusal'].includes(event.reason as string))
            reject('INVALID_TERMINAL');
          if (result.refusal) {
            result.status = 'refused';
            return true;
          }
          if (event.reason === 'refusal') reject('INVALID_TERMINAL');
          const ids = new Set<string>();
          for (const [, fragment] of [...fragments].sort(([a], [b]) => a - b)) {
            string(fragment.id);
            string(fragment.name);
            if (ids.has(fragment.id)) reject('DUPLICATE_TOOL_ID');
            ids.add(fragment.id);
            let args: unknown;
            try {
              args = JSON.parse(fragment.args);
            } catch {
              return reject('INVALID_TOOL_ARGUMENTS');
            }
            if (!object(args)) reject('INVALID_TOOL_ARGUMENTS');
            result.toolCalls.push({
              id: fragment.id,
              name: fragment.name,
              arguments: args as Record<string, Json>,
            });
          }
          if ((event.reason === 'tool_calls') !== result.toolCalls.length > 0)
            reject('INVALID_TERMINAL');
          if (event.reason === 'stop' && !result.text.trim()) reject('EMPTY_COMPLETION');
          result.status = event.reason === 'stop' ? 'completed' : 'tool_calls';
          return true;
        }
        default:
          reject('UNSUPPORTED_EVENT');
      }
      return false;
    };
    while (true) {
      if (signal.aborted) return failure('CANCELLED');
      const chunk = await overNetwork(reader.read());
      if (signal.aborted) return failure('CANCELLED');
      if (chunk.done) {
        decode();
        return failure('UNEXPECTED_EOF');
      }
      total += chunk.value.byteLength;
      if (total > 8_000_000) reject('RESPONSE_TOO_LARGE');
      buffer += decode(chunk.value);
      if (buffer.length > 1_000_000) reject('EVENT_TOO_LARGE');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/u, '');
        buffer = buffer.slice(newline + 1);
        if (line === '') {
          if (await dispatch()) return signal.aborted ? failure('CANCELLED') : result;
        } else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /u, '');
          data.push(value);
          dataLength += value.length;
        }
        if (dataLength > 1_000_000) reject('EVENT_TOO_LARGE');
      }
    }
  } catch (error) {
    return failure(
      faults.failureCode(error, signal),
      error instanceof ProviderTransportError ? error.causeCode : undefined
    );
  } finally {
    try {
      await reader?.cancel();
    } catch {}
  }
}
