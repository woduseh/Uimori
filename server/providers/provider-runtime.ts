import { supportsBatchExecution, type Connection } from '../../core/product.js';
import { hasBatchAttempt, ProviderBatchRun, recoverableBatchJob } from './provider-batch.js';
import { createProviderCallFaults } from '../../core/provider-call-faults.js';
import { imageInputSupported } from '../../core/provider-images.js';
import { projectStoryUiText } from '#story-ui';
import {
  ProviderContractError,
  type ProviderConnection,
  type ProviderExecutionOptions,
  type WireRecord,
} from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';
import { sameVertexProject } from '../../core/vertex-location.js';
import { AppError } from '../app-errors.js';
import { auxiliaryBridge } from '../execution/auxiliary-bridge.js';
import { autoTranslationNeedsConfirmation } from './codex-content-warning.js';
import {
  CodexRuntime,
  type CodexImageRequest,
  type CodexImageResult,
  type CodexRuntimeOptions,
  type CodexRuntimeService,
  type CodexSession,
} from './codex-runtime.js';
import { prepareInputContext } from '../story/context-compaction.js';
import type { Controls } from '../controls.js';
import { CredentialStore } from './credentials.js';
import { recordToolDiagnostic, startToolDiagnostic } from '../execution/execution-diagnostics.js';
import { runIllustrationJob } from '../illustration/illustration-runner.js';
import { illustrationJob } from '../illustration/illustrations.js';
import { NOVELAI_CREDENTIAL_ID } from '../illustration/illustration-settings.js';
import { validateImageJudgmentWire } from '../illustration/image-judgment.js';
import { readImage as readJevImage } from '../illustration/image-storage.js';
import { validateTranslationJudgmentWire } from '../execution/jev-attribution.js';
import { JevCredentialStore } from '../execution/jev-credentials.js';
import { jevSettings } from '../execution/jev-settings.js';
import { assertJudgmentRuntimeWire, judgmentRuntime } from '../execution/judgment-runtime.js';
import type { MainHooks } from '../execution/model-runner.js';
import { imageCatalog, imageTargetSource } from '../illustration/package-images.js';
import { runAuxiliaryJob } from '../library/product-auxiliary.js';
import { HttpError, record } from '../request-validation.js';
import type { ResponseStreamStore } from '../execution/response-stream.js';
import { readTranslationSelection } from '../execution/run-projections.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import type { Store } from '../store.js';
import type { TaskRuntimeOptions } from '../execution/task-runtime.js';
import { VertexCredentialStore } from './vertex-credentials.js';

export type ProviderRuntimeOptions = {
  dbPath: string;
  testMode?: boolean;
  batchPollIntervalMs?: number;
  vertexRequestTier?: 'standard' | 'flex';
  codex?: CodexRuntimeOptions;
  codexRuntime?: CodexRuntimeService;
};

