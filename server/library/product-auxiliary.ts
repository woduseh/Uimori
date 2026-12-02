import { createHash } from 'node:crypto';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { requestLore } from '../execution/request-lore.js';
import { measureProviderRequest } from '../execution/main-request.js';
import { prepareNativeRisuTranslationPrompt } from '../risu/risu-native-preset.js';
import {
  nativeRisuSnapshotNeedsRefresh,
  prepareNativeRisuReadOnly,
  supportedNativeRisuSnapshot,
} from '../risu/risu-native-readonly.js';
import { judgeImagePlacement } from '../illustration/image-judgment.js';
import { nativeImageGuidance } from '../risu/risu-native-images.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import { withNativeHostContext } from '../../core/provider-messages.js';
import {
  compileTranslationPrompt,
  executeAuxiliary,
  parseStructuredTranslation,
  presentationInput,
  scriptedAuxiliary,
  translationInput,
  translationPromptContext,
  validatePresentation,
  type AssetEntry,
  type AuxiliaryInput,
  type AuxiliarySource,
  type SourceTimeContext,
} from '../../core/auxiliary.js';
import {
  isGeminiProtocol,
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
import type { ImageTarget, RunSnapshot, ToolEvent, ToolEventTiming } from '../../core/types.js';
import {
  translationContextMode,
  translationPolicy,
  type TranslationPolicy,
} from '../../core/translation-settings.js';
import { modelAuthorNotes } from '../../core/notes.js';
import {
  translationReader,
  TRANSLATION_READ_NAMES,
  translationSnapshot,
  type TranslationReference,
} from '../../core/translation-context.js';
import { RisuPromptError } from '../../core/risu-prompt.js';
import type { AuxiliaryFailureDiagnostic } from '../../core/auxiliary-diagnostic.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import { MAIN_READ_TOOLS } from '../../core/read-tools.js';
import { judgeTranslationRefusal } from '../execution/translation-judgment.js';
import {
  createStoryUiMarkerStreamFilter,
  prepareStoryUiTranslation,
  projectStoryUiText,
  stripStoryUiMarkers,
} from '#story-ui';
import {
  reassembleTranslatedChunks,
  splitTranslationChunks,
} from '../../core/translation-chunks.js';
import { JudgmentError, type JudgmentHooks } from '../execution/judgment.js';
import { finishUncertainAttempt } from '../providers/usage-accounting.js';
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
    imageTarget?: ImageTarget;
  };
  source: AuxiliarySource;
  imageSource?: AuxiliarySource;
  snapshot: RunSnapshot;
  assets?: AssetEntry[];
  translationReferences?: TranslationReference[];
  translationPolicy?: TranslationPolicy;
  judgmentRecovery?: string;
  refusalFallbackModel?: ModelSnapshot;
};
export type AuxiliaryJobResult = {
  imageTarget?: ImageTarget;
  mock: boolean;
  sourceRevision: string;
  sourceHash: string;
  text?: string;
  judgmentPending?: true;
  annotations?: {
    blockAnchor: string;
    assetRef: string;
    assetRevision: number;
    assetHash: string;
    presentationIntent: 'inline' | 'profile';
    caption?: string;
  }[];
};
export type AuxiliaryOutcome = {
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
  result: AuxiliaryJobResult | null;
  error: string | null;
  diagnostic?: AuxiliaryFailureDiagnostic;
};
export type TranslationChunkCheckpoint = {
  chunksCount: number;
  completed: Record<string, string>;
  completedByHash?: Record<string, string>;
  instructionRevision?: string;
  modelPresetRevision?: string;
};

