import type { AuxiliarySource } from '../../core/source-blocks.js';
import { visibleStoryHistory } from '../../core/narrative-visibility.js';
import { sceneInContext } from '../../core/scene-context.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { hasSubstantivePartialStoryText } from '../../core/partial-run-recovery.js';
import { requestLore } from '../execution/request-lore.js';
import { measureProviderRequest } from '../execution/main-request.js';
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
import { generationWithDefaultAutomaticCache } from '../../core/model-capabilities.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { withNativeHostContext } from '../../core/provider-messages.js';
import { providerPromptFromCompilation } from '../../core/provider-prompt.js';
import {
  compileTranslationPrompt,
  executeAuxiliary,
  isTranslationContextDelivered,
  parseStructuredTranslation,
  scriptedAuxiliary,
  translationInput,
  translationPromptContext,
  type AuxiliaryInput,
  type SourceTimeContext,
} from '../../core/auxiliary.js';
import {
  isGeminiProtocol,
  isBatchProtocol,
  type Connection,
  type ModelSnapshot,
  type TaskRole,
} from '../../core/product.js';
import {
  executeProvider,
  INTERNAL_FAULT,
  type Json,
  type ProviderRequest,
  type ProviderResult,
  type ProviderTool,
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
} from '../../core/translation-settings.js';
import { modelAuthorNotes } from '../../core/notes.js';
import {
  TRANSLATION_READ_MAX_CHARS,
  TRANSLATION_READ_MAX_TOKENS,
  translationReader,
  TRANSLATION_READ_NAMES,
  translationSnapshot,
  type TranslationReference,
} from '../../core/translation-context.js';
import { RisuPromptError } from '../../core/risu-prompt.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { MAIN_READ_TOOLS, WEB_SEARCH_TOOL_NAME } from '../../core/read-tools.js';
import { judgeTranslationRefusal } from '../execution/translation-judgment.js';
import {
  createStoryUiMarkerStreamFilter,
  parseStoryUi,
  prepareStoryUiTranslation,
  projectStoryUiText,
} from '#story-ui';
import { JudgmentError, type JudgmentHooks } from '../execution/judgment.js';
import { finishUncertainAttempt } from '../providers/usage-accounting.js';
import { batchRecoveryMismatchCode } from '../providers/provider-batch.js';
import type { ResponseProgress, ResponseStreamStatus } from '../../core/response-stream.js';

