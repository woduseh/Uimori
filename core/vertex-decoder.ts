import { createHash } from 'node:crypto';
import { canonicalJson as canonical } from './canonical-json.js';
import { webCitationLinks, webSearchSources, type ProviderWebSearch } from './web-search.js';
import type { ProviderTextUpdate } from './provider-progress.js';
import type { Json, ProviderResult, ProviderToolCall, ProviderUsage } from './transport.js';

export class VertexProtocolError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
    this.name = 'VertexProtocolError';
  }
}

export function rejectVertex(code: string): never {
  throw new VertexProtocolError(code);
}

export const isJsonObject = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function isJsonValue(value: unknown, depth = 0): value is Json {
  if (depth > 100) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  return (
    isJsonObject(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.values(value).every((item) => isJsonValue(item, depth + 1))
  );
}

export function copyVertexJson(value: unknown, code = 'INVALID_VERTEX_EVENT'): Json {
  if (!isJsonValue(value)) rejectVertex(code);
  return structuredClone(value);
}

export const hashVertexJson = (value: Json): string =>
  createHash('sha256').update(canonical(value)).digest('hex');

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const VERTEX_TURN_VERSION = 'gemini-interactions-turn-v1' as const;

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

const INPUT_BLOCK_REFUSAL_CODES = new Set([
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'JAILBREAK',
  'IMAGE_PROHIBITED_CONTENT',
]);

export type PendingCall = { hostId: string; name: string; stepIndex: number; providerId?: string };

export type VertexTurn = {
  version: typeof VERTEX_TURN_VERSION;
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
  allowedTools?: string[];
  stateHash: string;
};

export function sealVertexTurn(turn: Omit<VertexTurn, 'stateHash'>): VertexTurn {
  return { ...turn, stateHash: hashVertexJson(turn as unknown as Json) };
}

export function readVertexTurn(value: Json): VertexTurn {
  if (
    !isJsonObject(value) ||
    value.version !== VERTEX_TURN_VERSION ||
    !isNonEmptyString(value.modelId) ||
    !isNonEmptyString(value.bindingHash) ||
    !Array.isArray(value.steps) ||
    typeof value.completedResultCount !== 'number' ||
    !Number.isSafeInteger(value.completedResultCount) ||
    value.completedResultCount < 0 ||
    typeof value.completedResultsHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.completedResultsHash) ||
    !Array.isArray(value.pending) ||
    !Array.isArray(value.usedIds) ||
    !isNonEmptyString(value.stateHash)
  )
    rejectVertex('INVALID_VERTEX_CONTINUATION');
  const { stateHash, ...body } = value;
  if (hashVertexJson(body) !== stateHash) rejectVertex('INVALID_VERTEX_CONTINUATION');
  if (
    value.usedIds.some((id) => !isNonEmptyString(id)) ||
    new Set(value.usedIds).size !== value.usedIds.length ||
    (value.allowedTools !== undefined &&
      (!Array.isArray(value.allowedTools) ||
        value.allowedTools.some((name) => !isNonEmptyString(name))))
  )
    rejectVertex('INVALID_VERTEX_CONTINUATION');
  return structuredClone(value) as unknown as VertexTurn;
}

function token(value: Json | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    rejectVertex('INVALID_USAGE');
  return value;
}

