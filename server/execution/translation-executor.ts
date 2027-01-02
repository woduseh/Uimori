import {
  sourceTimeContext,
  translationProviderRequest,
  fitTranslationToolEvent,
} from './translation-job-helpers.js';
import type { NativeCustomViewDefinition } from '../../core/custom-views.js';
import type { SourceTextRecord } from '../../core/source-blocks.js';
import { hasSubstantivePartialStoryText } from '../../core/partial-run-recovery.js';
import { requestLore } from './request-lore.js';
import { prepareNativeRisuTranslationPrompt } from '../risu/risu-native-preset.js';
import {
  nativeRisuSnapshotNeedsRefresh,
  prepareNativeRisuReadOnly,
  supportedNativeRisuSnapshot,
} from '../risu/risu-native-readonly.js';
import { nativeRisuPackages } from '../risu/risu-native-context.js';
import { isNativeWorkOnlySnapshot } from '../story/story-ui-assets.js';
import type { NativeRisuCbsContext } from '../risu/risu-native-cbs.js';
import {
  evaluateTranslationSourceCbs,
  fallbackTranslationCbsContext,
} from '../risu/risu-native-translation.js';
import { sourceHash } from '../../core/source-history.js';
import {
  executeTranslationLoop,
  parseStructuredTranslation,
  scriptedTranslationRequest,
  translationInput,
  type TranslationExecutionInput,
} from '../../core/translation-execution.js';
import {
  isBatchProtocol,
  isGeminiProtocol,
  type Connection,
  type ModelSnapshot,
} from '../../core/product.js';
import {
  executeProvider,
  INTERNAL_FAULT,
  type Json,
  type ProviderRequest,
  type ProviderResult,
  type WireRecord,
  transportConnection,
} from '../../core/transport.js';
import type { RunSnapshot, ToolEvent, ToolEventTiming } from '../../core/types.js';
import {
  buildTranslationContinuationInstruction,
  mergeTranslationContinuation,
  trimPartialTranslationForContinuation,
} from '../../core/translation-continuation.js';
import {
  translationContextMode,
  translationPolicy,
  type TranslationPolicy,
  type TranslationContextMode,
} from '../../core/translation-settings.js';
import {
  translationReader,
  TRANSLATION_READ_NAMES,
  translationSnapshot,
  type TranslationReference,
} from '../../core/translation-context.js';
import { RisuPromptError } from '../../core/risu-prompt.js';
import type { TranslationFailureDiagnostic } from '../../core/translation-diagnostic.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { judgeTranslationRefusal } from './translation-judgment.js';
import {
  createStoryUiMarkerStreamFilter,
  parseStoryUi,
  prepareStoryUiTranslation,
  projectStoryUiText,
} from '#story-ui';
import { JudgmentError, type JudgmentHooks } from './judgment.js';
import { finishUncertainAttempt } from '../providers/usage-accounting.js';
import { batchRecoveryMismatchCode } from '../providers/provider-batch.js';
import type { ResponseProgress, ResponseStreamStatus } from '../../core/response-stream.js';

