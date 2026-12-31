import { isBatchProtocol, type Connection } from '../../core/product.js';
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
import { createTranslationJobBridge } from '../execution/translation-job-bridge.js';
import {
  CodexRuntime,
  type CodexImageRequest,
  type CodexImageResult,
  type CodexRuntimeOptions,
  type CodexRuntimeService,
  type CodexSession,
} from './codex-runtime.js';
import type { Controls } from '../controls.js';
import { CredentialStore } from './credentials.js';
import { recordToolDiagnostic, startToolDiagnostic } from '../execution/execution-diagnostics.js';
import { runIllustrationJob } from '../illustration/illustration-runner.js';
import { illustrationJob } from '../illustration/illustrations.js';
import { NOVELAI_CREDENTIAL_ID } from '../illustration/illustration-settings.js';
import { readImage as readJevImage } from '../illustration/image-storage.js';
import { validateTranslationJudgmentWire } from '../execution/translation-judgment.js';
import { JevCredentialStore } from '../execution/jev-credentials.js';
import { assertJudgmentRuntimeWire, judgmentRuntime } from '../execution/judgment-runtime.js';
import { runTranslationJob } from '../execution/translation-executor.js';
import { record } from '../request-validation.js';
import type { ResponseStreamStore } from '../execution/response-stream.js';
import { readSourceTranslationSelection } from '../execution/run-projections.js';
import type { Store } from '../store.js';
import type { TaskRuntimeOptions } from '../execution/task-runtime.js';
import { VertexCredentialStore } from './vertex-credentials.js';

export type ProviderRuntimeOptions = {
  dbPath: string;
  testMode?: boolean;
  batchPollIntervalMs?: number;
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
    const source = store.sourceAtHash(job.sourceRevision, job.sourceHash);
    const snapshot = readSourceTranslationSelection(store, source, job.input);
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
      role: request.role ?? 'main',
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
  }): Pick<TaskRuntimeOptions, 'runAuxiliary' | 'runIllustration'> => ({
    runAuxiliary: async (id, { owner, signal, controllerSignal, stoppingSignal }) => {
      let translationStream: ReturnType<ResponseStreamStore['createWriter']> | undefined;
      try {
        const queued = store.job(id);
        const judgment = judgmentRuntime(store, jevCredentials.resolve);
        const chatId = queued.chatId;
        const batchPollIntervalMs = options.batchPollIntervalMs ?? (options.testMode ? 5 : 10_000);
        const providerBatch =
          queued.kind === 'translation'
            ? new ProviderBatchRun(store, { kind: 'job', id }, batchPollIntervalMs)
            : undefined;
        const bridge = createTranslationJobBridge(
          store,
          deps.controls,
          signal,
          (target, recovery) => {
            if (!recovery) requireModel(target, 'translation');
          }
        );
        return await runTranslationJob(bridge, id, owner, {
          jev: { ...judgment, readImage: (hash) => readJevImage(store.db, hash).bytes },
          signal,
          resolveCredential,
          executeBatch: providerBatch
            ? (connection, request, execution) =>
                providerBatch.execute(connection, request, execution)
            : undefined,
          peekRecordedBatch: providerBatch ? () => providerBatch.peekNextBatch() : undefined,
          executeCodex,
          cancelRemoteOnAbort: () => controllerSignal.aborted && !stoppingSignal.aborted,
          preserveOnStop: () =>
            queued.kind === 'translation' &&
            stoppingSignal.aborted &&
            recoverableBatchJob(store, id),
          authorize: (connection) => store.product.authorize(connection),
          onAttemptStart: (wire, resumeAttemptId) => {
            if (resumeAttemptId !== undefined) {
              if (
                wire.judgment ||
                queued.kind !== 'translation' ||
                !isBatchProtocol(wire.protocol) ||
                wire.executionMode !== 'batch'
              )
                throw new Error('Invalid Batch attempt recovery');
              const current = store.job(id);
              if (current.status !== 'running' || signal.aborted) throw new Error('Job cancelled');
              const connection = store.product.stored('connection', wire.connectionId);
              store.product.authorize(connection);
              return store.attempts.resume(resumeAttemptId, { kind: 'job', id }, wire);
            }
            if (wire.judgment) {
              assertJudgmentRuntimeWire(wire, judgment);
              const current = store.job(id);
              if (current.status !== 'running' || signal.aborted)
                throw new Error('Judgment job is inactive');
              if (current.kind === 'translation') {
                const recovery = record(current.input).judgmentRecovery?.text;
                validateTranslationJudgmentWire(
                  current.sourceHash,
                  record(record(current.input).translationPolicy).judgment,
                  wire,
                  typeof recovery === 'string' ? projectStoryUiText(recovery) : recovery
                );
              } else throw new Error('Invalid judgment job kind');
            }
            const current = store.job(id);
            if (current.status !== 'running' || signal.aborted) throw new Error('Job cancelled');
            return store.attempts.start(chatId, null, id, wire);
          },
          onAttemptFinish: (attempt, result) => {
            if (stoppingSignal.aborted && hasBatchAttempt(store, attempt)) return;
            store.attempts.finish(attempt, result);
          },
          onScriptedInput: (input) => {
            store.attempts.mock(chatId, null, id, 'translation', input);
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
    runIllustration: (
      id,
      { owner, signal, controllerSignal, stoppingSignal, sessionKey, withGeneratorSlot }
    ) => {
      const chatId = illustrationJob(store, id).chatId;
      return runIllustrationJob(store, id, owner, {
        signal,
        withGeneratorSlot,
        resolveJevCredential: jevCredentials.resolve,
        resolveCredential,
        resolveComfyCredential: (name) => process.env[name],
        resolveNovelAIToken: () => new CredentialStore(store.db).get(NOVELAI_CREDENTIAL_ID),
        cancelRemoteOnAbort: () => controllerSignal.aborted && !stoppingSignal.aborted,
        executeCodex,
        generateCodexImage: (connection, request, execution) =>
          generateCodexImage(connection, request, execution, sessionKey),
        authorize: (connection) => store.product.authorize(connection),
        onAttemptStart: (wire) => store.attempts.start(chatId, null, null, wire),
        onAttemptFinish: (attemptId, result) => store.attempts.finish(attemptId, result),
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
