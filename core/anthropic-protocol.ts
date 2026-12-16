import { toolImageParts } from './provider-image-reference.js';
import { providerToolDescription, providerToolNames } from './provider-tool-names.js';
import { canonicalJson as canonical } from './canonical-json.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import { createHash } from 'node:crypto';
import {
  STRUCTURED_TRANSLATION_FORMAT_INSTRUCTION,
  TRANSLATION_FORMAT_INSTRUCTION,
  translationJsonSchema,
} from './provider-format.js';
import type {
  Json,
  ProviderRequest,
  ProviderResult,
  ProviderToolCall,
  ProviderToolArgumentDiagnostic,
  ProviderUsage,
} from './transport.js';
import {
  continuationInputText,
  jsonRequestHostInstruction,
  nativeHostInstruction,
  nativeMessageMetadata,
  refineAnthropicWireBlockMap,
  requestDataBlocks,
  planNativeMessages,
  type NativeMessageMetadata,
} from './provider-messages.js';
import { modelCapability, validateModelOptions } from './model-capabilities.js';
import {
  mergeProviderOptionsBody,
  ProviderOptionsError,
  validateProviderOptions,
} from './provider-options.js';
import { MODEL_ROLES } from './product.js';
import { planProviderCache } from './provider-cache.js';
import { webCitationLinks, webSearchAllowed, webSearchSources } from './helper-web-search.js';

export class AnthropicProtocolError extends Error {
  readonly code: string;
  readonly toolArgumentDiagnostic?: ProviderToolArgumentDiagnostic;
  constructor(code: string, toolArgumentDiagnostic?: ProviderToolArgumentDiagnostic) {
    super(code);
    this.code = code;
    this.toolArgumentDiagnostic = toolArgumentDiagnostic;
    this.name = 'AnthropicProtocolError';
  }
}
function reject(code: string, toolArgumentDiagnostic?: ProviderToolArgumentDiagnostic): never {
  throw new AnthropicProtocolError(code, toolArgumentDiagnostic);
}
const object = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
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
function copy(value: unknown, code = 'INVALID_ANTHROPIC_EVENT'): Json {
  if (!isJson(value)) reject(code);
  return structuredClone(value);
}
const hash = (value: Json) => createHash('sha256').update(canonical(value)).digest('hex');
const VERSION = 'anthropic-messages-turn-v2' as const;
type ToolName = { name: string; wireName: string };
type PendingCall = { id: string; name: string; wireName: string; index: number };
export type AnthropicTurn = {
  webSearch?: true;
  inlineCitations?: false;
  webSearchPaused?: true;
  version: typeof VERSION;
  modelId: string;
  bindingHash: string;
  phase: 'request' | ProviderResult['status'];
  messages: Json[];
  completedResultCount: number;
  completedResultsHash: string;
  pending: PendingCall[];
  usedIds: string[];
  toolNames: ToolName[];
  stopSequences: string[];
  stateHash: string;
};
function seal(turn: Omit<AnthropicTurn, 'stateHash'>): AnthropicTurn {
  return { ...turn, stateHash: hash(turn as unknown as Json) };
}
function readTurn(value: Json): AnthropicTurn {
  if (
    !object(value) ||
    value.version !== VERSION ||
    !nonempty(value.modelId) ||
    !nonempty(value.bindingHash) ||
    !Array.isArray(value.messages) ||
    typeof value.completedResultCount !== 'number' ||
    !Number.isSafeInteger(value.completedResultCount) ||
    value.completedResultCount < 0 ||
    typeof value.completedResultsHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.completedResultsHash) ||
    !Array.isArray(value.pending) ||
    !Array.isArray(value.usedIds) ||
    !Array.isArray(value.toolNames) ||
    !Array.isArray(value.stopSequences) ||
    value.stopSequences.length > 4 ||
    value.stopSequences.some((sequence) => !nonempty(sequence) || sequence.length > 1000) ||
    !nonempty(value.stateHash)
  )
    reject('INVALID_ANTHROPIC_CONTINUATION');
  const { stateHash, ...body } = value;
  if (
    hash(body) !== stateHash ||
    value.usedIds.some((id) => !nonempty(id)) ||
    new Set(value.usedIds).size !== value.usedIds.length
  )
    reject('INVALID_ANTHROPIC_CONTINUATION');
  const names = new Set<string>();
  const aliases = new Set<string>();
  for (const item of value.toolNames) {
    if (
      !object(item) ||
      !nonempty(item.name) ||
      !nonempty(item.wireName) ||
      !/^[A-Za-z0-9_-]{1,64}$/u.test(item.wireName) ||
      names.has(item.name) ||
      aliases.has(item.wireName)
    )
      reject('INVALID_ANTHROPIC_CONTINUATION');
    names.add(item.name);
    aliases.add(item.wireName);
  }
  return structuredClone(value) as unknown as AnthropicTurn;
}