type MaybePromise<T> = T | Promise<T>;
export type TranslationJobBundle = {
  job: {
    id: string;
    kind: 'translation';
    status: string;
    sourceRevision: string;
    sourceHash: string;
  };
  source: SourceTextRecord;
  snapshot: RunSnapshot;
  translationReferences?: TranslationReference[];
  translationPolicy?: TranslationPolicy;
  judgmentRecovery?: string;
  partialContinuation?: { text: string; sourceHash: string; fromJobId: string };
  refusalFallbackModel?: ModelSnapshot;
  replayInitialInput?: TranslationExecutionInput;
  replayToolEvents?: ToolEvent[];
  replayToolEventsByRound?: Record<number, ToolEvent[]>;
  translationCbsContext?: NativeRisuCbsContext;
  nativeCustomViews?: readonly NativeCustomViewDefinition[];
  protectMedia?: boolean;
};
export type TranslationJobResult = {
  mock: boolean;
  sourceRevision: string;
  sourceHash: string;
  text?: string;
  judgmentPending?: true;
  partial?: true;
  partialText?: string;
};
export type TranslationJobOutcome = {
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
  result: TranslationJobResult | null;
  error: string | null;
  diagnostic?: TranslationFailureDiagnostic;
};
export type TranslationJobBridge = {
  captureTranslationReferences?: (snapshot: RunSnapshot) => Disposable & {
    count: number;
    load: (id?: string) => readonly TranslationReference[];
  };
  load: (jobId: string) => MaybePromise<TranslationJobBundle>;
  claim: (
    jobId: string,
    owner: string,
    prepared: { input: TranslationExecutionInput }
  ) => MaybePromise<number | null>;
  finish: (
    jobId: string,
    generation: number,
    owner: string,
    outcome: TranslationJobOutcome
  ) => MaybePromise<void>;
  stageTranslationJudgment: (
    jobId: string,
    generation: number,
    owner: string,
    candidate: string,
    pending: boolean
  ) => MaybePromise<void>;
  recordToolEvent?: (
    jobId: string,
    generation: number,
    owner: string,
    event: ToolEvent,
    round?: number
  ) => MaybePromise<void>;
};
export type TranslationJobHooks = {
  judgment?: Pick<
    JudgmentHooks,
    'credential' | 'fetch' | 'pricingSnapshot' | 'settings' | 'readImage' | 'target' | 'timeoutMs'
  >;
  executeBatch?: import('../../core/transport.js').ProviderExecutionOptions['executeBatch'];
  peekRecordedBatch?: import('../../core/transport.js').ProviderExecutionOptions['peekRecordedBatch'];
  executeCodex?: import('../../core/transport.js').ProviderExecutionOptions['executeCodex'];
  resolveCredential?: import('../../core/transport.js').ProviderExecutionOptions['resolveCredential'];
  signal: AbortSignal;
  cancelRemoteOnAbort?: () => boolean;
  preserveOnStop?: () => boolean;

  authorize: (connection: Connection) => MaybePromise<Connection>;
  onAttemptStart: (wire: WireRecord, resumeAttemptId?: string) => MaybePromise<string>;
  onAttemptFinish: (id: string, result: ProviderResult) => MaybePromise<void>;
  onInput?: (jobId: string, input: TranslationExecutionInput) => MaybePromise<void>;
  onScriptedInput?: (input: TranslationExecutionInput) => MaybePromise<void>;
  onToolStart?: (
    jobId: string,
    event: Pick<ToolEvent, 'callId' | 'name' | 'args'>,
    generation: number
  ) => MaybePromise<void>;
  onToolEvent?: (
    jobId: string,
    event: ToolEvent,
    timing: ToolEventTiming | undefined,
    generation: number
  ) => MaybePromise<void>;
  onProgress?: () => MaybePromise<void>;
  openResponseStream?: () => TranslationResponseStream;
  timeoutMs?: number;
  cancellationStatus?: 'cancelled' | 'interrupted';
};
export type TranslationResponseStream = {
  progress: (progress: ResponseProgress) => void;
  finish: (status: Exclude<ResponseStreamStatus, 'running'>) => void;
};
class TranslationExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly statusOverride?: TranslationJobOutcome['status'];
  constructor(code: string, retryable = false, statusOverride?: TranslationJobOutcome['status']) {
    super(code);
    this.code = code;
    this.retryable = retryable;
    this.statusOverride = statusOverride;
  }
}
const isBatchRecoveryStatusCode = (code: string | undefined) =>
  typeof code === 'string' && /(?:_RECOVERY_MISMATCH|_CREATE_UNCERTAIN)$/u.test(code);
const safeError = (error: unknown) => {
  if (error instanceof TranslationExecutionError || error instanceof JudgmentError)
    return error.code;
  if (error instanceof RisuPromptError) return error.code;
  if (error instanceof Error && error.name === 'BudgetError')
    return 'AUXILIARY_CALL_BUDGET_EXHAUSTED';
  if (
    error instanceof Error &&
    /^(?:SOURCE_|OUTPUT_|ANNOTATION_|ASSET_|DUPLICATE_|PRESENTATION_|TOOL_|SEGMENT_)[A-Z_]+$/.test(
      error.message
    )
  )
    return error.message;
  return 'AUXILIARY_EXECUTION_FAILED';
};

