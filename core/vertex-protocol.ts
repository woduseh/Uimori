import {
  GEMINI_SAFETY_CATEGORIES,
  type GeminiSafetyCategory,
  type GeminiSafetyThreshold,
} from './gemini-safety.js';
import { helperWebSearchCapability } from './helper-web-search.js';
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
import type { Json, ProviderRequest } from './transport.js';
import {
  copyVertexJson,
  hashVertexJson,
  isJsonObject,
  isNonEmptyString,
  normalizeGeminiRefusalCode,
  readVertexTurn,
  rejectVertex,
  sealVertexTurn,
  VERTEX_TURN_VERSION,
  VertexDecoder,
  VertexProtocolError,
  vertexThoughtEvent,
  vertexThoughtText,
  type VertexTurn,
} from './vertex-decoder.js';

export {
  normalizeGeminiRefusalCode,
  VertexDecoder,
  VertexProtocolError,
  vertexThoughtEvent,
  vertexThoughtText,
  type VertexTurn,
};

const GEMINI_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;

const SAFETY_CATEGORY_MAP: Record<GeminiSafetyCategory, string> = {
  HARM_CATEGORY_HARASSMENT: 'harassment',
  HARM_CATEGORY_HATE_SPEECH: 'hate_speech',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: 'sexually_explicit',
  HARM_CATEGORY_DANGEROUS_CONTENT: 'dangerous_content',
  HARM_CATEGORY_JAILBREAK: 'jailbreak',
};

// https://aistudio.google.com/docs/safety-settings (2026-12-08):
// Interactions API SafetySetting.threshold supports only off, block_only_high,
// block_medium_and_above, and block_low_and_above; legacy BLOCK_NONE maps to off.
const SAFETY_THRESHOLD_MAP: Record<GeminiSafetyThreshold, string> = {
  OFF: 'off',
  BLOCK_NONE: 'off',
  BLOCK_ONLY_HIGH: 'block_only_high',
  BLOCK_MEDIUM_AND_ABOVE: 'block_medium_and_above',
  BLOCK_LOW_AND_ABOVE: 'block_low_and_above',
};

function buildFunctionResultValue(value: Json, images: Json[]): Json {
  if (images.length) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return [{ type: 'text', text }, ...images];
  }
  return isJsonObject(value) ? value : { output: value };
}