export function encodeAnthropic(request: ProviderRequest): {
  body: Json;
  context: AnthropicTurn;
  messageMetadata?: NativeMessageMetadata;
} {
  const continuationInput = continuationInputText(request);
  if (request.webSearch !== undefined && (request.webSearch !== true || !webSearchAllowed(request)))
    reject('INVALID_WEB_SEARCH');
  if (
    !nonempty(request.modelId) ||
    request.modelId.length > 200 ||
    !MODEL_ROLES.includes(request.role)
  )
    reject('INVALID_ANTHROPIC_REQUEST');
  const generation = request.generation;
  if (generation) validateModelOptions(generation, 'anthropic-messages-v1');
  if (request.providerOptions !== undefined) {
    try {
      validateProviderOptions(request.providerOptions);
    } catch (error) {
      reject(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
    }
  }
  const structuredTranslation =
    request.role === 'translation' && generation?.structuredOutput === true;
  if (
    request.toolChoice !== undefined &&
    request.toolChoice !== 'auto' &&
    request.toolChoice !== 'none' &&
    modelCapability('anthropic-messages-v1', request.modelId)?.forcedTools === false
  )
    reject('UNSUPPORTED_MODEL_TOOL_CHOICE');
  const maxTokens = generation?.maxOutputTokens ?? 8192;
  const mode = generation?.thinkingMode;
  const effort = generation?.outputEffort;
  if (
    !Array.isArray(request.stable.tools) ||
    request.stable.tools.length > 128 ||
    typeof request.stable.contract !== 'string'
  )
    reject('INVALID_TOOLS');
  const names = new Set<string>();
  for (const tool of request.stable.tools) {
    if (
      !nonempty(tool.name) ||
      tool.name.length > 200 ||
      names.has(tool.name) ||
      !nonempty(tool.description) ||
      !object(tool.inputSchema)
    )
      reject('INVALID_TOOLS');
    names.add(tool.name);
  }
  const wireNames = providerToolNames(request.stable.tools.map((tool) => tool.name));
  const toolNames: ToolName[] = request.stable.tools.map((tool, index) => ({
    name: tool.name,
    wireName: wireNames[index],
  }));
  const { results: rawResults, ...input } = request.input;
  let schema: Json | undefined;
  if (structuredTranslation) {
    try {
      schema = translationJsonSchema(input.source);
    } catch {
      reject('INVALID_TRANSLATION_SOURCE');
    }
  }
  const results = copy(rawResults ?? [], 'TOOL_RESULT_MISMATCH');
  if (!Array.isArray(results)) reject('TOOL_RESULT_MISMATCH');
  const plan = planNativeMessages(request, 'anthropic-messages-v1');
  const directCache = plan ? undefined : planProviderCache(request, 'anthropic-messages-v1');
  const cacheOptions = plan?.options ?? directCache?.options;
  const bootstrap = copy(request.bootstrap ?? [], 'INVALID_BOOTSTRAP');
  if (!Array.isArray(bootstrap)) reject('INVALID_BOOTSTRAP');
  const bindingHash = hash(
    copy(
      {
        role: request.role,
        ...(request.webSearch ? { webSearch: true } : {}),
        modelId: request.modelId,
        stable: request.stable,
        generation: generation ?? null,
        contextBudget: request.contextBudget ?? null,
        input,
        prompt: request.prompt ?? null,
        bootstrap,
        ...(request.providerOptions !== undefined
          ? { providerOptions: request.providerOptions }
          : {}),
        ...(plan ? { capabilityVersion: plan.capabilityVersion } : {}),
      },
      'INVALID_ANTHROPIC_REQUEST'
    )
  );
  let messages: Json[];
  let usedIds: string[] = (request.bootstrap ?? []).map((entry) => entry.callId);
  if (request.opaqueState !== undefined && request.opaqueState !== null) {
    const previous = readTurn(copy(request.opaqueState, 'INVALID_ANTHROPIC_CONTINUATION'));
    if (
      previous.modelId !== request.modelId ||
      previous.bindingHash !== bindingHash ||
      canonical(previous.toolNames as unknown as Json) !== canonical(toolNames as unknown as Json)
    )
      reject('ANTHROPIC_CONTINUATION_MISMATCH');
    const paused =
      previous.webSearchPaused === true &&
      previous.webSearch === true &&
      previous.phase === 'partial' &&
      previous.pending.length === 0;
    if (
      (!paused && (previous.phase !== 'tool_calls' || !previous.pending.length)) ||
      results.length !== previous.completedResultCount + previous.pending.length ||
      hash(results.slice(0, previous.completedResultCount)) !== previous.completedResultsHash
    )
      reject('TOOL_RESULT_MISMATCH');
    const fresh = new Map<string, Record<string, Json>>();
    for (const item of results.slice(previous.completedResultCount)) {
      if (
        !object(item) ||
        !nonempty(item.callId) ||
        !nonempty(item.name) ||
        !Object.hasOwn(item, 'result') ||
        fresh.has(item.callId) ||
        (item.denied !== undefined && typeof item.denied !== 'boolean')
      )
        reject('TOOL_RESULT_MISMATCH');
      fresh.set(item.callId, item);
    }
    const assistant = previous.messages.at(-1);
    if (
      !object(assistant) ||
      assistant.role !== 'assistant' ||
      !Array.isArray(assistant.content) ||
      assistant.content.filter((part) => object(part) && part.type === 'tool_use').length !==
        previous.pending.length
    )
      reject('INVALID_ANTHROPIC_CONTINUATION');
    const responses = previous.pending.map((call) => {
      if (
        !nonempty(call.id) ||
        !nonempty(call.name) ||
        !nonempty(call.wireName) ||
        !Number.isSafeInteger(call.index)
      )
        reject('INVALID_ANTHROPIC_CONTINUATION');
      const part = (assistant.content as Json[])[call.index];
      if (
        !object(part) ||
        part.type !== 'tool_use' ||
        part.id !== call.id ||
        part.name !== call.wireName ||
        !object(part.input)
      )
        reject('INVALID_ANTHROPIC_CONTINUATION');
      const item = fresh.get(call.id);
      if (!item || item.name !== call.name) reject('TOOL_RESULT_MISMATCH');
      fresh.delete(call.id);
      return {
        type: 'tool_result',
        tool_use_id: call.id,
        content: toolImageParts(request, call.id, 'anthropic-messages-v1').length
          ? [
              { type: 'text', text: JSON.stringify(item.result) },
              ...toolImageParts(request, call.id, 'anthropic-messages-v1'),
            ]
          : JSON.stringify(item.result),
        ...(item.denied === true ? { is_error: true } : {}),
      };
    });
    messages = [
      ...previous.messages,
      ...(!paused || continuationInput !== undefined
        ? [
            {
              role: 'user',
              content: [
                ...responses,
                ...(continuationInput !== undefined
                  ? [{ type: 'text', text: continuationInput }]
                  : []),
              ],
            },
          ]
        : []),
    ];
    usedIds = previous.usedIds;
  } else {
    if (results.length) reject('ANTHROPIC_CONTINUATION_REQUIRED');
    const wireInput = input;
    const bootstrapMessages: Json[] = (bootstrap as Record<string, Json>[]).flatMap((item) => [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: item.callId,
            name: toolNames.find((tool) => tool.name === item.name)?.wireName ?? item.name,
            input: item.args,
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: item.callId,
            content: toolImageParts(request, String(item.callId), 'anthropic-messages-v1').length
              ? [
                  { type: 'text', text: JSON.stringify(item.result) },
                  ...toolImageParts(request, String(item.callId), 'anthropic-messages-v1'),
                ]
              : JSON.stringify(item.result),
            ...(item.denied === true ? { is_error: true } : {}),
          },
        ],
      },
    ]);
    messages = [
      ...bootstrapMessages,
      ...(plan
        ? structuredClone(plan.messages)
        : [
            {
              role: 'user',
              content: requestDataBlocks(wireInput, request.role).map((text, index, blocks) => ({
                type: 'text',
                text,
                ...(blocks.length > 1 &&
                index === 0 &&
                generation?.cacheMode !== undefined &&
                directCache?.breakpoint
                  ? {
                      [directCache.breakpoint.field]: structuredClone(directCache.breakpoint.value),
                    }
                  : {}),
              })),
            },
          ]),
    ];
  }
  const outputConfig: Record<string, Json> = {
    ...(effort !== undefined ? { effort } : {}),
    ...(schema ? { format: { type: 'json_schema', schema } } : {}),
  };
  const body: Json = {
    model: request.modelId,
    stream: true,
    max_tokens: maxTokens,
    ...cacheOptions,
    system: [
      ...(request.stable.contract === '' ? [] : [{ type: 'text', text: request.stable.contract }]),
      {
        type: 'text',
        text: plan ? nativeHostInstruction() : jsonRequestHostInstruction(),
        ...(generation?.cacheMode === 'automatic' && directCache?.breakpoint
          ? { cache_control: structuredClone(directCache.breakpoint.value) }
          : {}),
      },
      ...(plan?.system ?? []),
      ...(request.role === 'translation'
        ? [
            {
              type: 'text',
              text: structuredTranslation
                ? STRUCTURED_TRANSLATION_FORMAT_INSTRUCTION
                : TRANSLATION_FORMAT_INSTRUCTION,
            },
          ]
        : []),
    ],
    ...(toolNames.length || request.webSearch
      ? {
          tools: [
            ...request.stable.tools.map((tool, index) => ({
              name: toolNames[index].wireName,
              description: providerToolDescription(tool, toolNames[index].wireName),
              input_schema: copy(tool.inputSchema, 'INVALID_TOOLS'),
            })),
            ...(request.webSearch
              ? [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]
              : []),
          ],
          tool_choice:
            request.toolChoice === 'none'
              ? { type: 'none' }
              : request.toolChoice && request.toolChoice !== 'auto'
                ? {
                    type: 'tool',
                    name: toolNames.find((tool) => tool.name === request.toolChoice)!.wireName,
                  }
                : { type: 'auto' },
        }
      : {}),
    ...(mode ? { thinking: { type: mode } } : {}),
    ...(mode !== 'adaptive' &&
    generation?.temperature !== undefined &&
    generation.temperature !== null
      ? { temperature: generation.temperature }
      : {}),
    ...(mode !== 'adaptive' && generation?.topP !== undefined ? { top_p: generation.topP } : {}),
    ...(generation?.stopSequences !== undefined
      ? { stop_sequences: structuredClone(generation.stopSequences) }
      : {}),
    ...(generation?.serviceTier !== undefined ? { service_tier: generation.serviceTier } : {}),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    messages,
  };
  const finalBody = mergeProviderOptionsBody(body, request.providerOptions, [
    'model',
    'stream',
    'messages',
    ...(plan?.capabilityVersion === 'semantic-ir-2026-12' ? ['system'] : []),
  ]);
  const wireBlockMap = refineAnthropicWireBlockMap(plan, {
    contractNonEmpty: request.stable.contract !== '',
    bootstrapMessageCount: bootstrap.length * 2,
    translationRole: request.role === 'translation',
  });
  return {
    body: copy(finalBody, 'INVALID_ANTHROPIC_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan, wireBlockMap),
    context: seal({
      version: VERSION,
      ...(request.webSearch ? { webSearch: true as const } : {}),
      ...(request.input.controls.inlineCitations === false
        ? { inlineCitations: false as const }
        : {}),
      modelId: request.modelId,
      bindingHash,
      phase: 'request',
      messages: structuredClone(messages),
      completedResultCount: results.length,
      completedResultsHash: hash(results),
      pending: [],
      usedIds: [...usedIds],
      toolNames,
      stopSequences: structuredClone(generation?.stopSequences ?? []),
    }),
  };
}

