import { toolImageParts } from './provider-image-reference.js';
import { mergeProviderOptionsBody } from './provider-options.js';
import { providerToolDescription } from './provider-tool-names.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import { OpenAIProtocolError, openAIProtocol, type OpenAITurn } from './openai-protocol.js';
import type { Json, ProviderRequest, ProviderResult, ProviderToolCall } from './transport.js';
import {
  nativeMessageMetadata,
  refineChatWireBlockMap,
  requestDataBlocks,
  type NativeMessageMetadata,
} from './provider-messages.js';
export { OpenAIProtocolError as OpenAIChatProtocolError } from './openai-protocol.js';
const {
  hash,
  object,
  nonempty,
  copy,
  canonical,
  seal,
  prepare,
  toolCall,
  readUsage,
  empty,
  withState,
  diagnostic,
} = openAIProtocol;
function reject(code: string): never {
  throw new OpenAIProtocolError(code);
}

function vercelProviderOptions(request: ProviderRequest): Json | undefined {
  const generation = request.generation;
  const base = request.providerOptions
    ? (copy(request.providerOptions, 'PROVIDER_OPTIONS_JSON') as Record<string, Json>)
    : {};
  const mergeNamespace = (name: string, automatic: Record<string, Json>) => {
    if (!Object.keys(automatic).length) return;
    const current = object(base[name]) ? (base[name] as Record<string, Json>) : undefined;
    base[name] = current ? { ...automatic, ...current } : automatic;
  };
  if (generation) {
    mergeNamespace('openai', {
      ...(generation.verbosity !== undefined ? { textVerbosity: generation.verbosity } : {}),
    });

    mergeNamespace('anthropic', {
      ...(generation.outputEffort !== undefined ? { effort: generation.outputEffort } : {}),
      ...(generation.thinkingMode !== undefined
        ? { thinking: { type: generation.thinkingMode } }
        : {}),
    });

    if (generation.thinkingLevel !== undefined) {
      // https://vercel.com/docs/ai-gateway/models-and-providers/reasoning/google (2026-11-20): Gemini
      // is served by both Google AI and Vertex with the same thinking configuration, under
      // providerOptions.google or providerOptions.vertex.
      for (const provider of ['google', 'vertex']) {
        mergeNamespace(provider, {
          thinkingConfig: { thinkingLevel: generation.thinkingLevel.toLowerCase() },
        });
      }
    }
  }
  return Object.keys(base).length ? base : undefined;
}