export function encodeVertex(
  request: ProviderRequest,
  protocol: Extract<ProviderProtocol, 'vertex-gemini-v1' | 'google-gemini-v1'> = 'vertex-gemini-v1',
  options: { executionMode?: ModelExecutionMode } = {}
): { body: Json; context: VertexTurn; messageMetadata?: NativeMessageMetadata } {
  const deferred = options.executionMode === 'batch';
  if (deferred && protocol !== 'vertex-gemini-v1')
    rejectVertex('VERTEX_DEFERRED_PROTOCOL_REQUIRED');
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
    rejectVertex('INVALID_WEB_SEARCH');
  const modelId = request.modelId.replace(/^models\//u, '');
  if (!GEMINI_MODEL_ID_RE.test(modelId)) rejectVertex('INVALID_GEMINI_MODEL_ID');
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
    rejectVertex(`${gemini4}_THINKING_LEVEL_UNSUPPORTED`);
  if (gemini4 && (generation?.maxOutputTokens ?? 65_536) > 65_536)
    rejectVertex(`${gemini4}_LONG_DECODE_UNSUPPORTED`);
  const maxOutputTokens =
    generation?.maxOutputTokens ?? modelCapability(protocol, modelId)?.maxOutputTokens ?? 8192;
  const { results: rawResults, ...input } = request.input;
  const results = copyVertexJson(rawResults ?? [], 'TOOL_RESULT_MISMATCH');
  if (!Array.isArray(results)) rejectVertex('TOOL_RESULT_MISMATCH');
  const plan = planNativeMessages(request, protocol);
  const bootstrap = copyVertexJson(request.bootstrap ?? [], 'INVALID_BOOTSTRAP');
  if (!Array.isArray(bootstrap)) rejectVertex('INVALID_BOOTSTRAP');

  const leadingSystemTexts: string[] = [];
  const leadingSystemExtras: Json[] = [];
  for (const part of plan?.system ?? []) {
    if (isJsonObject(part) && part.type === 'text' && typeof part.text === 'string') {
      leadingSystemTexts.push(part.text);
    } else {
      leadingSystemExtras.push(structuredClone(part));
    }
  }
  const plannedSteps: Json[] = plan ? structuredClone(plan.messages) : [];
  if (leadingSystemExtras.length) {
    const first = plannedSteps[0];
    if (isJsonObject(first) && first.type === 'user_input' && Array.isArray(first.content)) {
      first.content = [...leadingSystemExtras, ...first.content];
    } else {
      plannedSteps.unshift({ type: 'user_input', content: leadingSystemExtras });
    }
  }
  const initialSteps: Json[] = plan
    ? plannedSteps
    : [
        {
          type: 'user_input',
          content: requestDataBlocks(input, request.role).map((text) => ({ type: 'text', text })),
        },
      ];

  const bindingHash = hashVertexJson(
    copyVertexJson(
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
    const previous = readVertexTurn(
      copyVertexJson(request.opaqueState, 'INVALID_VERTEX_CONTINUATION')
    );
    if (previous.modelId !== modelId || previous.bindingHash !== bindingHash)
      rejectVertex('VERTEX_CONTINUATION_MISMATCH');
    if (
      previous.phase !== 'tool_calls' ||
      !previous.pending.length ||
      results.length !== previous.completedResultCount + previous.pending.length
    )
      rejectVertex('TOOL_RESULT_MISMATCH');
    if (
      hashVertexJson(results.slice(0, previous.completedResultCount)) !==
      previous.completedResultsHash
    )
      rejectVertex('TOOL_RESULT_MISMATCH');
    const fresh = results.slice(previous.completedResultCount);
    const indexed = new Map<string, Record<string, Json>>();
    for (const result of fresh) {
      if (
        !isJsonObject(result) ||
        !isNonEmptyString(result.callId) ||
        !isNonEmptyString(result.name) ||
        !Object.hasOwn(result, 'result') ||
        indexed.has(result.callId)
      )
        rejectVertex('TOOL_RESULT_MISMATCH');
      indexed.set(result.callId, result);
    }
    const responses = previous.pending.map((call) => {
      if (
        !isNonEmptyString(call.hostId) ||
        !isNonEmptyString(call.name) ||
        !Number.isSafeInteger(call.stepIndex)
      )
        rejectVertex('INVALID_VERTEX_CONTINUATION');
      const step = previous.steps[call.stepIndex];
      if (
        !isJsonObject(step) ||
        step.type !== 'function_call' ||
        step.name !== call.name ||
        (call.providerId !== undefined && step.id !== call.providerId)
      )
        rejectVertex('INVALID_VERTEX_CONTINUATION');
      const result = indexed.get(call.hostId);
      if (!result || result.name !== call.name) rejectVertex('TOOL_RESULT_MISMATCH');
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
    if (results.length) rejectVertex('VERTEX_CONTINUATION_REQUIRED');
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
      !isJsonObject(tool.inputSchema)
    )
      rejectVertex('INVALID_TOOLS');
    names.add(tool.name);
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: copyVertexJson(tool.inputSchema, 'INVALID_TOOLS'),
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
      rejectVertex(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
    }
  }
  const finalBody = mergeProviderOptionsBody(body, request.providerOptions, ['input']);

  return {
    body: copyVertexJson(finalBody, 'INVALID_VERTEX_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan),
    context: sealVertexTurn({
      version: VERTEX_TURN_VERSION,
      ...(request.webSearch ? { webSearch: true as const } : {}),
      ...(request.input.controls.inlineCitations === false
        ? { inlineCitations: false as const }
        : {}),
      modelId,
      bindingHash,
      phase: 'request',
      steps: structuredClone(steps),
      completedResultCount: results.length,
      completedResultsHash: hashVertexJson(results),
      pending: [],
      usedIds: [...usedIds],
    }),
  };
}

export function diagnosticVertexBody(body: Json): Json {
  if (Array.isArray(body)) return body.map(diagnosticVertexBody);
  if (!isJsonObject(body)) return body;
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
