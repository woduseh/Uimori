import { uncertainAttemptResult } from './usage-accounting.js';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import { providerEndpoints, type StartModelTest } from '#contracts';
import { providerOperations } from '#contracts/operations';
import { createHash, randomUUID } from 'node:crypto';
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
type Target =
  | {
      kind: 'generation';
      model: ModelPreset;
      connection: Connection;
      authority: Connection;
      request: ProviderRequest;
    }
  | {
      kind: 'judgment';
      model: ModelPreset;
      connection: Connection;
      authority: Connection;
    };
type TestRow = { id: string; model_id: string; model_revision: number; body: string };
type TestOptions = Pick<ProviderExecutionOptions, 'resolveCredential' | 'executeCodex'> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
};
export type ModelTestRunner = {
  start(
    input: StartModelTest,
    stillAuthorized: () => void
  ): { view: ProviderTestStatus; done: Promise<void> };
  get(id: string): ProviderTestStatus;
  recover(): void;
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

export class ProviderModelTestStore {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  get(id: string): ProviderTestStatus {
    const row = this.store.db
      .prepare('SELECT body FROM provider_connection_tests WHERE id=?')
      .get(id) as Pick<TestRow, 'body'> | undefined;
    if (!row) throw new HttpError(404, 'Connection test not found');
    return JSON.parse(row.body) as ProviderTestStatus;
  }
  create({ id: modelId, expectedRevision, idempotencyKey: key }: StartModelTest): {
    view: ProviderTestStatus;
    target?: Target;
  } {
    return this.store.transaction(() => {
      const prior = this.store.db
        .prepare(
          'SELECT id,model_id,model_revision FROM provider_connection_tests WHERE idempotency_key=?'
        )
        .get(key) as TestRow | undefined;
      if (prior) {
        if (
          prior.model_id !== modelId ||
          (expectedRevision !== undefined && prior.model_revision !== expectedRevision)
        )
          throw new HttpError(409, 'CONNECTION_TEST_KEY_CONFLICT');
        return { view: this.get(prior.id) };
      }
      const model = this.store.product.editable('model', modelId, expectedRevision);
      if (model.enabled === false) throw new AppError(403, 'CONNECTION_TEST_MODEL_DISABLED');
      const authority = this.store.product.stored('connection', model.connectionId);
      this.store.product.authorize(authority);
      if (
        this.store.db
          .prepare("SELECT 1 FROM provider_connection_tests WHERE model_id=? AND status='running'")
          .get(modelId)
      )
        throw new AppError(409, 'CONNECTION_TEST_RUNNING');
      const connection = authority;
      let target: Target;
      if (isJudgmentOnlyProtocol(connection.protocol)) {
        target = { kind: 'judgment', model, connection, authority };
      } else {
        let request: ProviderRequest;
        try {
          request = connectionTestRequest(model, connection);
        } catch (error) {
          throw new HttpError(
            400,
            error instanceof ProviderContractError ? error.code : 'Invalid connection test model'
          );
        }
        target = { kind: 'generation', model, connection, authority, request };
      }
      const view: ProviderTestStatus = {
        id: randomUUID(),
        modelId,
        modelRevision: model.revision,
        providerModelId: model.modelId,
        connectionId: connection.id,
        createdAt: new Date().toISOString(),
        finishedAt: null,
        status: 'running',
        text: '',
        truncated: false,
        latencyMs: null,
        error: null,
        usage: nullUsage(),
      };
      this.store.db
        .prepare(
          'INSERT INTO provider_connection_tests(id,idempotency_key,model_id,model_revision,status,body) VALUES(?,?,?,?,?,?)'
        )
        .run(view.id, key, modelId, model.revision, view.status, JSON.stringify(view));
      return { view, target };
    });
  }
  sent(id: string) {
    const change = this.store.db
      .prepare(
        "UPDATE provider_connection_tests SET sent_at=? WHERE id=? AND status='running' AND sent_at IS NULL"
      )
      .run(new Date().toISOString(), id);
    if (Number(change.changes) !== 1)
      throw new ProviderContractError('CONNECTION_TEST_DUPLICATE_SEND');
  }
  finish(
    id: string,
    result: Pick<
      ProviderTestStatus,
      | 'status'
      | 'text'
      | 'truncated'
      | 'latencyMs'
      | 'error'
      | 'transportCause'
      | 'usage'
      | 'rejection'
      | 'estimatedCost'
    >
  ) {
    const current = this.get(id);
    if (current.status !== 'running') return;
    const view: ProviderTestStatus = {
      ...current,
      ...result,
      finishedAt: new Date().toISOString(),
    };
    this.store.db
      .prepare(
        "UPDATE provider_connection_tests SET status=?,body=? WHERE id=? AND status='running'"
      )
      .run(view.status, JSON.stringify(view), id);
  }
  recover() {
    for (const row of this.store.db
      .prepare("SELECT id FROM provider_connection_tests WHERE status='running'")
      .all() as { id: string }[]) {
      this.finish(row.id, {
        status: 'interrupted',
        text: '',
        truncated: false,
        latencyMs: null,
        error: 'SERVER_RESTARTED',
        usage: nullUsage(),
      });
    }
  }
}

function safeCode(code: string | undefined): string | null {
  return code && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code) ? code : code ? 'PROVIDER_ERROR' : null;
}

