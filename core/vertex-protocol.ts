import { createHash } from 'node:crypto';
import { canonicalJson as canonical } from './canonical-json.js';
import {
  GEMINI_SAFETY_CATEGORIES,
  type GeminiSafetyCategory,
  type GeminiSafetyThreshold,
} from './gemini-safety.js';
import {
  helperWebSearchCapability,
  webCitationLinks,
  webSearchSources,
  type ProviderWebSearch,
} from './helper-web-search.js';
import { modelCapability, validateModelOptions } from './model-capabilities.js';
import type { ModelExecutionMode, ProviderProtocol } from './product.js';
import { TRANSLATION_FORMAT_INSTRUCTION } from './provider-format.js';
import { toolImageParts } from './provider-image-reference.js';
import {
  continuationInputText,
  jsonRequestHostInstruction,
  nativeHostInstruction,
  nativeMessageMetadata,
  planNativeMessages,
  requestDataBlocks,
  type NativeMessageMetadata,
} from './provider-messages.js';
import {
  mergeProviderOptionsBody,
  ProviderOptionsError,
  validateProviderOptions,
} from './provider-options.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import type {
  Json,
  ProviderRequest,
  ProviderResult,
  ProviderToolCall,
  ProviderUsage,
} from './transport.js';

export class VertexProtocolError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
    this.name = 'VertexProtocolError';
  }
}

function reject(code: string): never {
  throw new VertexProtocolError(code);
}

const object = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isJson(value: unknown, depth = 0): value is Json {
  if (depth > 100) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  return (
    object(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.values(value).every((item) => isJson(item, depth + 1))
  );
}

function copy(value: unknown, code = 'INVALID_VERTEX_EVENT'): Json {
  if (!isJson(value)) reject(code);
  return structuredClone(value);
}

const hash = (value: Json): string => createHash('sha256').update(canonical(value)).digest('hex');
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const VERSION = 'gemini-interactions-turn-v1' as const;
const GEMINI_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;

const SAFETY_CATEGORY_MAP: Record<GeminiSafetyCategory, string> = {
  HARM_CATEGORY_HARASSMENT: 'harassment',
  HARM_CATEGORY_HATE_SPEECH: 'hate_speech',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: 'sexually_explicit',
  HARM_CATEGORY_DANGEROUS_CONTENT: 'dangerous_content',
  HARM_CATEGORY_JAILBREAK: 'jailbreak',
};

const SAFETY_THRESHOLD_MAP: Record<GeminiSafetyThreshold, string> = {
  OFF: 'off',
  BLOCK_NONE: 'block_none',
  BLOCK_ONLY_HIGH: 'block_only_high',
  BLOCK_MEDIUM_AND_ABOVE: 'block_medium_and_above',
  BLOCK_LOW_AND_ABOVE: 'block_low_and_above',
};

const REFUSAL_CODES = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MODEL_ARMOR',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'JAILBREAK',
]);

type PendingCall = { hostId: string; name: string; stepIndex: number; providerId?: string };

export type VertexTurn = {
  version: typeof VERSION;
  webSearch?: true;
  inlineCitations?: false;
  modelId: string;
  bindingHash: string;
  phase: 'request' | ProviderResult['status'];
  steps: Json[];
  completedResultCount: number;
  completedResultsHash: string;
  pending: PendingCall[];
  usedIds: string[];
  stateHash: string;
};

function seal(turn: Omit<VertexTurn, 'stateHash'>): VertexTurn {
  return { ...turn, stateHash: hash(turn as unknown as Json) };
}

function readTurn(value: Json): VertexTurn {
  if (
    !object(value) ||
    value.version !== VERSION ||
    !nonempty(value.modelId) ||
    !nonempty(value.bindingHash) ||
    !Array.isArray(value.steps) ||
    typeof value.completedResultCount !== 'number' ||
    !Number.isSafeInteger(value.completedResultCount) ||
    value.completedResultCount < 0 ||
    typeof value.completedResultsHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.completedResultsHash) ||
    !Array.isArray(value.pending) ||
    !Array.isArray(value.usedIds) ||
    !nonempty(value.stateHash)
  )
    reject('INVALID_VERTEX_CONTINUATION');
  const { stateHash, ...body } = value;
  if (hash(body) !== stateHash) reject('INVALID_VERTEX_CONTINUATION');
  if (
    value.usedIds.some((id) => !nonempty(id)) ||
    new Set(value.usedIds).size !== value.usedIds.length
  )
    reject('INVALID_VERTEX_CONTINUATION');
  return structuredClone(value) as unknown as VertexTurn;
}

function buildFunctionResultValue(value: Json, images: Json[]): Json {
  if (images.length) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return [{ type: 'text', text }, ...images];
  }
  return object(value) ? value : { output: value };
}

