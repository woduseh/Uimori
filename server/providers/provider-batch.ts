import { AnthropicProtocolError } from '../../core/anthropic-protocol.js';
import { OpenAIProtocolError } from '../../core/openai-protocol.js';
import {
  isBatchProtocol,
  isOpenAIProtocol,
  supportsBatchExecution,
  type BatchProviderProtocol,
} from '../../core/product.js';
import { ProviderContractError } from '../../core/provider-errors.js';
import {
  fetchProviderOnce,
  overNetwork,
  waitForProviderCooldown,
  parseRetryAfterMs,
  providerFetch,
  ProviderTransportError,
  readProviderBody,
  reportTransportFailure,
} from '../../core/provider-fetch.js';
import {
  rateLimitedCallUsage,
  readProviderHttpDiagnostic,
  type ProviderHttpDiagnostic,
} from '../../core/provider-http-error.js';
import { validateConnection, validateRequest } from '../../core/provider-request.js';
import type {
  ProviderConnection,
  ProviderExecutionOptions,
  ProviderRequest,
  ProviderResult,
} from '../../core/transport.js';
import { normalizeGeminiRefusalCode, VertexProtocolError } from '../../core/vertex-protocol.js';
import type { Store } from '../store.js';
import { anthropicBatchAdapter } from './anthropic-batch-adapter.js';
import { fetchBatchResult } from './batch-results.js';
import { openAIBatchAdapter } from './openai-batch-adapter.js';
import { vertexDeferredAdapter } from './vertex-deferred-adapter.js';
import {
  BatchHttpTimeoutError,
  batchFailure,
  DEFAULT_BATCH_HTTP_TIMEOUT_MS,
  withBatchHttpTimeout,
  type BatchProtocolAdapter,
  type PreparedBatchCall,
} from './provider-batch-types.js';

type Row = Record<string, any>;
export type ProviderBatchOwner = { kind: 'run'; id: string } | { kind: 'job'; id: string };

type BatchRow = {
  attemptId: string;
  ownerKind: 'run' | 'job';
  runId: string | null;
  jobId: string | null;
  protocol: BatchProviderProtocol;
  ordinal: number;
  batchId: string | null;
  customId: string;
  requestSha256: string;
  status: string;
  result: unknown | null;
};

const now = () => new Date().toISOString();
const TRANSIENT_BATCH_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
const MAX_BATCH_UPLOAD_TRANSIENT_FAILURES = 3;
const MAX_BATCH_POLL_TRANSIENT_FAILURES = 8;
const MAX_BATCH_RESULT_TRANSIENT_FAILURES = 6;
const MAX_BATCH_UPLOAD_BACKOFF_MS = 15_000;
const MAX_BATCH_POLL_BACKOFF_MS = 60_000;
const MAX_BATCH_RESULT_BACKOFF_MS = 30_000;

const ADAPTERS: Record<BatchProviderProtocol, BatchProtocolAdapter> = {
  'openai-responses-v1': openAIBatchAdapter,
  'openai-chat-v1': openAIBatchAdapter,
  'anthropic-messages-v1': anthropicBatchAdapter,
  'vertex-gemini-v1': vertexDeferredAdapter,
};

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    timer.unref();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function hasBatchAttempt(store: Store, attemptId: string): boolean {
  return !!store.db.prepare('SELECT 1 FROM provider_batches WHERE attempt_id=?').get(attemptId);
}

export function recoverableBatchRun(store: Store, runId: string): boolean {
  const batch = store.db
    .prepare("SELECT 1 FROM provider_batches WHERE owner_kind='run' AND run_id=? LIMIT 1")
    .get(runId);
  if (!batch) return false;
  const unsafe = store.db
    .prepare(`
      SELECT 1 FROM attempts a
      WHERE a.run_id=?
        AND NOT EXISTS(
          SELECT 1 FROM provider_batches b
          WHERE b.attempt_id=a.id AND b.owner_kind='run' AND b.run_id=a.run_id
        )
      LIMIT 1
    `)
    .get(runId);
  return !unsafe;
}