export function encodeChat(
  request: ProviderRequest,
  protocol: 'openai-chat-v1' | 'vercel-chat-v1' | 'deepseek-chat-v1' = 'openai-chat-v1'
): { body: Json; context: OpenAITurn; messageMetadata?: NativeMessageMetadata } {
  const prepared = prepare(request, 'openai-chat-turn-v2', protocol);
  const gatewayOptions = protocol === 'vercel-chat-v1' ? vercelProviderOptions(request) : undefined;
  const deepseek = protocol === 'deepseek-chat-v1';
  const { generation, aliases, schema, previous, fresh, plan, bootstrap, continuationInput } =
    prepared;
  const bootstrapMessages: Json[] = [];
  const bootstrapKinds: ('bootstrap.call' | 'bootstrap.result' | 'bootstrap.image')[] = [];
  for (const item of bootstrap as Record<string, Json>[]) {
    const name = aliases.find((alias) => alias.name === item.name)?.providerName ?? item.name;
    bootstrapMessages.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: item.callId,
            type: 'function',
            function: { name, arguments: JSON.stringify(item.args) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: item.callId,
        content: JSON.stringify(item.result),
        name,
      }
    );
    bootstrapKinds.push('bootstrap.call', 'bootstrap.result');
    const images = toolImageParts(request, String(item.callId), protocol);
    if (images.length) {
      bootstrapMessages.push({ role: 'user', content: images });
      bootstrapKinds.push('bootstrap.image');
    }
  }
  const dataBlocks = !previous && !plan ? requestDataBlocks(prepared.wireInput, request.role) : [];
  const messages: Json[] = previous
    ? [
        ...previous.input,
        ...previous.pending.map((call, index) => ({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(fresh[index].result),
        })),
      ]
    : [
        { role: 'system', content: prepared.instructions },
        ...bootstrapMessages,
        ...(plan
          ? structuredClone(plan.messages)
          : [
              {
                role: 'user',
                content:
                  dataBlocks.length > 1
                    ? dataBlocks.map((text) => ({ type: 'text', text }))
                    : dataBlocks[0],
              },
            ]),
      ];
  if (previous)
    for (const call of previous.pending) {
      const images = toolImageParts(request, call.id, protocol);
      if (images.length) messages.push({ role: 'user', content: images });
    }
  if (continuationInput !== undefined) messages.push({ role: 'user', content: continuationInput });
  const flattenedOffsets = new Map<number, { start: number; end: number }[]>();
  if (deepseek || protocol === 'vercel-chat-v1') {
    const joiner = plan?.capabilityVersion === 'semantic-ir-2026-12' ? '\n\n' : '';
    for (const [messageIndex, message] of messages.entries()) {
      if (!object(message)) continue;
      // Gateway assistant parts can be silently omitted; send their text as one string.

      // https://api-docs.deepseek.com/api/create-chat-completion/ (2026-11-20): system and
      // assistant message content is documented as a string only.
      if (
        Array.isArray(message.content) &&
        (message.role === 'assistant' ||
          (deepseek &&
            (message.role !== 'user' ||
              message.content.every(
                (part) =>
                  object(part) &&
                  part.type === 'text' &&
                  typeof part.text === 'string' &&
                  !part.text.startsWith('uimori-file://')
              ))))
      ) {
        const texts = message.content.map((part) => {
          if (!object(part) || part.type !== 'text' || typeof part.text !== 'string')
            return reject('UNSUPPORTED_CHAT_CONTENT');
          return part.text;
        });
        const offsets: { start: number; end: number }[] = [];
        let cursor = 0;
        for (const [partIndex, text] of texts.entries()) {
          if (partIndex > 0) cursor += joiner.length;
          offsets.push({ start: cursor, end: cursor + text.length });
          cursor += text.length;
        }
        flattenedOffsets.set(messageIndex, offsets);
        message.content = texts.join(joiner);
      }
      if (
        deepseek &&
        message.role === 'assistant' &&
        aliases.length &&
        message.reasoning_content === undefined
      )
        message.reasoning_content = '';
    }
  }
  const body: Json = {
    model: request.modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...plan?.options,
    ...(gatewayOptions !== undefined ? { providerOptions: gatewayOptions } : {}),
    ...(generation
      ? {
          [deepseek ? 'max_tokens' : 'max_completion_tokens']: generation.maxOutputTokens,
          ...(generation.temperature !== null ? { temperature: generation.temperature } : {}),
          ...(generation.topP !== undefined ? { top_p: generation.topP } : {}),
          ...(generation.stopSequences !== undefined ? { stop: generation.stopSequences } : {}),
          ...(deepseek
            ? {
                thinking: { type: generation.reasoningEffort === 'none' ? 'disabled' : 'enabled' },
                ...(generation.reasoningEffort && generation.reasoningEffort !== 'none'
                  ? { reasoning_effort: generation.reasoningEffort }
                  : {}),
              }
            : generation.reasoningEffort !== undefined
              ? { reasoning_effort: generation.reasoningEffort }
              : {}),
          ...(generation.serviceTier !== undefined ? { service_tier: generation.serviceTier } : {}),
        }
      : {}),
    ...(schema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'translation_result', strict: true, schema },
          },
        }
      : {}),
    ...(aliases.length
      ? {
          tools: request.stable.tools.map((tool, index) => ({
            type: 'function',
            function: {
              name: aliases[index].providerName,
              description: providerToolDescription(tool, aliases[index].providerName),
              parameters: copy(tool.inputSchema),
              strict: false,
            },
          })),
          ...(request.toolChoice
            ? {
                tool_choice:
                  request.toolChoice === 'auto' || request.toolChoice === 'none'
                    ? request.toolChoice
                    : {
                        type: 'function',
                        function: {
                          name: aliases.find((alias) => alias.name === request.toolChoice)!
                            .providerName,
                        },
                      },
              }
            : {}),
        }
      : {}),
  };
  const finalBody =
    protocol === 'vercel-chat-v1'
      ? body
      : mergeProviderOptionsBody(body, request.providerOptions, [
          'model',
          'messages',
          'stream',
          'stream_options',
        ]);
  const wireBlockMap = refineChatWireBlockMap(plan, { bootstrapKinds, flattenedOffsets });
  return {
    body: copy(finalBody, 'INVALID_OPENAI_REQUEST'),
    messageMetadata: nativeMessageMetadata(plan, wireBlockMap),
    context: seal({
      version: 'openai-chat-turn-v2',
      modelId: request.modelId,
      bindingHash: prepared.bindingHash,
      phase: 'request',
      input: structuredClone(messages),
      completedResultCount: prepared.results.length,
      completedResultsHash: hash(prepared.results),
      aliases,
      pending: [],
      usedIds: [
        ...new Set([
          ...(previous?.usedIds ?? []),
          ...(request.bootstrap ?? []).map((entry) => entry.callId),
        ]),
      ],
    }),
  };
}
export const diagnosticChatBody = (body: Json): Json => diagnostic(copy(body));

