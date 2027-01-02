import { createHash } from 'node:crypto';
import { promptCapabilities } from './model-capabilities.js';
import { isGeminiProtocol, type ProviderProtocol } from './product.js';
import { TRANSLATION_FORMAT_INSTRUCTION } from './provider-format.js';
import { toolImageParts } from './provider-image-reference.js';
import {
  lowerSemanticPrompt,
  nativeHostInstruction,
  refineAnthropicWireBlockMap,
  refineChatWireBlockMap,
  refineGeminiWireBlockMap,
  refineResponsesWireBlockMap,
  resolveGeminiPromptDispositions,
} from './provider-messages.js';
import { isSemanticOriginPrompt, isSemanticProviderPrompt } from './provider-prompt.js';
import { SEMANTIC_STORY_OPENING_ID, type WireBlockMapEntry } from './semantic-prompt-ir.js';
import type { Json, ProviderRequest } from './transport.js';

export type PrefixBlockKind = 'tools' | 'system' | 'message' | 'part' | 'overflow';

export type PrefixFingerprintBlock = {
  key: string;
  kind: PrefixBlockKind;
  role?: string;
  blockId?: string;
  bytes: number;
  hash: string;
  prefixHash: string;
  prefixBytes: number;
};

export type PrefixFingerprint = {
  version: 1;
  protocol: string;
  modelId: string;
  totalBytes: number;
  fullHash: string;
  blocks: PrefixFingerprintBlock[];
};

export type PrefixDiffReason =
  | 'identical'
  | 'appended'
  | 'truncated'
  | 'protocol-changed'
  | 'model-changed'
  | 'tools-changed'
  | 'system-changed'
  | 'structure-changed'
  | 'content-changed';

export type PrefixDiff = {
  reason: PrefixDiffReason;
  matchedBlocks: number;
  previousBlocks: number;
  currentBlocks: number;
  matchedBytes: number;
  previousBytes: number;
  currentBytes: number;
  matchRatio: number;
  divergedAtIndex: number | null;
  divergedKey: string | null;
  divergedKind: PrefixBlockKind | null;
  divergedBlockId: string | null;
  divergedRole: string | null;
  previousKey: string | null;
  previousBlockId: string | null;
  previousHash: string | null;
  currentHash: string | null;
};

const MAX_FINGERPRINT_BLOCKS = 128;

const isRecord = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function sanitizeBlockId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const cleaned = value.replace(/[^A-Za-z0-9_.:/-]/gu, '').slice(0, 80);
  return cleaned || undefined;
}

function sanitizeJoinedBlockIds(values: readonly string[]): string | undefined {
  const cleaned = values
    .map((value) => sanitizeBlockId(value))
    .filter((value): value is string => value !== undefined);
  if (!cleaned.length) return undefined;
  return cleaned.join('+').slice(0, 80);
}

function sanitizeRole(value: unknown): string | undefined {
  return value === 'system' ||
    value === 'developer' ||
    value === 'user' ||
    value === 'assistant' ||
    value === 'model' ||
    value === 'tool'
    ? value
    : undefined;
}

function shortSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

type RawBlock = {
  key: string;
  kind: PrefixBlockKind;
  role?: string;
  blockId?: string;
  value: unknown;
};

