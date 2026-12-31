import {
  fetchProviderOnce,
  waitForProviderCooldown,
  overNetwork,
  ProviderTransportError,
  readProviderBody,
} from '../../core/provider-fetch.js';
import { readProviderHttpDiagnostic } from '../../core/provider-http-error.js';
import {
  BatchHttpTimeoutError,
  batchFailure,
  withBatchHttpTimeout,
  type BatchProtocolAdapter,
  type BatchResultFetchContext,
  type BatchResultFetchOutcome,
  type PreparedBatchCall,
} from './provider-batch-types.js';

// Both Message Batches and OpenAI Batch return JSONL keyed by custom_id.
// Only follow paths constructed by the adapter on the configured endpoint.
export async function fetchBatchResult(
  prepared: PreparedBatchCall,
  paths: string[],
  customId: string,
  prefix: BatchProtocolAdapter['errorPrefix'],
  context: BatchResultFetchContext
): Promise<BatchResultFetchOutcome> {
  for (const path of paths) {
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
              prepared.endpoint + path,
              {
                method: 'GET',
                headers: prepared.resultHeaders ?? prepared.headers,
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
    let match: unknown;
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return { kind: 'failure', result: batchFailure(prefix + '_INVALID_RESULT') };
      }
      if (
        value &&
        typeof value === 'object' &&
        'custom_id' in value &&
        value.custom_id === customId
      ) {
        if (match !== undefined)
          return { kind: 'failure', result: batchFailure(prefix + '_RESULT_MISMATCH') };
        match = value;
      }
    }
    if (match !== undefined) return { kind: 'ok', storedResult: match };
  }
  return { kind: 'failure', result: batchFailure(prefix + '_RESULT_MISMATCH') };
}