export type AuxiliaryStoreBridge = {
  captureTranslationReferences?: (snapshot: RunSnapshot) => Disposable & {
    count: number;
    load: (id?: string) => readonly TranslationReference[];
  };
  readTranslationCheckpoint?: (
    chatId: string,
    sourceId: string,
    sourceHash: string
  ) => MaybePromise<TranslationChunkCheckpoint | null>;
  writeTranslationCheckpoint?: (
    chatId: string,
    sourceId: string,
    sourceHash: string,
    checkpoint: TranslationChunkCheckpoint
  ) => MaybePromise<void>;
  clearTranslationCheckpoint?: (chatId: string, sourceId: string) => MaybePromise<void>;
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
};
export type AuxiliaryJobHooks = {
  jev?: Pick<JudgmentHooks, 'credential' | 'fetch' | 'settings' | 'readImage' | 'target'>;
  executeCodex?: import('../../core/transport.js').ProviderExecutionOptions['executeCodex'];
  resolveCredential?: import('../../core/transport.js').ProviderExecutionOptions['resolveCredential'];
  signal: AbortSignal;

  authorize: (connection: Connection) => MaybePromise<Connection>;
  onAttemptStart: (wire: WireRecord) => MaybePromise<string>;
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
  transientRetryBaseDelayMs?: number;
  vertexRequestTier?: 'standard' | 'flex';
  cancellationStatus?: 'cancelled' | 'interrupted';
};
export type AuxiliaryResponseStream = {
  progress: (progress: ResponseProgress) => void;
  finish: (status: Exclude<ResponseStreamStatus, 'running'>) => void;
};
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const TRANSIENT_PROVIDER_CODES = new Set([
  'TRANSPORT_ERROR',
  'UNEXPECTED_EOF',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'PROVIDER_INSUFFICIENT_SYSTEM_RESOURCE',
]);
const MAX_TOKENS_PROVIDER_CODES = new Set(['MAX_TOKENS', 'MAX_OUTPUT_TOKENS']);
const MAX_TRANSIENT_STREAM_RETRIES = 2;
const MIN_HALVING_CHUNK_CHARS = 2500;

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class AuxiliaryExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly transientRetryable: boolean;
  readonly maxTokens: boolean;
  constructor(
    code: string,
    options:
      | boolean
      | { retryable?: boolean; transientRetryable?: boolean; maxTokens?: boolean } = false
  ) {
    super(code);
    this.code = code;
    if (typeof options === 'boolean') {
      this.retryable = options;
      this.transientRetryable = false;
      this.maxTokens = false;
    } else {
      this.retryable = options.retryable ?? false;
      this.transientRetryable = options.transientRetryable ?? false;
      this.maxTokens = options.maxTokens ?? false;
    }
  }
}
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
const toolSchemas: ProviderTool[] = [
  ...MAIN_READ_TOOLS,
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
          maximum: 4096,
          description:
            'Optional hard cap on the returned text, in UTF-16 code units. Normally omit it and size the read with maxTokens.',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          maximum: 2048,
          description: 'Text budget in locally estimated tokens. Default 2048.',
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
  const target = kind === 'image' ? undefined : profile?.models[kind];
  const previousSources: SourceTimeContext['previousSources'] = [];
  let remaining = previousSceneTokens;
  for (const item of snapshot.history.slice(-2).reverse()) {
    if (remaining === 0) break;
    const text = projectStoryUiText(item.text);
    if (remaining === undefined) {
      previousSources.unshift({ ...item, text });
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
    instructionRevision:
      kind === 'translation'
        ? profile?.promptPresets?.translation
          ? `prompt:${profile.promptPresets.translation.id}@${profile.promptPresets.translation.revision}`
          : 'default-translation-1'
        : 'source-presentation-1',
    modelPresetRevision:
      kind === 'image'
        ? 'jev-latest'
        : target
          ? `${target.id}@${target.revision}`
          : 'scripted-mock-1',
  };
}

function providerInput(
  input: AuxiliaryInput,
  modelFields: ReturnType<typeof modelRequestFields>,
  generation: ProviderRequest['generation'],
  opaqueState: Json | undefined,
  snapshot: RunSnapshot
): ProviderRequest {
  if (input.role === 'presentation') throw new AuxiliaryExecutionError('JEV_JUDGMENT_REQUIRED');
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
  return withNativeHostContext({
    role: input.role,
    ...modelFields,
    stable: {
      contract: input.contract + (input.referencePolicy ? '\n' + input.referencePolicy : ''),
      tools: toolSchemas
        .filter((tool) => input.tools.includes(tool.name))
        .map((tool) => structuredClone(tool)),
    },
    generation,
    ...(compilation
      ? {
          prompt: {
            compilerVersion: compilation.compilerVersion,
            messages: compilation.messages,
            cachePlan: compilation.cachePlan,
            values: compilation.values,
          },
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
        ...(!delivered('context', JSON.stringify(context)) ? { context } : {}),
        ...(input.role === 'translation'
          ? !delivered('source', input.sourceText ?? '')
            ? { text: input.sourceText }
            : {}
          : { blocks: input.blocks }),
        ...(notes?.length && !delivered('notes', JSON.stringify(notes)) ? { notes } : {}),
        ...(input.catalogPage ? { catalogPage: input.catalogPage } : {}),
        outputSchema: input.outputSchema,
      }),
      ...(!delivered('catalog', JSON.stringify(input.catalog))
        ? {
            catalog: json(input.catalog),
          }
        : {}),
      results: json(input.results),
    },
    ...(opaqueState !== undefined ? { opaqueState } : {}),
  });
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
  const imageSource = bundle.imageSource ?? source;
  const context = sourceTimeContext(
    snapshot,
    job.kind,
    job.kind === 'translation' ? policy.previousSceneTokens : undefined
  );
  let nativeImagePreparationError: unknown;
  let imageGuidance = '';
  if (job.kind === 'image') {
    try {
      const guidance = await nativeImageGuidance(snapshot);
      imageGuidance = guidance ?? '';
      if (guidance)
        context.references.push({
          id: 'native-image-handoff',
          revision: snapshot.profile?.revision ?? 1,
          text: guidance,
        });
    } catch (error) {
      nativeImagePreparationError = error;
    }
  }
  const assets = bundle.assets ?? [];
  const input =
    job.kind === 'translation'
      ? translationInput(
          source,
          context,
          snapshot,
          mode,
          references?.count ?? bundle.translationReferences?.length ?? 0
        )
      : presentationInput(imageSource, context, snapshot, assets);
  const translationChunks =
    job.kind === 'translation' && !bundle.judgmentRecovery
      ? splitTranslationChunks(source.text)
      : [source.text];
  const baseTranslationContract = input.contract;
  const protectedTranslation =
    job.kind === 'translation' && translationChunks.length <= 1
      ? prepareStoryUiTranslation(source.text)
      : undefined;
  if (protectedTranslation?.protected) {
    input.sourceText = protectedTranslation.text;
    input.contract += `\nTranslate the prose and the human text strings in each ${protectedTranslation.markerPrefix} tag. Preserve each tag exactly once and return its contents as a JSON array of strings in the same order and length. Do not add or remove entries.`;
  }
  const generation = await store.claim(jobId, owner, { input });
  if (generation === null) return null;
  const responseStream = job.kind === 'translation' ? hooks.openResponseStream?.() : undefined;
  const publicTextStream = responseStream;
  let activeStreamMarkerPrefix: string | undefined = protectedTranslation?.protected
    ? protectedTranslation.markerPrefix
    : undefined;
  let translationRound = 0;
  await hooks.onProgress?.();
  const target = job.kind === 'image' ? undefined : snapshot.profile?.models[job.kind];
  let calls = 0;
  let readTranslation: ReturnType<typeof translationReader> | undefined;
  const mock =
    !bundle.judgmentRecovery &&
    job.kind !== 'image' &&
    (!target || target.connection.protocol === 'fixture-sse-v1');
  let maxCalls =
    job.kind === 'translation'
      ? translationChunks.length > 1
        ? Math.max(policy.maxCalls, translationChunks.length * 2 + 2)
        : policy.maxCalls
      : snapshot.settings.maxCalls;
  const transientRetryBaseDelayMs = Math.max(0, hooks.transientRetryBaseDelayMs ?? 500);
  const refusalFallbackTarget =
    job.kind === 'translation' &&
    bundle.refusalFallbackModel &&
    bundle.refusalFallbackModel.id !== target?.id
      ? bundle.refusalFallbackModel
      : undefined;
  let candidateText: string | undefined = bundle.judgmentRecovery;
  let judgmentPending = false;
  let stage: AuxiliaryFailureDiagnostic['stage'] = 'preparation';
  let lastAttemptId: string | undefined;
  const cancelState = () => hooks.cancellationStatus ?? 'cancelled';
  const callProvider = async (target: ModelSnapshot, body: ProviderRequest) => {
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
    let attemptId: string | undefined;
    let result: ProviderResult;
    const streamFilter =
      publicTextStream && activeStreamMarkerPrefix
        ? createStoryUiMarkerStreamFilter(activeStreamMarkerPrefix)
        : undefined;
    const emitStreamProgress = (delta: { text: string; offset: number } | null) => {
      if (delta && publicTextStream && attemptId !== undefined && !hooks.signal.aborted)
        publicTextStream.progress({ ...delta, attemptId, segment: translationRound });
    };
    try {
      result = await executeProvider(transportConnection(authorized), body, {
        signal: hooks.signal,
        resolveCredential: hooks.resolveCredential,
        executeCodex: hooks.executeCodex,
        vertexRequestTier: hooks.vertexRequestTier,
        timeoutMs:
          hooks.timeoutMs ??
          target.timeoutMs ??
          (isGeminiProtocol(target.connection.protocol) ? 300_000 : undefined),
        transientRetries: 2,
        onWire: async (wire) => {
          attemptId = await hooks.onAttemptStart(
            job.kind === 'translation'
              ? {
                  ...wire,
                  requestLore: requestLore(executionSnapshot, body, wire, {
                    pinned: input.context.packages?.pinned ?? [],
                    sourceOnly: mode === 'source-only',
                  }),
                }
              : wire
          );
          lastAttemptId = attemptId;
        },
        onProgress:
          publicTextStream &&
          ((progress) =>
            emitStreamProgress(streamFilter ? streamFilter.push(progress.text) : progress)),
        onProgressEnd: streamFilter && (() => emitStreamProgress(streamFilter.flush())),
      });
    } catch (error) {
      if (attemptId !== undefined)
        await finishUncertainAttempt(hooks.onAttemptFinish, attemptId, hooks.signal.aborted);
      throw error;
    }
    if (attemptId !== undefined) await hooks.onAttemptFinish(attemptId, structuredClone(result));
    return result;
  };
  const runInput = async (packet: AuxiliaryInput, modelOverride?: ModelSnapshot) => {
    const activeTarget = modelOverride ?? target;
    let opaqueState: Json | undefined;
    const providerRequest = (next: AuxiliaryInput, model: ModelSnapshot) => {
      const generation = generationFromModel(model);
      return {
        ...providerInput(
          next,
          modelRequestFields(model),
          generation,
          opaqueState,
          executionSnapshot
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
        await hooks.onScriptedInput?.(structuredClone(next));
        calls++;
        return scriptedAuxiliary(next, hooks.signal);
      }
      const body = providerRequest(next, activeTarget);
      stage = job.kind;
      const result = await callProvider(activeTarget, body);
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
        const transientRetryable =
          (result.status === 'partial' || result.status === 'error') &&
          typeof providerErrorCode === 'string' &&
          TRANSIENT_PROVIDER_CODES.has(providerErrorCode);
        const maxTokens =
          result.status === 'partial' &&
          typeof providerErrorCode === 'string' &&
          MAX_TOKENS_PROVIDER_CODES.has(providerErrorCode);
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
          {
            retryable: result.status === 'refused' && !result.error,
            transientRetryable,
            maxTokens,
          }
        );
      }
      const output =
        job.kind === 'translation' && activeTarget.structuredOutput === true
          ? parseStructuredTranslation(source, result.text)
          : result.text;
      if (
        job.kind === 'translation' &&
        output &&
        translationChunks.length <= 1 &&
        !protectedTranslation?.protected
      )
        candidateText = output;
      return output;
    };
    const { onInput } = hooks;
    return executeAuxiliary(packet, snapshot, request, {
      signal: hooks.signal,
      captureInputs: false,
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
      onToolEvent: (value, timing) => hooks.onToolEvent?.(jobId, value, timing, generation),
    });
  };
  try {
    if (nativePreparationError) throw nativePreparationError;
    if (nativeImagePreparationError) throw nativeImagePreparationError;
    if (job.kind === 'image') {
      stage = 'image';
      if (calls >= maxCalls) throw new AuxiliaryExecutionError('AUXILIARY_CALL_BUDGET_EXHAUSTED');
      const output = await judgeImagePlacement(imageSource, assets, imageGuidance, {
        signal: hooks.signal,
        ...hooks.jev,
        onAttemptStart: async (wire) => {
          const id = await hooks.onAttemptStart(wire);
          lastAttemptId = id;
          return id;
        },
        onStarted: () => {
          calls++;
        },
        onAttemptFinish: hooks.onAttemptFinish,
      });
      const validated = validatePresentation(imageSource, output, assets);
      const outcome: AuxiliaryOutcome = {
        status: 'completed',
        error: null,
        result: {
          mock: false,
          sourceRevision: source.id,
          sourceHash: source.hash,
          ...(job.imageTarget ? { imageTarget: job.imageTarget } : {}),
          annotations: validated.entries.map((entry) => ({
            ...entry,
            caption: assets.find((asset) => asset.ref === entry.assetRef)?.caption,
          })),
        },
      };
      await store.finish(jobId, generation, owner, outcome);
      await hooks.onProgress?.();
      return outcome;
    }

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

      const translateChunked = async (initialChunks: string[]): Promise<AuxiliaryOutcome> => {
        const activeChunks = [...initialChunks];
        const savedCheckpoint = await store.readTranslationCheckpoint?.(
          snapshot.chatId,
          job.sourceRevision,
          source.hash
        );
        const revisionsMatch =
          !!savedCheckpoint &&
          (!savedCheckpoint.instructionRevision ||
            savedCheckpoint.instructionRevision === context.instructionRevision) &&
          (!savedCheckpoint.modelPresetRevision ||
            savedCheckpoint.modelPresetRevision === context.modelPresetRevision);
        const checkpointMatches =
          revisionsMatch && savedCheckpoint.chunksCount === activeChunks.length;
        const translatedChunks: (string | undefined)[] = activeChunks.map((_, idx) =>
          checkpointMatches ? savedCheckpoint.completed[String(idx)] : undefined
        );
        const completedByHash: Record<string, string> =
          revisionsMatch && savedCheckpoint.completedByHash
            ? { ...savedCheckpoint.completedByHash }
            : {};

        const translateChunkAt = async (
          chunkIndex: number,
          initialRefusalRetries = 0
        ): Promise<'done' | 'halved'> => {
          const chunkText = activeChunks[chunkIndex]!;
          const chunkHash = createHash('sha256').update(chunkText).digest('hex');
          const chunkProtected = prepareStoryUiTranslation(chunkText);
          activeStreamMarkerPrefix = chunkProtected.protected
            ? chunkProtected.markerPrefix
            : undefined;
          const chunkInput: AuxiliaryInput = {
            ...input,
            sourceText: chunkProtected.protected ? chunkProtected.text : chunkText,
            contract: chunkProtected.protected
              ? `${baseTranslationContract}\nTranslate the prose and the human text strings in each ${chunkProtected.markerPrefix} tag. Preserve each tag exactly once and return its contents as a JSON array of strings in the same order and length. Do not add or remove entries.`
              : baseTranslationContract,
          };

          let refusalRetries = initialRefusalRetries;
          let transientRetries = 0;
          while (true) {
            translationRound++;
            if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
            const activeModel = refusalRetries >= 1 ? refusalFallbackTarget : undefined;
            try {
              const rawChunk = (await runInput(chunkInput, activeModel)).output;
              if (typeof rawChunk !== 'string' || !rawChunk.trim()) {
                throw new AuxiliaryExecutionError('AUXILIARY_PROVIDER_EMPTY');
              }
              let restoredChunk: string;
              try {
                restoredChunk = chunkProtected.protected
                  ? chunkProtected.restore(rawChunk)
                  : rawChunk;
              } catch {
                if (!mock && policy.judgment.enabled !== false) {
                  stage = 'translation-refusal';
                  lastAttemptId = undefined;
                  const chunkVerdict = await judgeRefusal(rawChunk);
                  if (hooks.signal.aborted)
                    throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
                  if (chunkVerdict === 'refused') {
                    if (refusalRetries < policy.maxRetries) {
                      refusalRetries++;
                      transientRetries = 0;
                      continue;
                    }
                    throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
                  }
                }
                restoredChunk = chunkProtected.protected
                  ? stripStoryUiMarkers(rawChunk, chunkProtected.markerPrefix).trim()
                  : rawChunk;
              }
              translatedChunks[chunkIndex] = restoredChunk;
              completedByHash[chunkHash] = restoredChunk;
              const completedRecord: Record<string, string> = {};
              for (let idx = 0; idx < translatedChunks.length; idx++) {
                if (typeof translatedChunks[idx] === 'string') {
                  completedRecord[String(idx)] = translatedChunks[idx]!;
                }
              }
              await store.writeTranslationCheckpoint?.(
                snapshot.chatId,
                job.sourceRevision,
                source.hash,
                {
                  chunksCount: activeChunks.length,
                  completed: completedRecord,
                  completedByHash,
                  instructionRevision: context.instructionRevision,
                  modelPresetRevision: context.modelPresetRevision,
                }
              );
              return 'done';
            } catch (error) {
              if (
                error instanceof AuxiliaryExecutionError &&
                error.maxTokens &&
                !hooks.signal.aborted &&
                chunkText.length >= MIN_HALVING_CHUNK_CHARS
              ) {
                const subChunks = splitTranslationChunks(
                  chunkText,
                  Math.ceil(chunkText.length / 2)
                );
                if (subChunks.length > 1) {
                  activeChunks.splice(chunkIndex, 1, ...subChunks);
                  translatedChunks.splice(chunkIndex, 1, ...subChunks.map(() => undefined));
                  maxCalls = Math.min(maxCalls + subChunks.length * 2, 128);
                  return 'halved';
                }
              }
              if (
                error instanceof AuxiliaryExecutionError &&
                error.transientRetryable &&
                !hooks.signal.aborted &&
                transientRetries < MAX_TRANSIENT_STREAM_RETRIES
              ) {
                transientRetries++;
                await waitAbortable(
                  transientRetryBaseDelayMs * 2 ** (transientRetries - 1),
                  hooks.signal
                );
                if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
                continue;
              }
              if (
                error instanceof AuxiliaryExecutionError &&
                error.code === 'AUXILIARY_PROVIDER_REFUSED' &&
                (policy.retryProviderRefusal ?? policy.judgment.enabled !== false) &&
                error.retryable &&
                !hooks.signal.aborted
              ) {
                if (refusalRetries < policy.maxRetries) {
                  refusalRetries++;
                  transientRetries = 0;
                  continue;
                }
                throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
              }
              throw error;
            }
          }
        };

        for (let chunkIndex = 0; chunkIndex < activeChunks.length; chunkIndex++) {
          const chunkText = activeChunks[chunkIndex]!;
          const chunkHash = createHash('sha256').update(chunkText).digest('hex');
          if (typeof translatedChunks[chunkIndex] === 'string') {
            completedByHash[chunkHash] ??= translatedChunks[chunkIndex]!;
            continue;
          }
          if (typeof completedByHash[chunkHash] === 'string') {
            translatedChunks[chunkIndex] = completedByHash[chunkHash]!;
            continue;
          }
          if ((await translateChunkAt(chunkIndex)) === 'halved') {
            chunkIndex--;
          }
        }

        let chunkedRefusalRetries = 0;
        while (true) {
          candidateText = reassembleTranslatedChunks(
            activeChunks,
            activeChunks.map((_, idx) => translatedChunks[idx] ?? '')
          );
          let verdict: 'accepted' | 'refused' = 'accepted';
          if (!mock && policy.judgment.enabled !== false) {
            stage = 'translation-refusal';
            lastAttemptId = undefined;
            await store.stageTranslationJudgment(jobId, generation, owner, candidateText, true);
            judgmentPending = true;
            verdict = await judgeRefusal(candidateText);
          }
          if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
          if (verdict !== 'refused') break;

          await store.stageTranslationJudgment(jobId, generation, owner, candidateText, false);
          judgmentPending = false;

          if (chunkedRefusalRetries >= policy.maxRetries) {
            throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
          }
          chunkedRefusalRetries++;

          const refusedIndices: number[] = [];
          if (activeChunks.length > 1) {
            for (let idx = 0; idx < activeChunks.length; idx++) {
              const textForChunk = translatedChunks[idx] ?? '';
              if (!textForChunk.trim()) {
                refusedIndices.push(idx);
                continue;
              }
              stage = 'translation-refusal';
              lastAttemptId = undefined;
              const chunkVerdict = await judgeRefusal(textForChunk);
              if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
              if (chunkVerdict === 'refused') refusedIndices.push(idx);
            }
          }
          const retryTargets =
            refusedIndices.length > 0 ? refusedIndices : activeChunks.map((_, idx) => idx);
          maxCalls = Math.min(maxCalls + retryTargets.length * 2 + 2, 128);
          for (const idx of retryTargets) {
            const hash = createHash('sha256').update(activeChunks[idx]!).digest('hex');
            translatedChunks[idx] = undefined;
            delete completedByHash[hash];
          }
          const completedRecord: Record<string, string> = {};
          for (let idx = 0; idx < translatedChunks.length; idx++) {
            if (typeof translatedChunks[idx] === 'string') {
              completedRecord[String(idx)] = translatedChunks[idx]!;
            }
          }
          await store.writeTranslationCheckpoint?.(
            snapshot.chatId,
            job.sourceRevision,
            source.hash,
            {
              chunksCount: activeChunks.length,
              completed: completedRecord,
              completedByHash,
              instructionRevision: context.instructionRevision,
              modelPresetRevision: context.modelPresetRevision,
            }
          );
          for (let idx = 0; idx < activeChunks.length; idx++) {
            if (typeof translatedChunks[idx] === 'string') continue;
            if ((await translateChunkAt(idx, chunkedRefusalRetries)) === 'halved') {
              idx--;
            }
          }
        }
        await store.clearTranslationCheckpoint?.(snapshot.chatId, job.sourceRevision);
        const outcome: AuxiliaryOutcome = {
          status: 'completed',
          result: { mock, sourceRevision: source.id, sourceHash: source.hash, text: candidateText },
          error: null,
        };
        await store.finish(jobId, generation, owner, outcome);
        responseStream?.finish('completed');
        await hooks.onProgress?.();
        return outcome;
      };

      if (translationChunks.length > 1 && !bundle.judgmentRecovery) {
        return await translateChunked(translationChunks);
      }

      let refusalRetries = 0;
      let transientRetries = 0;
      while (true) {
        translationRound++;
        if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
        const activeModel = refusalRetries >= 1 ? refusalFallbackTarget : undefined;
        try {
          const output = bundle.judgmentRecovery ?? (await runInput(input, activeModel)).output;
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
              refusalRetries++;
              transientRetries = 0;
              continue;
            }
            throw new AuxiliaryExecutionError('TRANSLATION_REFUSAL_RETRIES_EXHAUSTED');
          }
        } catch (error) {
          if (
            error instanceof AuxiliaryExecutionError &&
            error.maxTokens &&
            !bundle.judgmentRecovery &&
            !hooks.signal.aborted &&
            source.text.length >= MIN_HALVING_CHUNK_CHARS
          ) {
            const subChunks = splitTranslationChunks(
              source.text,
              Math.ceil(source.text.length / 2)
            );
            if (subChunks.length > 1) {
              maxCalls = Math.min(Math.max(maxCalls, calls + subChunks.length * 2 + 2), 128);
              return await translateChunked(subChunks);
            }
          }
          if (
            error instanceof AuxiliaryExecutionError &&
            error.transientRetryable &&
            !bundle.judgmentRecovery &&
            !hooks.signal.aborted &&
            transientRetries < MAX_TRANSIENT_STREAM_RETRIES
          ) {
            transientRetries++;
            await waitAbortable(
              transientRetryBaseDelayMs * 2 ** (transientRetries - 1),
              hooks.signal
            );
            if (hooks.signal.aborted) throw new AuxiliaryExecutionError('AUXILIARY_CANCELLED');
            continue;
          }
          if (
            error instanceof AuxiliaryExecutionError &&
            error.code === 'AUXILIARY_PROVIDER_REFUSED' &&
            (policy.retryProviderRefusal ?? policy.judgment.enabled !== false) &&
            error.retryable &&
            !hooks.signal.aborted
          ) {
            if (!bundle.judgmentRecovery && refusalRetries < policy.maxRetries) {
              refusalRetries++;
              transientRetries = 0;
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
            refusalRetries++;
            transientRetries = 0;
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
    const code = hooks.signal.aborted ? 'AUXILIARY_CANCELLED' : safeError(error);
    const failureLabel =
      code === 'AUXILIARY_EXECUTION_FAILED' && !(error instanceof AuxiliaryExecutionError)
        ? reportUnexpectedFailure('auxiliary.job', error)
        : undefined;
    const identifier = (value: unknown) =>
      typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
    const outcome: AuxiliaryOutcome = {
      status: hooks.signal.aborted ? cancelState() : 'failed',
      result:
        job.kind === 'translation' && candidateText
          ? {
              mock,
              sourceRevision: source.id,
              sourceHash: source.hash,
              text: candidateText,
              ...(judgmentPending ? { judgmentPending: true as const } : {}),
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