function mapGeminiPromptBlockIds(protocol: ProviderProtocol, request?: ProviderRequest) {
  const systemBlockIds: (string | undefined)[] = [];
  const contentPartBlockIds: (string | undefined)[][] = [];
  if (!request) return { systemBlockIds, contentPartBlockIds };
  if (request.stable.contract !== '') systemBlockIds.push('stable.contract');
  systemBlockIds.push('host.instruction');
  if (request.bootstrap?.length) {
    for (let i = 0; i < request.bootstrap.length; i++) {
      contentPartBlockIds.push(['bootstrap.call'], ['bootstrap.result']);
    }
  }
  if (request.prompt) {
    const dispositions = resolveGeminiPromptDispositions(
      request.prompt.messages,
      request.modelId,
      protocol
    );
    const leadingExtraBlockIds: (string | undefined)[] = [];
    const stepTypes: ('user_input' | 'model_output' | 'system_input')[] = [];
    const promptPartBlockIds: (string | undefined)[][] = [];
    for (const [index, message] of request.prompt.messages.entries()) {
      const disposition = dispositions[index];
      const blockId = sanitizeBlockId(message.provenance.blockId);
      if (disposition.kind === 'leading-system') {
        for (const part of message.content) {
          if (part.type === 'text') systemBlockIds.push(blockId);
          else leadingExtraBlockIds.push(blockId);
        }
      } else {
        const count = Math.max(1, message.content.length);
        if (stepTypes.at(-1) === disposition.stepType) {
          const list = promptPartBlockIds.at(-1)!;
          for (let i = 0; i < count; i++) list.push(blockId);
        } else {
          stepTypes.push(disposition.stepType);
          promptPartBlockIds.push(Array.from({ length: count }, () => blockId));
        }
      }
    }
    if (stepTypes[0] === 'model_output' && isSemanticOriginPrompt(request.prompt)) {
      stepTypes.unshift('user_input');
      promptPartBlockIds.unshift([SEMANTIC_STORY_OPENING_ID]);
    }
    if (leadingExtraBlockIds.length) {
      if (stepTypes[0] === 'user_input') {
        promptPartBlockIds[0] = [...leadingExtraBlockIds, ...promptPartBlockIds[0]];
      } else {
        promptPartBlockIds.unshift(leadingExtraBlockIds);
      }
    }
    contentPartBlockIds.push(...promptPartBlockIds);
  }
  if (request.role === 'translation') systemBlockIds.push('translation.format');
  return { systemBlockIds, contentPartBlockIds };
}

function mapAnthropicPromptBlockIds(request?: ProviderRequest) {
  const systemBlockIds: (string | undefined)[] = [];
  const messagePartBlockIds: (string | undefined)[][] = [];
  if (!request) return { systemBlockIds, messagePartBlockIds };
  if (request.stable.contract !== '') systemBlockIds.push('stable.contract');
  systemBlockIds.push('host.instruction');
  if (request.bootstrap?.length) {
    for (let i = 0; i < request.bootstrap.length; i++) {
      messagePartBlockIds.push(['bootstrap.call'], ['bootstrap.result']);
    }
  }
  if (request.prompt) {
    let leading = true;
    for (const [index, message] of request.prompt.messages.entries()) {
      const wasLeading = leading;
      if (message.role !== 'system') leading = false;
      const blockId = sanitizeBlockId(message.provenance.blockId);
      const count = Math.max(1, message.content.length);
      if (message.role === 'system' && wasLeading) {
        for (let i = 0; i < count; i++) systemBlockIds.push(blockId);
      } else {
        messagePartBlockIds.push(Array.from({ length: count }, () => blockId));
        if (
          message.role === 'system' &&
          !wasLeading &&
          request.prompt.messages[index + 1]?.role === 'user'
        ) {
          messagePartBlockIds.push(['anthropic.system-boundary']);
        }
      }
    }
  }
  if (request.role === 'translation') systemBlockIds.push('translation.format');
  return { systemBlockIds, messagePartBlockIds };
}