export class ChatDecoder {
  private readonly context: OpenAITurn;
  private readonly assistant: Record<string, Json> = { role: 'assistant', content: null };
  private readonly calls = new Map<number, Record<string, Json>>();
  private result = empty();
  private completionId: string | undefined;
  private serviceTier: string | undefined;
  private finishReason: string | undefined;
  private done = false;
  constructor(context: OpenAITurn) {
    this.context = structuredClone(context);
  }
  private append(field: string, value: Json | undefined): void {
    if (value === undefined || value === null) return;
    if (typeof value !== 'string') reject('INVALID_CHAT_DELTA');
    const previous = this.assistant[field];
    if (previous !== undefined && previous !== null && typeof previous !== 'string')
      reject('INVALID_CHAT_DELTA');
    this.assistant[field] = ((previous as string | null | undefined) ?? '') + value;
  }
  private extra(target: Record<string, Json>, key: string, value: Json): void {
    const previous = target[key];
    if (previous === undefined || previous === null) target[key] = copy(value);
    else if (
      typeof previous === 'string' &&
      typeof value === 'string' &&
      ['reasoning', 'reasoning_content'].includes(key)
    )
      target[key] = previous + value;
    else if (Array.isArray(previous) && Array.isArray(value))
      target[key] = [...previous, ...(copy(value) as Json[])];
    else if (value !== null && canonical(previous) !== canonical(value))
      reject('CONFLICTING_CHAT_METADATA');
  }
  private addCall(value: Json): void {
    if (
      !object(value) ||
      typeof value.index !== 'number' ||
      !Number.isSafeInteger(value.index) ||
      value.index < 0 ||
      value.index > 1024
    )
      reject('INVALID_TOOL_INDEX');
    let call = this.calls.get(value.index);
    if (!call) {
      call = { type: 'function', function: { arguments: '' } };
      this.calls.set(value.index, call);
    }
    if (value.type !== undefined && value.type !== null && value.type !== 'function')
      reject('UNSUPPORTED_TOOL_TYPE');
    if (value.id !== undefined && value.id !== null) {
      if (!nonempty(value.id) || (call.id !== undefined && call.id !== value.id))
        reject('TOOL_ID_MISMATCH');
      call.id = value.id;
    }
    if (value.function !== undefined && value.function !== null) {
      if (!object(value.function)) reject('INVALID_TOOL_ARGUMENTS');
      const fn = call.function as Record<string, Json>;
      if (value.function.name !== undefined && value.function.name !== null) {
        if (
          !nonempty(value.function.name) ||
          (fn.name !== undefined && fn.name !== value.function.name)
        )
          reject('INVALID_TOOL_NAME');
        fn.name = value.function.name;
      }
      if (value.function.arguments !== undefined && value.function.arguments !== null) {
        if (typeof value.function.arguments !== 'string') reject('INVALID_TOOL_ARGUMENTS');
        fn.arguments = String(fn.arguments) + value.function.arguments;
      }
      for (const [key, item] of Object.entries(value.function))
        if (!['name', 'arguments'].includes(key)) this.extra(fn, key, item);
    }
    for (const [key, item] of Object.entries(value))
      if (!['index', 'id', 'type', 'function'].includes(key)) this.extra(call, key, item);
  }
  private refresh(): void {
    this.result.text = typeof this.assistant.content === 'string' ? this.assistant.content : '';
    this.result.refusal =
      typeof this.assistant.refusal === 'string' && this.assistant.refusal
        ? this.assistant.refusal
        : null;
    if (this.calls.size)
      this.assistant.tool_calls = [...this.calls]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => copy(call));
  }
  private finalize(): void {
    this.refresh();
    if (this.result.refusal || this.finishReason === 'content_filter') {
      this.result.status = 'refused';
      this.result.refusal ??= 'CONTENT_FILTER';
      return;
    }
    if (this.finishReason === 'length') {
      this.result.status = this.result.text || this.calls.size ? 'partial' : 'error';
      this.result.error = { code: 'MAX_OUTPUT_TOKENS' };
      return;
    }
    if (['insufficient_system_resource', 'aborted'].includes(this.finishReason ?? '')) {
      // https://api-docs.deepseek.com/api/create-chat-completion/ (2026-11-20): finish_reason is
      // insufficient_system_resource or aborted for an interrupted generation, and the last chunk
      // before data: [DONE] carries the finish_reason and the request's usage.
      this.result.status = this.result.text || this.calls.size ? 'partial' : 'error';
      this.result.error = {
        code:
          this.finishReason === 'aborted'
            ? 'PROVIDER_ABORTED'
            : 'PROVIDER_INSUFFICIENT_SYSTEM_RESOURCE',
      };
      return;
    }
    if (this.finishReason === 'tool_calls') {
      if (!this.calls.size) reject('EMPTY_TOOL_CALLS');
      const ids = new Set<string>();
      const tools: ProviderToolCall[] = [];
      const ordered = [...this.calls].sort(([a], [b]) => a - b);
      ordered.forEach(([index, value], position) => {
        if (index !== position || !object(value.function)) reject('INVALID_TOOL_INDEX');
        const call = toolCall(
          value.id,
          value.function.name,
          value.function.arguments,
          this.context
        );
        if (ids.has(call.id)) reject('DUPLICATE_TOOL_ID');
        ids.add(call.id);
        tools.push(call);
      });
      this.result.toolCalls = tools;
      this.result.status = 'tool_calls';
      return;
    }
    if (this.finishReason !== 'stop') {
      if (this.calls.size || !this.result.text) reject('UNSUPPORTED_FINISH_REASON');
      this.result.status = 'completed';
      return;
    }
    if (this.calls.size) reject('UNEXPECTED_TOOL_CALL');
    if (this.result.text) this.result.status = 'completed';
    else {
      this.result.status = 'error';
      this.result.error = { code: 'EMPTY_RESPONSE' };
    }
  }
  accept(value: unknown): ProviderTextUpdate {
    if (this.done) reject('EVENT_AFTER_TERMINAL');
    if (value === '[DONE]') {
      if (!this.finishReason) reject('MISSING_FINISH_REASON');
      this.done = true;
      return;
    }
    const event = copy(value);
    if (!object(event)) reject('INVALID_CHAT_EVENT');
    if (object(event.error)) {
      this.done = true;
      this.result.status = this.result.text ? 'partial' : 'error';
      this.result.error = { code: 'PROVIDER_ERROR' };
      return;
    }
    if (event.id !== undefined) {
      if (
        !nonempty(event.id) ||
        (this.completionId !== undefined && this.completionId !== event.id)
      )
        reject('RESPONSE_ID_MISMATCH');
      this.completionId = event.id;
    }
    if (typeof event.service_tier === 'string') this.serviceTier = event.service_tier;
    if (event.usage !== undefined && event.usage !== null) {
      this.result.usage = readUsage(event.usage, 'prompt_tokens', 'completion_tokens');
      if (this.serviceTier !== undefined && object(this.result.usage.raw))
        this.result.usage.raw.service_tier = this.serviceTier;
    }
    if (!Array.isArray(event.choices)) reject('INVALID_CHAT_EVENT');
    if (!event.choices.length) return;
    if (event.choices.length !== 1 || !object(event.choices[0]) || event.choices[0].index !== 0)
      reject('UNSUPPORTED_MULTIPLE_CHOICES');
    const choice = event.choices[0];
    if (!object(choice.delta)) reject('INVALID_CHAT_DELTA');
    const delta = choice.delta;
    if (this.finishReason) {
      const hasPayload =
        (typeof delta.content === 'string' && delta.content.length > 0) ||
        (typeof delta.refusal === 'string' && delta.refusal.length > 0) ||
        (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0);
      if (hasPayload) reject('EVENT_AFTER_FINISH');
      return;
    }
    if (delta.role !== undefined && delta.role !== null && delta.role !== 'assistant')
      reject('INVALID_CHAT_ROLE');
    if (delta.function_call !== undefined) reject('UNSUPPORTED_LEGACY_FUNCTION_CALL');
    this.append('content', delta.content);
    this.append('refusal', delta.refusal);
    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      if (!Array.isArray(delta.tool_calls)) reject('INVALID_TOOL_CALLS');
      delta.tool_calls.forEach((call) => {
        this.addCall(call);
      });
    }
    for (const [key, item] of Object.entries(delta))
      if (!['role', 'content', 'refusal', 'tool_calls'].includes(key))
        this.extra(this.assistant, key, item);
    this.refresh();
    if (
      choice.finish_reason !== undefined &&
      choice.finish_reason !== null &&
      choice.finish_reason !== ''
    ) {
      if (typeof choice.finish_reason !== 'string') reject('INVALID_FINISH_REASON');
      this.finishReason = choice.finish_reason;
      try {
        this.finalize();
      } catch (error) {
        this.finishReason = undefined;
        throw error;
      }
    }
    if (typeof delta.content === 'string' && delta.content)
      return { text: delta.content, offset: this.result.text.length };
  }
  publicText(): string {
    return this.result.text;
  }
  isTerminal(): boolean {
    return this.done;
  }
  snapshot(): ProviderResult {
    return withState(this.result, this.context, [copy(this.assistant)]);
  }
  finish(): ProviderResult {
    if (!this.done) reject('UNEXPECTED_EOF');
    return this.snapshot();
  }
}