// Shared across refusal retries. Provider opaque state and stream prefix delivery reset per round.
type TranslationProgress = {
  calls: number;
  stage: TranslationFailureDiagnostic['stage'];
  lastAttemptId?: string;
  candidateText?: string;
  savedPartialText?: string;
  judgmentPending: boolean;
};
type TranslationRun = {
  hooks: TranslationJobHooks;
  store: TranslationJobBridge;
  jobId: string;
  generation: number;
  owner: string;
  source: SourceTextRecord;
  input: TranslationExecutionInput;
  snapshot: RunSnapshot;
  executionSnapshot: RunSnapshot;
  mode: TranslationContextMode;
  protectedTranslation?: ReturnType<typeof prepareStoryUiTranslation>;
  responseStream?: TranslationResponseStream;
  activeStreamMarkerPrefix?: string;
  activeStreamMediaPrefix?: string;
  preparedContinuation?: ReturnType<typeof trimPartialTranslationForContinuation>;
  policy: TranslationPolicy;
  evaluatedSourceHash?: string;
  state: TranslationProgress;
  read: ReturnType<typeof translationReader>;
};

function checkCallBudget(run: TranslationRun) {
  if (run.state.calls >= run.policy.maxCalls)
    throw new TranslationExecutionError('AUXILIARY_CALL_BUDGET_EXHAUSTED');
}

function assertNoRecordedBatch(hooks: TranslationJobHooks) {
  const recordedBatch = hooks.peekRecordedBatch?.();
  if (recordedBatch)
    throw new TranslationExecutionError(
      `AUXILIARY_PROVIDER_${batchRecoveryMismatchCode(recordedBatch.protocol)}`,
      false,
      'interrupted'
    );
}

async function prepareTranslationInput(
  bundle: TranslationJobBundle,
  snapshot: RunSnapshot,
  policy: TranslationPolicy,
  mode: TranslationContextMode,
  referenceCount: number,
  signal: AbortSignal
) {
  const { source } = bundle;
  let nativePreparationError: unknown;
  if (!bundle.judgmentRecovery && nativeRisuSnapshotNeedsRefresh(snapshot)) {
    try {
      snapshot = supportedNativeRisuSnapshot(snapshot);
      snapshot = await prepareNativeRisuReadOnly(snapshot, 'auxiliary');
    } catch (error) {
      nativePreparationError = error;
    }
  }
  const context = sourceTimeContext(snapshot, policy.previousSceneTokens);
  let translationSourceText = source.text;
  const needsCbsEvaluation =
    !bundle.judgmentRecovery &&
    (!bundle.replayInitialInput || parseStoryUi(source.text).some((part) => part.kind !== 'prose'));
  if (needsCbsEvaluation) {
    const cbsContext =
      bundle.translationCbsContext ?? fallbackTranslationCbsContext(bundle.snapshot);
    try {
      translationSourceText = await evaluateTranslationSourceCbs(source.text, cbsContext, signal);
    } catch (error) {
      nativePreparationError ??= error;
    }
  }
  const protectTranslationMedia =
    bundle.protectMedia ??
    (isNativeWorkOnlySnapshot(bundle.snapshot) || nativeRisuPackages(bundle.snapshot).length === 0);
  const protectedTranslation = !bundle.judgmentRecovery
    ? prepareStoryUiTranslation(translationSourceText, {
        protectMedia: protectTranslationMedia,
        customViews: bundle.nativeCustomViews ?? bundle.snapshot.profile?.nativeWork?.work.views,
      })
    : undefined;
  const input = bundle.replayInitialInput
    ? structuredClone(bundle.replayInitialInput)
    : translationInput(
        source,
        context,
        snapshot,
        mode,
        referenceCount,
        protectedTranslation?.hasMediaTokens ? protectedTranslation.text : translationSourceText
      );
  if (protectedTranslation?.protected && !bundle.replayInitialInput) {
    input.sourceText = protectedTranslation.text;
    const markerRules: string[] = [];
    if (input.dynamicGuidance) markerRules.push(input.dynamicGuidance);
    if (protectedTranslation.hasStoryUiBlocks) {
      markerRules.push(
        `Translate the prose and the human text strings in each ${protectedTranslation.markerPrefix} tag. Preserve each tag exactly once and return its contents as a JSON array of strings in the same order and length. Do not add or remove entries.`
      );
    }
    if (protectedTranslation.hasMediaTokens) {
      markerRules.push(
        `Preserve each self-closing <${protectedTranslation.mediaMarkerPrefix}_N/> media marker verbatim at its corresponding position in the translated prose. Do not translate, duplicate, remove, or invent media markers or {{img::...}} tags.`
      );
    }
    if (markerRules.length > 0) {
      input.dynamicGuidance = markerRules.join('\n');
    }
  }
  const evaluatedSourceHash = (() => {
    if (bundle.judgmentRecovery) return undefined;
    const effective =
      bundle.replayInitialInput && !protectedTranslation?.protected
        ? (bundle.replayInitialInput.sourceText ?? translationSourceText)
        : translationSourceText;
    const projected = projectStoryUiText(effective);
    const hash = sourceHash(projected);
    return hash === source.hash ? undefined : hash;
  })();
  // Record native preparation failures only after the worker has claimed the job.
  return { snapshot, input, protectedTranslation, evaluatedSourceHash, nativePreparationError };
}