function deriveSemanticWireBlockMap(
  protocol: ProviderProtocol,
  request: ProviderRequest
): WireBlockMapEntry[] | undefined {
  if (!isSemanticProviderPrompt(request.prompt)) return undefined;
  const plan = lowerSemanticPrompt(request.prompt, request, protocol);
  if (isGeminiProtocol(protocol)) {
    const leadingSystemTexts = plan.system.flatMap((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []
    );
    const systemSegments = [
      ...(request.stable.contract === '' ? [] : [request.stable.contract]),
      nativeHostInstruction(),
      ...leadingSystemTexts,
      ...(request.role === 'translation' ? [TRANSLATION_FORMAT_INSTRUCTION] : []),
    ].filter((segment) => segment.length > 0);
    return refineGeminiWireBlockMap(plan, {
      contractNonEmpty: request.stable.contract !== '',
      systemSegments,
      bootstrapStepCount: (request.bootstrap?.length ?? 0) * 2,
      translationRole: request.role === 'translation',
    });
  }
  if (protocol === 'anthropic-messages-v1') {
    return refineAnthropicWireBlockMap(plan, {
      contractNonEmpty: request.stable.contract !== '',
      bootstrapMessageCount: (request.bootstrap?.length ?? 0) * 2,
      translationRole: request.role === 'translation',
    });
  }
  const bootstrapKinds: ('bootstrap.call' | 'bootstrap.result' | 'bootstrap.image')[] = [];
  for (const item of request.bootstrap ?? []) {
    bootstrapKinds.push('bootstrap.call', 'bootstrap.result');
    if (toolImageParts(request, item.callId, protocol).length > 0) {
      bootstrapKinds.push('bootstrap.image');
    }
  }
  if (protocol === 'openai-responses-v1') {
    return refineResponsesWireBlockMap(plan, { bootstrapKinds });
  }
  if (
    protocol === 'openai-chat-v1' ||
    protocol === 'vercel-chat-v1' ||
    protocol === 'deepseek-chat-v1'
  ) {
    return refineChatWireBlockMap(plan, { bootstrapKinds });
  }
  return plan.wireBlockMap;
}

type IndexedWireBlockMap = {
  systemBlockIds: Map<number, string>;
  partBlockIds: Map<string, string>;
  itemBlockIds: Map<string, string>;
  instructionsBlockId?: string;
};

function indexWireBlockMap(entries: readonly WireBlockMapEntry[]): IndexedWireBlockMap {
  const systemBlockIds = new Map<number, string>();
  const partBlockIds = new Map<string, string>();
  const itemLists = new Map<string, string[]>();
  const instructionIds: string[] = [];

  const appendUnique = (list: string[], values: readonly string[]) => {
    for (const value of values) {
      if (!list.includes(value)) list.push(value);
    }
  };

  for (const entry of entries) {
    const label = sanitizeJoinedBlockIds(entry.blockIds);
    for (const span of entry.spans) {
      const [root, index, sub, partIndex] = span.path;
      if (root === 'instructions') {
        appendUnique(instructionIds, entry.blockIds);
      } else if (root === 'system' && typeof index === 'number') {
        if (label) systemBlockIds.set(index, label);
      } else if ((root === 'input' || root === 'messages') && typeof index === 'number') {
        const itemKey = `${root}:${index}`;
        const list = itemLists.get(itemKey) ?? [];
        appendUnique(list, entry.blockIds);
        itemLists.set(itemKey, list);
        if (sub === 'content' && typeof partIndex === 'number' && label) {
          partBlockIds.set(`${itemKey}:${partIndex}`, label);
        }
      }
    }
  }

  const itemBlockIds = new Map<string, string>();
  for (const [key, list] of itemLists) {
    const label = sanitizeJoinedBlockIds(list);
    if (label) itemBlockIds.set(key, label);
  }
  const instructionsBlockId = instructionIds.length
    ? sanitizeJoinedBlockIds(instructionIds)
    : undefined;

  return { systemBlockIds, partBlockIds, itemBlockIds, instructionsBlockId };
}

function extractRawBlocks(
  protocol: ProviderProtocol,
  modelId: string,
  body: Json,
  request?: ProviderRequest,
  wireBlockMap?: readonly WireBlockMapEntry[]
): RawBlock[] {
  if (!isRecord(body)) return [];
  const blocks: RawBlock[] = [];
  const semanticMapEntries =
    wireBlockMap ??
    (request && isSemanticProviderPrompt(request.prompt)
      ? deriveSemanticWireBlockMap(protocol, request)
      : undefined);
  const semanticIndex = semanticMapEntries ? indexWireBlockMap(semanticMapEntries) : undefined;

  if (isGeminiProtocol(protocol)) {
    const mapped = semanticIndex ? undefined : mapGeminiPromptBlockIds(protocol, request);
    const generationConfig = isRecord(body.generation_config) ? body.generation_config : undefined;
    if (body.tools !== undefined || generationConfig?.tool_choice !== undefined) {
      blocks.push({
        key: 'tools',
        kind: 'tools',
        blockId: 'tools',
        value: {
          ...(body.tools !== undefined ? { tools: body.tools } : {}),
          ...(generationConfig?.tool_choice !== undefined
            ? { tool_choice: generationConfig.tool_choice }
            : {}),
        },
      });
    }
    if (typeof body.system_instruction === 'string' && body.system_instruction.length > 0) {
      blocks.push({
        key: 'system_instruction',
        kind: 'system',
        role: 'system',
        blockId: 'system',
        value: body.system_instruction,
      });
    }
    if (Array.isArray(body.input)) {
      for (const [stepIndex, step] of body.input.entries()) {
        const stepType = isRecord(step) && typeof step.type === 'string' ? step.type : undefined;
        const role =
          stepType === 'user_input'
            ? 'user'
            : stepType === 'model_output'
              ? 'model'
              : stepType === 'system_input'
                ? 'system'
                : stepType === 'function_call' || stepType === 'function_result'
                  ? 'tool'
                  : undefined;
        if (isRecord(step) && Array.isArray(step.content)) {
          for (const [partIndex, part] of step.content.entries()) {
            blocks.push({
              key: `input[${stepIndex}].content[${partIndex}]`,
              kind: 'part',
              role,
              blockId: semanticIndex
                ? semanticIndex.partBlockIds.get(`input:${stepIndex}:${partIndex}`)
                : mapped!.contentPartBlockIds[stepIndex]?.[partIndex],
              value: { type: stepType ?? null, part },
            });
          }
        } else {
          const inferred =
            (semanticIndex
              ? semanticIndex.itemBlockIds.get(`input:${stepIndex}`)
              : mapped!.contentPartBlockIds[stepIndex]?.[0]) ??
            (stepType === 'function_call'
              ? 'tool.call'
              : stepType === 'function_result'
                ? 'tool.result'
                : undefined);
          blocks.push({
            key: `input[${stepIndex}]`,
            kind: 'message',
            role,
            blockId: inferred,
            value: step,
          });
        }
      }
    }
    return blocks;
  }

  if (protocol === 'anthropic-messages-v1') {
    const mapped = semanticIndex ? undefined : mapAnthropicPromptBlockIds(request);
    if (body.tools !== undefined || body.tool_choice !== undefined) {
      blocks.push({
        key: 'tools',
        kind: 'tools',
        blockId: 'tools',
        value: {
          ...(body.tools !== undefined ? { tools: body.tools } : {}),
          ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
        },
      });
    }
    if (Array.isArray(body.system)) {
      for (const [index, part] of body.system.entries()) {
        blocks.push({
          key: `system[${index}]`,
          kind: 'system',
          role: 'system',
          blockId: semanticIndex
            ? semanticIndex.systemBlockIds.get(index)
            : mapped!.systemBlockIds[index],
          value: part,
        });
      }
    } else if (body.system !== undefined) {
      blocks.push({
        key: 'system',
        kind: 'system',
        role: 'system',
        blockId: 'system',
        value: body.system,
      });
    }
    if (Array.isArray(body.messages)) {
      for (const [msgIndex, message] of body.messages.entries()) {
        const role = isRecord(message) ? sanitizeRole(message.role) : undefined;
        if (isRecord(message) && Array.isArray(message.content)) {
          for (const [partIndex, part] of message.content.entries()) {
            const inferred =
              (semanticIndex
                ? semanticIndex.partBlockIds.get(`messages:${msgIndex}:${partIndex}`)
                : mapped!.messagePartBlockIds[msgIndex]?.[partIndex]) ??
              (isRecord(part) && part.type === 'tool_use'
                ? 'tool.call'
                : isRecord(part) && part.type === 'tool_result'
                  ? 'tool.result'
                  : undefined);
            blocks.push({
              key: `messages[${msgIndex}].content[${partIndex}]`,
              kind: 'part',
              role,
              blockId: inferred,
              value: { role: role ?? null, part },
            });
          }
        } else {
          blocks.push({
            key: `messages[${msgIndex}]`,
            kind: 'message',
            role,
            blockId: semanticIndex
              ? semanticIndex.itemBlockIds.get(`messages:${msgIndex}`)
              : mapped!.messagePartBlockIds[msgIndex]?.[0],
            value: message,
          });
        }
      }
    }
    return blocks;
  }

  if (protocol === 'openai-responses-v1') {
    const trailingInstructions =
      semanticIndex !== undefined &&
      promptCapabilities('openai-responses-v1', modelId).instructionPlacement ===
        'responses-turn-instructions';
    if (body.tools !== undefined || body.tool_choice !== undefined) {
      blocks.push({
        key: 'tools',
        kind: 'tools',
        blockId: 'tools',
        value: {
          ...(body.tools !== undefined ? { tools: body.tools } : {}),
          ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
        },
      });
    }
    if (!trailingInstructions && body.instructions !== undefined) {
      blocks.push({
        key: 'instructions',
        kind: 'system',
        role: 'system',
        blockId: semanticIndex?.instructionsBlockId ?? 'instructions',
        value: body.instructions,
      });
    }
    if (Array.isArray(body.input)) {
      const mappedBlockIds: (string | undefined)[] = [];
      if (!semanticIndex) {
        let cursor = 0;
        if (isRecord(body.input[0]) && body.input[0].role === 'developer') {
          mappedBlockIds[cursor++] = 'developer.instructions';
        }
        for (let i = 0; i < (request?.bootstrap?.length ?? 0); i++) {
          const callItem = body.input[cursor];
          if (isRecord(callItem) && callItem.type === 'function_call') {
            mappedBlockIds[cursor++] = 'bootstrap.call';
          }
          const resultItem = body.input[cursor];
          if (isRecord(resultItem) && resultItem.type === 'function_call_output') {
            mappedBlockIds[cursor++] = 'bootstrap.result';
          }
          const maybeImg = body.input[cursor];
          if (
            isRecord(maybeImg) &&
            maybeImg.role === 'user' &&
            Array.isArray(maybeImg.content) &&
            maybeImg.content.length > 0 &&
            maybeImg.content.some((part) => isRecord(part) && part.type === 'input_image') &&
            maybeImg.content.every(
              (part) =>
                isRecord(part) &&
                (part.type === 'input_image' ||
                  (part.type === 'input_text' &&
                    typeof part.text === 'string' &&
                    part.text.startsWith('Images from tool result ')))
            )
          ) {
            mappedBlockIds[cursor++] = 'bootstrap.image';
          }
        }
        for (const message of request?.prompt?.messages ?? []) {
          mappedBlockIds[cursor++] = sanitizeBlockId(message.provenance.blockId);
        }
      }
      for (const [index, item] of body.input.entries()) {
        const role = isRecord(item) ? sanitizeRole(item.role) : undefined;
        const promptBlockId =
          (semanticIndex
            ? semanticIndex.itemBlockIds.get(`input:${index}`)
            : mappedBlockIds[index]) ??
          (isRecord(item) && item.type === 'function_call'
            ? 'tool.call'
            : isRecord(item) && item.type === 'function_call_output'
              ? 'tool.result'
              : undefined);
        blocks.push({
          key: `input[${index}]`,
          kind: role === 'developer' ? 'system' : 'message',
          role,
          blockId: promptBlockId,
          value: item,
        });
      }
    }
    if (trailingInstructions && body.instructions !== undefined) {
      blocks.push({
        key: 'instructions',
        kind: 'system',
        role: 'system',
        blockId: semanticIndex?.instructionsBlockId ?? 'instructions',
        value: body.instructions,
      });
    }
    return blocks;
  }

  if (body.tools !== undefined || body.tool_choice !== undefined) {
    blocks.push({
      key: 'tools',
      kind: 'tools',
      blockId: 'tools',
      value: {
        ...(body.tools !== undefined ? { tools: body.tools } : {}),
        ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
      },
    });
  }
  if (Array.isArray(body.messages)) {
    const mappedBlockIds: (string | undefined)[] = [];
    if (!semanticIndex) {
      let cursor = 0;
      if (isRecord(body.messages[0]) && body.messages[0].role === 'system') {
        mappedBlockIds[cursor++] = 'system.instructions';
      }
      for (let i = 0; i < (request?.bootstrap?.length ?? 0); i++) {
        const callMsg = body.messages[cursor];
        if (
          isRecord(callMsg) &&
          callMsg.role === 'assistant' &&
          Array.isArray(callMsg.tool_calls)
        ) {
          mappedBlockIds[cursor++] = 'bootstrap.call';
        }
        const resultMsg = body.messages[cursor];
        if (isRecord(resultMsg) && resultMsg.role === 'tool') {
          mappedBlockIds[cursor++] = 'bootstrap.result';
        }
        const maybeImg = body.messages[cursor];
        if (
          isRecord(maybeImg) &&
          maybeImg.role === 'user' &&
          Array.isArray(maybeImg.content) &&
          maybeImg.content.length > 0 &&
          maybeImg.content.some((part) => isRecord(part) && part.type === 'image_url') &&
          maybeImg.content.every(
            (part) =>
              isRecord(part) &&
              (part.type === 'image_url' ||
                (part.type === 'text' &&
                  typeof part.text === 'string' &&
                  part.text.startsWith('Images from tool result ')))
          )
        ) {
          mappedBlockIds[cursor++] = 'bootstrap.image';
        }
      }
      for (const message of request?.prompt?.messages ?? []) {
        mappedBlockIds[cursor++] = sanitizeBlockId(message.provenance.blockId);
      }
    }
    for (const [index, message] of body.messages.entries()) {
      const role = isRecord(message) ? sanitizeRole(message.role) : undefined;
      const promptBlockId =
        (semanticIndex
          ? semanticIndex.itemBlockIds.get(`messages:${index}`)
          : mappedBlockIds[index]) ??
        (isRecord(message) && role === 'assistant' && Array.isArray(message.tool_calls)
          ? 'tool.call'
          : role === 'tool'
            ? 'tool.result'
            : undefined);
      blocks.push({
        key: `messages[${index}]`,
        kind: role === 'system' ? 'system' : 'message',
        role,
        blockId: promptBlockId,
        value: message,
      });
    }
  }
  return blocks;
}

function stripCacheMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheMarkers);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'cache_control' || key === 'prompt_cache_breakpoint') continue;
    out[key] = stripCacheMarkers(entry);
  }
  return out;
}