export function createProviderRuntime(store: Store, options: ProviderRuntimeOptions) {
  const requireModel = (target: unknown, role: string) => {
    if (!options.testMode && !target) throw new AppError(409, 'MODEL_REQUIRED', { role });
  };
  const requireRequestModel = (snapshot: RunSnapshot) => {
    const target = snapshot.profile?.models.main;
    requireModel(target, 'main');
    if (
      snapshot.requestImages?.length &&
      target &&
      imageInputSupported(target.connection.protocol, target.modelId) === false
    )
      throw new AppError(400, 'IMAGE_INPUT_UNSUPPORTED_MODEL');
  };
  const requireJobModel = (id: string) => {
    const job = store.job(id);
    if (job.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
    const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
    const snapshot = readTranslationSelection(store, source.runId, job.input);
    if (job.kind === 'translation') requireModel(snapshot.profile?.models.translation, job.kind);
  };
  const credentials = new VertexCredentialStore(store.db);
  const jevCredentials = new JevCredentialStore(store.db);
  const codex = options.codexRuntime ?? new CodexRuntime(options.dbPath, options.codex);
  const authorizeCodex = (connection: ProviderConnection) => {
    const current = store.product.stored('connection', connection.id);
    if (
      !current.enabled ||
      current.protocol !== connection.protocol ||
      current.endpoint !== connection.endpoint ||
      current.credentialRef !== connection.credentialRef
    )
      throw new ProviderContractError('CONNECTION_NOT_AUTHORIZED');
  };
  const executeCodex: NonNullable<ProviderExecutionOptions['executeCodex']> = (
    connection,
    request,
    execution
  ) => {
    const authorize = () => authorizeCodex(connection);
    authorize();
    return codex.execute(connection, request, {
      ...execution,
      beforeTurn: async () => {
        authorize();
        await execution.beforeTurn?.();
      },
      onWire: async (wire) => {
        authorize();
        await execution.onWire?.(wire);
        authorize();
      },
    });
  };
  const executeCodexAgent: CodexRuntimeService['executeAgent'] = (
    connection,
    request,
    execution
  ) => {
    authorizeCodex(connection);
    const faults = createProviderCallFaults({
      role: request.role ?? 'helper',
      protocol: connection.protocol,
    });
    const hosted = { ...execution, ...faults.host(execution) };
    return codex
      .executeAgent(connection, request, {
        ...hosted,
        beforeTurn: async () => {
          authorizeCodex(connection);
          await execution.beforeTurn?.();
        },
        onWire: async (wire) => {
          authorizeCodex(connection);
          await hosted.onWire?.(wire);
          authorizeCodex(connection);
        },
      })
      .then((result) => faults.stamp(result));
  };
  let illustrationSession: { key: string; session: CodexSession } | undefined;
  const currentIllustrationSessionKey = () => illustrationSession?.key;
  const closeIllustrationSession = async () => {
    const current = illustrationSession;
    illustrationSession = undefined;
    await current?.session.close();
  };
  const generateCodexImage = (
    connection: Connection,
    request: CodexImageRequest,
    execution: {
      signal: AbortSignal;
      timeoutMs?: number;
      onWire: (wire: WireRecord) => void | Promise<void>;
    },
    sessionKey?: string
  ): Promise<CodexImageResult> => {
    const authorize = () => authorizeCodex(connection);
    authorize();
    return (async () => {
      if (illustrationSession?.key !== sessionKey) await closeIllustrationSession();
      if (sessionKey && !illustrationSession && codex.createSession)
        illustrationSession = { key: sessionKey, session: codex.createSession(connection) };
      const session = illustrationSession?.session;
      const generate = session
        ? (
            _connection: ProviderConnection,
            imageRequest: CodexImageRequest,
            executionOptions: ProviderExecutionOptions
          ) => session.generateImage(imageRequest, executionOptions)
        : codex.generateImage.bind(codex);
      let result = await generate(
        {
          id: connection.id,
          protocol: connection.protocol,
          endpoint: connection.endpoint,
          ...(connection.credentialRef ? { credentialRef: connection.credentialRef } : {}),
        },
        request,
        {
          signal: execution.signal,
          timeoutMs: execution.timeoutMs,
          beforeTurn: authorize,
          onWire: async (wire) => {
            authorize();
            await execution.onWire(wire);
            authorize();
          },
        }
      );
      if (
        session &&
        ['CODEX_SESSION_MISMATCH', 'CODEX_SESSION_FULL'].includes(result.error?.code ?? '')
      ) {
        await closeIllustrationSession();
        result = await generateCodexImage(connection, request, execution);
      }
      if (result.status !== 'completed') await closeIllustrationSession();
      return result;
    })();
  };
  const resolveCredential: NonNullable<ProviderExecutionOptions['resolveCredential']> = async (
    reference,
    connection,
    signal
  ) => {
    const authorize = () => {
      if (!connection) throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
      const current = store.product.stored('connection', connection.id);
      if (
        !current.enabled ||
        current.protocol !== connection.protocol ||
        (current.endpoint !== connection.endpoint &&
          !(
            connection.protocol === 'vertex-gemini-v1' &&
            sameVertexProject(current.endpoint, connection.endpoint)
          )) ||
        current.credentialRef !== reference
      )
        throw new ProviderContractError('CREDENTIAL_UNAVAILABLE');
    };
    authorize();
    const token = await credentials.resolve(reference, connection, signal);
    authorize();
    return token;
  };

  const createTaskAdapters = (deps: {
    controls: Controls;
    streams: ResponseStreamStore;
    publish: (chatId: string) => void;
    stoppingSignal: () => AbortSignal;
  }): Pick<TaskRuntimeOptions, 'runAuxiliary' | 'runIllustration' | 'runContext'> => ({
    runAuxiliary: async (id, { owner, signal, controllerSignal, stoppingSignal }) => {
      let translationStream: ReturnType<ResponseStreamStore['createWriter']> | undefined;
      try {
        const queued = store.job(id);
        const judgment = judgmentRuntime(store, jevCredentials.resolve);
        if (queued.kind === 'status') throw new HttpError(410, 'SCENE_COMMENTARY_RETIRED');
        const chatId = queued.chatId;
        const batchPollIntervalMs = options.batchPollIntervalMs ?? (options.testMode ? 5 : 10_000);
        const providerBatch =
          queued.kind === 'translation'
            ? new ProviderBatchRun(store, { kind: 'job', id }, batchPollIntervalMs)
            : undefined;
        const reservation =
          queued.kind === 'translation' && queued.input ? record(queued.input) : undefined;
        if (
          reservation?.autoTranslateRunId &&
          (!Object.hasOwn(reservation, 'translationModelSelection') ||
            reservation.translationModelSnapshot?.connection?.protocol === 'codex-app-server-v1')
        ) {
          const source = store.sourceAtHash(queued.sourceRevision, queued.sourceHash);
          const snapshot = readTranslationSelection(store, source.runId, queued.input);
          if (
            await autoTranslationNeedsConfirmation(
              snapshot.profile?.models.translation,
              source.text,
              jevCredentials.resolve,
              signal,
              jevSettings(store.db),
              { store, chatId, jobId: id }
            )
          ) {
            store.failQueuedJob(
              id,
              queued.generation,
              'Codex 콘텐츠 경고를 확인해야 해요. 원문에서 번역 보기를 눌러 진행해 주세요.'
            );
            return null;
          }
        }
        const bridge = auxiliaryBridge(store, deps.controls, signal, (target, recovery) => {
          if (!recovery) requireModel(target, 'translation');
        });
        return await runAuxiliaryJob(bridge, id, owner, {
          jev: { ...judgment, readImage: (hash) => readJevImage(store.db, hash).bytes },
          signal,
          resolveCredential,
          executeBatch: providerBatch
            ? (connection, request, execution) =>
                providerBatch.execute(connection, request, execution)
            : undefined,
          executeCodex,
          cancelRemoteOnAbort: () => controllerSignal.aborted && !stoppingSignal.aborted,
          preserveOnStop: () =>
            queued.kind === 'translation' &&
            stoppingSignal.aborted &&
            recoverableBatchJob(store, id),
          authorize: (connection) => store.product.authorize(connection),
          vertexRequestTier: options.vertexRequestTier,
          onAttemptStart: (wire, resumeAttemptId) => {
            if (resumeAttemptId !== undefined) {
              if (
                wire.judgment ||
                queued.kind !== 'translation' ||
                !supportsBatchExecution(wire.protocol) ||
                wire.executionMode !== 'batch'
              )
                throw new Error('Invalid Batch attempt recovery');
              const current = store.job(id);
              if (current.status !== 'running' || signal.aborted) throw new Error('Job cancelled');
              const connection = store.product.stored('connection', wire.connectionId);
              store.product.authorize(connection);
              return store.product.resumeAttempt(resumeAttemptId, { kind: 'job', id }, wire);
            }
            if (wire.judgment) {
              assertJudgmentRuntimeWire(wire, judgment);
              const current = store.job(id);
              if (current.status !== 'running' || signal.aborted)
                throw new Error('Judgment job is inactive');
              if (current.kind === 'image')
                validateImageJudgmentWire(
                  imageTargetSource(store, current),
                  imageCatalog(current.input),
                  wire
                );
              else if (current.kind === 'translation') {
                const recovery = record(current.input).judgmentRecovery?.text;
                validateTranslationJudgmentWire(
                  current.sourceHash,
                  record(record(current.input).translationPolicy).judgment,
                  wire,
                  typeof recovery === 'string' ? projectStoryUiText(recovery) : recovery
                );
              } else throw new Error('Invalid judgment job kind');
            }
            return store.product.startAttempt(chatId, null, id, wire);
          },
          onAttemptFinish: (attempt, result) => {
            if (stoppingSignal.aborted && hasBatchAttempt(store, attempt)) return;
            store.product.finishAttempt(attempt, result);
          },
          onScriptedInput: (input) => {
            store.product.mockAttempt(chatId, null, id, 'translation', input);
          },
          onToolStart: (_id, event, generation) =>
            startToolDiagnostic(
              store.db,
              { kind: 'job', id, generation, owner, origin: 'translation' },
              event
            ),
          onToolEvent: (_id, event, timing, generation) =>
            recordToolDiagnostic(
              store.db,
              { kind: 'job', id, generation, owner, origin: 'translation' },
              event,
              timing
            ),
          onProgress: () => deps.publish(chatId),
          openResponseStream: () =>
            (translationStream = deps.streams.createWriter({
              taskKind: 'translation',
              taskId: id,
              chatId,
              signal,
              abortStatus: () => (stoppingSignal.aborted ? 'interrupted' : 'cancelled'),
            })),
          cancellationStatus: 'interrupted',
        });
      } finally {
        translationStream?.finish('failed');
      }
    },
    runIllustration: (id, { owner, signal, controllerSignal, stoppingSignal, sessionKey }) => {
      const chatId = illustrationJob(store, id).chatId;
      return runIllustrationJob(store, id, owner, {
        signal,
        resolveJevCredential: jevCredentials.resolve,
        resolveCredential,
        resolveComfyCredential: (name) => process.env[name],
        resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
        cancelRemoteOnAbort: () => controllerSignal.aborted && !stoppingSignal.aborted,
        executeCodex,
        generateCodexImage: (connection, request, execution) =>
          generateCodexImage(connection, request, execution, sessionKey),
        authorize: (connection) => store.product.authorize(connection),
        onAttemptStart: (wire) => store.product.startAttempt(chatId, null, null, wire),
        onAttemptFinish: (attemptId, result) => store.product.finishAttempt(attemptId, result),
        onProgress: () => deps.publish(chatId),
        cancellationStatus: 'interrupted',
        allowFixture: options.testMode === true,
        gate: async () => {
          await deps.controls.wait('illustration', signal);
          signal.throwIfAborted();
          deps.controls.fail('illustration', chatId);
        },
      });
    },
    runContext: async (job, signal) => {
      const snapshot = job.snapshot;
      if (!snapshot) throw new HttpError(409, 'CONTEXT_INPUT_MISSING');
      const hooks: MainHooks = {
        signal,
        resolveCredential,
        executeCodex,
        vertexRequestTier: options.vertexRequestTier,
        authorize: (connection) => store.product.authorize(connection),
        onInput: () => {},
        onToolEvent: () => {},
        onAttemptStart: (wire) =>
          store.transaction(() => {
            if (
              signal.aborted ||
              deps.stoppingSignal().aborted ||
              store.context.job(job.id).status !== 'running'
            )
              throw new Error('CONTEXT_CANCELLED');
            const target = snapshot.profile?.contextModel;
            if (!target) throw new Error('MODEL_REQUIRED:context');
            store.product.authorize(target.connection);
            const attempt = store.product.startAttempt(job.chatId, null, null, wire);
            store.db.prepare('INSERT INTO context_job_attempts VALUES(?,?)').run(job.id, attempt);
            return attempt;
          }),
        onAttemptFinish: (id, result) => {
          store.product.finishAttempt(id, result);
          releaseAttemptById(store.db, id);
        },
      };
      const prepared = await prepareInputContext(
        snapshot,
        {
          ...hooks,
          reason: 'manual',
          priorities: job.priorities,
          reserveCalls: 0,
          onProgress: () => {},
        },
        store.context.previous(snapshot)
      );
      return prepared.snapshot;
    },
  });

  return {
    credentials,
    jevCredentials,
    codex,
    requireModel,
    requireRequestModel,
    requireJobModel,
    authorizeCodex,
    executeCodex,
    executeCodexAgent,
    resolveCredential,
    generateCodexImage,
    currentIllustrationSessionKey,
    closeIllustrationSession,
    createTaskAdapters,
  };
}

export type ProviderRuntime = ReturnType<typeof createProviderRuntime>;