async function callTranslationProvider(
  run: TranslationRun,
  segment: number,
  target: ModelSnapshot,
  body: ProviderRequest,
  streamPrefix?: string,
  onStreamPrefixEmitted?: () => void
) {
  const {
    state,
    hooks,
    executionSnapshot,
    input,
    mode,
    responseStream,
    activeStreamMarkerPrefix,
    activeStreamMediaPrefix,
    protectedTranslation,
  } = run;
  state.lastAttemptId = undefined;
  if (hooks.signal.aborted) throw new TranslationExecutionError('AUXILIARY_CANCELLED');
  checkCallBudget(run);
  state.calls++;
  let authorized: Connection;
  try {
    authorized = await hooks.authorize(structuredClone(target.connection));
  } catch {
    throw new TranslationExecutionError('CONNECTION_NOT_AUTHORIZED');
  }
  if (
    !authorized.enabled ||
    authorized.id !== target.connectionId ||
    authorized.endpoint !== target.connection.endpoint ||
    authorized.protocol !== target.connection.protocol
  )
    throw new TranslationExecutionError('CONNECTION_NOT_AUTHORIZED');
  const batchExecution =
    target.executionMode === 'batch' &&
    isBatchProtocol(authorized.protocol) &&
    Boolean(hooks.executeBatch);
  if (!batchExecution) assertNoRecordedBatch(hooks);
  let attemptId: string | undefined;
  let result: ProviderResult;
  const streamFilter =
    !batchExecution && responseStream && (activeStreamMarkerPrefix || activeStreamMediaPrefix)
      ? createStoryUiMarkerStreamFilter(
          activeStreamMarkerPrefix ?? protectedTranslation?.markerPrefix,
          activeStreamMediaPrefix,
          protectedTranslation?.mediaRawTokens
        )
      : undefined;
  const emitStreamProgress = (delta: { text: string; offset: number } | null) => {
    if (
      delta &&
      !batchExecution &&
      responseStream &&
      attemptId !== undefined &&
      !hooks.signal.aborted
    )
      responseStream.progress({ ...delta, attemptId, segment });
  };
  let plainOffset = 0;
  let prefixPending = !batchExecution && Boolean(streamPrefix);
  const emitStreamPrefixOnce = () => {
    if (!prefixPending || !streamPrefix) return;
    prefixPending = false;
    onStreamPrefixEmitted?.();
    if (streamFilter) {
      emitStreamProgress(streamFilter.push(streamPrefix));
    } else {
      plainOffset = streamPrefix.length;
      emitStreamProgress({ text: streamPrefix, offset: plainOffset });
    }
  };
  try {
    result = await executeProvider(transportConnection(authorized), body, {
      signal: hooks.signal,
      resolveCredential: hooks.resolveCredential,
      peekRecordedBatch: hooks.peekRecordedBatch,
      executeBatch: batchExecution ? hooks.executeBatch : undefined,
      executeCodex: hooks.executeCodex,
      executionMode: batchExecution ? 'batch' : undefined,
      cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
      timeoutMs:
        hooks.timeoutMs ??
        target.timeoutMs ??
        (isGeminiProtocol(target.connection.protocol) ? 300_000 : undefined),
      onWire: async (wire, resumeAttemptId) => {
        attemptId = await hooks.onAttemptStart(
          {
            ...wire,
            requestLore: requestLore(executionSnapshot, body, wire, {
              pinned: input.context.packages?.pinned ?? [],
              sourceOnly: mode === 'source-only',
            }),
          },
          resumeAttemptId
        );
        state.lastAttemptId = attemptId;
        return attemptId;
      },
      onProgress:
        !batchExecution && responseStream
          ? (progress) => {
              emitStreamPrefixOnce();
              emitStreamProgress(
                streamFilter
                  ? streamFilter.push(progress.text)
                  : { text: progress.text, offset: plainOffset + progress.offset }
              );
            }
          : undefined,
      onProgressEnd:
        !batchExecution && streamFilter
          ? () => emitStreamProgress(streamFilter.flush())
          : undefined,
    });
  } catch (error) {
    if (attemptId !== undefined && !hooks.preserveOnStop?.())
      await finishUncertainAttempt(hooks.onAttemptFinish, attemptId, hooks.signal.aborted);
    throw error;
  }
  if (attemptId !== undefined) await hooks.onAttemptFinish(attemptId, structuredClone(result));
  return result;
}

