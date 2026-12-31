import { toolImageParts } from './provider-image-reference.js';
import { providerToolDescription, providerToolNames } from './provider-tool-names.js';
import { canonicalJson as canonical } from './canonical-json.js';
import {
  STRUCTURED_TRANSLATION_FORMAT_INSTRUCTION,
  TRANSLATION_FORMAT_INSTRUCTION,
  translationJsonSchema,
} from './provider-format.js';
import type { Json, ProviderRequest } from './transport.js';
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
import { webSearchAllowed } from './web-search.js';
import {
  ANTHROPIC_TURN_VERSION,
  copyAnthropicJson,
  hashAnthropicJson,
  isJsonObject,
  isNonEmptyString,
  readAnthropicTurn,
  rejectAnthropic,
  sealAnthropicTurn,
  AnthropicDecoder,
  AnthropicProtocolError,
  decodeAnthropicMessage,
  type AnthropicTurn,
} from './anthropic-decoder.js';

export { AnthropicDecoder, AnthropicProtocolError, decodeAnthropicMessage, type AnthropicTurn };

export function encodeAnthropic(request: ProviderRequest): {
  body: Json;
  context: AnthropicTurn;
  messageMetadata?: NativeMessageMetadata;
} {
  const continuationInput = continuationInputText(request);
  if (request.webSearch !== undefined && (request.webSearch !== true || !webSearchAllowed(request)))
    rejectAnthropic('INVALID_WEB_SEARCH');
  if (
    !isNonEmptyString(request.modelId) ||
    request.modelId.length > 200 ||
    !MODEL_ROLES.includes(request.role)
  )
    rejectAnthropic('INVALID_ANTHROPIC_REQUEST');
  const generation = request.generation;
  if (generation) validateModelOptions(generation, 'anthropic-messages-v1');
  if (request.providerOptions !== undefined) {
    try {
      validateProviderOptions(request.providerOptions);
    } catch (error) {
      rejectAnthropic(error instanceof ProviderOptionsError ? error.code : 'PROVIDER_OPTIONS_JSON');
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
    rejectAnthropic('UNSUPPORTED_MODEL_TOOL_CHOICE');
  const maxTokens = generation?.maxOutputTokens ?? 8192;
  const mode = generation?.thinkingMode;
  const effort = generation?.outputEffort;
  if (
    !Array.isArray(request.stable.tools) ||
    request.stable.tools.length > 128 ||
    typeof request.stable.contract !== 'string'
  )
    rejectAnthropic('INVALID_TOOLS');
  const names = new Set<string>();
  for (const tool of request.stable.tools) {
    if (
      !isNonEmptyString(tool.name) ||
      tool.name.length > 200 ||
      names.has(tool.name) ||
      !isNonEmptyString(tool.description) ||
      !isJsonObject(tool.inputSchema)
    )
      rejectAnthropic('INVALID_TOOLS');
    names.add(tool.name);
  }
  const wireNames = providerToolNames(request.stable.tools.map((tool) => tool.name));
  const toolNames: AnthropicTurn['toolNames'] = request.stable.tools.map((tool, index) => ({
    name: tool.name,
    wireName: wireNames[index],
  }));
  const { results: rawResults, ...input } = request.input;
  let schema: Json | undefined;
  if (structuredTranslation) {
    try {
      schema = translationJsonSchema(input.source);
    } catch {
      rejectAnthropic('INVALID_TRANSLATION_SOURCE');
    }
  }
  const results = copyAnthropicJson(rawResults ?? [], 'TOOL_RESULT_MISMATCH');
  if (!Array.isArray(results)) rejectAnthropic('TOOL_RESULT_MISMATCH');
  const plan = planNativeMessages(request, 'anthropic-messages-v1');
  const directCache = plan ? undefined : planProviderCache(request, 'anthropic-messages-v1');
  const cacheOptions = plan?.options ?? directCache?.options;
  const bootstrap = copyAnthropicJson(request.bootstrap ?? [], 'INVALID_BOOTSTRAP');
  if (!Array.isArray(bootstrap)) rejectAnthropic('INVALID_BOOTSTRAP');
  const bindingHash = hashAnthropicJson(
    copyAnthropicJson(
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
    const previous = readAnthropicTurn(
      copyAnthropicJson(request.opaqueState, 'INVALID_ANTHROPIC_CONTINUATION')
    );
    if (
      previous.modelId !== request.modelId ||
      previous.bindingHash !== bindingHash ||
      canonical(previous.toolNames as unknown as Json) !== canonical(toolNames as unknown as Json)
    )
      rejectAnthropic('ANTHROPIC_CONTINUATION_MISMATCH');
    const paused =
      previous.webSearchPaused === true &&
      previous.webSearch === true &&
      previous.phase === 'partial' &&
      previous.pending.length === 0;
    if (
      (!paused && (previous.phase !== 'tool_calls' || !previous.pending.length)) ||
      results.length !== previous.completedResultCount + previous.pending.length ||
      hashAnthropicJson(results.slice(0, previous.completedResultCount)) !==
        previous.completedResultsHash
    )
      rejectAnthropic('TOOL_RESULT_MISMATCH');
    const fresh = new Map<string, Record<string, Json>>();
    for (const item of results.slice(previous.completedResultCount)) {
      if (
        !isJsonObject(item) ||
        !isNonEmptyString(item.callId) ||
        !isNonEmptyString(item.name) ||
        !Object.hasOwn(item, 'result') ||
        fresh.has(item.callId) ||
        (item.denied !== undefined && typeof item.denied !== 'boolean')
      )
        rejectAnthropic('TOOL_RESULT_MISMATCH');
      fresh.set(item.callId, item);
    }
    const assistant = previous.messages.at(-1);
    if (
      !isJsonObject(assistant) ||
      assistant.role !== 'assistant' ||
      !Array.isArray(assistant.content) ||
      assistant.content.filter((part) => isJsonObject(part) && part.type === 'tool_use').length !==
        previous.pending.length
    )
      rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
    const responses = previous.pending.map((call) => {
      if (
        !isNonEmptyString(call.id) ||
        !isNonEmptyString(call.name) ||
        !isNonEmptyString(call.wireName) ||
        !Number.isSafeInteger(call.index)
      )
        rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
      const part = (assistant.content as Json[])[call.index];
      if (
        !isJsonObject(part) ||
        part.type !== 'tool_use' ||
        part.id !== call.id ||
        part.name !== call.wireName ||
        !isJsonObject(part.input)
      )
        rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
      const item = fresh.get(call.id);
      if (!item || item.name !== call.name) rejectAnthropic('TOOL_RESULT_MISMATCH');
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
    if (results.length) rejectAnthropic('ANTHROPIC_CONTINUATION_REQUIRED');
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
              input_schema: copyAnthropicJson(tool.inputSchema, 'INVALID_TOOLS'),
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
    body: copyAnthropicJson(finalBody, 'INVALID_ANTHROPIC_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan, wireBlockMap),
    context: sealAnthropicTurn({
      version: ANTHROPIC_TURN_VERSION,
      ...(request.webSearch ? { webSearch: true as const } : {}),
      ...(request.input.controls.inlineCitations === false
        ? { inlineCitations: false as const }
        : {}),
      modelId: request.modelId,
      bindingHash,
      phase: 'request',
      messages: structuredClone(messages),
      completedResultCount: results.length,
      completedResultsHash: hashAnthropicJson(results),
      pending: [],
      usedIds: [...usedIds],
      toolNames,
      stopSequences: structuredClone(generation?.stopSequences ?? []),
    }),
  };
}

export function diagnosticAnthropicBody(value: Json): Json {
  if (Array.isArray(value)) return value.map(diagnosticAnthropicBody);
  if (!isJsonObject(value)) return value;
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