export function createModelTestRunner(store: Store, options: TestOptions): ModelTestRunner {
  const journal = new ProviderModelTestStore(store);
  return {
    get: (id) => journal.get(id),
    recover: () => journal.recover(),
    start(input, stillAuthorized) {
      if (options.signal.aborted) throw new HttpError(503, 'Server stopping');
      const admission = journal.create(input);
      if (!admission.target) return { view: admission.view, done: Promise.resolve() };
      const target = admission.target;
      const { model, connection, authority } = target;
      const id = admission.view.id;
      const done = (async () => {
        const started = performance.now();
        const timeout = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS);
        const signal = AbortSignal.any([options.signal, timeout]);
        let result: ProviderResult | undefined;
        let attemptId: string | undefined;
        let boundaryError: string | undefined;
        const authorize = () => {
          if (signal.aborted)
            throw new ProviderContractError(options.signal.aborted ? 'SERVER_STOPPING' : 'TIMEOUT');
          stillAuthorized();
          const current = store.product.stored('model', model.id);
          if (
            store.product.isHidden('model', model.id) ||
            current.enabled === false ||
            current.revision !== model.revision
          )
            throw new ProviderContractError('CONNECTION_TEST_MODEL_CHANGED');
          try {
            store.product.authorize(authority);
          } catch {
            throw new ProviderContractError('CONNECTION_NOT_AUTHORIZED');
          }
        };
        try {
          authorize();
          if (target.kind === 'judgment') {
            const judgmentPricing = resolveModelPricing(model, connection);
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
                ...(judgmentPricing
                  ? {
                      pricingSnapshot: {
                        ...judgmentPricing,
                        protocol: 'typesafe-compatible-systemone-v1',
                      },
                    }
                  : {}),
                signal,
                timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
                credential: () => {
                  authorize();
                  return connection.credentialRef
                    ? store.credentials.get(connection.credentialRef)
                    : undefined;
                },
                onAttemptStart: (wire) => {
                  try {
                    authorize();
                    journal.sent(id);
                    attemptId = store.attempts.start(null, null, null, wire, {
                      kind: 'connection-test',
                      retainContent: false,
                    });
                    authorize();
                    return attemptId;
                  } catch (error) {
                    boundaryError =
                      error instanceof ProviderContractError
                        ? error.code
                        : 'CONNECTION_TEST_RECORD_FAILED';
                    throw error;
                  }
                },
                onAttemptFinish: (recordedId, outcome) => {
                  result = outcome;
                  store.attempts.finish(recordedId, outcome);
                  attemptId = undefined;
                },
              }
            );
            if (boundaryError) throw new ProviderContractError(boundaryError);
            authorize();
            journal.finish(id, {
              ...(judgmentPricing
                ? {
                    estimatedCost: estimateCost(
                      { ...judgmentPricing, protocol: 'typesafe-compatible-systemone-v1' },
                      judgmentResult.usage
                    ),
                  }
                : {}),
              status: 'completed',
              text: JSON.stringify({ scores: judgmentResult.scores }),
              truncated: false,
              latencyMs: Math.round(performance.now() - started),
              error: null,
              usage: {
                inputTokens: judgmentResult.usage.inputTokens,
                outputTokens: judgmentResult.usage.outputTokens,
                costUsd: judgmentResult.usage.costUsd,
              },
            });
            return;
          }
          result = await executeProvider(transportConnection(connection), target.request, {
            signal,
            timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
            resolveCredential: options.resolveCredential,
            executeCodex: options.executeCodex,
            beforeTurn: authorize,
            onWire: (wire) => {
              try {
                authorize();
                journal.sent(id);
                attemptId = store.attempts.start(null, null, null, wire, {
                  kind: 'connection-test',
                  retainContent: false,
                });
                authorize();
              } catch (error) {
                boundaryError =
                  error instanceof ProviderContractError
                    ? error.code
                    : 'CONNECTION_TEST_RECORD_FAILED';
                throw error;
              }
            },
          });
          if (boundaryError) throw new ProviderContractError(boundaryError);
          authorize();
          const output = result.text || result.refusal || '';
          const rejection = providerRejection(result.error?.diagnostic);
          const transportCause = safeCode(result.error?.transportCause) ?? undefined;
          journal.finish(id, {
            estimatedCost: estimateCost(target.request.pricingSnapshot, result.usage),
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
            latencyMs: Math.round(performance.now() - started),
            error:
              result.status === 'tool_calls'
                ? 'CONNECTION_TEST_UNEXPECTED_TOOL'
                : result.status === 'completed' && !output.trim()
                  ? 'CONNECTION_TEST_EMPTY_RESPONSE'
                  : safeCode(result.error?.code),
            usage: {
              inputTokens: result.usage.inputTokens,
              outputTokens: result.usage.outputTokens,
              costUsd: result.usage.costUsd,
            },
          });
        } catch (error) {
          const code = options.signal.aborted
            ? 'SERVER_STOPPING'
            : timeout.aborted
              ? 'TIMEOUT'
              : error instanceof JudgmentError
                ? safeCode(error.code)
                : error instanceof ProviderContractError
                  ? safeCode(error.code)
                  : 'CONNECTION_TEST_FAILED';
          journal.finish(id, {
            status: options.signal.aborted
              ? 'interrupted'
              : timeout.aborted && result?.text
                ? 'partial'
                : 'error',
            text: timeout.aborted ? (result?.text.slice(0, 2000) ?? '') : '',
            truncated: timeout.aborted && (result?.text.length ?? 0) > 2000,
            latencyMs: Math.round(performance.now() - started),
            error: code,
            usage: result
              ? {
                  inputTokens: result.usage.inputTokens,
                  outputTokens: result.usage.outputTokens,
                  costUsd: result.usage.costUsd,
                }
              : nullUsage(),
          });
        } finally {
          if (attemptId)
            store.attempts.finish(attemptId, result ?? uncertainAttemptResult(signal.aborted));
        }
      })();
      options.track(done);
      return { view: admission.view, done };
    },
  };
}

export function modelTestRoutes(
  app: FastifyInstance,
  runner: ModelTestRunner,
  authenticated: (cookie?: string) => boolean
) {
  registerEndpoint(
    app,
    providerEndpoints.startModelTest,
    providerOperations.startModelTest,
    (input, request) =>
      runner.start(input, () => {
        if (!authenticated(request.headers.cookie))
          throw new ProviderContractError('SESSION_NOT_AUTHORIZED');
      }).view
  );
  registerEndpoint(
    app,
    providerEndpoints.readProviderTest,
    providerOperations.readProviderTest,
    ({ id }) => runner.get(id)
  );
}
