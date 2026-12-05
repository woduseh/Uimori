import { toolImageParts } from './provider-image-reference.js';
import { canonicalJson as canonical } from './canonical-json.js';
import { GEMINI_SAFETY_CATEGORIES } from './gemini-safety.js';
import {
  helperWebSearchCapability,
  webCitationLinks,
  webSearchSources,
  type ProviderWebSearch,
} from './helper-web-search.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import { createHash } from 'node:crypto';
import { TRANSLATION_FORMAT_INSTRUCTION } from './provider-format.js';
import { modelCapability, validateModelOptions } from './model-capabilities.js';
import {
  mergeProviderOptionsBody,
  ProviderOptionsError,
  validateProviderOptions,
} from './provider-options.js';
import type { ProviderProtocol } from './product.js';
import type {
  Json,
  ProviderRequest,
  ProviderResult,
  ProviderToolCall,
  ProviderUsage,
} from './transport.js';
import {
  continuationInputText,
  jsonRequestHostInstruction,
  nativeHostInstruction,
  nativeMessageMetadata,
  requestDataBlocks,
  planNativeMessages,
  type NativeMessageMetadata,
} from './provider-messages.js';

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
const VERSION = 'vertex-gemini-turn-v2' as const;
type PendingCall = { hostId: string; name: string; partIndex: number; providerId?: string };
export type VertexTurn = {
  version: typeof VERSION;
  webSearch?: true;
  inlineCitations?: false;
  modelId: string;
  bindingHash: string;
  phase: 'request' | ProviderResult['status'];
  contents: Json[];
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
    !Array.isArray(value.contents) ||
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

export function encodeVertex(
  request: ProviderRequest,
  protocol: Extract<ProviderProtocol, 'vertex-gemini-v1' | 'google-gemini-v1'> = 'vertex-gemini-v1'
): { body: Json; context: VertexTurn; messageMetadata?: NativeMessageMetadata } {
  if (
    request.webSearch !== undefined &&
    (request.webSearch !== true ||
      !(
        (request.role === 'main' &&
          (request.input.controls.purpose === 'story-guide' ||
            request.input.controls.purpose === 'story-guide-cards')) ||
        (request.role === 'helper' &&
          helperWebSearchCapability(protocol, request.modelId).mode === 'separate')
      ))
  )
    reject('INVALID_WEB_SEARCH');
  // https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/grounding/grounding-with-google-search#considerations
  // (2026-11-23): generateContent cannot combine googleSearch with function declarations.
  // The helper uses an independent search-only request; Interactions API combinations are
  // a different protocol and are not encoded here.
  if (
    request.webSearch &&
    (request.stable.tools.length || (request.toolChoice && request.toolChoice !== 'none'))
  )
    reject('GEMINI_SEARCH_TOOL_COMBINATION_UNSUPPORTED');
  const continuationInput = continuationInputText(request);
  const generation = request.generation;
  if (generation) validateModelOptions(generation, protocol);
  // https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-argon#api-rules
  // (2026-11-20): the backend ignores temperature, top_k and top_p, thinking_level MINIMAL
  // returns HTTP 400, and one streamed segment produces up to 65,536 output tokens. The
  // gemini-4-carbon, gemini-4-neon and gemini-4-hydrogen guides state the same.
  const gemini4 =
    request.modelId === 'gemini-4-argon'
      ? 'ARGON'
      : request.modelId === 'gemini-4-carbon'
        ? 'CARBON'
        : request.modelId === 'gemini-4-neon'
          ? 'NEON'
          : request.modelId === 'gemini-4-hydrogen'
            ? 'HYDROGEN'
            : undefined;
  if (gemini4 && generation?.thinkingLevel === 'MINIMAL')
    reject(`${gemini4}_THINKING_LEVEL_UNSUPPORTED`);
  if (gemini4 && (generation?.maxOutputTokens ?? 65_536) > 65_536)
    reject(`${gemini4}_LONG_DECODE_UNSUPPORTED`);
  const maxOutputTokens =
    generation?.maxOutputTokens ??
    modelCapability(protocol, request.modelId)?.maxOutputTokens ??
    8192;
  const { results: rawResults, ...input } = request.input;
  const results = copy(rawResults ?? [], 'TOOL_RESULT_MISMATCH');
  if (!Array.isArray(results)) reject('TOOL_RESULT_MISMATCH');
  const plan = planNativeMessages(request, protocol);
  const bootstrap = copy(request.bootstrap ?? [], 'INVALID_BOOTSTRAP');
  if (!Array.isArray(bootstrap)) reject('INVALID_BOOTSTRAP');
  const initialMessages: Json[] = plan
    ? structuredClone(plan.messages)
    : [{ role: 'user', parts: requestDataBlocks(input, request.role).map((text) => ({ text })) }];
  const bindingHash = hash(
    copy(
      {
        role: request.role,
        ...(request.webSearch ? { webSearch: true } : {}),
        ...(protocol === 'google-gemini-v1' ? { protocol } : {}),
        modelId: request.modelId,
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
  let contents: Json[];
  let usedIds: string[] = [];
  if (request.opaqueState !== undefined && request.opaqueState !== null) {
    const previous = readTurn(copy(request.opaqueState, 'INVALID_VERTEX_CONTINUATION'));
    if (previous.modelId !== request.modelId || previous.bindingHash !== bindingHash)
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
    const modelTurn = previous.contents.at(-1);
    if (!object(modelTurn) || modelTurn.role !== 'model' || !Array.isArray(modelTurn.parts))
      reject('INVALID_VERTEX_CONTINUATION');
    const functionParts = modelTurn.parts.filter(
      (part) => object(part) && Object.hasOwn(part, 'functionCall')
    );
    if (functionParts.length !== previous.pending.length) reject('INVALID_VERTEX_CONTINUATION');
    const responses = previous.pending.map((call) => {
      if (!nonempty(call.hostId) || !nonempty(call.name) || !Number.isSafeInteger(call.partIndex))
        reject('INVALID_VERTEX_CONTINUATION');
      const part = (modelTurn.parts as Json[])[call.partIndex];
      if (
        !object(part) ||
        !object(part.functionCall) ||
        part.functionCall.name !== call.name ||
        part.functionCall.id !== call.providerId
      )
        reject('INVALID_VERTEX_CONTINUATION');
      const result = indexed.get(call.hostId);
      if (!result || result.name !== call.name) reject('TOOL_RESULT_MISMATCH');
      indexed.delete(call.hostId);
      return {
        functionResponse: {
          ...(call.providerId !== undefined ? { id: call.providerId } : {}),
          name: call.name,
          response: object(result.result) ? result.result : { output: result.result },
        },
      };
    });
    contents = [
      ...previous.contents,
      {
        role: 'user',
        // Vertex rejects a tool-response turn when appended text follows functionResponse.
        parts: [
          ...(continuationInput !== undefined ? [{ text: continuationInput }] : []),
          ...previous.pending.flatMap((call) => toolImageParts(request, call.hostId, protocol)),
          ...responses,
        ],
      },
    ];
    usedIds = previous.usedIds;
  } else {
    if (results.length) reject('VERTEX_CONTINUATION_REQUIRED');
    const bootstrapContents: Json[] = (bootstrap as Record<string, Json>[]).flatMap((item) => [
      {
        role: 'model',
        parts: [{ functionCall: { id: item.callId, name: item.name, args: item.args } }],
      },
      {
        role: 'user',
        parts: [
          ...toolImageParts(request, String(item.callId), protocol),
          {
            functionResponse: {
              id: item.callId,
              name: item.name,
              response: object(item.result) ? item.result : { output: item.result },
            },
          },
        ],
      },
    ]);
    contents = [...bootstrapContents, ...initialMessages];
  }
  const names = new Set<string>();
  const declarations = request.stable.tools.map((tool) => {
    if (
      !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/u.test(tool.name) ||
      names.has(tool.name) ||
      !object(tool.inputSchema)
    )
      reject('INVALID_TOOLS');
    names.add(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: copy(tool.inputSchema, 'INVALID_TOOLS'),
    };
  });
  const safetySettings = GEMINI_SAFETY_CATEGORIES.flatMap((category) => {
    const threshold = generation?.safetySettings?.[category];
    return threshold ? [{ category, threshold }] : [];
  });
  const body: Json = {
    ...plan?.options,
    ...(safetySettings.length ? { safetySettings } : {}),
    ...(protocol === 'google-gemini-v1' &&
    generation?.serviceTier &&
    generation.serviceTier !== 'standard'
      ? { service_tier: generation.serviceTier }
      : {}),
    systemInstruction: {
      parts: [
        ...(request.stable.contract === '' ? [] : [{ text: request.stable.contract }]),
        {
          text: plan ? nativeHostInstruction() : jsonRequestHostInstruction(),
        },
        ...(plan?.system ?? []),
        ...(request.role === 'translation'
          ? [
              {
                text: TRANSLATION_FORMAT_INSTRUCTION,
              },
            ]
          : []),
      ],
    },
    ...(declarations.length
      ? {
          tools: [{ functionDeclarations: declarations }],
          ...(protocol === 'vertex-gemini-v1' ||
          (request.toolChoice && request.toolChoice !== 'auto')
            ? {
                toolConfig: {
                  functionCallingConfig: {
                    ...(protocol === 'vertex-gemini-v1'
                      ? { streamFunctionCallArguments: false }
                      : {}),
                    ...(request.toolChoice === 'none'
                      ? { mode: 'NONE' }
                      : request.toolChoice && request.toolChoice !== 'auto'
                        ? { mode: 'ANY', allowedFunctionNames: [request.toolChoice] }
                        : {}),
                  },
                },
              }
            : {}),
        }
      : {}),
    ...(request.webSearch ? { tools: [{ googleSearch: {} }] } : {}),
    generationConfig: {
      maxOutputTokens,
      ...(generation?.thinkingLevel !== undefined || request.thoughtSummary
        ? {
            thinkingConfig: {
              ...(generation?.thinkingLevel !== undefined
                ? { thinkingLevel: generation.thinkingLevel }
                : {}),
              ...(request.thoughtSummary ? { includeThoughts: true } : {}),
            },
          }
        : {}),
      ...(!gemini4 && generation?.temperature !== undefined && generation.temperature !== null
        ? { temperature: generation.temperature }
        : {}),
      ...(!gemini4 && generation?.topP !== undefined ? { topP: generation.topP } : {}),
      ...(generation?.stopSequences !== undefined
        ? { stopSequences: structuredClone(generation.stopSequences) }
        : {}),
    },
    contents,
  };
  if (request.providerOptions !== undefined) {
    try {
      validateProviderOptions(request.providerOptions);
    } catch (error) {
      reject(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
    }
  }
  const finalBody = mergeProviderOptionsBody(body, request.providerOptions, ['contents']);
  return {
    body: copy(finalBody, 'INVALID_VERTEX_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan),
    context: seal({
      version: VERSION,
      ...(request.webSearch ? { webSearch: true as const } : {}),
      ...(request.input.controls.inlineCitations === false
        ? { inlineCitations: false as const }
        : {}),
      modelId: request.modelId,
      bindingHash,
      phase: 'request',
      contents: structuredClone(contents),
      completedResultCount: results.length,
      completedResultsHash: hash(results),
      pending: [],
      usedIds: [...usedIds],
    }),
  };
}

const refusalReasons = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MODEL_ARMOR',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);
const failureReasons = new Set([
  'OTHER',
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'IMAGE_OTHER',
  'NO_IMAGE',
]);
const promptReasons = new Set([
  'SAFETY',
  'OTHER',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'MODEL_ARMOR',
  'IMAGE_SAFETY',
  'JAILBREAK',
]);
function token(value: Json | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    reject('INVALID_USAGE');
  return value;
}
function usage(raw: Json): ProviderUsage {
  if (!object(raw)) reject('INVALID_USAGE');
  for (const field of [
    'promptTokenCount',
    'candidatesTokenCount',
    'thoughtsTokenCount',
    'totalTokenCount',
    'toolUsePromptTokenCount',
    'cachedContentTokenCount',
  ])
    token(raw[field]);
  const candidates = token(raw.candidatesTokenCount);
  const thoughts = token(raw.thoughtsTokenCount);
  const outputTokens =
    candidates === null && thoughts === null ? null : (candidates ?? 0) + (thoughts ?? 0);
  if (outputTokens !== null && !Number.isSafeInteger(outputTokens)) reject('INVALID_USAGE');
  return {
    inputTokens: token(raw.promptTokenCount),
    outputTokens,
    costUsd: null,
    raw: structuredClone(raw),
    priceRevision: null,
  };
}

export function vertexThoughtText(event: unknown): string {
  const candidates = (event as { candidates?: unknown } | null)?.candidates;
  const parts = Array.isArray(candidates)
    ? (candidates[0] as { content?: { parts?: unknown } } | null)?.content?.parts
    : undefined;
  return Array.isArray(parts)
    ? parts
        .map((part) => {
          const value = part as { thought?: unknown; text?: unknown } | null;
          return value?.thought === true && typeof value.text === 'string' ? value.text : '';
        })
        .join('')
    : '';
}

export class VertexDecoder {
  private readonly context: VertexTurn;
  private readonly parts: Json[] = [];
  private readonly contentMetadata: Record<string, Json> = {};
  private readonly calls: ProviderToolCall[] = [];
  private readonly pending: PendingCall[] = [];
  private readonly ids: Set<string>;
  private readonly groundingChunks: Json[] = [];
  private readonly groundingSupports: Json[] = [];
  private readonly searchQueries = new Set<string>();
  private searchSuggested = false;
  private text = '';
  private eventText = '';
  private finishReason: string | null = null;
  private promptBlock: string | null = null;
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
  private acceptEvent(event: Json): void {
    if (!object(event)) reject('INVALID_VERTEX_EVENT');
    if (event.usageMetadata !== undefined) this.observedUsage = usage(event.usageMetadata);
    if (event.error !== undefined) reject('VERTEX_PROVIDER_ERROR');
    if (event.promptFeedback !== undefined) {
      if (!object(event.promptFeedback)) reject('INVALID_VERTEX_EVENT');
      const reason = event.promptFeedback.blockReason;
      if (reason !== undefined && reason !== 'BLOCKED_REASON_UNSPECIFIED') {
        if (typeof reason !== 'string' || !promptReasons.has(reason))
          reject('VERTEX_UNKNOWN_BLOCK_REASON');
        if (this.promptBlock || (this.finishReason && !refusalReasons.has(this.finishReason)))
          reject('VERTEX_DUPLICATE_TERMINAL');
        this.promptBlock = reason;
      }
    }
    if (event.candidates === undefined) return;
    if (!Array.isArray(event.candidates)) reject('INVALID_VERTEX_EVENT');
    if (event.candidates.length > 1) reject('VERTEX_MULTIPLE_CANDIDATES');
    for (const candidate of event.candidates) {
      if (!object(candidate) || (candidate.index !== undefined && candidate.index !== 0))
        reject('VERTEX_MULTIPLE_CANDIDATES');
      if (this.promptBlock) {
        const candidateParts =
          object(candidate.content) && Array.isArray(candidate.content.parts)
            ? candidate.content.parts
            : [];
        const candidateFinish = candidate.finishReason;
        const benignRefusalCompanion =
          candidateParts.length === 0 &&
          (candidateFinish === undefined ||
            (typeof candidateFinish === 'string' && refusalReasons.has(candidateFinish)));
        if (!benignRefusalCompanion) reject('VERTEX_DUPLICATE_TERMINAL');
        continue;
      }
      if (this.context.webSearch && candidate.groundingMetadata !== undefined)
        this.acceptGrounding(candidate.groundingMetadata);
      if (candidate.content !== undefined) {
        if (
          !object(candidate.content) ||
          (candidate.content.role !== undefined && candidate.content.role !== 'model') ||
          (candidate.content.parts !== undefined && !Array.isArray(candidate.content.parts))
        )
          reject('INVALID_VERTEX_EVENT');
        const parts = candidate.content.parts ?? [];
        if (this.finishReason && (parts as Json[]).length) reject('VERTEX_EVENT_AFTER_FINISH');
        for (const [key, value] of Object.entries(candidate.content))
          if (key !== 'parts' && key !== 'role') this.contentMetadata[key] = value;
        for (const part of parts as Json[]) this.acceptPart(part);
      }
      if (candidate.finishReason !== undefined) {
        if (this.finishReason) reject('VERTEX_DUPLICATE_TERMINAL');
        const reason = candidate.finishReason;
        if (typeof reason !== 'string' || !reason.trim()) reject('INVALID_VERTEX_EVENT');
        this.finishReason = reason;
      }
    }
  }
  private acceptGrounding(metadata: Json): void {
    if (!object(metadata)) reject('INVALID_VERTEX_EVENT');
    for (const field of ['groundingChunks', 'groundingSupports', 'webSearchQueries'])
      if (metadata[field] !== undefined && !Array.isArray(metadata[field]))
        reject('INVALID_VERTEX_EVENT');
    this.groundingChunks.push(...((metadata.groundingChunks as Json[] | undefined) ?? []));
    this.groundingSupports.push(...((metadata.groundingSupports as Json[] | undefined) ?? []));
    for (const query of (metadata.webSearchQueries as Json[] | undefined) ?? [])
      if (typeof query === 'string' && query.trim()) this.searchQueries.add(query);
    if (
      object(metadata.searchEntryPoint) &&
      typeof metadata.searchEntryPoint.renderedContent === 'string' &&
      metadata.searchEntryPoint.renderedContent.trim()
    )
      this.searchSuggested = true;
  }
  private searchSources(chunks = this.groundingChunks): ProviderWebSearch['sources'] {
    return webSearchSources(
      chunks.flatMap((chunk) =>
        object(chunk) && object(chunk.web)
          ? [{ url: chunk.web.uri ?? null, title: chunk.web.title ?? null }]
          : []
      )
    );
  }
  private groundedText(): string {
    if (!this.context.webSearch || this.context.inlineCitations === false) return this.text;
    const insertions = new Map<number, Json[]>();
    for (const support of this.groundingSupports) {
      if (
        !object(support) ||
        !object(support.segment) ||
        !nonempty(support.segment.text) ||
        !Array.isArray(support.groundingChunkIndices)
      )
        continue;
      const segment = support.segment.text;
      const start = this.text.indexOf(segment);
      // https://aistudio.google.com/api-reference/generate-content#Resource:Candidate (2026-11-20):
      // groundingSupports segment startIndex and endIndex are measured in bytes from the Part start.
      if (start < 0 || start !== this.text.lastIndexOf(segment)) continue;
      const end = start + segment.length;
      const chunks = support.groundingChunkIndices.flatMap((index) =>
        typeof index === 'number' &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        this.groundingChunks[index] !== undefined
          ? [this.groundingChunks[index]]
          : []
      );
      insertions.set(end, [...(insertions.get(end) ?? []), ...this.searchSources(chunks)]);
    }
    let text = this.text;
    for (const [end, sources] of [...insertions].sort(([a], [b]) => b - a)) {
      const links = webCitationLinks(sources).trim().replaceAll('\n', ' ');
      if (links) text = text.slice(0, end) + ' ' + links + text.slice(end);
    }
    return text;
  }
  private acceptPart(part: Json): void {
    if (
      !object(part) ||
      (part.thought !== undefined && typeof part.thought !== 'boolean') ||
      (part.text !== undefined && typeof part.text !== 'string') ||
      (part.thoughtSignature !== undefined && typeof part.thoughtSignature !== 'string')
    )
      reject('INVALID_VERTEX_EVENT');
    if (
      [
        'text',
        'inlineData',
        'fileData',
        'functionCall',
        'functionResponse',
        'executableCode',
        'codeExecutionResult',
      ].filter((key) => Object.hasOwn(part, key)).length > 1
    )
      reject('INVALID_VERTEX_PART');
    if (this.thoughtSummary && part.thought === true && part.thoughtSignature === undefined) return;
    const partIndex = this.parts.length;
    this.parts.push(structuredClone(part));
    if (typeof part.text === 'string' && part.thought !== true) {
      this.text += part.text;
      this.eventText += part.text;
    }
    if (part.functionCall === undefined) return;
    const call = part.functionCall;
    if (!object(call)) reject('INVALID_TOOL_ARGUMENTS');
    if (
      Object.hasOwn(call, 'partialArgs') ||
      (call.willContinue !== undefined && call.willContinue !== false)
    )
      reject('VERTEX_STREAMED_TOOL_ARGUMENTS_UNSUPPORTED');
    const args = call.args === undefined ? {} : call.args;
    if (!nonempty(call.name) || (call.id !== undefined && !nonempty(call.id)) || !object(args))
      reject('INVALID_TOOL_ARGUMENTS');
    if (this.calls.length >= 32) reject('INVALID_TOOLS');
    const id =
      typeof call.id === 'string'
        ? call.id
        : `vertex-host-${this.context.bindingHash.slice(0, 16)}-${this.context.contents.length}-${partIndex}`;
    if (this.ids.has(id)) reject('DUPLICATE_TOOL_ID');
    this.ids.add(id);
    this.calls.push({ id, name: call.name, arguments: structuredClone(args) });
    this.pending.push({
      hostId: id,
      name: call.name,
      partIndex,
      ...(typeof call.id === 'string' ? { providerId: call.id } : {}),
    });
  }
  publicText(): string {
    return this.groundedText();
  }
  snapshot(): ProviderResult {
    let status: ProviderResult['status'] = this.text || this.parts.length ? 'partial' : 'error';
    let error: { code: string } | null = this.fault ? { code: this.fault } : null;
    let refusal: string | null = this.promptBlock;
    if (!this.fault) {
      if (this.promptBlock) status = 'refused';
      else if (this.finishReason === 'STOP') {
        if (this.calls.length) status = 'tool_calls';
        else if (this.text.trim()) status = 'completed';
        else {
          status = 'error';
          error = { code: 'EMPTY_COMPLETION' };
        }
      } else if (this.finishReason === 'MAX_TOKENS') {
        status = 'partial';
        error = { code: 'MAX_TOKENS' };
      } else if (this.finishReason && refusalReasons.has(this.finishReason)) {
        status = 'refused';
        refusal = this.finishReason;
      } else if (this.finishReason && failureReasons.has(this.finishReason)) {
        status = 'error';
        error = { code: this.finishReason };
      } else if (this.finishReason) {
        if (this.calls.length) status = 'tool_calls';
        else if (this.text.trim()) status = 'completed';
        else {
          status = 'error';
          error = { code: this.finishReason };
        }
      }
    }
    const contents = this.parts.length
      ? [...this.context.contents, { role: 'model', ...this.contentMetadata, parts: this.parts }]
      : this.context.contents;
    const { stateHash: _stateHash, ...base } = this.context;
    const opaqueState = seal({
      ...base,
      phase: status,
      contents,
      pending: this.pending,
      usedIds: [...this.ids],
    });
    return structuredClone({
      status,
      text: this.groundedText(),
      toolCalls: this.calls,
      refusal,
      error,
      usage: this.observedUsage,
      opaqueState,
      ...(this.context.webSearch
        ? {
            webSearch: {
              performed: !!(
                this.searchQueries.size ||
                this.groundingChunks.length ||
                this.searchSuggested
              ),
              sources: this.searchSources(),
              ...(this.searchQueries.size ? { queries: [...this.searchQueries] } : {}),
            },
          }
        : {}),
    }) as ProviderResult;
  }
  finish(): ProviderResult {
    if (this.fault) reject(this.fault);
    if (!this.finishReason && !this.promptBlock) {
      this.fault = 'UNEXPECTED_EOF';
      reject(this.fault);
    }
    return this.snapshot();
  }
}

export function diagnosticVertexBody(body: Json): Json {
  if (Array.isArray(body)) return body.map(diagnosticVertexBody);
  if (!object(body)) return body;
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      /^(thoughtSignature|thought_signature|signature)$/iu.test(key)
        ? '[provider signature withheld]'
        : key === 'text' && body.thought === true
          ? '[provider thought withheld]'
          : diagnosticVertexBody(value),
    ])
  );
}