async function runTranslationRound(
  run: TranslationRun,
  activeTarget: ModelSnapshot | undefined,
  replayToolEvents: readonly ToolEvent[] | undefined,
  retryRound: number
) {
  const {
    hooks,
    state,
    store,
    jobId,
    generation,
    owner,
    source,
    input,
    snapshot,
    executionSnapshot,
    protectedTranslation,
    preparedContinuation,
    activeStreamMarkerPrefix,
  } = run;
  let opaqueState: Json | undefined;
  let streamPrefixEmitted = false;
  const continuation =
    activeTarget && activeTarget.structuredOutput !== true && preparedContinuation?.text
      ? {
          ...preparedContinuation,
          instruction: buildTranslationContinuationInstruction(activeStreamMarkerPrefix),
          jsonInstruction: buildTranslationContinuationInstruction(
            activeStreamMarkerPrefix,
            'json'
          ),
        }
      : undefined;
  const providerRequest = (next: TranslationExecutionInput, model: ModelSnapshot) =>
    translationProviderRequest(next, model, opaqueState, executionSnapshot, continuation);
  const request = async (next: TranslationExecutionInput) => {
    state.stage = 'preparation';
    state.lastAttemptId = undefined;
    checkCallBudget(run);
    if (!activeTarget) {
      assertNoRecordedBatch(hooks);
      await hooks.onScriptedInput?.(structuredClone(next));
      state.calls++;
      return scriptedTranslationRequest(next, hooks.signal);
    }
    const body = providerRequest(next, activeTarget);
    state.stage = 'translation';
    const result = await callTranslationProvider(
      run,
      retryRound + 1,
      activeTarget,
      body,
      streamPrefixEmitted ? undefined : continuation?.text,
      () => {
        streamPrefixEmitted = true;
      }
    );
    if (result.status === 'tool_calls') {
      opaqueState = result.opaqueState;
      return {
        kind: 'tools',
        actions: result.toolCalls.map((call) => ({
          callId: call.id,
          name: call.name,
          args: call.arguments,
        })),
      };
    }
    if (result.status !== 'completed') {
      const providerErrorCode = result.error?.code;
      if (
        (result.status === 'partial' || result.status === 'refused') &&
        activeTarget.structuredOutput !== true &&
        result.text.trim() &&
        (result.status === 'partial' ||
          Boolean(continuation) ||
          hasSubstantivePartialStoryText(result.text))
      ) {
        const mergedPartial = continuation
          ? mergeTranslationContinuation(continuation.text, result.text, continuation.cutAt)
          : result.text;
        if (!state.savedPartialText || mergedPartial.length >= state.savedPartialText.length) {
          state.savedPartialText = mergedPartial;
        }
      }
      throw new TranslationExecutionError(
        providerErrorCode === INTERNAL_FAULT
          ? 'AUXILIARY_EXECUTION_FAILED'
          : result.status === 'refused'
            ? 'AUXILIARY_PROVIDER_REFUSED'
            : result.status === 'partial'
              ? 'AUXILIARY_PROVIDER_PARTIAL'
              : result.status === 'cancelled'
                ? 'AUXILIARY_CANCELLED'
                : `AUXILIARY_PROVIDER_${providerErrorCode ?? 'ERROR'}`,
        result.status === 'refused' && !result.error,
        result.status === 'error' && isBatchRecoveryStatusCode(providerErrorCode)
          ? 'interrupted'
          : undefined
      );
    }
    const rawOutput =
      activeTarget.structuredOutput === true
        ? parseStructuredTranslation(source, result.text)
        : result.text;
    const output = continuation
      ? mergeTranslationContinuation(continuation.text, rawOutput, continuation.cutAt)
      : rawOutput;
    if (output && !protectedTranslation?.protected) state.candidateText = output;
    return output;
  };
  const { onInput } = hooks;
  return executeTranslationLoop(input, snapshot, request, {
    signal: hooks.signal,
    captureInputs: false,
    replayToolEvents,
    maxCalls: run.policy.maxCalls,
    localTools: {
      names: TRANSLATION_READ_NAMES,
      execute: run.read,
    },
    onInput: onInput && ((value) => onInput(jobId, value)),
    onToolStart: (value) => hooks.onToolStart?.(jobId, value, generation),
    prepareToolEvent: (event, next, remainingActions) =>
      fitTranslationToolEvent(event, next, remainingActions, activeTarget, providerRequest),
    onToolEvent: async (value, timing) => {
      if (
        activeTarget?.executionMode === 'batch' &&
        isBatchProtocol(activeTarget.connection.protocol) &&
        hooks.executeBatch
      )
        await store.recordToolEvent?.(jobId, generation, owner, value, retryRound);
      await hooks.onToolEvent?.(jobId, value, timing, generation);
    },
  });
}

