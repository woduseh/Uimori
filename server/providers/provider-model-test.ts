import { uncertainAttemptResult } from './usage-accounting.js';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { providerEndpoints, type StartModelTest } from '#contracts';
import { providerOperations } from '#contracts/operations';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  isJudgmentOnlyProtocol,
  type Connection,
  type ModelGeneration,
  type ModelPreset,
} from '../../core/product.js';
import type { ProviderTestStatus } from '#contracts';
import {
  generationFromModel,
  protocolOptionKeys,
  validateModelOptions,
} from '../../core/model-capabilities.js';
import { providerRejection } from '../../core/provider-rejection.js';
import {
  executeProvider,
  ProviderContractError,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
  type WireRecord,
  transportConnection,
} from '../../core/transport.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import type { Store } from '../store.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { estimateCost } from '../../core/pricing-estimate.js';
import { executeJudgment, JudgmentError } from '../execution/judgment.js';

export const CONNECTION_TEST_TIMEOUT_MS = 25_000;
const nullUsage = () => ({ inputTokens: null, outputTokens: null, costUsd: null });
const JUDGMENT_TEST_INPUT = {
  state: 'The characters are entering a library to look for an old map.',
  questions: {
    relevant: {
      type: 'noul' as const,
      instructions: 'Is information about the library relevant to the current scene?',
    },
  },
};
const JUDGMENT_TEST_INPUT_HASH = createHash('sha256')
  .update(JSON.stringify(JUDGMENT_TEST_INPUT))
  .digest('hex');
type TestOptions = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
};
export function connectionTestRequest(model: ModelPreset, connection: Connection): ProviderRequest {
  const generation: ModelGeneration = { ...generationFromModel(model), maxOutputTokens: 256 };
  if (protocolOptionKeys(connection.protocol).includes('cacheMode')) {
    generation.cacheMode = 'disabled';
    delete generation.cacheTtl;
  }
  validateModelOptions(generation, connection.protocol);
  return {
    role: 'main',
    modelId: model.modelId,
    pricingSnapshot: resolveModelPricing(
      model.executionMode === 'batch' ? { ...model, executionMode: 'realtime' } : model,
      connection
    ),
    ...(model.providerOptions !== undefined
      ? { providerOptions: structuredClone(model.providerOptions) }
      : {}),
    generation,
    contextBudget: contextBudgetForModel({
      ...model,
      connection,
      tokenizer: resolveTokenizerProfile({ ...model, connection }),
    }),
    stable: { contract: 'Reply with OK to confirm this connection.', tools: [] },
    input: { task: 'Reply with OK to confirm this connection.', controls: {} },
  };
}

function safeCode(code: string | undefined): string | null {
  return code && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code : code ? 'PROVIDER_ERROR' : null;
}

export function createModelTestRunner(store: Store, options: TestOptions) {
  const pending = new Set<string>();
  return async (input: StartModelTest, stillAuthorized: () => void, disconnected: AbortSignal) => {
    if (options.signal.aborted) throw new HttpError(503, 'Server stopping');
    if (pending.has(input.id)) throw new AppError(409, 'CONNECTION_TEST_RUNNING');
    pending.add(input.id);
    try {
      const work = testModel(store, options, input, stillAuthorized, disconnected);
      options.track(
        work.then(
          () => {},
          () => {}
        )
      );
      return await work;
    } finally {
      pending.delete(input.id);
    }
  };
}