function token(value: Json | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    reject('INVALID_USAGE');
  return value;
}
function mergedUsage(previous: ProviderUsage, incoming: Json): ProviderUsage {
  if (!object(incoming)) reject('INVALID_USAGE');
  const old = object(previous.raw) ? previous.raw : {};
  for (const name of [
    'input_tokens',
    'output_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
  ]) {
    const next = token(incoming[name]);
    const prior = token(old[name]);
    if (next !== null && prior !== null && next < prior) reject('INVALID_USAGE');
  }
  if (incoming.cache_creation !== undefined && incoming.cache_creation !== null) {
    if (!object(incoming.cache_creation)) reject('INVALID_USAGE');
    for (const name of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'])
      token(incoming.cache_creation[name]);
  }
  if (incoming.output_tokens_details !== undefined && incoming.output_tokens_details !== null) {
    if (!object(incoming.output_tokens_details)) reject('INVALID_USAGE');
    token(incoming.output_tokens_details.thinking_tokens);
  }
  const raw: Record<string, Json> = { ...old };
  for (const [key, val] of Object.entries(incoming)) {
    if (val !== undefined && val !== null) raw[key] = structuredClone(val);
    else if (!(key in raw)) raw[key] = val;
  }
  const base = token(raw.input_tokens);
  const cacheCreation =
    raw.cache_creation_input_tokens === undefined ? 0 : token(raw.cache_creation_input_tokens);
  const cacheRead =
    raw.cache_read_input_tokens === undefined ? 0 : token(raw.cache_read_input_tokens);
  const inputTokens =
    base === null || cacheCreation === null || cacheRead === null
      ? null
      : base + cacheCreation + cacheRead;
  if (inputTokens !== null && !Number.isSafeInteger(inputTokens)) reject('INVALID_USAGE');
  return {
    inputTokens,
    outputTokens: token(raw.output_tokens),
    costUsd: null,
    raw: structuredClone(raw),
    priceRevision: null,
  };
}

type StreamBlock = {
  content: Record<string, Json>;
  open: boolean;
  json: string;
  hasJsonDelta: boolean;
  invalid: string | null;
  invalidDiagnostic: ProviderToolArgumentDiagnostic | null;
};
function jsonParseOffset(error: unknown): number | null {
  if (!(error instanceof SyntaxError)) return null;
  const match = /(?:position|at position) (\d+)/iu.exec(error.message);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function serializedChars(value: unknown): number | null {
  if (value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? encoded.length : null;
  } catch {
    return null;
  }
}
const truncated = new Set(['max_tokens', 'model_context_window_exceeded']);
const knownNonCompletionReasons = new Set([
  'max_tokens',
  'stop_sequence',
  'pause_turn',
  'model_context_window_exceeded',
]);
const knownDeltaTypes = new Set([
  'text_delta',
  'thinking_delta',
  'signature_delta',
  'input_json_delta',
  'citations_delta',
]);

export class AnthropicDecoder {
  private readonly context: AnthropicTurn;
  private readonly blocks: StreamBlock[] = [];
  private readonly ids: Set<string>;
  private readonly calls: ProviderToolCall[] = [];
  private readonly pending: PendingCall[] = [];
  private publicLength = 0;
  private publicTail = -1;
  private started = false;
  private stopped = false;
  private stopReason: string | null = null;
  private stopSequence: string | null = null;
  private explicitRefusal = false;
  private fault: string | null = null;
  private searchError = false;
  private faultDiagnostic: ProviderToolArgumentDiagnostic | null = null;
  private observedUsage: ProviderUsage = {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    raw: null,
    priceRevision: null,
  };
  constructor(context: AnthropicTurn) {
    this.context = readTurn(copy(context, 'INVALID_ANTHROPIC_CONTINUATION'));
    if (this.context.phase !== 'request') reject('INVALID_ANTHROPIC_CONTINUATION');
    this.ids = new Set(this.context.usedIds);
  }
  private toolArgumentDiagnostic(
    blockIndex: number,
    content: Record<string, Json>,
    stage: ProviderToolArgumentDiagnostic['stage'],
    argumentChars: number | null,
    hasJsonDelta: boolean,
    parseOffset: number | null = null
  ): ProviderToolArgumentDiagnostic {
    const wireName = nonempty(content.name) ? content.name : null;
    return {
      kind: 'tool-arguments',
      toolName: wireName
        ? (this.context.toolNames.find((tool) => tool.wireName === wireName)?.name ?? null)
        : null,
      stage,
      blockIndex,
      argumentChars,
      hasJsonDelta,
      parseOffset,
    };
  }
  accept(value: unknown): ProviderTextUpdate {
    if (this.fault) reject(this.fault, this.faultDiagnostic ?? undefined);
    try {
      return this.acceptEvent(copy(value));
    } catch (error) {
      this.fault = error instanceof AnthropicProtocolError ? error.code : 'INVALID_ANTHROPIC_EVENT';
      this.faultDiagnostic =
        error instanceof AnthropicProtocolError ? (error.toolArgumentDiagnostic ?? null) : null;
      throw new AnthropicProtocolError(this.fault, this.faultDiagnostic ?? undefined);
    }
  }
  private acceptEvent(event: Json): ProviderTextUpdate {
    if (!object(event) || !nonempty(event.type)) reject('INVALID_ANTHROPIC_EVENT');
    if (event.type === 'ping') return;
    if (this.stopped) reject('ANTHROPIC_EVENT_AFTER_STOP');
    if (event.type === 'error') reject('ANTHROPIC_PROVIDER_ERROR');
    if (event.type === 'message_start') {
      if (
        this.started ||
        !object(event.message) ||
        event.message.type !== 'message' ||
        event.message.role !== 'assistant' ||
        !nonempty(event.message.id) ||
        !Array.isArray(event.message.content) ||
        event.message.content.length ||
        (event.message.stop_reason !== undefined && event.message.stop_reason !== null)
      )
        reject('ANTHROPIC_INVALID_EVENT_ORDER');
      if (event.message.usage !== undefined)
        this.observedUsage = mergedUsage(this.observedUsage, event.message.usage);
      this.started = true;
      return;
    }
    if (
      ![
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ].includes(event.type)
    )
      return;
    if (!this.started) reject('ANTHROPIC_INVALID_EVENT_ORDER');
    if (event.type === 'message_delta') {
      if (event.usage !== undefined)
        this.observedUsage = mergedUsage(this.observedUsage, event.usage);
      if (!object(event.delta)) reject('INVALID_ANTHROPIC_EVENT');
      if (event.delta.stop_details !== undefined && event.delta.stop_details !== null) {
        if (!object(event.delta.stop_details)) reject('INVALID_ANTHROPIC_EVENT');
        if (event.delta.stop_details.type === 'refusal') this.explicitRefusal = true;
      }
      if (event.delta.stop_sequence !== undefined) {
        if (event.delta.stop_sequence !== null && typeof event.delta.stop_sequence !== 'string')
          reject('INVALID_ANTHROPIC_EVENT');
        this.stopSequence = event.delta.stop_sequence;
      }
      if (event.delta.stop_reason !== undefined && event.delta.stop_reason !== null) {
        if (this.stopReason) reject('ANTHROPIC_DUPLICATE_TERMINAL');
        if (!nonempty(event.delta.stop_reason)) reject('ANTHROPIC_UNKNOWN_STOP_REASON');
        this.stopReason = event.delta.stop_reason;
      }
      return;
    }
    if (event.type === 'message_stop') {
      if (!this.stopReason) reject('ANTHROPIC_INVALID_EVENT_ORDER');
      if (
        !truncated.has(this.stopReason) &&
        this.stopReason !== 'refusal' &&
        !this.explicitRefusal
      ) {
        if (this.blocks.some((block) => block.open)) reject('ANTHROPIC_UNCLOSED_CONTENT_BLOCK');
        const invalid = this.blocks.find((block) => block.invalid);
        if (invalid?.invalid) reject(invalid.invalid, invalid.invalidDiagnostic ?? undefined);
        if ((this.stopReason === 'tool_use') !== this.calls.length > 0)
          reject('ANTHROPIC_TOOL_TERMINAL_MISMATCH');
      }
      this.stopped = true;
      return this.context.webSearch ? this.publicText() : undefined;
    }
    if (this.stopReason) reject('ANTHROPIC_CONTENT_AFTER_TERMINAL');
    if (
      !Number.isSafeInteger(event.index) ||
      (event.index as number) < 0 ||
      (event.index as number) >= 1024
    )
      reject('INVALID_ANTHROPIC_BLOCK_INDEX');
    const index = event.index as number;
    if (event.type === 'content_block_start') {
      if (
        index !== this.blocks.length ||
        !object(event.content_block) ||
        !nonempty(event.content_block.type)
      )
        reject('ANTHROPIC_INVALID_EVENT_ORDER');
      const content = structuredClone(event.content_block);
      if (content.type === 'server_tool_use') {
        if (
          !this.context.webSearch ||
          content.name !== 'web_search' ||
          !nonempty(content.id) ||
          (content.input !== undefined && !object(content.input))
        )
          reject('ANTHROPIC_UNSUPPORTED_SERVER_TOOL');
        if (this.ids.has(content.id)) reject('DUPLICATE_TOOL_ID');
        this.ids.add(content.id);
      }
      if (content.type === 'web_search_tool_result') {
        if (
          !this.context.webSearch ||
          !nonempty(content.tool_use_id) ||
          ![
            ...this.blocks.map((block) => block.content),
            ...this.context.messages.flatMap((message) =>
              object(message) && message.role === 'assistant' && Array.isArray(message.content)
                ? message.content
                : []
            ),
          ].some(
            (block) =>
              object(block) && block.type === 'server_tool_use' && block.id === content.tool_use_id
          )
        )
          reject('ANTHROPIC_INVALID_SEARCH_RESULT');
        if (object(content.content) && content.content.type === 'web_search_tool_result_error')
          this.searchError = true;
        else if (!Array.isArray(content.content)) reject('ANTHROPIC_INVALID_SEARCH_RESULT');
      }
      if (content.type === 'text' && typeof content.text !== 'string')
        reject('INVALID_ANTHROPIC_CONTENT_BLOCK');
      if (content.type === 'thinking') {
        if (
          typeof content.thinking !== 'string' ||
          (content.signature !== undefined && typeof content.signature !== 'string')
        )
          reject('INVALID_ANTHROPIC_CONTENT_BLOCK');
      }
      if (content.type === 'redacted_thinking' && !nonempty(content.data))
        reject('INVALID_ANTHROPIC_CONTENT_BLOCK');
      if (content.type === 'tool_use') {
        if (!nonempty(content.id) || !nonempty(content.name) || !object(content.input))
          reject(
            'INVALID_TOOL_ARGUMENTS',
            this.toolArgumentDiagnostic(
              index,
              content,
              'tool_start_shape',
              serializedChars(content.input),
              false
            )
          );
        if (this.ids.has(content.id)) reject('DUPLICATE_TOOL_ID');
        if (!this.context.toolNames.some((tool) => tool.wireName === content.name))
          reject('ANTHROPIC_UNKNOWN_TOOL');
        if (this.blocks.filter((block) => block.content.type === 'tool_use').length >= 32)
          reject('INVALID_TOOLS');
        this.ids.add(content.id);
      }
      this.blocks.push({
        content,
        open: true,
        json: '',
        hasJsonDelta: false,
        invalid: null,
        invalidDiagnostic: null,
      });
      if (content.type === 'text') return this.publicAppend(index, content.text as string);
      return;
    }
    const block = this.blocks[index];
    if (!block?.open) reject('ANTHROPIC_INVALID_EVENT_ORDER');
    if (event.type === 'content_block_delta') {
      if (!object(event.delta) || !nonempty(event.delta.type)) reject('INVALID_ANTHROPIC_EVENT');
      const delta = event.delta;
      if (
        delta.type === 'text_delta' &&
        block.content.type === 'text' &&
        typeof delta.text === 'string'
      ) {
        block.content.text = (block.content.text as string) + delta.text;
        return this.publicAppend(index, delta.text);
      } else if (
        delta.type === 'thinking_delta' &&
        block.content.type === 'thinking' &&
        typeof delta.thinking === 'string'
      )
        block.content.thinking = (block.content.thinking as string) + delta.thinking;
      else if (
        delta.type === 'signature_delta' &&
        block.content.type === 'thinking' &&
        typeof delta.signature === 'string'
      )
        block.content.signature = ((block.content.signature as string) ?? '') + delta.signature;
      else if (
        delta.type === 'input_json_delta' &&
        (block.content.type === 'tool_use' || block.content.type === 'server_tool_use') &&
        typeof delta.partial_json === 'string'
      ) {
        if (Object.keys((block.content.input as Record<string, Json>) ?? {}).length)
          reject('ANTHROPIC_TOOL_INPUT_CHANGED');
        block.json += delta.partial_json;
        if (delta.partial_json.length > 0) block.hasJsonDelta = true;
        if (block.json.length > 1_000_000) reject('EVENT_TOO_LARGE');
      } else if (
        delta.type === 'citations_delta' &&
        block.content.type === 'text' &&
        object(delta.citation)
      ) {
        if (block.content.citations !== undefined && !Array.isArray(block.content.citations))
          reject('INVALID_ANTHROPIC_CONTENT_BLOCK');
        block.content.citations = [
          ...((block.content.citations as Json[]) ?? []),
          structuredClone(delta.citation),
        ];
      } else if (knownDeltaTypes.has(String(delta.type))) {
        reject('ANTHROPIC_UNSUPPORTED_CONTENT_DELTA');
      }
      return;
    }
    block.open = false;
    if (block.content.type === 'thinking' && !nonempty(block.content.signature))
      block.invalid = 'ANTHROPIC_INCOMPLETE_THINKING';
    if (block.content.type === 'tool_use' || block.content.type === 'server_tool_use') {
      if (block.hasJsonDelta) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(block.json);
        } catch (error) {
          block.invalid = 'INVALID_TOOL_ARGUMENTS';
          block.invalidDiagnostic = this.toolArgumentDiagnostic(
            index,
            block.content,
            'tool_json_parse',
            block.json.length,
            true,
            jsonParseOffset(error)
          );
          return;
        }
        if (!object(parsed) || !isJson(parsed)) {
          block.invalid = 'INVALID_TOOL_ARGUMENTS';
          block.invalidDiagnostic = this.toolArgumentDiagnostic(
            index,
            block.content,
            'tool_json_shape',
            block.json.length,
            true
          );
          return;
        }
        block.content.input = structuredClone(parsed);
      }
      if (block.content.type === 'server_tool_use') return;
      const tool = this.context.toolNames.find((item) => item.wireName === block.content.name)!;
      this.calls.push({
        id: block.content.id as string,
        name: tool.name,
        arguments: structuredClone(block.content.input as Record<string, Json>),
      });
      this.pending.push({
        id: block.content.id as string,
        name: tool.name,
        wireName: tool.wireName,
        index,
      });
    }
  }
  private publicAppend(index: number, text: string): ProviderTextUpdate {
    if (!text) return;
    this.publicLength += text.length;
    if (index < this.publicTail) return this.publicText();
    this.publicTail = index;
    return { text, offset: this.publicLength };
  }
  publicText(): string {
    const text = this.blocks
      .filter((block) => block.content.type === 'text')
      .map((block) => block.content.text as string)
      .join('');
    const citations =
      this.stopped && this.context.webSearch && this.context.inlineCitations !== false
        ? this.blocks.flatMap((block) =>
            Array.isArray(block.content.citations)
              ? block.content.citations.filter(
                  (item) => object(item) && item.type === 'web_search_result_location'
                )
              : []
          )
        : [];
    return text + webCitationLinks(citations);
  }
  isTerminal(): boolean {
    return this.stopped;
  }
  snapshot(): ProviderResult {
    const text = this.publicText();
    const searchPaused =
      this.stopped &&
      this.stopReason === 'pause_turn' &&
      this.context.webSearch === true &&
      !this.fault &&
      !this.explicitRefusal &&
      !this.searchError &&
      !this.calls.length &&
      this.blocks.length > 0;
    let status: ProviderResult['status'] = text || this.blocks.length ? 'partial' : 'error';
    let error: ProviderResult['error'] = this.fault
      ? {
          code: this.fault,
          ...(this.faultDiagnostic
            ? { toolArgumentDiagnostic: structuredClone(this.faultDiagnostic) }
            : {}),
        }
      : null;
    let refusal: string | null = null;
    if (!this.fault && this.stopped) {
      if (this.stopReason === 'refusal' || this.explicitRefusal) {
        status = 'refused';
        refusal = 'ANTHROPIC_REFUSAL';
      } else if (this.stopReason === 'tool_use') status = 'tool_calls';
      else if (
        this.stopReason === 'end_turn' ||
        (this.stopReason === 'stop_sequence' &&
          this.stopSequence !== null &&
          this.context.stopSequences.includes(this.stopSequence)) ||
        (this.stopReason !== null && !knownNonCompletionReasons.has(this.stopReason))
      ) {
        if (text.trim()) status = 'completed';
        else {
          status = 'error';
          error = { code: 'EMPTY_COMPLETION' };
        }
      } else {
        status = 'partial';
        error = {
          code:
            this.stopReason === 'max_tokens'
              ? 'MAX_TOKENS'
              : this.stopReason === 'model_context_window_exceeded'
                ? 'CONTEXT_WINDOW_EXCEEDED'
                : this.stopReason === 'pause_turn'
                  ? 'ANTHROPIC_PAUSE_TURN'
                  : 'ANTHROPIC_STOP_SEQUENCE',
        };
      }
    }
    const messages = this.blocks.length
      ? [
          ...this.context.messages,
          { role: 'assistant', content: this.blocks.map((block) => block.content) },
        ]
      : this.context.messages;
    const searchBlocks = messages.flatMap((message) =>
      object(message) && message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter(object)
        : []
    );
    const searchResults = searchBlocks.filter(
      (block) => block.type === 'web_search_tool_result' && Array.isArray(block.content)
    );
    const citations = searchBlocks.flatMap((block) =>
      Array.isArray(block.citations) ? block.citations : []
    );
    if (
      this.searchError &&
      this.stopped &&
      (!error || error.code === 'EMPTY_COMPLETION') &&
      status !== 'refused'
    ) {
      status = text ? 'partial' : 'error';
      error = { code: 'ANTHROPIC_WEB_SEARCH_ERROR' };
    }
    const { stateHash: _stateHash, ...base } = this.context;
    return structuredClone({
      ...(this.context.webSearch
        ? {
            webSearch: {
              performed: searchResults.length > 0,
              sources: webSearchSources([
                ...citations,
                ...searchResults.flatMap((block) => block.content as Json[]),
              ]),
              queries: searchBlocks.flatMap((block) =>
                block.type === 'server_tool_use' &&
                block.name === 'web_search' &&
                object(block.input) &&
                typeof block.input.query === 'string'
                  ? [block.input.query]
                  : []
              ),
            },
          }
        : {}),
      ...(searchPaused ? { continuation: 'web-search-pause' } : {}),
      status,
      text,
      toolCalls: status === 'tool_calls' ? this.calls : [],
      refusal,
      error: searchPaused ? null : error,
      usage: this.observedUsage,
      opaqueState: seal({
        ...base,
        ...(searchPaused ? { webSearchPaused: true } : {}),
        phase: status,
        messages,
        pending: status === 'tool_calls' ? this.pending : [],
        usedIds: [...this.ids],
      }),
    }) as ProviderResult;
  }
  finish(): ProviderResult {
    if (this.fault) reject(this.fault, this.faultDiagnostic ?? undefined);
    if (!this.stopped) {
      this.fault = 'UNEXPECTED_EOF';
      reject(this.fault);
    }
    return this.snapshot();
  }
}