async function judgeRefusal(run: TranslationRun, text: string) {
  const { state, source, hooks, policy, evaluatedSourceHash } = run;
  checkCallBudget(run);
  try {
    const judgment = await judgeTranslationRefusal(
      projectStoryUiText(text),
      source.hash,
      policy.judgment,
      {
        signal: hooks.signal,
        ...hooks.judgment,
        ...(evaluatedSourceHash ? { evaluatedSourceHash } : {}),
        onAttemptStart: async (wire) => {
          const id = await hooks.onAttemptStart(wire);
          state.lastAttemptId = id;
          return id;
        },
        onStarted: () => {
          state.calls++;
        },
        onAttemptFinish: hooks.onAttemptFinish,
      }
    );
    return judgment.verdict;
  } catch (error) {
    throw new TranslationExecutionError(
      hooks.signal.aborted
        ? 'AUXILIARY_CANCELLED'
        : error instanceof JudgmentError &&
            (error.code === 'JEV_INPUT_BUDGET' || error.code === 'JUDGMENT_INPUT_BUDGET')
          ? error.code
          : 'TRANSLATION_REFUSAL_CHECK_FAILED'
    );
  }
}

function translationFailure(
  error: unknown,
  bundle: TranslationJobBundle,
  hooks: TranslationJobHooks,
  mock: boolean,
  state: TranslationProgress
): TranslationJobOutcome {
  const { source } = bundle;
  const { stage, lastAttemptId, candidateText, savedPartialText, judgmentPending } = state;
  const code = hooks.signal.aborted ? 'AUXILIARY_CANCELLED' : safeError(error);
  const failureLabel =
    code === 'AUXILIARY_EXECUTION_FAILED' && !(error instanceof TranslationExecutionError)
      ? reportUnexpectedFailure('translation.job', error)
      : undefined;
  const identifier = (value: unknown) =>
    typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
  const partialOnly =
    !candidateText &&
    (code === 'AUXILIARY_PROVIDER_PARTIAL' ||
      code === 'AUXILIARY_PROVIDER_REFUSED' ||
      code === 'TRANSLATION_REFUSAL_RETRIES_EXHAUSTED' ||
      Boolean(bundle.partialContinuation)) &&
    !mock &&
    typeof savedPartialText === 'string' &&
    !!savedPartialText.trim();
  const outcomeStatus: TranslationJobOutcome['status'] = hooks.signal.aborted
    ? (hooks.cancellationStatus ?? 'cancelled')
    : error instanceof TranslationExecutionError && error.statusOverride
      ? error.statusOverride
      : 'failed';
  return {
    status: outcomeStatus,
    result: candidateText
      ? {
          mock,
          sourceRevision: source.id,
          sourceHash: source.hash,
          text: candidateText,
          ...(judgmentPending ? { judgmentPending: true as const } : {}),
        }
      : partialOnly
        ? {
            mock,
            sourceRevision: source.id,
            sourceHash: source.hash,
            partial: true as const,
            partialText: savedPartialText,
          }
        : null,
    error: code,
    diagnostic: {
      stage,
      code,
      ...(lastAttemptId ? { attemptId: lastAttemptId } : {}),
      ...(failureLabel ? { failureLabel } : {}),
      ...(error instanceof RisuPromptError
        ? { blockId: identifier(error.blockId), slotName: identifier(error.slotName) }
        : {}),
    },
  };
}