export function recoverableBatchJob(store: Store, jobId: string): boolean {
  const batch = store.db
    .prepare("SELECT 1 FROM provider_batches WHERE owner_kind='job' AND job_id=? LIMIT 1")
    .get(jobId);
  if (!batch) return false;
  const unsafe = store.db
    .prepare(`
      SELECT 1 FROM attempts a
      WHERE a.job_id=?
        AND NOT EXISTS(
          SELECT 1 FROM provider_batches b
          WHERE b.attempt_id=a.id AND b.owner_kind='job' AND b.job_id=a.job_id
        )
      LIMIT 1
    `)
    .get(jobId);
  return !unsafe;
}

export function batchRecoveryMismatchCode(protocol: string): string {
  if (isOpenAIProtocol(protocol)) return 'OPENAI_BATCH_RECOVERY_MISMATCH';
  if (protocol === 'anthropic-messages-v1') return 'ANTHROPIC_BATCH_RECOVERY_MISMATCH';
  if (protocol === 'vertex-gemini-v1') return 'VERTEX_DEFERRED_RECOVERY_MISMATCH';
  if (protocol === 'google-gemini-v1') return 'GEMINI_BATCH_RECOVERY_MISMATCH';
  return 'ANTHROPIC_BATCH_RECOVERY_MISMATCH';
}

export class ProviderBatchRun {
  private ordinal = 0;

  private readonly store: Store;
  private readonly owner: ProviderBatchOwner;
  private readonly pollIntervalMs: number;

  constructor(store: Store, owner: ProviderBatchOwner, pollIntervalMs = 10_000) {
    this.store = store;
    this.owner = owner;
    this.pollIntervalMs = pollIntervalMs;
  }

  peekNextBatch(): { protocol: string; batchId: string | null; status: string } | undefined {
    const existing = this.row(this.ordinal);
    if (!existing) return undefined;
    return {
      protocol: existing.protocol,
      batchId: existing.batchId,
      status: existing.status,
    };
  }

  private row(ordinal: number): BatchRow | undefined {
    const ownerColumn = this.owner.kind === 'run' ? 'run_id' : 'job_id';
    const row = this.store.db
      .prepare(`
        SELECT attempt_id AS attemptId,owner_kind AS ownerKind,run_id AS runId,job_id AS jobId,
          protocol,ordinal,batch_id AS batchId,custom_id AS customId,
          request_sha256 AS requestSha256,status,result
        FROM provider_batches
        WHERE owner_kind=? AND ${ownerColumn}=? AND ordinal=?
      `)
      .get(this.owner.kind, this.owner.id, ordinal) as Row | undefined;
    if (!row) return undefined;
    return {
      ...row,
      result: row.result === null ? null : JSON.parse(String(row.result)),
    } as BatchRow;
  }

  private reserve(
    attemptId: string,
    protocol: BatchProviderProtocol,
    ordinal: number,
    requestSha256: string
  ): BatchRow {
    const time = now();
    this.store.db
      .prepare(`
        INSERT INTO provider_batches(
          attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,
          request_sha256,status,result,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,NULL,?,?,'reserved',NULL,?,?)
      `)
      .run(
        attemptId,
        this.owner.kind,
        this.owner.kind === 'run' ? this.owner.id : null,
        this.owner.kind === 'job' ? this.owner.id : null,
        protocol,
        ordinal,
        attemptId,
        requestSha256,
        time,
        time
      );
    return this.row(ordinal)!;
  }

  private bindBatch(attemptId: string, batchId: string, status: string) {
    this.store.db
      .prepare('UPDATE provider_batches SET batch_id=?,status=?,updated_at=? WHERE attempt_id=?')
      .run(batchId, status, now(), attemptId);
  }

  private updateStatus(attemptId: string, status: string) {
    this.store.db
      .prepare('UPDATE provider_batches SET status=?,updated_at=? WHERE attempt_id=?')
      .run(status, now(), attemptId);
  }

