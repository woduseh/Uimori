import type { BatchProviderProtocol } from '../../core/product.js';
import type { ProviderHttpDiagnostic } from '../../core/provider-http-error.js';
import type {
  ProviderConnection,
  ProviderExecutionOptions,
  ProviderRequest,
  ProviderResult,
  WireRecord,
} from '../../core/transport.js';

export const DEFAULT_BATCH_HTTP_TIMEOUT_MS = 120_000;

export class BatchHttpTimeoutError extends Error {
  readonly code = 'TIMEOUT';
  constructor() {
    super('TIMEOUT');
    this.name = 'BatchHttpTimeoutError';
  }
}

export async function withBatchHttpTimeout<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (parentSignal.aborted) throw parentSignal.reason;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new BatchHttpTimeoutError()), timeoutMs);
  timer.unref();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  try {
    return await run(signal);
  } catch (error) {
    if (parentSignal.aborted) throw parentSignal.reason;
    if (controller.signal.aborted) throw new BatchHttpTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export const noUsage = () => ({
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  raw: null,
  priceRevision: null,
});

export const batchFailure = (
  code: string,
  status: ProviderResult['status'] = 'error',
  diagnostic?: ProviderHttpDiagnostic,
  transportCause?: string
): ProviderResult => ({
  status,
  text: '',
  toolCalls: [],
  refusal: null,
  error: {
    code,
    ...(transportCause ? { transportCause } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  },
  usage: noUsage(),
  opaqueState: null,
});

export type PreparedBatchCall = {
  protocol: BatchProviderProtocol;
  endpoint: string;
  secret: string;
  headers: Record<string, string>;
  resolveRequestAuth?: (
    signal: AbortSignal
  ) => Promise<{ secret: string; headers: Record<string, string> }>;
  resolveCancelAuth?: (
    signal: AbortSignal
  ) => Promise<{ secret: string; headers: Record<string, string> }>;
  createUrl: string;
  createBody: (customId: string) => string;
  wire: WireRecord;
  requestSha256: string;
  decode: (storedResult: unknown, customId: string) => ProviderResult;
};

export type ParsedCreateResponse =
  | {
      kind: 'ok';
      batchId: string;
      status: string;
      done: boolean;
      storedResult?: unknown;
      needsResultFetch?: boolean;
    }
  | { kind: 'invalid' };

export type ParsedPollResponse =
  | { kind: 'pending'; status: string }
  | { kind: 'done'; status: string; storedResult?: unknown; needsResultFetch?: boolean }
  | { kind: 'invalid' }
  | { kind: 'result_mismatch' };

export type BatchResultFetchContext = {
  signal: AbortSignal;
  requestTimeoutMs: number;
  bucketKey: string;
  transientStatuses: ReadonlySet<number>;
  maxTransientFailures: number;
  maxBackoffMs: number;
  backoffMs: (failureCount: number, retryAfterHeader: string | null, maxMs: number) => number;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type BatchResultFetchOutcome =
  | { kind: 'ok'; storedResult: unknown }
  | { kind: 'failure'; result: ProviderResult };

export type BatchProtocolAdapter = {
  readonly protocol: BatchProviderProtocol;
  readonly errorPrefix: 'ANTHROPIC_BATCH' | 'VERTEX_DEFERRED';
  prepare(
    connection: ProviderConnection,
    request: ProviderRequest,
    options: ProviderExecutionOptions
  ): Promise<PreparedBatchCall>;
  parseCreateResponse(value: unknown, customId: string): ParsedCreateResponse;
  pollUrl(endpoint: string, batchId: string): string;
  parsePollResponse(value: unknown, batchId: string, customId: string): ParsedPollResponse;
  fetchResult?(
    prepared: PreparedBatchCall,
    batchId: string,
    customId: string,
    context: BatchResultFetchContext
  ): Promise<BatchResultFetchOutcome>;
  cancelUrl(endpoint: string, batchId: string): string;
  cancelHeaders(secret: string): Record<string, string>;
};