export async function runTranslationJob(
  store: TranslationJobBridge,
  jobId: string,
  owner: string,
  hooks: TranslationJobHooks
): Promise<TranslationJobOutcome | null> {
  const bundle = structuredClone(await store.load(jobId));
  const { source, job } = bundle;
  const policy = translationPolicy(bundle.translationPolicy);
  const mode = translationContextMode(policy.contextMode);
  const sourceSnapshot = translationSnapshot(bundle.snapshot, mode);
  if (
    job.sourceRevision !== source.id ||
    job.sourceHash !== source.hash ||
    source.chatId !== sourceSnapshot.chatId
  )
    throw new Error('SOURCE_DEPENDENCY_MISMATCH');
  using references =
    mode === 'full' && !bundle.judgmentRecovery
      ? store.captureTranslationReferences?.(sourceSnapshot)
      : undefined;
  const { snapshot, input, protectedTranslation, evaluatedSourceHash, nativePreparationError } =
    await prepareTranslationInput(
      bundle,
      sourceSnapshot,
      policy,
      mode,
      references?.count ?? bundle.translationReferences?.length ?? 0,
      hooks.signal
    );
  const generation = await store.claim(jobId, owner, { input });
  if (generation === null) return null;
  const responseStream = hooks.openResponseStream?.();
  const activeStreamMarkerPrefix = protectedTranslation?.hasStoryUiBlocks
    ? protectedTranslation.markerPrefix
    : undefined;
  const activeStreamMediaPrefix = protectedTranslation?.hasMediaTokens
    ? protectedTranslation.mediaMarkerPrefix
    : undefined;
  await hooks.onProgress?.();
  const target = snapshot.profile?.models.translation;
  let readTranslation: ReturnType<typeof translationReader> | undefined;
  const mock =
    !bundle.judgmentRecovery && (!target || target.connection.protocol === 'fixture-sse-v1');
  const refusalFallbackTarget =
    bundle.refusalFallbackModel && bundle.refusalFallbackModel.id !== target?.id
      ? bundle.refusalFallbackModel
      : undefined;
  const preparedContinuation =
    !bundle.judgmentRecovery && bundle.partialContinuation
      ? trimPartialTranslationForContinuation(
          bundle.partialContinuation.text,
          activeStreamMarkerPrefix
        )
      : undefined;
  const state: TranslationProgress = {
    calls: 0,
    stage: 'preparation',
    candidateText: bundle.judgmentRecovery,
    savedPartialText: bundle.partialContinuation?.text,
    judgmentPending: false,
  };
  try {
    if (nativePreparationError) throw nativePreparationError;
    const executionSnapshot = bundle.judgmentRecovery
      ? snapshot
      : await prepareNativeRisuTranslationPrompt(snapshot);
    const run: TranslationRun = {
      hooks,
      store,
      jobId,
      generation,
      owner,
      source,
      input,
      snapshot,
      executionSnapshot,
      mode,
      protectedTranslation,
      responseStream,
      activeStreamMarkerPrefix,
      activeStreamMediaPrefix,
      preparedContinuation,
      policy,
      evaluatedSourceHash,
      state,
      read(action) {
        readTranslation ??= translationReader(
          snapshot,
          references?.load ?? bundle.translationReferences ?? []
        );
        return readTranslation(action);
      },
    };
    let refusalRetries = 0;
    while (true) {
      if (hooks.signal.aborted) throw new TranslationExecutionError('AUXILIARY_CANCELLED');
      const activeModel = refusalRetries >= 1 ? (refusalFallbackTarget ?? target) : target;
      try {
        const output =
          bundle.judgmentRecovery ??
          (
            await runTranslationRound(
              run,
              activeModel,
              refusalRetries === 0
                ? bundle.replayToolEvents
                : bundle.replayToolEventsByRound?.[refusalRetries],
              refusalRetries
            )
          ).output;
        if (typeof output !== 'string' || !output.trim())
          throw new TranslationExecutionError('AUXILIARY_PROVIDER_EMPTY');
        try {
          state.candidateText = bundle.judgmentRecovery
            ? output
            : (protectedTranslation?.restore(output) ?? output);
        } catch (restoreError) {
          if (mock || policy.judgment.enabled === false) throw restoreError;
          state.stage = 'translation-refusal';
          state.lastAttemptId = undefined;
          if ((await judgeRefusal(run, output)) === 'accepted') throw restoreError;
          if (hooks.signal.aborted) throw new TranslationExecutionError('AUXILIARY_CANCELLED');
          if (refusalRetries < policy.maxRetries) {
            state.candidateText = undefined;
            refusalRetries++;
            continue;
          }
          throw new TranslationExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
        }
      } catch (error) {
        if (
          error instanceof TranslationExecutionError &&
          error.code === 'AUXILIARY_PROVIDER_REFUSED' &&
          (policy.retryProviderRefusal ?? policy.judgment.enabled !== false) &&
          error.retryable &&
          !hooks.signal.aborted
        ) {
          if (!bundle.judgmentRecovery && refusalRetries < policy.maxRetries) {
            state.candidateText = undefined;
            refusalRetries++;
            continue;
          }
          throw new TranslationExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
        }
        throw error;
      }
      let verdict: 'accepted' | 'refused' = 'accepted';
      if (!mock && policy.judgment.enabled !== false) {
        state.stage = 'translation-refusal';
        state.lastAttemptId = undefined;
        await store.stageTranslationJudgment(jobId, generation, owner, state.candidateText, true);
        state.judgmentPending = true;
        verdict = await judgeRefusal(run, state.candidateText);
      }
      if (hooks.signal.aborted) throw new TranslationExecutionError('AUXILIARY_CANCELLED');
      if (verdict === 'refused') {
        await store.stageTranslationJudgment(jobId, generation, owner, state.candidateText, false);
        state.judgmentPending = false;
        if (!bundle.judgmentRecovery && refusalRetries < policy.maxRetries) {
          state.candidateText = undefined;
          refusalRetries++;
          continue;
        }
        throw new TranslationExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
      }
      const outcome: TranslationJobOutcome = {
        status: 'completed',
        result: {
          mock,
          sourceRevision: source.id,
          sourceHash: source.hash,
          text: state.candidateText,
        },
        error: null,
      };
      await store.finish(jobId, generation, owner, outcome);
      responseStream?.finish('completed');
      await hooks.onProgress?.();
      return outcome;
    }
  } catch (error) {
    if (hooks.preserveOnStop?.()) {
      responseStream?.finish('interrupted');
      return null;
    }
    const outcome = translationFailure(error, bundle, hooks, mock, state);
    await store.finish(jobId, generation, owner, outcome);
    responseStream?.finish('failed');
    await hooks.onProgress?.();
    return outcome;
  }
}