export function buildPrefixFingerprint(
  protocol: ProviderProtocol,
  modelId: string,
  body: Json,
  request?: ProviderRequest,
  wireBlockMap?: readonly WireBlockMapEntry[]
): PrefixFingerprint | undefined {
  const isSemantic = wireBlockMap !== undefined || isSemanticProviderPrompt(request?.prompt);
  const raw = extractRawBlocks(protocol, modelId, body, request, wireBlockMap);
  if (!raw.length) return undefined;
  const bounded: RawBlock[] =
    raw.length <= MAX_FINGERPRINT_BLOCKS
      ? raw
      : [
          ...raw.slice(0, MAX_FINGERPRINT_BLOCKS - 1),
          {
            key: `overflow[${MAX_FINGERPRINT_BLOCKS - 1}..${raw.length - 1}]`,
            kind: 'overflow',
            blockId: 'overflow',
            value: raw.slice(MAX_FINGERPRINT_BLOCKS - 1).map((item) => [item.key, item.value]),
          },
        ];

  const prefixHasher = createHash('sha256');
  prefixHasher.update(`prefix-fingerprint-v1\0${protocol}\0${modelId}\n`);
  let prefixBytes = 0;
  const blocks: PrefixFingerprintBlock[] = [];
  for (const item of bounded) {
    const serialized = JSON.stringify(isSemantic ? stripCacheMarkers(item.value) : item.value);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const hash = shortSha256(serialized);
    prefixBytes += bytes;
    prefixHasher.update(`${item.key}\0${hash}\n`);
    const prefixHash = prefixHasher.copy().digest('hex').slice(0, 16);
    blocks.push({
      key: item.key,
      kind: item.kind,
      ...(item.role ? { role: item.role } : {}),
      ...(item.blockId ? { blockId: item.blockId } : {}),
      bytes,
      hash,
      prefixHash,
      prefixBytes,
    });
  }
  return {
    version: 1,
    protocol,
    modelId,
    totalBytes: prefixBytes,
    fullHash: blocks.at(-1)!.prefixHash,
    blocks,
  };
}