async function testModel(
  store: Store,
  options: TestOptions,
  { id, expectedRevision }: StartModelTest,
  stillAuthorized: () => void,
  disconnected: AbortSignal
): Promise<ProviderTestStatus> {
  const model = store.product.editable('model', id, expectedRevision);
  if (model.enabled === false) throw new AppError(403, 'CONNECTION_TEST_MODEL_DISABLED');
  const connection = store.product.stored('connection', model.connectionId);
  store.product.authorize(connection);
  let request: ProviderRequest | undefined;
  if (!isJudgmentOnlyProtocol(connection.protocol)) {
    try {
      request = connectionTestRequest(model, connection);
    } catch (error) {
      throw new HttpError(
        400,
        error instanceof ProviderContractError ? error.code : 'Invalid connection test model'
      );
    }
  }
  const started = performance.now();
  const timeout = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS);
  const signal = AbortSignal.any([options.signal, disconnected, timeout]);
  let result: ProviderResult | undefined;
  let attemptId: string | undefined;
  let boundaryError: string | undefined;
  const authorize = () => {
    signal.throwIfAborted();
    stillAuthorized();
    const current = store.product.stored('model', model.id);
    if (
      store.product.isHidden('model', model.id) ||
      current.enabled === false ||
      current.revision !== model.revision
    )
      throw new ProviderContractError('CONNECTION_TEST_MODEL_CHANGED');
    try {
      store.product.authorize(connection);
    } catch {
      throw new ProviderContractError('CONNECTION_NOT_AUTHORIZED');
    }
  };
  const startAttempt = (wire: WireRecord) => {
    try {
      authorize();
      if (attemptId) throw new ProviderContractError('CONNECTION_TEST_DUPLICATE_SEND');
      attemptId = store.attempts.start(null, null, null, wire, {
        kind: 'connection-test',
        retainContent: false,
      });
      authorize();
      return attemptId;
    } catch (error) {
      // Some transports convert callback exceptions into a provider result.
      boundaryError =
        error instanceof ProviderContractError ? error.code : 'CONNECTION_TEST_RECORD_FAILED';
      throw error;
    }
  };
  const finish = (
    outcome: Pick<
      ProviderTestStatus,
      'status' | 'text' | 'truncated' | 'error' | 'transportCause' | 'estimatedCost' | 'rejection'
    >
  ): ProviderTestStatus => ({
    modelId: id,
    modelRevision: model.revision,
    providerModelId: model.modelId,
    connectionId: connection.id,
    latencyMs: Math.round(performance.now() - started),
    usage: result
      ? {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          costUsd: result.usage.costUsd,
        }
      : nullUsage(),
    ...outcome,
  });
  try {
    authorize();
    if (!request) {
      const pricing = resolveModelPricing(model, connection);
      const pricingSnapshot = pricing && {
        ...pricing,
        protocol: 'typesafe-compatible-systemone-v1' as const,
      };
      const judgmentResult = await executeJudgment(
        JUDGMENT_TEST_INPUT,
        JUDGMENT_TEST_INPUT_HASH,
        1000,
        {
          target: {
            provider: 'typesafe-compatible',
            connectionId: connection.id,
            modelId: model.modelId,
            endpoint: `${connection.endpoint.replace(/\/+$/u, '')}/systemone`,
          },
          settings: { images: false, longContext: model.longContext === true },
          pricingSnapshot,
          signal,
          timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
          credential: () => {
            authorize();
            return connection.credentialRef
              ? store.credentials.get(connection.credentialRef)
              : undefined;
          },
          onAttemptStart: startAttempt,
          onAttemptFinish: (_id, outcome) => {
            result = outcome;
          },
        }
      );
      authorize();
      return finish({
        ...(pricingSnapshot
          ? { estimatedCost: estimateCost(pricingSnapshot, judgmentResult.usage) }
          : {}),
        status: 'completed',
        text: JSON.stringify({ scores: judgmentResult.scores }),
        truncated: false,
        error: null,
      });
    }
    result = await executeProvider(transportConnection(connection), request, {
      signal,
      timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
      resolveCredential: options.resolveCredential,
      executeCodex: options.executeCodex,
      beforeTurn: authorize,
      onWire: startAttempt,
    });
    if (boundaryError) throw new ProviderContractError(boundaryError);
    authorize();
    const output = result.text || result.refusal || '';
    const rejection = providerRejection(result.error?.diagnostic);
    const transportCause = safeCode(result.error?.transportCause) ?? undefined;
    return finish({
      estimatedCost: estimateCost(request.pricingSnapshot, result.usage),
      ...(rejection ? { rejection } : {}),
      ...(transportCause ? { transportCause } : {}),
      status:
        result.status === 'tool_calls'
          ? 'error'
          : result.status === 'completed' && !output.trim()
            ? 'error'
            : result.status,
      text: output.slice(0, 2000),
      truncated: output.length > 2000,
      error:
        result.status === 'tool_calls'
          ? 'CONNECTION_TEST_UNEXPECTED_TOOL'
          : result.status === 'completed' && !output.trim()
            ? 'CONNECTION_TEST_EMPTY_RESPONSE'
            : safeCode(result.error?.code),
    });
  } catch (error) {
    const code = options.signal.aborted
      ? 'SERVER_STOPPING'
      : disconnected.aborted
        ? 'CANCELLED'
        : timeout.aborted
          ? 'TIMEOUT'
          : error instanceof JudgmentError || error instanceof ProviderContractError
            ? safeCode(error.code)
            : 'CONNECTION_TEST_FAILED';
    return finish({
      status: options.signal.aborted
        ? 'interrupted'
        : disconnected.aborted
          ? 'cancelled'
          : timeout.aborted && result?.text
            ? 'partial'
            : 'error',
      text: timeout.aborted ? (result?.text.slice(0, 2000) ?? '') : '',
      truncated: timeout.aborted && (result?.text.length ?? 0) > 2000,
      error: code,
    });
  } finally {
    if (attemptId)
      store.attempts.finish(attemptId, result ?? uncertainAttemptResult(signal.aborted));
  }
}

export function modelTestRoutes(
  app: FastifyInstance,
  runner: ReturnType<typeof createModelTestRunner>,
  authenticated: (cookie?: string) => boolean
) {
  registerEndpoint(
    app,
    providerEndpoints.startModelTest,
    providerOperations.startModelTest,
    async (input, request, reply) => {
      const disconnected = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnected.abort();
      };
      reply.raw.once('close', onClose);
      try {
        return await runner(
          input,
          () => {
            if (!authenticated(request.headers.cookie))
              throw new ProviderContractError('SESSION_NOT_AUTHORIZED');
          },
          disconnected.signal
        );
      } finally {
        reply.raw.off('close', onClose);
      }
    }
  );
}