function parseUsage(raw: Json, serviceTier?: string, previousRaw?: Json | null): ProviderUsage {
  if (!isJsonObject(raw)) rejectVertex('INVALID_USAGE');
  const prior = isJsonObject(previousRaw) ? previousRaw : {};
  const merged: Record<string, Json> = { ...prior };
  for (const [key, val] of Object.entries(raw)) {
    if (val !== undefined && val !== null) merged[key] = structuredClone(val);
    else if (!(key in merged)) merged[key] = val;
  }
  for (const field of [
    'total_input_tokens',
    'initial_input_tokens',
    'total_output_tokens',
    'total_thought_tokens',
    'total_tokens',
    'total_tool_use_tokens',
    'total_cached_tokens',
  ])
    token(merged[field]);
  const output = token(merged.total_output_tokens);
  const thoughts = token(merged.total_thought_tokens);
  const outputTokens =
    output === null && thoughts === null ? null : (output ?? 0) + (thoughts ?? 0);
  if (outputTokens !== null && !Number.isSafeInteger(outputTokens)) rejectVertex('INVALID_USAGE');
  if (serviceTier !== undefined && merged.service_tier === undefined) {
    merged.service_tier = serviceTier;
  }
  return {
    inputTokens: token(merged.total_input_tokens),
    outputTokens,
    costUsd: null,
    raw: merged,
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
    if (!isJsonObject(entry)) continue;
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
  if (!isJsonObject(value)) return false;
  if (value.event_type === 'step.start') {
    return isJsonObject(value.step) && value.step.type === 'thought';
  }
  if (value.event_type === 'step.delta') {
    return (
      isJsonObject(value.delta) &&
      (value.delta.type === 'thought_summary' || value.delta.type === 'thought_signature')
    );
  }
  return false;
}

export function vertexThoughtText(event: unknown): string {
  if (!isJsonObject(event)) return '';
  if (event.event_type === 'step.delta' && isJsonObject(event.delta)) {
    if (
      event.delta.type === 'thought_summary' &&
      isJsonObject(event.delta.content) &&
      event.delta.content.type === 'text' &&
      typeof event.delta.content.text === 'string'
    )
      return event.delta.content.text;
    return '';
  }
  if (
    event.event_type === 'step.start' &&
    isJsonObject(event.step) &&
    event.step.type === 'thought' &&
    Array.isArray(event.step.summary)
  ) {
    return event.step.summary
      .map((item) =>
        isJsonObject(item) && item.type === 'text' && typeof item.text === 'string' ? item.text : ''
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
    this.context = readVertexTurn(context as unknown as Json);
    if (this.context.phase !== 'request') rejectVertex('INVALID_VERTEX_CONTINUATION');
    this.ids = new Set(this.context.usedIds);
  }

  accept(event: unknown): ProviderTextUpdate {
    if (this.fault) rejectVertex(this.fault);
    try {
      this.eventText = '';
      this.acceptEvent(copyVertexJson(event));
      if (this.context.webSearch) return;
      if (this.eventText) return { text: this.eventText, offset: this.text.length };
    } catch (error) {
      this.fault = error instanceof VertexProtocolError ? error.code : 'INVALID_VERTEX_EVENT';
      throw new VertexProtocolError(this.fault);
    }
  }

  acceptInteraction(value: unknown): void {
    if (this.fault) rejectVertex(this.fault);
    try {
      const interaction = copyVertexJson(value);
      if (!isJsonObject(interaction) || typeof interaction.status !== 'string')
        rejectVertex('INVALID_VERTEX_EVENT');
      this.acceptTerminalInteraction(interaction);
    } catch (error) {
      this.fault = error instanceof VertexProtocolError ? error.code : 'INVALID_VERTEX_EVENT';
      throw new VertexProtocolError(this.fault);
    }
  }

  private ensureIndex(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      rejectVertex('INVALID_VERTEX_EVENT');
    return value;
  }

  private updateUsage(raw: Json | undefined): void {
    if (raw === undefined || raw === null) return;
    this.observedUsage = parseUsage(raw, this.serviceTier, this.observedUsage.raw);
  }

  private setServiceTier(value: unknown): void {
    if (typeof value === 'string' && value.trim()) {
      this.serviceTier = value;
      if (
        isJsonObject(this.observedUsage.raw) &&
        this.observedUsage.raw.service_tier === undefined
      ) {
        this.observedUsage.raw.service_tier = value;
      }
    }
  }

  private collectQueries(args: unknown): void {
    if (!isJsonObject(args) || !Array.isArray(args.queries)) return;
    for (const query of args.queries) {
      if (typeof query === 'string' && query.trim()) this.searchQueries.add(query);
    }
  }

  private recordAnnotations(block: TrackedTextBlock, annotations: unknown): void {
    if (!Array.isArray(annotations)) return;
    for (const annotation of annotations) {
      if (!isJsonObject(annotation)) continue;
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
    if (!isJsonObject(step) || typeof step.type !== 'string') rejectVertex('INVALID_VERTEX_EVENT');
    if (this.steps.has(index)) rejectVertex('INVALID_VERTEX_EVENT');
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
        if (!Array.isArray(step.content)) rejectVertex('INVALID_VERTEX_EVENT');
        for (const item of step.content) {
          if (!isJsonObject(item) || typeof item.type !== 'string')
            rejectVertex('INVALID_VERTEX_EVENT');
          if (item.type === 'text') {
            if (typeof item.text !== 'string') rejectVertex('INVALID_VERTEX_EVENT');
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
      if (!isNonEmptyString(step.name)) rejectVertex('INVALID_TOOL_ARGUMENTS');
      if (step.id !== undefined && !isNonEmptyString(step.id))
        rejectVertex('INVALID_TOOL_ARGUMENTS');
      if (step.arguments !== undefined && !isJsonObject(step.arguments))
        rejectVertex('INVALID_TOOL_ARGUMENTS');
      const tracked: Extract<TrackedStep, { kind: 'function_call' }> = {
        kind: 'function_call',
        ...(typeof step.id === 'string' ? { providerId: step.id } : {}),
        name: step.name,
        ...(isJsonObject(step.arguments) ? { arguments: structuredClone(step.arguments) } : {}),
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
    if (!isJsonObject(delta) || typeof delta.type !== 'string')
      rejectVertex('INVALID_VERTEX_EVENT');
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
        rejectVertex('INVALID_VERTEX_EVENT');
      }
      tracked = this.steps.get(index)!;
    }

    if (delta.type === 'text') {
      if (tracked.kind !== 'model_output' || typeof delta.text !== 'string')
        rejectVertex('INVALID_VERTEX_EVENT');
      const block = this.appendModelText(tracked, delta.text);
      this.recordAnnotations(block, delta.annotations);
      return;
    }

    if (delta.type === 'text_annotation_delta') {
      if (tracked.kind !== 'model_output') rejectVertex('INVALID_VERTEX_EVENT');
      const block = tracked.blocks.at(-1);
      if (block) this.recordAnnotations(block, delta.annotations);
      return;
    }

    if (delta.type === 'thought_summary') {
      if (tracked.kind !== 'thought') rejectVertex('INVALID_VERTEX_EVENT');
      if (delta.content !== undefined) tracked.summary.push(structuredClone(delta.content));
      return;
    }

    if (delta.type === 'thought_signature') {
      if (tracked.kind !== 'thought') rejectVertex('INVALID_VERTEX_EVENT');
      if (typeof delta.signature === 'string') tracked.signature = delta.signature;
      return;
    }

    if (delta.type === 'arguments_delta') {
      if (tracked.kind !== 'function_call') rejectVertex('INVALID_TOOL_ARGUMENTS');
      if (typeof delta.arguments !== 'string') rejectVertex('INVALID_TOOL_ARGUMENTS');
      if (delta.arguments.length > 0 || tracked.arguments === undefined) {
        tracked.hasDeltaArgs = true;
        tracked.rawArgs += delta.arguments;
      }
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
        rejectVertex('INVALID_TOOL_ARGUMENTS');
      }
      if (!isJsonObject(parsed)) rejectVertex('INVALID_TOOL_ARGUMENTS');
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
      if (!isNonEmptyString(tracked.name) || !isJsonObject(args))
        rejectVertex('INVALID_TOOL_ARGUMENTS');
      if (
        this.context.allowedTools !== undefined &&
        !this.context.allowedTools.includes(tracked.name)
      )
        rejectVertex('UNKNOWN_TOOL');
      if (this.calls.length >= 32) rejectVertex('INVALID_TOOLS');
      const providerId = tracked.providerId;
      const hostId =
        providerId ??
        `vertex-host-${this.context.bindingHash.slice(0, 16)}-${this.context.steps.length}-${emittedIndex}`;
      if (this.ids.has(hostId)) rejectVertex('DUPLICATE_TOOL_ID');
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

  private reconcileStreamedSteps(outputSteps: Json[]): void {
    const trackedThoughts = this.stepOrder
      .map((index) => this.steps.get(index))
      .filter(
        (step): step is Extract<TrackedStep, { kind: 'thought' }> => step?.kind === 'thought'
      );
    const trackedOutputs = this.stepOrder
      .map((index) => this.steps.get(index))
      .filter(
        (step): step is Extract<TrackedStep, { kind: 'model_output' }> =>
          step?.kind === 'model_output'
      );
    const trackedCalls = this.stepOrder
      .map((index) => this.steps.get(index))
      .filter(
        (step): step is Extract<TrackedStep, { kind: 'function_call' }> =>
          step?.kind === 'function_call'
      );
    let thoughtCursor = 0;
    let outputCursor = 0;
    let callCursor = 0;
    let nextSyntheticIndex = this.stepOrder.length > 0 ? Math.max(...this.stepOrder) + 1 : 0;
    for (const step of outputSteps) {
      if (!isJsonObject(step) || typeof step.type !== 'string') continue;
      if (step.type === 'thought') {
        const tracked = trackedThoughts[thoughtCursor++];
        if (!tracked) {
          this.registerStep(nextSyntheticIndex++, step);
          continue;
        }
        if (tracked.signature === undefined && typeof step.signature === 'string') {
          tracked.signature = step.signature;
        }
        continue;
      }
      if (step.type === 'function_call') {
        const tracked = trackedCalls[callCursor++];
        if (!tracked) {
          this.registerStep(nextSyntheticIndex++, step);
          continue;
        }
        if (tracked.providerId === undefined && isNonEmptyString(step.id)) {
          tracked.providerId = step.id;
        }
        if (
          !tracked.hasDeltaArgs &&
          isJsonObject(step.arguments) &&
          Object.keys(step.arguments).length > 0 &&
          Object.keys(tracked.arguments ?? {}).length === 0
        ) {
          tracked.arguments = structuredClone(step.arguments);
        }
        continue;
      }
      if (step.type === 'model_output') {
        const tracked = trackedOutputs[outputCursor++];
        if (!tracked) {
          this.registerStep(nextSyntheticIndex++, step);
          continue;
        }
        if (!Array.isArray(step.content)) continue;
        const textItems = step.content.filter(
          (item): item is Record<string, Json> =>
            isJsonObject(item) && item.type === 'text' && typeof item.text === 'string'
        );
        if (tracked.blocks.length === textItems.length) {
          for (let i = 0; i < tracked.blocks.length; i++) {
            const block = tracked.blocks[i]!;
            if (block.annotations.length === 0) {
              this.recordAnnotations(block, textItems[i]!.annotations);
            }
          }
        } else if (tracked.blocks.length === 1 && tracked.blocks[0]!.annotations.length === 0) {
          for (const item of textItems) {
            this.recordAnnotations(tracked.blocks[0]!, item.annotations);
          }
        }
        continue;
      }
      if (step.type === 'google_search_call') {
        this.collectQueries(step.arguments);
        continue;
      }
      if (step.type === 'google_search_result') {
        this.searchSuggested = true;
      }
    }
  }

  private acceptTerminalInteraction(interaction: Record<string, Json>): void {
    if (this.completedEventSeen) rejectVertex('VERTEX_DUPLICATE_TERMINAL');
    if (typeof interaction.status !== 'string' || !interaction.status.trim())
      rejectVertex('INVALID_VERTEX_EVENT');
    this.completedEventSeen = true;
    if (this.terminal && this.refusalReason) {
      this.setServiceTier(interaction.service_tier);
      this.updateUsage(interaction.usage);
      return;
    }
    if (this.terminal) rejectVertex('VERTEX_DUPLICATE_TERMINAL');
    this.terminal = true;
    this.interactionStatus = interaction.status;
    this.setServiceTier(interaction.service_tier);
    this.updateUsage(interaction.usage);
    const refusal = refusalFromErrors(interaction.errors);
    if (refusal) this.refusalReason = refusal;
    else if (Array.isArray(interaction.errors) && interaction.errors.length) {
      const first = interaction.errors[0];
      if (isJsonObject(first) && typeof first.code === 'string' && first.code.trim()) {
        this.providerErrorCode = first.code
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9_]+/gu, '_');
      }
    }
    if (Array.isArray(interaction.steps)) {
      let startIndex = 0;
      for (let i = 0; i < interaction.steps.length; i++) {
        const step = interaction.steps[i];
        if (!isJsonObject(step) || typeof step.type !== 'string')
          rejectVertex('INVALID_VERTEX_EVENT');
        if (
          step.type === 'user_input' ||
          step.type === 'system_input' ||
          step.type === 'function_result'
        ) {
          startIndex = i + 1;
        }
      }
      const canFinalizeCalls =
        !this.refusalReason &&
        (this.interactionStatus === 'completed' || this.interactionStatus === 'requires_action');
      if (this.stepOrder.length === 0) {
        for (let i = startIndex; i < interaction.steps.length; i++) {
          const step = interaction.steps[i];
          this.registerStep(i, step);
          const tracked = this.steps.get(i);
          if (canFinalizeCalls && tracked?.kind === 'function_call')
            this.finalizeFunctionCall(tracked);
        }
      } else {
        this.reconcileStreamedSteps(interaction.steps.slice(startIndex));
        if (canFinalizeCalls) {
          for (const index of this.stepOrder) {
            const tracked = this.steps.get(index);
            if (tracked?.kind === 'function_call') this.finalizeFunctionCall(tracked);
          }
        }
      }
      if (canFinalizeCalls) this.materializeCalls();
    } else if (
      !this.refusalReason &&
      (this.interactionStatus === 'completed' || this.interactionStatus === 'requires_action')
    ) {
      for (const index of this.stepOrder) {
        const tracked = this.steps.get(index);
        if (tracked?.kind === 'function_call') this.finalizeFunctionCall(tracked);
      }
      this.materializeCalls();
    }
  }

  private acceptEvent(event: Json): void {
    if (!isJsonObject(event) || typeof event.event_type !== 'string')
      rejectVertex('INVALID_VERTEX_EVENT');
    if (this.terminal) {
      if (event.event_type === 'interaction.completed') {
        if (!isJsonObject(event.interaction)) rejectVertex('INVALID_VERTEX_EVENT');
        this.acceptTerminalInteraction(event.interaction);
        return;
      }
      if (event.event_type === 'error' && this.refusalReason) {
        const err = isJsonObject(event.error) ? event.error : undefined;
        if (normalizeGeminiRefusalCode(err?.code)) return;
      }
      rejectVertex('VERTEX_EVENT_AFTER_FINISH');
    }
    switch (event.event_type) {
      case 'interaction.created': {
        if (!isJsonObject(event.interaction)) rejectVertex('INVALID_VERTEX_EVENT');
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
        if (isJsonObject(event.metadata)) this.updateUsage(event.metadata.total_usage);
        this.acceptDelta(index, event.delta);
        return;
      }
      case 'step.stop': {
        this.ensureIndex(event.index);
        if (event.usage !== undefined) this.updateUsage(event.usage);
        return;
      }
      case 'interaction.completed': {
        if (!isJsonObject(event.interaction)) rejectVertex('INVALID_VERTEX_EVENT');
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
        const err = isJsonObject(event.error) ? event.error : undefined;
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
            !isJsonObject(annotation) ||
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
      } else if (this.terminal) {
        status = this.text.trim() ? 'partial' : 'error';
        error = { code: this.providerErrorCode ?? 'VERTEX_PROVIDER_ERROR' };
      }
    }

    const steps = emittedSteps.length
      ? [...this.context.steps, ...emittedSteps]
      : this.context.steps;
    const { stateHash: _stateHash, ...base } = this.context;
    const opaqueState = sealVertexTurn({
      ...base,
      phase: status,
      steps,
      pending: status === 'tool_calls' ? this.pending : [],
      usedIds: [...this.ids],
    });
    const sources = this.searchSources();
    const usage: ProviderUsage =
      status === 'refused' &&
      refusal !== null &&
      INPUT_BLOCK_REFUSAL_CODES.has(refusal) &&
      emittedSteps.length === 0 &&
      !this.text &&
      this.observedUsage.inputTokens === null &&
      this.observedUsage.outputTokens === null &&
      this.observedUsage.raw === null
        ? { ...this.observedUsage, inputTokens: 0, outputTokens: 0 }
        : this.observedUsage;
    return structuredClone({
      status,
      text: this.groundedText(),
      toolCalls: status === 'tool_calls' ? this.calls : [],
      refusal,
      error,
      usage,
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
    if (this.fault) rejectVertex(this.fault);
    if (!this.terminal) {
      this.fault = 'UNEXPECTED_EOF';
      rejectVertex(this.fault);
    }
    return this.snapshot();
  }
}