export function parsePrefixFingerprint(value: unknown): PrefixFingerprint | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== 1 ||
    typeof raw.protocol !== 'string' ||
    typeof raw.modelId !== 'string' ||
    typeof raw.totalBytes !== 'number' ||
    !Number.isSafeInteger(raw.totalBytes) ||
    raw.totalBytes < 0 ||
    typeof raw.fullHash !== 'string' ||
    !Array.isArray(raw.blocks)
  )
    return null;
  for (const item of raw.blocks) {
    if (
      !isRecord(item) ||
      typeof item.key !== 'string' ||
      typeof item.kind !== 'string' ||
      typeof item.bytes !== 'number' ||
      !Number.isSafeInteger(item.bytes) ||
      item.bytes < 0 ||
      typeof item.hash !== 'string' ||
      typeof item.prefixHash !== 'string' ||
      typeof item.prefixBytes !== 'number' ||
      !Number.isSafeInteger(item.prefixBytes) ||
      item.prefixBytes < 0
    )
      return null;
  }
  return raw as unknown as PrefixFingerprint;
}

export function diffPrefixFingerprints(
  previous: PrefixFingerprint,
  current: PrefixFingerprint
): PrefixDiff {
  const previousBlocks = previous.blocks.length;
  const currentBlocks = current.blocks.length;
  if (previous.protocol !== current.protocol) {
    const first = current.blocks[0];
    const prevFirst = previous.blocks[0];
    return {
      reason: 'protocol-changed',
      matchedBlocks: 0,
      previousBlocks,
      currentBlocks,
      matchedBytes: 0,
      previousBytes: previous.totalBytes,
      currentBytes: current.totalBytes,
      matchRatio: 0,
      divergedAtIndex: 0,
      divergedKey: first?.key ?? null,
      divergedKind: first?.kind ?? null,
      divergedBlockId: first?.blockId ?? null,
      divergedRole: first?.role ?? null,
      previousKey: prevFirst?.key ?? null,
      previousBlockId: prevFirst?.blockId ?? null,
      previousHash: prevFirst?.hash ?? null,
      currentHash: first?.hash ?? null,
    };
  }
  if (previous.modelId !== current.modelId) {
    const first = current.blocks[0];
    const prevFirst = previous.blocks[0];
    return {
      reason: 'model-changed',
      matchedBlocks: 0,
      previousBlocks,
      currentBlocks,
      matchedBytes: 0,
      previousBytes: previous.totalBytes,
      currentBytes: current.totalBytes,
      matchRatio: 0,
      divergedAtIndex: 0,
      divergedKey: first?.key ?? null,
      divergedKind: first?.kind ?? null,
      divergedBlockId: first?.blockId ?? null,
      divergedRole: first?.role ?? null,
      previousKey: prevFirst?.key ?? null,
      previousBlockId: prevFirst?.blockId ?? null,
      previousHash: prevFirst?.hash ?? null,
      currentHash: first?.hash ?? null,
    };
  }

  const limit = Math.min(previousBlocks, currentBlocks);
  let matchedBlocks = 0;
  let matchedBytes = 0;
  for (let i = 0; i < limit; i++) {
    const prev = previous.blocks[i]!;
    const curr = current.blocks[i]!;
    if (prev.key === curr.key && prev.hash === curr.hash && prev.prefixHash === curr.prefixHash) {
      matchedBlocks = i + 1;
      matchedBytes = curr.prefixBytes;
      continue;
    }
    const reason: PrefixDiffReason =
      curr.kind === 'tools' || prev.kind === 'tools'
        ? 'tools-changed'
        : curr.kind === 'system' || prev.kind === 'system'
          ? 'system-changed'
          : prev.key !== curr.key
            ? 'structure-changed'
            : 'content-changed';
    return {
      reason,
      matchedBlocks,
      previousBlocks,
      currentBlocks,
      matchedBytes,
      previousBytes: previous.totalBytes,
      currentBytes: current.totalBytes,
      matchRatio: current.totalBytes > 0 ? matchedBytes / current.totalBytes : 0,
      divergedAtIndex: i,
      divergedKey: curr.key,
      divergedKind: curr.kind,
      divergedBlockId: curr.blockId ?? null,
      divergedRole: curr.role ?? null,
      previousKey: prev.key,
      previousBlockId: prev.blockId ?? null,
      previousHash: prev.hash,
      currentHash: curr.hash,
    };
  }

  if (currentBlocks > previousBlocks) {
    const appended = current.blocks[previousBlocks]!;
    return {
      reason: 'appended',
      matchedBlocks,
      previousBlocks,
      currentBlocks,
      matchedBytes,
      previousBytes: previous.totalBytes,
      currentBytes: current.totalBytes,
      matchRatio: current.totalBytes > 0 ? matchedBytes / current.totalBytes : 1,
      divergedAtIndex: previousBlocks,
      divergedKey: appended.key,
      divergedKind: appended.kind,
      divergedBlockId: appended.blockId ?? null,
      divergedRole: appended.role ?? null,
      previousKey: null,
      previousBlockId: null,
      previousHash: null,
      currentHash: appended.hash,
    };
  }
  if (currentBlocks < previousBlocks) {
    const removed = previous.blocks[currentBlocks]!;
    return {
      reason: 'truncated',
      matchedBlocks,
      previousBlocks,
      currentBlocks,
      matchedBytes,
      previousBytes: previous.totalBytes,
      currentBytes: current.totalBytes,
      matchRatio: current.totalBytes > 0 ? matchedBytes / current.totalBytes : 1,
      divergedAtIndex: currentBlocks,
      divergedKey: null,
      divergedKind: null,
      divergedBlockId: null,
      divergedRole: null,
      previousKey: removed.key,
      previousBlockId: removed.blockId ?? null,
      previousHash: removed.hash,
      currentHash: null,
    };
  }
  return {
    reason: 'identical',
    matchedBlocks,
    previousBlocks,
    currentBlocks,
    matchedBytes,
    previousBytes: previous.totalBytes,
    currentBytes: current.totalBytes,
    matchRatio: 1,
    divergedAtIndex: null,
    divergedKey: null,
    divergedKind: null,
    divergedBlockId: null,
    divergedRole: null,
    previousKey: null,
    previousBlockId: null,
    previousHash: null,
    currentHash: null,
  };
}
