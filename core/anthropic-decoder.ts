import { canonicalJson as canonical } from './canonical-json.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import { createHash } from 'node:crypto';
import type {
  Json,
  ProviderResult,
  ProviderToolCall,
  ProviderToolArgumentDiagnostic,
  ProviderUsage,
} from './transport.js';
import { webCitationLinks, webSearchSources } from './web-search.js';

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
export function rejectAnthropic(
  code: string,
  toolArgumentDiagnostic?: ProviderToolArgumentDiagnostic
): never {
  throw new AnthropicProtocolError(code, toolArgumentDiagnostic);
}
export const isJsonObject = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
function isJson(value: unknown, depth = 0): value is Json {
  if (depth > 100) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  return (
    isJsonObject(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.values(value).every((item) => isJson(item, depth + 1))
  );
}
export function copyAnthropicJson(value: unknown, code = 'INVALID_ANTHROPIC_EVENT'): Json {
  if (!isJson(value)) rejectAnthropic(code);
  return structuredClone(value);
}
export const hashAnthropicJson = (value: Json) =>
  createHash('sha256').update(canonical(value)).digest('hex');
export const ANTHROPIC_TURN_VERSION = 'anthropic-messages-turn-v2' as const;
type ToolName = { name: string; wireName: string };
type PendingCall = { id: string; name: string; wireName: string; index: number };
export type AnthropicTurn = {
  webSearch?: true;
  inlineCitations?: false;
  webSearchPaused?: true;
  version: typeof ANTHROPIC_TURN_VERSION;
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
export function sealAnthropicTurn(turn: Omit<AnthropicTurn, 'stateHash'>): AnthropicTurn {
  return { ...turn, stateHash: hashAnthropicJson(turn as unknown as Json) };
}
export function readAnthropicTurn(value: Json): AnthropicTurn {
  if (
    !isJsonObject(value) ||
    value.version !== ANTHROPIC_TURN_VERSION ||
    !isNonEmptyString(value.modelId) ||
    !isNonEmptyString(value.bindingHash) ||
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
    value.stopSequences.some((sequence) => !isNonEmptyString(sequence) || sequence.length > 1000) ||
    !isNonEmptyString(value.stateHash)
  )
    rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
  const { stateHash, ...body } = value;
  if (
    hashAnthropicJson(body) !== stateHash ||
    value.usedIds.some((id) => !isNonEmptyString(id)) ||
    new Set(value.usedIds).size !== value.usedIds.length
  )
    rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
  const names = new Set<string>();
  const aliases = new Set<string>();
  for (const item of value.toolNames) {
    if (
      !isJsonObject(item) ||
      !isNonEmptyString(item.name) ||
      !isNonEmptyString(item.wireName) ||
      !/^[A-Za-z0-9_-]{1,64}$/u.test(item.wireName) ||
      names.has(item.name) ||
      aliases.has(item.wireName)
    )
      rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
    names.add(item.name);
    aliases.add(item.wireName);
  }
  return structuredClone(value) as unknown as AnthropicTurn;
}

function token(value: Json | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    rejectAnthropic('INVALID_USAGE');
  return value;
}
function mergedUsage(previous: ProviderUsage, incoming: Json): ProviderUsage {
  if (!isJsonObject(incoming)) rejectAnthropic('INVALID_USAGE');
  const old = isJsonObject(previous.raw) ? previous.raw : {};
  for (const name of [
    'input_tokens',
    'output_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
  ]) {
    const next = token(incoming[name]);
    const prior = token(old[name]);
    if (next !== null && prior !== null && next < prior) rejectAnthropic('INVALID_USAGE');
  }
  if (incoming.cache_creation !== undefined && incoming.cache_creation !== null) {
    if (!isJsonObject(incoming.cache_creation)) rejectAnthropic('INVALID_USAGE');
    for (const name of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'])
      token(incoming.cache_creation[name]);
  }
  if (incoming.output_tokens_details !== undefined && incoming.output_tokens_details !== null) {
    if (!isJsonObject(incoming.output_tokens_details)) rejectAnthropic('INVALID_USAGE');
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
  if (inputTokens !== null && !Number.isSafeInteger(inputTokens)) rejectAnthropic('INVALID_USAGE');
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
    this.context = readAnthropicTurn(copyAnthropicJson(context, 'INVALID_ANTHROPIC_CONTINUATION'));
    if (this.context.phase !== 'request') rejectAnthropic('INVALID_ANTHROPIC_CONTINUATION');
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
    const wireName = isNonEmptyString(content.name) ? content.name : null;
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
    if (this.fault) rejectAnthropic(this.fault, this.faultDiagnostic ?? undefined);
    try {
      return this.acceptEvent(copyAnthropicJson(value));
    } catch (error) {
      this.fault = error instanceof AnthropicProtocolError ? error.code : 'INVALID_ANTHROPIC_EVENT';
      this.faultDiagnostic =
        error instanceof AnthropicProtocolError ? (error.toolArgumentDiagnostic ?? null) : null;
      throw new AnthropicProtocolError(this.fault, this.faultDiagnostic ?? undefined);
    }
  }
  private acceptEvent(event: Json): ProviderTextUpdate {
    if (!isJsonObject(event) || !isNonEmptyString(event.type))
      rejectAnthropic('INVALID_ANTHROPIC_EVENT');
    if (event.type === 'ping') return;
    if (this.stopped) rejectAnthropic('ANTHROPIC_EVENT_AFTER_STOP');
    if (event.type === 'error') rejectAnthropic('ANTHROPIC_PROVIDER_ERROR');
    if (event.type === 'message_start') {
      if (
        this.started ||
        !isJsonObject(event.message) ||
        event.message.type !== 'message' ||
        event.message.role !== 'assistant' ||
        !isNonEmptyString(event.message.id) ||
        !Array.isArray(event.message.content) ||
        event.message.content.length ||
        (event.message.stop_reason !== undefined && event.message.stop_reason !== null)
      )
        rejectAnthropic('ANTHROPIC_INVALID_EVENT_ORDER');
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
    if (!this.started) rejectAnthropic('ANTHROPIC_INVALID_EVENT_ORDER');
    if (event.type === 'message_delta') {
      if (event.usage !== undefined)
        this.observedUsage = mergedUsage(this.observedUsage, event.usage);
      if (!isJsonObject(event.delta)) rejectAnthropic('INVALID_ANTHROPIC_EVENT');
      if (event.delta.stop_details !== undefined && event.delta.stop_details !== null) {
        if (!isJsonObject(event.delta.stop_details)) rejectAnthropic('INVALID_ANTHROPIC_EVENT');
        if (event.delta.stop_details.type === 'refusal') this.explicitRefusal = true;
      }
      if (event.delta.stop_sequence !== undefined) {
        if (event.delta.stop_sequence !== null && typeof event.delta.stop_sequence !== 'string')
          rejectAnthropic('INVALID_ANTHROPIC_EVENT');
        this.stopSequence = event.delta.stop_sequence;
      }
      if (event.delta.stop_reason !== undefined && event.delta.stop_reason !== null) {
        if (this.stopReason) rejectAnthropic('ANTHROPIC_DUPLICATE_TERMINAL');
        if (!isNonEmptyString(event.delta.stop_reason))
          rejectAnthropic('ANTHROPIC_UNKNOWN_STOP_REASON');
        this.stopReason = event.delta.stop_reason;
      }
      return;
    }
    if (event.type === 'message_stop') {
      if (!this.stopReason) rejectAnthropic('ANTHROPIC_INVALID_EVENT_ORDER');
      if (
        !truncated.has(this.stopReason) &&
        this.stopReason !== 'refusal' &&
        !this.explicitRefusal
      ) {
        if (this.blocks.some((block) => block.open))
          rejectAnthropic('ANTHROPIC_UNCLOSED_CONTENT_BLOCK');
        const invalid = this.blocks.find((block) => block.invalid);
        if (invalid?.invalid)
          rejectAnthropic(invalid.invalid, invalid.invalidDiagnostic ?? undefined);
        if ((this.stopReason === 'tool_use') !== this.calls.length > 0)
          rejectAnthropic('ANTHROPIC_TOOL_TERMINAL_MISMATCH');
      }
      this.stopped = true;
      return this.context.webSearch ? this.publicText() : undefined;
    }
    if (this.stopReason) rejectAnthropic('ANTHROPIC_CONTENT_AFTER_TERMINAL');
    if (
      !Number.isSafeInteger(event.index) ||
      (event.index as number) < 0 ||
      (event.index as number) >= 1024
    )
      rejectAnthropic('INVALID_ANTHROPIC_BLOCK_INDEX');
    const index = event.index as number;
    if (event.type === 'content_block_start') {
      if (
        index !== this.blocks.length ||
        !isJsonObject(event.content_block) ||
        !isNonEmptyString(event.content_block.type)
      )
        rejectAnthropic('ANTHROPIC_INVALID_EVENT_ORDER');
      const content = structuredClone(event.content_block);
      if (content.type === 'server_tool_use') {
        if (
          !this.context.webSearch ||
          content.name !== 'web_search' ||
          !isNonEmptyString(content.id) ||
          (content.input !== undefined && !isJsonObject(content.input))
        )
          rejectAnthropic('ANTHROPIC_UNSUPPORTED_SERVER_TOOL');
        if (this.ids.has(content.id)) rejectAnthropic('DUPLICATE_TOOL_ID');
        this.ids.add(content.id);
      }
      if (content.type === 'web_search_tool_result') {
        if (
          !this.context.webSearch ||
          !isNonEmptyString(content.tool_use_id) ||
          ![
            ...this.blocks.map((block) => block.content),
            ...this.context.messages.flatMap((message) =>
              isJsonObject(message) &&
              message.role === 'assistant' &&
              Array.isArray(message.content)
                ? message.content
                : []
            ),
          ].some(
            (block) =>
              isJsonObject(block) &&
              block.type === 'server_tool_use' &&
              block.id === content.tool_use_id
          )
        )
          rejectAnthropic('ANTHROPIC_INVALID_SEARCH_RESULT');
        if (
          isJsonObject(content.content) &&
          content.content.type === 'web_search_tool_result_error'
        )
          this.searchError = true;
        else if (!Array.isArray(content.content))
          rejectAnthropic('ANTHROPIC_INVALID_SEARCH_RESULT');
      }
      if (content.type === 'text' && typeof content.text !== 'string')
        rejectAnthropic('INVALID_ANTHROPIC_CONTENT_BLOCK');
      if (content.type === 'thinking') {
        if (
          typeof content.thinking !== 'string' ||
          (content.signature !== undefined && typeof content.signature !== 'string')
        )
          rejectAnthropic('INVALID_ANTHROPIC_CONTENT_BLOCK');
      }
      if (content.type === 'redacted_thinking' && !isNonEmptyString(content.data))
        rejectAnthropic('INVALID_ANTHROPIC_CONTENT_BLOCK');
      if (content.type === 'tool_use') {
        if (
          !isNonEmptyString(content.id) ||
          !isNonEmptyString(content.name) ||
          !isJsonObject(content.input)
        )
          rejectAnthropic(
            'INVALID_TOOL_ARGUMENTS',
            this.toolArgumentDiagnostic(
              index,
              content,
              'tool_start_shape',
              serializedChars(content.input),
              false
            )
          );
        if (this.ids.has(content.id)) rejectAnthropic('DUPLICATE_TOOL_ID');
        if (!this.context.toolNames.some((tool) => tool.wireName === content.name))
          rejectAnthropic('ANTHROPIC_UNKNOWN_TOOL');
        if (this.blocks.filter((block) => block.content.type === 'tool_use').length >= 32)
          rejectAnthropic('INVALID_TOOLS');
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
    if (!block?.open) rejectAnthropic('ANTHROPIC_INVALID_EVENT_ORDER');
    if (event.type === 'content_block_delta') {
      if (!isJsonObject(event.delta) || !isNonEmptyString(event.delta.type))
        rejectAnthropic('INVALID_ANTHROPIC_EVENT');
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
          rejectAnthropic('ANTHROPIC_TOOL_INPUT_CHANGED');
        block.json += delta.partial_json;
        if (delta.partial_json.length > 0) block.hasJsonDelta = true;
        if (block.json.length > 1_000_000) rejectAnthropic('EVENT_TOO_LARGE');
      } else if (
        delta.type === 'citations_delta' &&
        block.content.type === 'text' &&
        isJsonObject(delta.citation)
      ) {
        if (block.content.citations !== undefined && !Array.isArray(block.content.citations))
          rejectAnthropic('INVALID_ANTHROPIC_CONTENT_BLOCK');
        block.content.citations = [
          ...((block.content.citations as Json[]) ?? []),
          structuredClone(delta.citation),
        ];
      } else if (knownDeltaTypes.has(String(delta.type))) {
        rejectAnthropic('ANTHROPIC_UNSUPPORTED_CONTENT_DELTA');
      }
      return;
    }
    block.open = false;
    if (block.content.type === 'thinking' && !isNonEmptyString(block.content.signature))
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
        if (!isJsonObject(parsed) || !isJson(parsed)) {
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
                  (item) => isJsonObject(item) && item.type === 'web_search_result_location'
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
      isJsonObject(message) && message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter(isJsonObject)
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
                isJsonObject(block.input) &&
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
      opaqueState: sealAnthropicTurn({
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
    if (this.fault) rejectAnthropic(this.fault, this.faultDiagnostic ?? undefined);
    if (!this.stopped) {
      this.fault = 'UNEXPECTED_EOF';
      rejectAnthropic(this.fault);
    }
    return this.snapshot();
  }
}

export function decodeAnthropicMessage(value: unknown, context: AnthropicTurn): ProviderResult {
  const message = copyAnthropicJson(value, 'INVALID_ANTHROPIC_EVENT');
  if (
    !isJsonObject(message) ||
    message.type !== 'message' ||
    message.role !== 'assistant' ||
    !isNonEmptyString(message.id) ||
    !Array.isArray(message.content) ||
    !isNonEmptyString(message.stop_reason)
  )
    rejectAnthropic('INVALID_ANTHROPIC_EVENT');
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