  private saveResult(attemptId: string, value: unknown, status = 'ended') {
    this.store.db
      .prepare('UPDATE provider_batches SET status=?,result=?,updated_at=? WHERE attempt_id=?')
      .run(status, JSON.stringify(value), now(), attemptId);
  }

  private async json(
    url: string,
    init: RequestInit & { signal: AbortSignal },
    secret: string,
    bucketKey: string
  ): Promise<{ response: Response; value?: unknown; diagnostic?: ProviderHttpDiagnostic }> {
    const response = await fetchProviderOnce(url, init, bucketKey);
    if (!response.ok)
      return {
        response,
        diagnostic: await readProviderHttpDiagnostic(response, init.signal, secret),
      };
    const bytes = await overNetwork(readProviderBody(response, init.signal));
    try {
      return { response, value: JSON.parse(new TextDecoder().decode(bytes)) };
    } catch (error) {
      if (init.signal.aborted) throw error;
      return { response };
    }
  }

  private transientBackoffMs(
    failureCount: number,
    retryAfterHeader: string | null,
    maxMs: number
  ): number {
    const base = Math.max(1, this.pollIntervalMs);
    const backoff = Math.min(maxMs, base * 2 ** (failureCount - 1));
    const retryAfter = parseRetryAfterMs(retryAfterHeader, maxMs);
    return Math.max(backoff, retryAfter ?? 0);
  }

  private async cancelRemote(
    adapter: BatchProtocolAdapter,
    prepared: PreparedBatchCall,
    batchId: string
  ): Promise<void> {
    try {
      const signal = AbortSignal.timeout(10_000);
      const auth = prepared.resolveCancelAuth
        ? await prepared.resolveCancelAuth(signal)
        : { secret: prepared.secret, headers: adapter.cancelHeaders(prepared.secret) };
      await providerFetch(adapter.cancelUrl(prepared.endpoint, batchId), {
        method: 'POST',
        headers: auth.headers,
        signal,
        redirect: 'error',
      });
    } catch {}
  }