export function encodeVertex(
  request: ProviderRequest,
  protocol: Extract<ProviderProtocol, 'vertex-gemini-v1' | 'google-gemini-v1'> = 'vertex-gemini-v1',
  options: { executionMode?: ModelExecutionMode } = {}
): { body: Json; context: VertexTurn; messageMetadata?: NativeMessageMetadata } {
  const deferred = options.executionMode === 'batch';
  if (deferred && protocol !== 'vertex-gemini-v1') reject('VERTEX_DEFERRED_PROTOCOL_REQUIRED');
  if (
    request.webSearch !== undefined &&
    (request.webSearch !== true ||
      !(
        (request.role === 'main' &&
          (request.input.controls.purpose === 'story-guide' ||
            request.input.controls.purpose === 'story-guide-cards')) ||
        (request.role === 'helper' &&
          helperWebSearchCapability(protocol, request.modelId).supported)
      ))
  )
    reject('INVALID_WEB_SEARCH');
  const modelId = request.modelId.replace(/^models\//u, '');
  if (!GEMINI_MODEL_ID_RE.test(modelId)) reject('INVALID_GEMINI_MODEL_ID');
  const continuationInput = continuationInputText(request);
  const generation = request.generation;
  if (generation) validateModelOptions(generation, protocol);
  // https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-argon#api-rules
  // (2026-11-20): the backend ignores temperature, top_k and top_p, thinking_level MINIMAL
  // returns HTTP 400, and one streamed segment produces up to 65,536 output tokens. The
  // gemini-4-carbon, gemini-4-neon and gemini-4-hydrogen guides state the same.
  const gemini4 =
    modelId === 'gemini-4-argon'
      ? 'ARGON'
      : modelId === 'gemini-4-carbon'
        ? 'CARBON'
        : modelId === 'gemini-4-neon'
          ? 'NEON'
          : modelId === 'gemini-4-hydrogen'
            ? 'HYDROGEN'
            : undefined;
  if (gemini4 && generation?.thinkingLevel === 'MINIMAL')
    reject(`${gemini4}_THINKING_LEVEL_UNSUPPORTED`);
  if (gemini4 && (generation?.maxOutputTokens ?? 65_536) > 65_536)
    reject(`${gemini4}_LONG_DECODE_UNSUPPORTED`);
  const maxOutputTokens =
    generation?.maxOutputTokens ?? modelCapability(protocol, modelId)?.maxOutputTokens ?? 8192;
  const { results: rawResults, ...input } = request.input;
  const results = copy(rawResults ?? [], 'TOOL_RESULT_MISMATCH');
  if (!Array.isArray(results)) reject('TOOL_RESULT_MISMATCH');
  const plan = planNativeMessages(request, protocol);
  const bootstrap = copy(request.bootstrap ?? [], 'INVALID_BOOTSTRAP');
  if (!Array.isArray(bootstrap)) reject('INVALID_BOOTSTRAP');

  const leadingSystemTexts: string[] = [];
  const leadingSystemExtras: Json[] = [];
  for (const part of plan?.system ?? []) {
    if (object(part) && part.type === 'text' && typeof part.text === 'string') {
      leadingSystemTexts.push(part.text);
    } else {
      leadingSystemExtras.push(structuredClone(part));
    }
  }
  const initialSteps: Json[] = plan
    ? [
        ...(leadingSystemExtras.length
          ? [{ type: 'system_input', content: leadingSystemExtras }]
          : []),
        ...structuredClone(plan.messages),
      ]
    : [
        {
          type: 'user_input',
          content: requestDataBlocks(input, request.role).map((text) => ({ type: 'text', text })),
        },
      ];

  const bindingHash = hash(
    copy(
      {
        role: request.role,
        ...(request.webSearch ? { webSearch: true } : {}),
        ...(protocol === 'google-gemini-v1' ? { protocol } : {}),
        modelId,
        stable: request.stable,
        generation: request.generation ?? null,
        contextBudget: request.contextBudget ?? null,
        input,
        prompt: request.prompt ?? null,
        bootstrap,
        ...(request.providerOptions !== undefined
          ? { providerOptions: request.providerOptions }
          : {}),
        ...(plan ? { capabilityVersion: plan.capabilityVersion } : {}),
      },
      'INVALID_VERTEX_REQUEST'
    )
  );

  let steps: Json[];
  let usedIds: string[] = [];
  if (request.opaqueState !== undefined && request.opaqueState !== null) {
    const previous = readTurn(copy(request.opaqueState, 'INVALID_VERTEX_CONTINUATION'));
    if (previous.modelId !== modelId || previous.bindingHash !== bindingHash)
      reject('VERTEX_CONTINUATION_MISMATCH');
    if (
      previous.phase !== 'tool_calls' ||
      !previous.pending.length ||
      results.length !== previous.completedResultCount + previous.pending.length
    )
      reject('TOOL_RESULT_MISMATCH');
    if (hash(results.slice(0, previous.completedResultCount)) !== previous.completedResultsHash)
      reject('TOOL_RESULT_MISMATCH');
    const fresh = results.slice(previous.completedResultCount);
    const indexed = new Map<string, Record<string, Json>>();
    for (const result of fresh) {
      if (
        !object(result) ||
        !nonempty(result.callId) ||
        !nonempty(result.name) ||
        !Object.hasOwn(result, 'result') ||
        indexed.has(result.callId)
      )
        reject('TOOL_RESULT_MISMATCH');
      indexed.set(result.callId, result);
    }
    const responses = previous.pending.map((call) => {
      if (!nonempty(call.hostId) || !nonempty(call.name) || !Number.isSafeInteger(call.stepIndex))
        reject('INVALID_VERTEX_CONTINUATION');
      const step = previous.steps[call.stepIndex];
      if (
        !object(step) ||
        step.type !== 'function_call' ||
        step.name !== call.name ||
        (call.providerId !== undefined && step.id !== call.providerId)
      )
        reject('INVALID_VERTEX_CONTINUATION');
      const result = indexed.get(call.hostId);
      if (!result || result.name !== call.name) reject('TOOL_RESULT_MISMATCH');
      indexed.delete(call.hostId);
      const images = toolImageParts(request, call.hostId, protocol);
      return {
        type: 'function_result',
        call_id: call.providerId ?? call.hostId,
        name: call.name,
        result: buildFunctionResultValue(result.result, images),
      } satisfies Json;
    });
    steps = [
      ...previous.steps,
      ...responses,
      ...(continuationInput !== undefined
        ? [{ type: 'user_input', content: [{ type: 'text', text: continuationInput }] }]
        : []),
    ];
    usedIds = previous.usedIds;
  } else {
    if (results.length) reject('VERTEX_CONTINUATION_REQUIRED');
    const bootstrapSteps: Json[] = (bootstrap as Record<string, Json>[]).flatMap((item): Json[] => {
      const callId = String(item.callId);
      const images = toolImageParts(request, callId, protocol);
      return [
        {
          type: 'function_call',
          id: callId,
          name: item.name,
          arguments: item.args,
        },
        {
          type: 'function_result',
          call_id: callId,
          name: item.name,
          result: buildFunctionResultValue(item.result, images),
        },
      ];
    });
    steps = [...bootstrapSteps, ...initialSteps];
  }

  const names = new Set<string>();
  const declarations: Json[] = request.stable.tools.map((tool) => {
    if (
      !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/u.test(tool.name) ||
      names.has(tool.name) ||
      !object(tool.inputSchema)
    )
      reject('INVALID_TOOLS');
    names.add(tool.name);
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: copy(tool.inputSchema, 'INVALID_TOOLS'),
    };
  });
  const tools: Json[] = [
    ...declarations,
    ...(request.webSearch ? [{ type: 'google_search' }] : []),
  ];

  const safetySettings = GEMINI_SAFETY_CATEGORIES.flatMap((category) => {
    const threshold = generation?.safetySettings?.[category];
    return threshold
      ? [{ type: SAFETY_CATEGORY_MAP[category], threshold: SAFETY_THRESHOLD_MAP[threshold] }]
      : [];
  });

  const systemSegments = [
    ...(request.stable.contract === '' ? [] : [request.stable.contract]),
    plan ? nativeHostInstruction() : jsonRequestHostInstruction(),
    ...leadingSystemTexts,
    ...(request.role === 'translation' ? [TRANSLATION_FORMAT_INSTRUCTION] : []),
  ].filter((segment) => segment.length > 0);

  const toolChoice: Json | undefined =
    declarations.length > 0
      ? request.toolChoice === 'none'
        ? 'none'
        : request.toolChoice && request.toolChoice !== 'auto'
          ? { allowed_tools: { mode: 'any', tools: [request.toolChoice] } }
          : undefined
      : undefined;

  const generationConfig: Record<string, Json> = {
    max_output_tokens: maxOutputTokens,
    ...(generation?.thinkingLevel !== undefined
      ? { thinking_level: generation.thinkingLevel.toLowerCase() }
      : {}),
    ...(request.thoughtSummary ? { thinking_summaries: 'auto' } : {}),
    ...(!gemini4 && generation?.temperature !== undefined && generation.temperature !== null
      ? { temperature: generation.temperature }
      : {}),
    ...(!gemini4 && generation?.topP !== undefined ? { top_p: generation.topP } : {}),
    ...(generation?.stopSequences !== undefined
      ? { stop_sequences: structuredClone(generation.stopSequences) }
      : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(declarations.length > 0 && !deferred ? { stream_function_call_arguments: false } : {}),
  };

  const body: Record<string, Json> = {
    ...plan?.options,
    model: modelId,
    ...(systemSegments.length ? { system_instruction: systemSegments.join('\n\n') } : {}),
    input: steps,
    ...(tools.length ? { tools } : {}),
    generation_config: generationConfig,
    ...(safetySettings.length ? { safety_settings: safetySettings } : {}),
    ...(deferred
      ? { service_tier: 'deferred', background: true, store: true }
      : {
          store: false,
          stream: true,
          ...(protocol === 'google-gemini-v1' &&
          generation?.serviceTier &&
          generation.serviceTier !== 'standard'
            ? { service_tier: generation.serviceTier }
            : {}),
        }),
  };

  if (request.providerOptions !== undefined) {
    try {
      validateProviderOptions(request.providerOptions);
    } catch (error) {
      reject(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
    }
  }
  const finalBody = mergeProviderOptionsBody(body, request.providerOptions, ['input']);

  return {
    body: copy(finalBody, 'INVALID_VERTEX_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan),
    context: seal({
      version: VERSION,
      ...(request.webSearch ? { webSearch: true as const } : {}),
      ...(request.input.controls.inlineCitations === false
        ? { inlineCitations: false as const }
        : {}),
      modelId,
      bindingHash,
      phase: 'request',
      steps: structuredClone(steps),
      completedResultCount: results.length,
      completedResultsHash: hash(results),
      pending: [],
      usedIds: [...usedIds],
    }),
  };
}

function token(value: Json | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    reject('INVALID_USAGE');
  return value;
}

function parseUsage(raw: Json, serviceTier?: string): ProviderUsage {
  if (!object(raw)) reject('INVALID_USAGE');
  for (const field of [
    'total_input_tokens',
    'initial_input_tokens',
    'total_output_tokens',
    'total_thought_tokens',
    'total_tokens',
    'total_tool_use_tokens',
    'total_cached_tokens',
  ])
    token(raw[field]);
  const output = token(raw.total_output_tokens);
  const thoughts = token(raw.total_thought_tokens);
  const outputTokens =
    output === null && thoughts === null ? null : (output ?? 0) + (thoughts ?? 0);
  if (outputTokens !== null && !Number.isSafeInteger(outputTokens)) reject('INVALID_USAGE');
  const rawCopy = structuredClone(raw) as Record<string, Json>;
  if (serviceTier !== undefined && rawCopy.service_tier === undefined) {
    rawCopy.service_tier = serviceTier;
  }
  return {
    inputTokens: token(raw.total_input_tokens),
    outputTokens,
    costUsd: null,
    raw: rawCopy,
    priceRevision: null,
  };
}

export function normalizeGeminiRefusalCode(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const upper = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_');
  if (REFUSAL_CODES.has(upper)) return upper;
  for (const refusal of REFUSAL_CODES) {
    if (upper.endsWith(`_${refusal}`)) return refusal;
  }
  return null;
}

function refusalFromErrors(errors: unknown): string | null {
  if (!Array.isArray(errors)) return null;
  for (const entry of errors) {
    if (!object(entry)) continue;
    const fromCode = normalizeGeminiRefusalCode(entry.code);
    if (fromCode) return fromCode;
  }
  return null;
}

function utf8ByteOffsetToCharIndex(text: string, byteOffset: number): number | null {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return null;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (byteOffset > totalBytes) return null;
  if (byteOffset === totalBytes) return text.length;
  let bytes = 0;
  let index = 0;
  for (const ch of text) {
    if (bytes === byteOffset) return index;
    const width = Buffer.byteLength(ch, 'utf8');
    if (bytes + width > byteOffset) return null;
    bytes += width;
    index += ch.length;
  }
  return bytes === byteOffset ? index : null;
}

export function vertexThoughtEvent(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.event_type === 'step.start') {
    return object(value.step) && value.step.type === 'thought';
  }
  if (value.event_type === 'step.delta') {
    return (
      object(value.delta) &&
      (value.delta.type === 'thought_summary' || value.delta.type === 'thought_signature')
    );
  }
  return false;
}

export function vertexThoughtText(event: unknown): string {
  if (!object(event)) return '';
  if (event.event_type === 'step.delta' && object(event.delta)) {
    if (
      event.delta.type === 'thought_summary' &&
      object(event.delta.content) &&
      event.delta.content.type === 'text' &&
      typeof event.delta.content.text === 'string'
    )
      return event.delta.content.text;
    return '';
  }
  if (
    event.event_type === 'step.start' &&
    object(event.step) &&
    event.step.type === 'thought' &&
    Array.isArray(event.step.summary)
  ) {
    return event.step.summary
      .map((item) =>
        object(item) && item.type === 'text' && typeof item.text === 'string' ? item.text : ''
      )
      .join('');
  }
  return '';
}

type TrackedTextBlock = {
  text: string;
  startOffset: number;
  annotations: Json[];
};

type TrackedStep =
  | {
      kind: 'model_output';
      blocks: TrackedTextBlock[];
      otherContent: Json[];
      error?: Json;
    }
  | {
      kind: 'thought';
      signature?: string;
      summary: Json[];
    }
  | {
      kind: 'function_call';
      providerId?: string;
      assignedId?: string;
      name: string;
      arguments?: Record<string, Json>;
      rawArgs: string;
      hasDeltaArgs: boolean;
      finalized: boolean;
    }
  | {
      kind: 'other';
      step: Record<string, Json>;
    };

export class VertexDecoder {
  private readonly context: VertexTurn;
  private readonly stepOrder: number[] = [];
  private readonly steps = new Map<number, TrackedStep>();
  private readonly calls: ProviderToolCall[] = [];
  private readonly pending: PendingCall[] = [];
  private readonly ids: Set<string>;
  private readonly searchQueries = new Set<string>();
  private readonly allCitationSources: Json[] = [];
  private searchSuggested = false;
  private text = '';
  private eventText = '';
  private interactionStatus: string | null = null;
  private serviceTier: string | undefined;
  private refusalReason: string | null = null;
  private providerErrorCode: string | null = null;
  private terminal = false;
  private completedEventSeen = false;
  private fault: string | null = null;
  private observedUsage: ProviderUsage = {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    raw: null,
    priceRevision: null,
  };
  private readonly thoughtSummary: boolean;

  constructor(context: VertexTurn, options: { thoughtSummary?: boolean } = {}) {
    this.thoughtSummary = options.thoughtSummary === true;
    this.context = readTurn(context as unknown as Json);
    if (this.context.phase !== 'request') reject('INVALID_VERTEX_CONTINUATION');
    this.ids = new Set(this.context.usedIds);
  }

  accept(event: unknown): ProviderTextUpdate {
    if (this.fault) reject(this.fault);
    try {
      this.eventText = '';
      this.acceptEvent(copy(event));
      if (this.context.webSearch) return;
      if (this.eventText) return { text: this.eventText, offset: this.text.length };
    } catch (error) {
      this.fault = error instanceof VertexProtocolError ? error.code : 'INVALID_VERTEX_EVENT';
      throw new VertexProtocolError(this.fault);
    }
  }

  acceptInteraction(value: unknown): void {
    if (this.fault) reject(this.fault);
    try {
      const interaction = copy(value);
      if (!object(interaction) || typeof interaction.status !== 'string')
        reject('INVALID_VERTEX_EVENT');
      this.acceptTerminalInteraction(interaction);
    } catch (error) {
      this.fault = error instanceof VertexProtocolError ? error.code : 'INVALID_VERTEX_EVENT';
      throw new VertexProtocolError(this.fault);
    }
  }

  private ensureIndex(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      reject('INVALID_VERTEX_EVENT');
    return value;
  }

  private updateUsage(raw: Json | undefined): void {
    if (raw === undefined) return;
    this.observedUsage = parseUsage(raw, this.serviceTier);
  }

  private setServiceTier(value: unknown): void {
    if (typeof value === 'string' && value.trim()) {
      this.serviceTier = value;
      if (object(this.observedUsage.raw) && this.observedUsage.raw.service_tier === undefined) {
        this.observedUsage.raw.service_tier = value;
      }
    }
  }

  private collectQueries(args: unknown): void {
    if (!object(args) || !Array.isArray(args.queries)) return;
    for (const query of args.queries) {
      if (typeof query === 'string' && query.trim()) this.searchQueries.add(query);
    }
  }

  private recordAnnotations(block: TrackedTextBlock, annotations: unknown): void {
    if (!Array.isArray(annotations)) return;
    for (const annotation of annotations) {
      if (!object(annotation)) continue;
      block.annotations.push(structuredClone(annotation));
      if (annotation.type === 'url_citation' && typeof annotation.url === 'string') {
        const title = typeof annotation.title === 'string' ? annotation.title : null;
        this.allCitationSources.push({ url: annotation.url, title });
      }
    }
  }

  private appendModelText(
    step: Extract<TrackedStep, { kind: 'model_output' }>,
    text: string
  ): TrackedTextBlock {
    let current = step.blocks.at(-1);
    if (!current) {
      current = { text: '', startOffset: this.text.length, annotations: [] };
      step.blocks.push(current);
    }
    current.text += text;
    this.text += text;
    this.eventText += text;
    return current;
  }

  private registerStep(index: number, step: Json): void {
    if (!object(step) || typeof step.type !== 'string') reject('INVALID_VERTEX_EVENT');
    if (this.steps.has(index)) reject('INVALID_VERTEX_EVENT');
    this.stepOrder.push(index);

    if (step.type === 'model_output') {
      const tracked: Extract<TrackedStep, { kind: 'model_output' }> = {
        kind: 'model_output',
        blocks: [],
        otherContent: [],
        ...(step.error !== undefined ? { error: structuredClone(step.error) } : {}),
      };
      this.steps.set(index, tracked);
      if (step.content !== undefined) {
        if (!Array.isArray(step.content)) reject('INVALID_VERTEX_EVENT');
        for (const item of step.content) {
          if (!object(item) || typeof item.type !== 'string') reject('INVALID_VERTEX_EVENT');
          if (item.type === 'text') {
            if (typeof item.text !== 'string') reject('INVALID_VERTEX_EVENT');
            const block: TrackedTextBlock = {
              text: item.text,
              startOffset: this.text.length,
              annotations: [],
            };
            tracked.blocks.push(block);
            this.text += item.text;
            this.eventText += item.text;
            this.recordAnnotations(block, item.annotations);
          } else {
            tracked.otherContent.push(structuredClone(item));
          }
        }
      }
      return;
    }

    if (step.type === 'thought') {
      const tracked: Extract<TrackedStep, { kind: 'thought' }> = {
        kind: 'thought',
        ...(typeof step.signature === 'string' ? { signature: step.signature } : {}),
        summary: Array.isArray(step.summary) ? structuredClone(step.summary) : [],
      };
      this.steps.set(index, tracked);
      return;
    }

    if (step.type === 'function_call') {
      if (!nonempty(step.name)) reject('INVALID_TOOL_ARGUMENTS');
      if (step.id !== undefined && !nonempty(step.id)) reject('INVALID_TOOL_ARGUMENTS');
      if (step.arguments !== undefined && !object(step.arguments)) reject('INVALID_TOOL_ARGUMENTS');
      const tracked: Extract<TrackedStep, { kind: 'function_call' }> = {
        kind: 'function_call',
        ...(typeof step.id === 'string' ? { providerId: step.id } : {}),
        name: step.name,
        ...(object(step.arguments) ? { arguments: structuredClone(step.arguments) } : {}),
        rawArgs: '',
        hasDeltaArgs: false,
        finalized: false,
      };
      this.steps.set(index, tracked);
      return;
    }

    if (step.type === 'google_search_call') {
      this.collectQueries(step.arguments);
      this.steps.set(index, { kind: 'other', step: structuredClone(step) });
      return;
    }

    if (step.type === 'google_search_result') {
      this.searchSuggested = true;
      this.steps.set(index, { kind: 'other', step: structuredClone(step) });
      return;
    }

    this.steps.set(index, { kind: 'other', step: structuredClone(step) });
  }

  private acceptDelta(index: number, delta: Json): void {
    if (!object(delta) || typeof delta.type !== 'string') reject('INVALID_VERTEX_EVENT');
    let tracked = this.steps.get(index);
    if (!tracked) {
      if (delta.type === 'text' || delta.type === 'text_annotation_delta') {
        this.registerStep(index, { type: 'model_output' });
      } else if (delta.type === 'thought_summary' || delta.type === 'thought_signature') {
        this.registerStep(index, { type: 'thought' });
      } else if (delta.type === 'google_search_call') {
        this.registerStep(index, { type: 'google_search_call', arguments: {} });
      } else if (delta.type === 'google_search_result') {
        this.registerStep(index, { type: 'google_search_result', result: [] });
      } else {
        reject('INVALID_VERTEX_EVENT');
      }
      tracked = this.steps.get(index)!;
    }

    if (delta.type === 'text') {
      if (tracked.kind !== 'model_output' || typeof delta.text !== 'string')
        reject('INVALID_VERTEX_EVENT');
      this.appendModelText(tracked, delta.text);
      return;
    }

    if (delta.type === 'text_annotation_delta') {
      if (tracked.kind !== 'model_output') reject('INVALID_VERTEX_EVENT');
      const block = tracked.blocks.at(-1);
      if (block) this.recordAnnotations(block, delta.annotations);
      return;
    }

    if (delta.type === 'thought_summary') {
      if (tracked.kind !== 'thought') reject('INVALID_VERTEX_EVENT');
      if (delta.content !== undefined) tracked.summary.push(structuredClone(delta.content));
      return;
    }

    if (delta.type === 'thought_signature') {
      if (tracked.kind !== 'thought') reject('INVALID_VERTEX_EVENT');
      if (typeof delta.signature === 'string') tracked.signature = delta.signature;
      return;
    }

    if (delta.type === 'arguments_delta') {
      if (tracked.kind !== 'function_call') reject('INVALID_TOOL_ARGUMENTS');
      if (typeof delta.arguments !== 'string') reject('INVALID_TOOL_ARGUMENTS');
      tracked.hasDeltaArgs = true;
      tracked.rawArgs += delta.arguments;
      return;
    }

    if (delta.type === 'google_search_call') {
      this.collectQueries(delta.arguments);
      return;
    }

    if (delta.type === 'google_search_result') {
      this.searchSuggested = true;
    }
  }

  private finalizeFunctionCall(tracked: Extract<TrackedStep, { kind: 'function_call' }>): void {
    if (tracked.finalized) return;
    if (tracked.hasDeltaArgs) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(tracked.rawArgs || '{}');
      } catch {
        reject('INVALID_TOOL_ARGUMENTS');
      }
      if (!object(parsed)) reject('INVALID_TOOL_ARGUMENTS');
      tracked.arguments = structuredClone(parsed);
    }
    tracked.arguments ??= {};
    tracked.finalized = true;
  }

  private materializeCalls(): void {
    if (this.calls.length) return;
    let emittedIndex = 0;
    for (const index of this.stepOrder) {
      const tracked = this.steps.get(index);
      if (!tracked) continue;
      if (tracked.kind === 'thought') {
        if (!(this.thoughtSummary && tracked.signature === undefined)) emittedIndex++;
        continue;
      }
      if (tracked.kind === 'model_output') {
        if (tracked.blocks.length || tracked.otherContent.length || tracked.error !== undefined)
          emittedIndex++;
        continue;
      }
      if (tracked.kind !== 'function_call') {
        emittedIndex++;
        continue;
      }
      const args = tracked.arguments ?? {};
      if (!nonempty(tracked.name) || !object(args)) reject('INVALID_TOOL_ARGUMENTS');
      if (this.calls.length >= 32) reject('INVALID_TOOLS');
      const providerId = tracked.providerId;
      const hostId =
        providerId ??
        `vertex-host-${this.context.bindingHash.slice(0, 16)}-${this.context.steps.length}-${emittedIndex}`;
      if (this.ids.has(hostId)) reject('DUPLICATE_TOOL_ID');
      this.ids.add(hostId);
      tracked.assignedId = hostId;
      this.calls.push({ id: hostId, name: tracked.name, arguments: structuredClone(args) });
      this.pending.push({
        hostId,
        name: tracked.name,
        stepIndex: this.context.steps.length + emittedIndex,
        ...(providerId !== undefined ? { providerId } : {}),
      });
      emittedIndex++;
    }
  }

  private acceptTerminalInteraction(interaction: Record<string, Json>): void {
    if (this.completedEventSeen) reject('VERTEX_DUPLICATE_TERMINAL');
    if (typeof interaction.status !== 'string' || !interaction.status.trim())
      reject('INVALID_VERTEX_EVENT');
    this.completedEventSeen = true;
    if (this.terminal && this.refusalReason) {
      this.setServiceTier(interaction.service_tier);
      this.updateUsage(interaction.usage);
      return;
    }
    if (this.terminal) reject('VERTEX_DUPLICATE_TERMINAL');
    this.terminal = true;
    this.interactionStatus = interaction.status;
    this.setServiceTier(interaction.service_tier);
    this.updateUsage(interaction.usage);
    const refusal = refusalFromErrors(interaction.errors);
    if (refusal) this.refusalReason = refusal;
    else if (Array.isArray(interaction.errors) && interaction.errors.length) {
      const first = interaction.errors[0];
      if (object(first) && typeof first.code === 'string' && first.code.trim()) {
        this.providerErrorCode = first.code
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9_]+/gu, '_');
      }
    }
    if (this.stepOrder.length === 0 && Array.isArray(interaction.steps)) {
      let startIndex = 0;
      for (let i = 0; i < interaction.steps.length; i++) {
        const step = interaction.steps[i];
        if (!object(step) || typeof step.type !== 'string') reject('INVALID_VERTEX_EVENT');
        if (
          step.type === 'user_input' ||
          step.type === 'system_input' ||
          step.type === 'function_result'
        ) {
          startIndex = i + 1;
        }
      }
      for (let i = startIndex; i < interaction.steps.length; i++) {
        const step = interaction.steps[i];
        this.registerStep(i, step);
        const tracked = this.steps.get(i);
        if (tracked?.kind === 'function_call') this.finalizeFunctionCall(tracked);
      }
    } else {
      for (const index of this.stepOrder) {
        const tracked = this.steps.get(index);
        if (tracked?.kind === 'function_call') this.finalizeFunctionCall(tracked);
      }
    }
    this.materializeCalls();
  }

  private acceptEvent(event: Json): void {
    if (!object(event) || typeof event.event_type !== 'string') reject('INVALID_VERTEX_EVENT');
    if (this.terminal) {
      if (event.event_type === 'interaction.completed') {
        if (!object(event.interaction)) reject('INVALID_VERTEX_EVENT');
        this.acceptTerminalInteraction(event.interaction);
        return;
      }
      if (event.event_type === 'error' && this.refusalReason) {
        const err = object(event.error) ? event.error : undefined;
        if (normalizeGeminiRefusalCode(err?.code)) return;
      }
      reject('VERTEX_EVENT_AFTER_FINISH');
    }
    switch (event.event_type) {
      case 'interaction.created': {
        if (!object(event.interaction)) reject('INVALID_VERTEX_EVENT');
        this.setServiceTier(event.interaction.service_tier);
        if (typeof event.interaction.status === 'string')
          this.interactionStatus = event.interaction.status;
        this.updateUsage(event.interaction.usage);
        return;
      }
      case 'interaction.status_update': {
        if (typeof event.status === 'string') this.interactionStatus = event.status;
        this.updateUsage(event.usage);
        return;
      }
      case 'step.start': {
        const index = this.ensureIndex(event.index);
        this.registerStep(index, event.step);
        return;
      }
      case 'step.delta': {
        const index = this.ensureIndex(event.index);
        if (object(event.metadata)) this.updateUsage(event.metadata.total_usage);
        this.acceptDelta(index, event.delta);
        return;
      }
      case 'step.stop': {
        const index = this.ensureIndex(event.index);
        const tracked = this.steps.get(index);
        if (tracked?.kind === 'function_call') this.finalizeFunctionCall(tracked);
        if (event.usage !== undefined) this.updateUsage(event.usage);
        return;
      }
      case 'interaction.completed': {
        if (!object(event.interaction)) reject('INVALID_VERTEX_EVENT');
        this.acceptTerminalInteraction(event.interaction);
        return;
      }
      case 'interaction.cancelled': {
        this.terminal = true;
        this.completedEventSeen = true;
        this.interactionStatus = 'cancelled';
        this.updateUsage(event.usage);
        return;
      }
      case 'error': {
        const err = object(event.error) ? event.error : undefined;
        const refusal = normalizeGeminiRefusalCode(err?.code);
        if (refusal) {
          this.refusalReason = refusal;
          this.interactionStatus = 'failed';
          this.terminal = true;
          return;
        }
        throw new VertexProtocolError('VERTEX_PROVIDER_ERROR');
      }
      default:
        return;
    }
  }

  private buildEmittedSteps(): Json[] {
    const out: Json[] = [];
    for (const index of this.stepOrder) {
      const tracked = this.steps.get(index);
      if (!tracked) continue;
      if (tracked.kind === 'thought') {
        if (this.thoughtSummary && tracked.signature === undefined) continue;
        const step: Record<string, Json> = { type: 'thought' };
        if (tracked.signature !== undefined) step.signature = tracked.signature;
        if (!this.thoughtSummary && tracked.summary.length)
          step.summary = structuredClone(tracked.summary);
        out.push(step);
        continue;
      }
      if (tracked.kind === 'model_output') {
        const content: Json[] = [
          ...tracked.blocks.map((block) => ({
            type: 'text',
            text: block.text,
            ...(block.annotations.length
              ? { annotations: structuredClone(block.annotations) }
              : {}),
          })),
          ...structuredClone(tracked.otherContent),
        ];
        if (!content.length && tracked.error === undefined) continue;
        out.push({
          type: 'model_output',
          ...(content.length ? { content } : {}),
          ...(tracked.error !== undefined ? { error: structuredClone(tracked.error) } : {}),
        });
        continue;
      }
      if (tracked.kind === 'function_call') {
        const id = tracked.providerId ?? tracked.assignedId;
        out.push({
          type: 'function_call',
          ...(id !== undefined ? { id } : {}),
          name: tracked.name,
          arguments: structuredClone(tracked.arguments ?? {}),
        });
        continue;
      }
      out.push(structuredClone(tracked.step));
    }
    return out;
  }

  private searchSources(): ProviderWebSearch['sources'] {
    return webSearchSources(this.allCitationSources);
  }

  private groundedText(): string {
    if (!this.context.webSearch || this.context.inlineCitations === false) return this.text;
    const insertions = new Map<number, Json[]>();
    for (const index of this.stepOrder) {
      const tracked = this.steps.get(index);
      if (tracked?.kind !== 'model_output') continue;
      for (const block of tracked.blocks) {
        for (const annotation of block.annotations) {
          if (
            !object(annotation) ||
            annotation.type !== 'url_citation' ||
            typeof annotation.url !== 'string' ||
            typeof annotation.end_index !== 'number'
          )
            continue;
          const charIndex = utf8ByteOffsetToCharIndex(block.text, annotation.end_index);
          if (charIndex === null) continue;
          const absoluteEnd = block.startOffset + charIndex;
          const existing = insertions.get(absoluteEnd) ?? [];
          existing.push({
            url: annotation.url,
            title: typeof annotation.title === 'string' ? annotation.title : null,
          });
          insertions.set(absoluteEnd, existing);
        }
      }
    }
    let text = this.text;
    for (const [end, sources] of [...insertions].sort(([a], [b]) => b - a)) {
      const links = webCitationLinks(webSearchSources(sources)).trim().replaceAll('\n', ' ');
      if (links) text = text.slice(0, end) + ' ' + links + text.slice(end);
    }
    return text;
  }

  publicText(): string {
    return this.groundedText();
  }

  snapshot(): ProviderResult {
    const emittedSteps = this.buildEmittedSteps();
    let status: ProviderResult['status'] = this.text || emittedSteps.length ? 'partial' : 'error';
    let error: { code: string } | null = this.fault ? { code: this.fault } : null;
    let refusal: string | null = this.refusalReason;

    if (!this.fault) {
      if (this.refusalReason) {
        status = 'refused';
      } else if (this.interactionStatus === 'cancelled') {
        status = 'cancelled';
        error = { code: 'CANCELLED' };
      } else if (this.interactionStatus === 'requires_action') {
        if (this.calls.length) status = 'tool_calls';
        else {
          status = 'error';
          error = { code: 'EMPTY_COMPLETION' };
        }
      } else if (this.interactionStatus === 'completed') {
        if (this.calls.length) status = 'tool_calls';
        else if (this.text.trim()) status = 'completed';
        else {
          status = 'error';
          error = { code: 'EMPTY_COMPLETION' };
        }
      } else if (
        this.interactionStatus === 'incomplete' ||
        this.interactionStatus === 'requires_continuation' ||
        this.interactionStatus === 'budget_exceeded'
      ) {
        status = 'partial';
        error = { code: 'MAX_TOKENS' };
      } else if (this.interactionStatus === 'failed') {
        status = 'error';
        error = { code: this.providerErrorCode ?? 'VERTEX_PROVIDER_ERROR' };
      }
    }

    const steps = emittedSteps.length
      ? [...this.context.steps, ...emittedSteps]
      : this.context.steps;
    const { stateHash: _stateHash, ...base } = this.context;
    const opaqueState = seal({
      ...base,
      phase: status,
      steps,
      pending: status === 'tool_calls' ? this.pending : [],
      usedIds: [...this.ids],
    });
    const sources = this.searchSources();
    return structuredClone({
      status,
      text: this.groundedText(),
      toolCalls: status === 'tool_calls' ? this.calls : [],
      refusal,
      error,
      usage: this.observedUsage,
      opaqueState,
      ...(this.context.webSearch
        ? {
            webSearch: {
              performed: !!(this.searchQueries.size || sources.length || this.searchSuggested),
              sources,
              ...(this.searchQueries.size ? { queries: [...this.searchQueries] } : {}),
            },
          }
        : {}),
    }) as ProviderResult;
  }

  finish(): ProviderResult {
    if (this.fault) reject(this.fault);
    if (!this.terminal) {
      this.fault = 'UNEXPECTED_EOF';
      reject(this.fault);
    }
    return this.snapshot();
  }
}

export function diagnosticVertexBody(body: Json): Json {
  if (Array.isArray(body)) return body.map(diagnosticVertexBody);
  if (!object(body)) return body;
  const isThoughtStep = body.type === 'thought';
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      /^(thoughtSignature|thought_signature|signature)$/iu.test(key)
        ? '[provider signature withheld]'
        : isThoughtStep && key === 'summary'
          ? '[provider thought withheld]'
          : diagnosticVertexBody(value),
    ])
  );
}