type MaybePromise<T> = T | Promise<T>;
type JobKind = Exclude<TaskRole, 'main'>;
export type AuxiliaryBundle = {
  job: {
    id: string;
    kind: JobKind;
    status: string;
    sourceRevision: string;
    sourceHash: string;
  };
  source: AuxiliarySource;
  snapshot: RunSnapshot;
  translationReferences?: TranslationReference[];
  translationPolicy?: TranslationPolicy;
  judgmentRecovery?: string;
  partialContinuation?: { text: string; sourceHash: string; fromJobId: string };
  refusalFallbackModel?: ModelSnapshot;
  replayInitialInput?: AuxiliaryInput;
  replayToolEvents?: ToolEvent[];
  replayToolEventsByRound?: Record<number, ToolEvent[]>;
  translationCbsContext?: NativeRisuCbsContext;
};
export type AuxiliaryJobResult = {
  mock: boolean;
  sourceRevision: string;
  sourceHash: string;
  text?: string;
  judgmentPending?: true;
  partial?: true;
  partialText?: string;
};
export type AuxiliaryOutcome = {
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
  result: AuxiliaryJobResult | null;
  error: string | null;
  diagnostic?: AuxiliaryFailureDiagnostic;
};
export type AuxiliaryStoreBridge = {
  captureTranslationReferences?: (snapshot: RunSnapshot) => Disposable & {
    count: number;
    load: (id?: string) => readonly TranslationReference[];
  };
  load: (jobId: string) => MaybePromise<AuxiliaryBundle>;
  claim: (
    jobId: string,
    owner: string,
    prepared: { input: AuxiliaryInput }
  ) => MaybePromise<number | null>;
  finish: (
    jobId: string,
    generation: number,
    owner: string,
    outcome: AuxiliaryOutcome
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
export type AuxiliaryJobHooks = {
  jev?: Pick<JudgmentHooks, 'credential' | 'fetch' | 'settings' | 'readImage' | 'target'>;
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
  onInput?: (jobId: string, input: AuxiliaryInput) => MaybePromise<void>;
  onScriptedInput?: (input: AuxiliaryInput) => MaybePromise<void>;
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
  openResponseStream?: () => AuxiliaryResponseStream;
  timeoutMs?: number;
  cancellationStatus?: 'cancelled' | 'interrupted';
};
export type AuxiliaryResponseStream = {
  progress: (progress: ResponseProgress) => void;
  finish: (status: Exclude<ResponseStreamStatus, 'running'>) => void;
};
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

class AuxiliaryExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly statusOverride?: AuxiliaryOutcome['status'];
  constructor(code: string, retryable = false, statusOverride?: AuxiliaryOutcome['status']) {
    super(code);
    this.code = code;
    this.retryable = retryable;
    this.statusOverride = statusOverride;
  }
}
const isBatchRecoveryStatusCode = (code: string | undefined) =>
  typeof code === 'string' && /(?:_RECOVERY_MISMATCH|_CREATE_UNCERTAIN)$/u.test(code);
const safeError = (error: unknown) => {
  if (error instanceof AuxiliaryExecutionError || error instanceof JudgmentError) return error.code;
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
export const TRANSLATION_READ_TOOLS: ProviderTool[] = [
  ...MAIN_READ_TOOLS.filter((tool) => tool.name !== WEB_SEARCH_TOOL_NAME),
  {
    name: 'translation.search',
    description:
      'Search the earlier translations available to this job to see how a name, term or tone was rendered before, so the new translation stays consistent. Every whitespace-separated term must occur in the original or its translation; omit query to list the available translations. Results are metadata with ids for translation.read. Earlier translations are a wording reference only and never establish new story facts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 512,
          description: 'Terms to find, all required. Omit to list the available translations.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Result offset. Pass the previous nextOffset.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum results per page. Default 20.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'translation.read',
    description:
      'Read one earlier translation found by translation.search, with its exact source provenance and the range that was returned. Follow nextOffset for the rest of a long text.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Id from translation.search.' },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'Start position in the text, in UTF-16 code units. Pass nextOffset to continue.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: TRANSLATION_READ_MAX_CHARS,
          description:
            'Optional hard cap on the returned text, in UTF-16 code units. Normally omit it and size the read with maxTokens.',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          maximum: TRANSLATION_READ_MAX_TOKENS,
          description: `Text budget in locally estimated tokens. Default ${TRANSLATION_READ_MAX_TOKENS}.`,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export function sourceTimeContext(
  snapshot: RunSnapshot,
  kind: JobKind,
  previousSceneTokens?: number
): SourceTimeContext {
  const profile = snapshot.profile;
  const target = profile?.models[kind];
  const previousSources: SourceTimeContext['previousSources'] = [];
  let remaining = previousSceneTokens;
  for (const item of visibleStoryHistory(snapshot).filter(sceneInContext).slice(-2).reverse()) {
    if (remaining === 0) break;
    const text = projectStoryUiText(item.text);
    if (remaining === undefined) {
      previousSources.unshift({
        revision: item.revision,
        text,
        ...(item.contentHash ? { contentHash: item.contentHash } : {}),
      });
    } else {
      const excerpt = textTokenExcerpt(text, remaining, {
        side: 'end',
        marker: '…',
        profile: target?.tokenizer,
      });
      if (excerpt.text && !(excerpt.truncated && excerpt.text === '…'))
        previousSources.unshift({ revision: item.revision, text: excerpt.text });
      remaining -= excerpt.tokens;
    }
  }
  return {
    revision: profile
      ? `${profile.chatId}@${profile.revision}`
      : `${snapshot.chatId}@settings-${snapshot.settingsRevision}`,
    bot: null,
    persona: null,
    references: [],
    scene:
      'Use the supplied source blocks and source-time references; later revisions are excluded.',
    previousSources,
    instructionRevision: profile?.promptPresets?.translation
      ? `prompt:${profile.promptPresets.translation.id}@${profile.promptPresets.translation.revision}`
      : 'default-translation-1',
    modelPresetRevision: target ? `${target.id}@${target.revision}` : 'scripted-mock-1',
  };
}

export type TranslationPartialContinuationInput = {
  text: string;
  instruction: string;
  jsonInstruction?: string;
};

export function applyTranslationPartialContinuation(
  base: ProviderRequest,
  partialContinuation: TranslationPartialContinuationInput
): ProviderRequest {
  if (base.prompt) {
    return {
      ...base,
      prompt: {
        ...base.prompt,
        messages: [
          ...base.prompt.messages,
          {
            id: 'translation.partial-prefix',
            role: 'assistant',
            content: [{ type: 'text', text: partialContinuation.text }],
            completion: 'complete',
            provenance: { blockId: 'translation.partial-prefix', origin: 'prompt' },
          },
          {
            id: 'translation.partial-continue',
            role: 'user',
            content: [{ type: 'text', text: partialContinuation.instruction }],
            completion: 'complete',
            provenance: { blockId: 'translation.partial-continue', origin: 'prompt' },
          },
        ],
      },
    };
  }
  const sourceRecord =
    base.input.source && typeof base.input.source === 'object' && !Array.isArray(base.input.source)
      ? (base.input.source as Record<string, Json>)
      : {};
  return {
    ...base,
    input: {
      ...base.input,
      task: partialContinuation.jsonInstruction ?? partialContinuation.instruction,
      source: {
        ...sourceRecord,
        partialTranslation: partialContinuation.text,
      },
    },
  };
}

function providerInput(
  input: AuxiliaryInput,
  modelFields: ReturnType<typeof modelRequestFields>,
  generation: ProviderRequest['generation'],
  opaqueState: Json | undefined,
  snapshot: RunSnapshot,
  partialContinuation?: TranslationPartialContinuationInput
): ProviderRequest {
  const task = input.customPrompt
    ? 'Translate the entire source according to the selected prompt. Return only translated text.'
    : 'Translate the entire source into Korean. Return only translated text.';
  const compilation = compileTranslationPrompt(input, snapshot, task);
  const delivered = (slot: string, value: string) =>
    !!value &&
    !!compilation?.usedSlots?.includes(slot) &&
    compilation.messages.some((message) =>
      message.content.some((part) => part.type === 'text' && part.text.includes(value))
    );
  const sourceOnly = input.contextMode === 'source-only';
  const context = translationPromptContext(input);
  const notes =
    input.role === 'translation' && !sourceOnly
      ? modelAuthorNotes(snapshot.story?.notes ?? [])
      : undefined;
  const base = withNativeHostContext({
    role: input.role,
    ...modelFields,
    stable: {
      contract: input.contract + (input.referencePolicy ? '\n' + input.referencePolicy : ''),
      tools: TRANSLATION_READ_TOOLS.filter((tool) => input.tools.includes(tool.name)).map((tool) =>
        structuredClone(tool)
      ),
    },
    generation,
    ...(compilation
      ? {
          prompt: providerPromptFromCompilation(compilation),
        }
      : {}),
    input: {
      task,
      controls: sourceOnly
        ? input.customPrompt
          ? { customPrompt: true }
          : {}
        : {
            instructionRevision: input.context.instructionRevision,
            modelPresetRevision: input.context.modelPresetRevision,
            ...(input.customPrompt ? { customPrompt: true } : {}),
          },
      source: json({
        sourceRevision: input.sourceRevision,
        sourceHash: input.sourceHash,
        ...(!compilation && input.dynamicGuidance
          ? { dynamicGuidance: input.dynamicGuidance }
          : {}),
        ...(!isTranslationContextDelivered(compilation, context) ? { context } : {}),
        ...(input.role === 'translation'
          ? !delivered('source', input.sourceText ?? '')
            ? { text: input.sourceText }
            : {}
          : { blocks: input.blocks }),
        ...(notes?.length && !delivered('notes', JSON.stringify(notes)) ? { notes } : {}),
        ...(input.catalogPage ? { catalogPage: input.catalogPage } : {}),
        outputSchema: input.outputSchema,
      }),
      ...((!compilation || input.catalog.length > 0) &&
      !delivered('catalog', JSON.stringify(input.catalog))
        ? {
            catalog: json(input.catalog),
          }
        : {}),
      results: json(input.results),
    },
    ...(opaqueState !== undefined ? { opaqueState } : {}),
  });
  if (partialContinuation) return applyTranslationPartialContinuation(base, partialContinuation);
  return base;
}

export async function runAuxiliaryJob(
  store: AuxiliaryStoreBridge,
  jobId: string,
  owner: string,
  hooks: AuxiliaryJobHooks
): Promise<AuxiliaryOutcome | null> {
  const bundle = structuredClone(await store.load(jobId));
  const { source, job } = bundle;
  const policy = translationPolicy(bundle.translationPolicy);
  const mode = job.kind === 'translation' ? translationContextMode(policy.contextMode) : 'full';
  let snapshot = translationSnapshot(bundle.snapshot, mode);
  if (
    job.sourceRevision !== source.id ||
    job.sourceHash !== source.hash ||
    source.chatId !== snapshot.chatId
  )
    throw new Error('SOURCE_DEPENDENCY_MISMATCH');
  using references =
    job.kind === 'translation' && mode === 'full' && !bundle.judgmentRecovery
      ? store.captureTranslationReferences?.(snapshot)
      : undefined;
  let nativePreparationError: unknown;
  if (!bundle.judgmentRecovery && nativeRisuSnapshotNeedsRefresh(snapshot)) {
    try {
      snapshot = supportedNativeRisuSnapshot(snapshot);
      snapshot = await prepareNativeRisuReadOnly(snapshot, 'auxiliary');
    } catch (error) {
      nativePreparationError = error;
    }
  }
  let executionSnapshot = snapshot;
  const context = sourceTimeContext(snapshot, job.kind, policy.previousSceneTokens);
  let translationSourceText = source.text;
  const needsCbsEvaluation =
    !bundle.judgmentRecovery &&
    job.kind === 'translation' &&
    (!bundle.replayInitialInput || parseStoryUi(source.text).some((part) => part.kind !== 'prose'));
  if (needsCbsEvaluation) {
    const cbsContext =
      bundle.translationCbsContext ?? fallbackTranslationCbsContext(bundle.snapshot);
    try {
      translationSourceText = await evaluateTranslationSourceCbs(
        source.text,
        cbsContext,
        hooks.signal
      );
    } catch (error) {
      nativePreparationError ??= error;
    }
  }
  const protectTranslationMedia =
    isNativeWorkOnlySnapshot(snapshot) || nativeRisuPackages(snapshot).length === 0;
  const protectedTranslation = !bundle.judgmentRecovery
    ? prepareStoryUiTranslation(translationSourceText, {
        protectMedia: protectTranslationMedia,
        customViews: snapshot.profile?.nativeWork?.work.views,
      })
    : undefined;
  const input = bundle.replayInitialInput
    ? structuredClone(bundle.replayInitialInput)
    : translationInput(
        source,
        context,
        snapshot,
        mode,
        references?.count ?? bundle.translationReferences?.length ?? 0,
        translationSourceText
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
    if (bundle.judgmentRecovery || job.kind !== 'translation') return undefined;
    const effective =
      bundle.replayInitialInput && !protectedTranslation?.protected
        ? (bundle.replayInitialInput.sourceText ?? translationSourceText)
        : translationSourceText;
    const projected = projectStoryUiText(effective);
    const hash = sourceHash(projected);
    return hash === source.hash ? undefined : hash;
  })();
  const generation = await store.claim(jobId, owner, { input });
  if (generation === null) return null;
  const responseStream = hooks.openResponseStream?.();
  const publicTextStream = responseStream;
  const activeStreamMarkerPrefix = protectedTranslation?.hasStoryUiBlocks
    ? protectedTranslation.markerPrefix
    : undefined;
  const activeStreamMediaPrefix = protectedTranslation?.hasMediaTokens
    ? protectedTranslation.mediaMarkerPrefix
    : undefined;
  let translationRound = 0;
  await hooks.onProgress?.();
  const target = snapshot.profile?.models[job.kind];
  let calls = 0;
  let readTranslation: ReturnType<typeof translationReader> | undefined;
  const mock =
    !bundle.judgmentRecovery && (!target || target.connection.protocol === 'fixture-sse-v1');
  const maxCalls = policy.maxCalls;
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
  let candidateText: string | undefined = bundle.judgmentRecovery;
  let savedPartialText: string | undefined = bundle.partialContinuation?.text;
  let judgmentPending = false;
  let stage: AuxiliaryFailureDiagnostic['stage'] = 'preparation';
  let lastAttemptId: string | undefined;
  const cancelState = () => hooks.cancellationStatus ?? 'cancelled';
  const callProvider = async (
    target: ModelSnapshot,
    body: ProviderRequest,
    streamPrefix?: string,
    onStreamPrefixEmitted?: () => void
  ) => {
    lastAttemptId = undefined;
    if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
    if (calls >= maxCalls)
      throw Object.assign(new Error('Auxiliary call budget exhausted'), { name: 'BudgetError' });
    calls++;
    let authorized: Connection;
    try {
      authorized = await hooks.authorize(structuredClone(target.connection));
    } catch {
      throw new AuxiliaryExecutionError('CONNECTION_NOT_AUTHORIZED');
    }
    if (
      !authorized.enabled ||
      authorized.id !== target.connectionId ||
      authorized.endpoint !== target.connection.endpoint ||
      authorized.protocol !== target.connection.protocol
    )
      throw new AuxiliaryExecutionError('CONNECTION_NOT_AUTHORIZED');
    const batchExecution =
      job.kind === 'translation' &&
      target.executionMode === 'batch' &&
      isBatchProtocol(authorized.protocol) &&
      Boolean(hooks.executeBatch);
    if (!batchExecution) {
      const recordedBatch = hooks.peekRecordedBatch?.();
      if (recordedBatch) {
        throw new AuxiliaryExecutionError(
          `AUXILIARY_PROVIDER_${batchRecoveryMismatchCode(recordedBatch.protocol)}`,
          false,
          'interrupted'
        );
      }
    }
    let attemptId: string | undefined;
    let result: ProviderResult;
    const streamFilter =
      !batchExecution && publicTextStream && (activeStreamMarkerPrefix || activeStreamMediaPrefix)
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
        publicTextStream &&
        attemptId !== undefined &&
        !hooks.signal.aborted
      )
        publicTextStream.progress({ ...delta, attemptId, segment: translationRound });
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
            job.kind === 'translation'
              ? {
                  ...wire,
                  requestLore: requestLore(executionSnapshot, body, wire, {
                    pinned: input.context.packages?.pinned ?? [],
                    sourceOnly: mode === 'source-only',
                  }),
                }
              : wire,
            resumeAttemptId
          );
          lastAttemptId = attemptId;
          return attemptId;
        },
        onProgress:
          !batchExecution && publicTextStream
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
  };
  const runInput = async (
    packet: AuxiliaryInput,
    modelOverride?: ModelSnapshot,
    replayToolEvents?: readonly ToolEvent[],
    retryRound = 0
  ) => {
    const activeTarget = modelOverride ?? target;
    let opaqueState: Json | undefined;
    let streamPrefixEmitted = false;
    const activeContinuation = (
      model: ModelSnapshot
    ): TranslationPartialContinuationInput | undefined =>
      job.kind === 'translation' &&
      model.structuredOutput !== true &&
      preparedContinuation &&
      preparedContinuation.text
        ? {
            text: preparedContinuation.text,
            instruction: buildTranslationContinuationInstruction(activeStreamMarkerPrefix),
            jsonInstruction: buildTranslationContinuationInstruction(
              activeStreamMarkerPrefix,
              'json'
            ),
          }
        : undefined;
    const providerRequest = (next: AuxiliaryInput, model: ModelSnapshot) => {
      const generation = generationWithDefaultAutomaticCache(model, model.connection.protocol);
      return {
        ...providerInput(
          next,
          modelRequestFields(model),
          generation,
          opaqueState,
          executionSnapshot,
          activeContinuation(model)
        ),
        contextBudget: contextBudgetForModel(model),
      };
    };
    const request = async (next: AuxiliaryInput) => {
      stage = 'preparation';
      lastAttemptId = undefined;
      if (calls >= maxCalls)
        throw Object.assign(new Error('Auxiliary call budget exhausted'), { name: 'BudgetError' });
      if (!activeTarget) {
        const recordedBatch = hooks.peekRecordedBatch?.();
        if (recordedBatch) {
          throw new AuxiliaryExecutionError(
            `AUXILIARY_PROVIDER_${batchRecoveryMismatchCode(recordedBatch.protocol)}`,
            false,
            'interrupted'
          );
        }
        await hooks.onScriptedInput?.(structuredClone(next));
        calls++;
        return scriptedAuxiliary(next, hooks.signal);
      }
      const continuation = activeContinuation(activeTarget);
      const body = providerRequest(next, activeTarget);
      stage = job.kind;
      const result = await callProvider(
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
          job.kind === 'translation' &&
          (result.status === 'partial' || result.status === 'refused') &&
          activeTarget.structuredOutput !== true &&
          result.text.trim() &&
          (result.status === 'partial' ||
            Boolean(continuation) ||
            hasSubstantivePartialStoryText(result.text))
        ) {
          const mergedPartial = continuation
            ? mergeTranslationContinuation(
                continuation.text,
                result.text,
                preparedContinuation!.cutAt
              )
            : result.text;
          if (!savedPartialText || mergedPartial.length >= savedPartialText.length) {
            savedPartialText = mergedPartial;
          }
        }
        throw new AuxiliaryExecutionError(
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
        job.kind === 'translation' && activeTarget.structuredOutput === true
          ? parseStructuredTranslation(source, result.text)
          : result.text;
      const output =
        job.kind === 'translation' && continuation && typeof rawOutput === 'string'
          ? mergeTranslationContinuation(continuation.text, rawOutput, preparedContinuation!.cutAt)
          : rawOutput;
      if (job.kind === 'translation' && output && !protectedTranslation?.protected)
        candidateText = output;
      return output;
    };
    const { onInput } = hooks;
    return executeAuxiliary(packet, snapshot, request, {
      signal: hooks.signal,
      captureInputs: false,
      replayToolEvents,
      maxCalls,
      ...(job.kind === 'translation'
        ? {
            localTools: {
              names: TRANSLATION_READ_NAMES,
              execute: (action) => {
                readTranslation ??= translationReader(
                  snapshot,
                  references?.load ?? bundle.translationReferences ?? []
                );
                return readTranslation(action);
              },
            },
          }
        : {}),
      onInput: onInput && ((value) => onInput(jobId, value)),
      onToolStart: (value) => hooks.onToolStart?.(jobId, value, generation),
      prepareToolEvent: (event, next, remainingActions) => {
        if (!activeTarget || job.kind !== 'translation' || event.denied) return event;
        const tooLarge = (event: ToolEvent): ToolEvent => ({
          ...event,
          denied: true,
          errorKind: 'recoverable',
          result: {
            code: 'TOOL_CONTEXT_LIMIT_EXCEEDED',
            returned: false,
            guidance:
              'This optional read was not supplied. Request a narrower range or finish translating the complete current source with the evidence already available.',
          },
        });
        const body = providerRequest(
          {
            ...next,
            results: [
              ...(next.results ?? []),
              ...remainingActions.map((action) =>
                tooLarge({
                  callId: action.callId,
                  name: action.name,
                  args: action.args,
                  result: null,
                  denied: false,
                })
              ),
            ],
          },
          activeTarget
        );
        if (
          measureProviderRequest(body, activeTarget).estimatedInputTokens <=
          body.contextBudget!.inputTokenLimit
        )
          return event;
        return tooLarge(event);
      },
      onToolEvent: async (value, timing) => {
        if (
          job.kind === 'translation' &&
          activeTarget?.executionMode === 'batch' &&
          isBatchProtocol(activeTarget.connection.protocol) &&
          hooks.executeBatch
        )
          await store.recordToolEvent?.(jobId, generation, owner, value, retryRound);
        await hooks.onToolEvent?.(jobId, value, timing, generation);
      },
    });
  };
  try {
    if (nativePreparationError) throw nativePreparationError;

    if (job.kind === 'translation') {
      if (!bundle.judgmentRecovery)
        executionSnapshot = await prepareNativeRisuTranslationPrompt(snapshot);
      const judgeRefusal = async (text: string) => {
        if (calls >= maxCalls)
          throw Object.assign(new Error('Auxiliary call budget exhausted'), {
            name: 'BudgetError',
          });
        try {
          const judgment = await judgeTranslationRefusal(
            projectStoryUiText(text),
            source.hash,
            policy.judgment,
            {
              signal: hooks.signal,
              ...hooks.jev,
              ...(evaluatedSourceHash ? { evaluatedSourceHash } : {}),
              onAttemptStart: async (wire) => {
                const id = await hooks.onAttemptStart(wire);
                lastAttemptId = id;
                return id;
              },
              onStarted: () => {
                calls++;
              },
              onAttemptFinish: hooks.onAttemptFinish,
            }
          );
          return judgment.verdict;
        } catch (error) {
          throw new AuxiliaryExecutionError(
            hooks.signal.aborted
              ? 'AUXILIARY_CANCELLED'
              : error instanceof JudgmentError &&
                  (error.code === 'JEV_INPUT_BUDGET' || error.code === 'JUDGMENT_INPUT_BUDGET')
                ? error.code
                : 'TRANSLATION_REFUSAL_CHECK_FAILED'
          );
        }
      };

      let refusalRetries = 0;
      while (true) {
        translationRound++;
        if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
        const activeModel = refusalRetries >= 1 ? refusalFallbackTarget : undefined;
        try {
          const output =
            bundle.judgmentRecovery ??
            (
              await runInput(
                input,
                activeModel,
                refusalRetries === 0
                  ? bundle.replayToolEvents
                  : bundle.replayToolEventsByRound?.[refusalRetries],
                refusalRetries
              )
            ).output;
          if (typeof output !== 'string' || !output.trim())
            throw new AuxiliaryExecutionError('AUXILIARY_PROVIDER_EMPTY');
          try {
            candidateText = bundle.judgmentRecovery
              ? output
              : (protectedTranslation?.restore(output) ?? output);
          } catch (restoreError) {
            if (mock || policy.judgment.enabled === false) throw restoreError;
            stage = 'translation-refusal';
            lastAttemptId = undefined;
            if ((await judgeRefusal(output)) === 'accepted') throw restoreError;
            if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
            if (refusalRetries < policy.maxRetries) {
              candidateText = undefined;
              refusalRetries++;
              continue;
            }
            throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
          }
        } catch (error) {
          if (
            error instanceof AuxiliaryExecutionError &&
            error.code === 'AUXILIARY_PROVIDER_REFUSED' &&
            (policy.retryProviderRefusal ?? policy.judgment.enabled !== false) &&
            error.retryable &&
            !hooks.signal.aborted
          ) {
            if (!bundle.judgmentRecovery && refusalRetries < policy.maxRetries) {
              candidateText = undefined;
              refusalRetries++;
              continue;
            }
            throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
          }
          throw error;
        }
        let verdict: 'accepted' | 'refused' = 'accepted';
        if (!mock && policy.judgment.enabled !== false) {
          stage = 'translation-refusal';
          lastAttemptId = undefined;
          await store.stageTranslationJudgment(jobId, generation, owner, candidateText, true);
          judgmentPending = true;
          verdict = await judgeRefusal(candidateText);
        }
        if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
        if (verdict === 'refused') {
          await store.stageTranslationJudgment(jobId, generation, owner, candidateText, false);
          judgmentPending = false;
          if (!bundle.judgmentRecovery && refusalRetries < policy.maxRetries) {
            candidateText = undefined;
            refusalRetries++;
            continue;
          }
          throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
        }
        const outcome: AuxiliaryOutcome = {
          status: 'completed',
          result: { mock, sourceRevision: source.id, sourceHash: source.hash, text: candidateText },
          error: null,
        };
        await store.finish(jobId, generation, owner, outcome);
        responseStream?.finish('completed');
        await hooks.onProgress?.();
        return outcome;
      }
    }
    throw new AuxiliaryExecutionError('AUXILIARY_KIND_INVALID');
  } catch (error) {
    if (hooks.preserveOnStop?.()) {
      responseStream?.finish('interrupted');
      return null;
    }
    const code = hooks.signal.aborted ? 'AUXILIARY_CANCELLED' : safeError(error);
    const failureLabel =
      code === 'AUXILIARY_EXECUTION_FAILED' && !(error instanceof AuxiliaryExecutionError)
        ? reportUnexpectedFailure('auxiliary.job', error)
        : undefined;
    const identifier = (value: unknown) =>
      typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
    const partialOnly =
      job.kind === 'translation' &&
      !candidateText &&
      (code === 'AUXILIARY_PROVIDER_PARTIAL' ||
        code === 'AUXILIARY_PROVIDER_REFUSED' ||
        code === 'TRANSLATION_REFUSAL_RETRIES_EXHAUSTED' ||
        Boolean(bundle.partialContinuation)) &&
      !mock &&
      typeof savedPartialText === 'string' &&
      !!savedPartialText.trim();
    const outcomeStatus: AuxiliaryOutcome['status'] = hooks.signal.aborted
      ? cancelState()
      : error instanceof AuxiliaryExecutionError && error.statusOverride
        ? error.statusOverride
        : 'failed';
    const outcome: AuxiliaryOutcome = {
      status: outcomeStatus,
      result:
        job.kind === 'translation' && candidateText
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
    await store.finish(jobId, generation, owner, outcome);
    responseStream?.finish('failed');
    await hooks.onProgress?.();
    return outcome;
  }
}