  async execute(
    connectionValue: ProviderConnection,
    requestValue: ProviderRequest,
    options: ProviderExecutionOptions
  ): Promise<ProviderResult> {
    const ordinal = this.ordinal++;
    let adapter: BatchProtocolAdapter | undefined;
    let prepared: PreparedBatchCall | undefined;
    let remoteCancelled = false;
    let awaitingCreate = false;
    try {
      const connection = validateConnection(connectionValue);
      if (!isBatchProtocol(connection.protocol))
        throw new ProviderContractError('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL');
      adapter = ADAPTERS[connection.protocol];
      const prefix = adapter.errorPrefix;
      const existing = this.row(ordinal);
      // Never upload or start a new round for a retired connection, even if
      // v1.9.0 had already reserved a local attempt before shutdown.
      if (!supportsBatchExecution(connection) && !existing?.batchId) {
        if (existing?.status === 'creating') return batchFailure(prefix + '_CREATE_UNCERTAIN');
        return batchFailure('BATCH_EXECUTION_UNSUPPORTED_PROTOCOL');
      }
      const request = validateRequest(requestValue);
      prepared = await adapter.prepare(connection, request, options);

      if (
        existing &&
        (existing.protocol !== connection.protocol ||
          existing.requestSha256 !== prepared.requestSha256)
      )
        return batchFailure(`${prefix}_RECOVERY_MISMATCH`);

      const bucketKey = `${connection.id}:${request.modelId}`;
      if (!existing || existing.status === 'reserved')
        await waitForProviderCooldown(bucketKey, options.signal);
      const attemptId = await options.onWire?.(prepared.wire, existing?.attemptId);
      if (typeof attemptId !== 'string' || !attemptId)
        throw new ProviderContractError('ATTEMPT_ID_REQUIRED');

      let state =
        existing ?? this.reserve(attemptId, connection.protocol, ordinal, prepared.requestSha256);
      if (state.attemptId !== attemptId || state.customId !== attemptId)
        return batchFailure(`${prefix}_RECOVERY_MISMATCH`);

      if (state.status === 'refused' && !state.batchId) {
        let refusal = 'SAFETY';
        if (
          state.result !== null &&
          typeof state.result === 'object' &&
          !Array.isArray(state.result)
        ) {
          const saved = (state.result as Record<string, unknown>).refusal;
          if (typeof saved === 'string' && saved) refusal = saved;
        }
        return {
          status: 'refused',
          text: '',
          toolCalls: [],
          refusal,
          error: null,
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            raw: null,
            priceRevision: null,
          },
          opaqueState: null,
        };
      }
      if (state.result !== null) return prepared.decode(state.result, state.customId);
      if (!state.batchId && existing && state.status !== 'reserved')
        return batchFailure(`${prefix}_CREATE_UNCERTAIN`);

      const requestTimeoutMs =
        typeof options.timeoutMs === 'number' &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs > 0
          ? options.timeoutMs
          : DEFAULT_BATCH_HTTP_TIMEOUT_MS;
      let done = false;
      let resultPaths: string[] | undefined;
      let inlineStoredResult: unknown | undefined;

      if (!state.batchId) {
        // Uploading an input file cannot start inference. Keep the reservation
        // recoverable until just before dispatching the one paid create request.
        const file = prepared.inputFile;
        let fileId: string | undefined;
        if (file) {
          for (let uploadAttempt = 0; ; uploadAttempt++) {
            options.signal.throwIfAborted();
            let upload: Awaited<ReturnType<ProviderBatchRun['json']>>;
            try {
              if (uploadAttempt > 0) await waitForProviderCooldown(bucketKey, options.signal);
              upload = await withBatchHttpTimeout(options.signal, requestTimeoutMs, (signal) =>
                this.json(
                  file.url,
                  {
                    method: 'POST',
                    headers: file.headers,
                    body: file.form(state.customId),
                    signal,
                    redirect: 'error',
                  },
                  prepared!.secret,
                  bucketKey
                )
              );
            } catch (error) {
              if (options.signal.aborted) throw error;
              if (
                (error instanceof ProviderTransportError ||
                  error instanceof BatchHttpTimeoutError) &&
                uploadAttempt < MAX_BATCH_UPLOAD_TRANSIENT_FAILURES
              ) {
                await wait(
                  this.transientBackoffMs(uploadAttempt + 1, null, MAX_BATCH_UPLOAD_BACKOFF_MS),
                  options.signal
                );
                continue;
              }
              this.updateStatus(attemptId, 'failed');
              throw error;
            }
            if (!upload.response.ok) {
              if (
                TRANSIENT_BATCH_HTTP_STATUSES.has(upload.response.status) &&
                uploadAttempt < MAX_BATCH_UPLOAD_TRANSIENT_FAILURES
              ) {
                await wait(
                  this.transientBackoffMs(
                    uploadAttempt + 1,
                    upload.response.headers.get('retry-after'),
                    MAX_BATCH_UPLOAD_BACKOFF_MS
                  ),
                  options.signal
                );
                continue;
              }
              this.updateStatus(attemptId, 'failed');
              const failure = batchFailure(
                `HTTP_${upload.response.status}`,
                'error',
                upload.diagnostic
              );
              failure.usage = rateLimitedCallUsage(failure);
              return failure;
            }
            fileId = file.parseId(upload.value);
            if (!fileId) {
              this.updateStatus(attemptId, 'failed');
              return batchFailure(`${prefix}_INVALID_RESPONSE`);
            }
            break;
          }
        }
        const body = prepared.createBody(state.customId, fileId);
        options.signal.throwIfAborted();
        const claimed = this.store.db
          .prepare(
            "UPDATE provider_batches SET status='creating',updated_at=? WHERE attempt_id=? AND status='reserved' AND batch_id IS NULL"
          )
          .run(now(), attemptId);
        if (!claimed.changes) return batchFailure(`${prefix}_CREATE_UNCERTAIN`);
        awaitingCreate = true;
        const created = await withBatchHttpTimeout(
          options.signal,
          requestTimeoutMs,
          async (requestSignal) => {
            const createAuth = prepared!.resolveRequestAuth
              ? await prepared!.resolveRequestAuth(requestSignal)
              : { secret: prepared!.secret, headers: prepared!.headers };
            return this.json(
              prepared!.createUrl,
              {
                method: 'POST',
                headers: createAuth.headers,
                body,
                signal: requestSignal,
                redirect: 'error',
              },
              createAuth.secret,
              bucketKey
            );
          }
        );
        awaitingCreate = false;
        if (!created.response.ok) {
          if (connection.protocol === 'vertex-gemini-v1' && created.response.status === 400) {
            const refusal = normalizeGeminiRefusalCode(created.diagnostic?.providerCode);
            if (refusal) {
              this.saveResult(attemptId, { refusal }, 'refused');
              return {
                status: 'refused',
                text: '',
                toolCalls: [],
                refusal,
                error: null,
                usage: {
                  inputTokens: null,
                  outputTokens: null,
                  costUsd: null,
                  raw: null,
                  priceRevision: null,
                },
                opaqueState: null,
              };
            }
          }
          this.updateStatus(attemptId, 'failed');
          const failure = batchFailure(
            `HTTP_${created.response.status}`,
            'error',
            created.diagnostic
          );
          failure.usage = rateLimitedCallUsage(failure);
          return failure;
        }
        const parsed = adapter.parseCreateResponse(created.value, state.customId);
        if (parsed.kind !== 'ok') {
          if (isOpenAIProtocol(connection.protocol))
            return batchFailure(`${prefix}_CREATE_UNCERTAIN`);
          this.updateStatus(attemptId, 'failed');
          return batchFailure(`${prefix}_INVALID_RESPONSE`);
        }
        this.bindBatch(attemptId, parsed.batchId, parsed.status);
        state = this.row(ordinal)!;
        done = parsed.done;
        resultPaths = parsed.resultPaths;
        inlineStoredResult = parsed.storedResult;
      }

      let processing = state.status;
      const cancelIfActive = async () => {
        if (remoteCancelled || !state.batchId || done || options.signal.aborted) return;
        remoteCancelled = true;
        await this.cancelRemote(adapter!, prepared!, state.batchId);
      };

      let pollTransientFailures = 0;
      while (!done) {
        if (options.signal.aborted) throw options.signal.reason;
        let polled: Awaited<ReturnType<ProviderBatchRun['json']>>;
        try {
          await waitForProviderCooldown(bucketKey, options.signal);
          polled = await withBatchHttpTimeout(
            options.signal,
            requestTimeoutMs,
            async (requestSignal) => {
              const pollAuth = prepared!.resolveRequestAuth
                ? await prepared!.resolveRequestAuth(requestSignal)
                : { secret: prepared!.secret, headers: prepared!.pollHeaders ?? prepared!.headers };
              return this.json(
                adapter!.pollUrl(prepared!.endpoint, state.batchId!),
                {
                  method: 'GET',
                  headers: pollAuth.headers,
                  signal: requestSignal,
                  redirect: 'error',
                },
                pollAuth.secret,
                bucketKey
              );
            }
          );
        } catch (error) {
          if (options.signal.aborted) throw error;
          if (
            (error instanceof ProviderTransportError || error instanceof BatchHttpTimeoutError) &&
            pollTransientFailures < MAX_BATCH_POLL_TRANSIENT_FAILURES
          ) {
            pollTransientFailures++;
            await wait(
              this.transientBackoffMs(pollTransientFailures, null, MAX_BATCH_POLL_BACKOFF_MS),
              options.signal
            );
            continue;
          }
          await cancelIfActive();
          throw error;
        }
        if (!polled.response.ok) {
          if (
            TRANSIENT_BATCH_HTTP_STATUSES.has(polled.response.status) &&
            pollTransientFailures < MAX_BATCH_POLL_TRANSIENT_FAILURES
          ) {
            pollTransientFailures++;
            await wait(
              this.transientBackoffMs(
                pollTransientFailures,
                polled.response.headers.get('retry-after'),
                MAX_BATCH_POLL_BACKOFF_MS
              ),
              options.signal
            );
            continue;
          }
          await cancelIfActive();
          return batchFailure(`HTTP_${polled.response.status}`, 'error', polled.diagnostic);
        }
        const parsed = adapter.parsePollResponse(polled.value, state.batchId!, state.customId);
        if (parsed.kind === 'invalid') {
          await cancelIfActive();
          return batchFailure(`${prefix}_INVALID_RESPONSE`);
        }
        if (parsed.kind === 'result_mismatch') {
          await cancelIfActive();
          return batchFailure(`${prefix}_RESULT_MISMATCH`);
        }
        pollTransientFailures = 0;
        processing = parsed.status;
        this.updateStatus(attemptId, processing);
        if (parsed.kind === 'done') {
          done = true;
          resultPaths = parsed.resultPaths;
          inlineStoredResult = parsed.storedResult;
        } else {
          await wait(this.pollIntervalMs, options.signal);
        }
      }

      let storedResult: unknown;
      if (resultPaths) {
        const fetched = await fetchBatchResult(prepared, resultPaths, state.customId, prefix, {
          signal: options.signal,
          requestTimeoutMs,
          bucketKey,
          transientStatuses: TRANSIENT_BATCH_HTTP_STATUSES,
          maxTransientFailures: MAX_BATCH_RESULT_TRANSIENT_FAILURES,
          maxBackoffMs: MAX_BATCH_RESULT_BACKOFF_MS,
          backoffMs: (count, retryAfter, maxMs) =>
            this.transientBackoffMs(count, retryAfter, maxMs),
          wait,
        });
        if (fetched.kind === 'failure') {
          if (
            fetched.result.error?.code === `${prefix}_RESULT_MISMATCH` &&
            inlineStoredResult !== undefined
          ) {
            storedResult = inlineStoredResult;
          } else {
            return fetched.result;
          }
        } else {
          storedResult = fetched.storedResult;
        }
      } else if (inlineStoredResult !== undefined) {
        storedResult = inlineStoredResult;
      } else {
        return batchFailure(`${prefix}_INVALID_RESULT`);
      }

      options.signal.throwIfAborted();
      if (prepared.prepareStoredResult) storedResult = prepared.prepareStoredResult(storedResult);
      this.saveResult(attemptId, storedResult, processing || 'ended');
      return prepared.decode(storedResult, state.customId);
    } catch (error) {
      if (options.signal.aborted) {
        const state = this.row(ordinal);
        if (options.cancelRemoteOnAbort?.()) {
          if (!remoteCancelled && state?.batchId && adapter && prepared) {
            remoteCancelled = true;
            await this.cancelRemote(adapter, prepared, state.batchId);
          }
          if (state?.attemptId) {
            this.updateStatus(state.attemptId, 'cancelled');
          }
        }
        return batchFailure('CANCELLED', 'cancelled');
      }
      if (
        awaitingCreate &&
        adapter?.errorPrefix === 'OPENAI_BATCH' &&
        (error instanceof ProviderTransportError || error instanceof BatchHttpTimeoutError)
      )
        return batchFailure('OPENAI_BATCH_CREATE_UNCERTAIN');
      if (error instanceof BatchHttpTimeoutError) {
        return batchFailure('TIMEOUT');
      }
      if (error instanceof ProviderTransportError) {
        reportTransportFailure(
          { protocol: connectionValue.protocol, role: requestValue.role },
          error
        );
        return batchFailure(error.code, 'error', undefined, error.causeCode);
      }
      if (
        error instanceof ProviderContractError ||
        error instanceof OpenAIProtocolError ||
        error instanceof AnthropicProtocolError ||
        error instanceof VertexProtocolError
      )
        return batchFailure(error.code);
      throw error;
    }
  }
}