export function decodeAnthropicMessage(value: unknown, context: AnthropicTurn): ProviderResult {
  const message = copy(value, 'INVALID_ANTHROPIC_EVENT');
  if (
    !object(message) ||
    message.type !== 'message' ||
    message.role !== 'assistant' ||
    !nonempty(message.id) ||
    !Array.isArray(message.content) ||
    !nonempty(message.stop_reason)
  )
    reject('INVALID_ANTHROPIC_EVENT');
  const decoder = new AnthropicDecoder(context);
  decoder.accept({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, stop_sequence: null },
  });
  for (const [index, block] of message.content.entries()) {
    decoder.accept({ type: 'content_block_start', index, content_block: block });
    decoder.accept({ type: 'content_block_stop', index });
  }
  decoder.accept({
    type: 'message_delta',
    delta: {
      stop_reason: message.stop_reason,
      stop_sequence: message.stop_sequence ?? null,
      ...(message.stop_details === undefined ? {} : { stop_details: message.stop_details }),
    },
  });
  decoder.accept({ type: 'message_stop' });
  return decoder.finish();
}

export function diagnosticAnthropicBody(value: Json): Json {
  if (Array.isArray(value)) return value.map(diagnosticAnthropicBody);
  if (!object(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /^(signature|thoughtSignature|thought_signature)$/iu.test(key)
        ? '[provider signature withheld]'
        : (value.type === 'thinking' && key === 'thinking') ||
            (value.type === 'redacted_thinking' && key === 'data')
          ? '[provider thinking withheld]'
          : diagnosticAnthropicBody(item),
    ])
  );
}
