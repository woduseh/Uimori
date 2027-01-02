import { promptCapabilities } from './model-capabilities.js';
import { isGeminiProtocol, type ProviderProtocol } from './product.js';
import { planProviderCache } from './provider-cache.js';
import { ProviderContractError } from './provider-errors.js';
import { providerImagePart } from './provider-image-reference.js';
import type { MessageDiagnostic, NativeMessagePlan } from './provider-messages.js';
import type { SemanticProviderPrompt } from './provider-prompt.js';
import type { LogicalMessage } from './risu-prompt.js';
import {
  effectiveTurnFrameSlot,
  SEMANTIC_STORY_OPENING_ID,
  SEMANTIC_STORY_OPENING_TEXT,
  type PromptZone,
  type SemanticBlockLayout,
  type WireBlockDisposition,
  type WireBlockMapEntry,
  type WireSpan,
} from './semantic-prompt-ir.js';
import type { Json, ProviderRequest } from './transport.js';

export function refineGeminiWireBlockMap(
  plan: NativeMessagePlan | undefined,
  options: {
    contractNonEmpty: boolean;
    systemSegments: readonly string[];
    bootstrapStepCount: number;
    translationRole: boolean;
  }
): WireBlockMapEntry[] | undefined {
  if (!plan?.wireBlockMap) return undefined;
  const offsets: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const [index, segment] of options.systemSegments.entries()) {
    if (index > 0) cursor += 2;
    offsets.push({ start: cursor, end: cursor + segment.length });
    cursor += segment.length;
  }
  const refined: WireBlockMapEntry[] = [];
  let headerCursor = 0;
  if (options.contractNonEmpty) {
    const off = offsets[headerCursor++];
    refined.push({
      blockIds: ['stable.contract'],
      spans: [{ path: ['system_instruction'], ...(off ? off : {}) }],
      disposition: 'synthetic',
    });
  }
  const hostOff = offsets[headerCursor++];
  refined.push({
    blockIds: ['host.instruction'],
    spans: [{ path: ['system_instruction'], ...(hostOff ? hostOff : {}) }],
    disposition: 'synthetic',
  });
  for (let i = 0; i + 1 < options.bootstrapStepCount; i += 2) {
    refined.push(
      {
        blockIds: ['bootstrap.call'],
        spans: [{ path: ['input', i] }],
        disposition: 'synthetic',
      },
      {
        blockIds: ['bootstrap.result'],
        spans: [{ path: ['input', i + 1] }],
        disposition: 'synthetic',
      }
    );
  }
  for (const entry of plan.wireBlockMap) {
    const spans: WireSpan[] = entry.spans.map((span) => {
      if (span.path[0] === 'system_instruction' && typeof span.path[1] === 'number') {
        const off = offsets[headerCursor + span.path[1]];
        return { path: ['system_instruction'], ...(off ? off : {}) };
      }
      if (span.path[0] === 'input' && typeof span.path[1] === 'number') {
        return {
          ...span,
          path: ['input', span.path[1] + options.bootstrapStepCount, ...span.path.slice(2)],
        };
      }
      return span;
    });
    refined.push({ ...entry, spans });
  }
  if (options.translationRole) {
    const tailOff = offsets.at(-1);
    refined.push({
      blockIds: ['translation.format'],
      spans: [{ path: ['system_instruction'], ...(tailOff ? tailOff : {}) }],
      disposition: 'synthetic',
    });
  }
  return refined;
}

export function refineAnthropicWireBlockMap(
  plan: NativeMessagePlan | undefined,
  options: {
    contractNonEmpty: boolean;
    bootstrapMessageCount: number;
    translationRole: boolean;
  }
): WireBlockMapEntry[] | undefined {
  if (!plan?.wireBlockMap) return undefined;
  const refined: WireBlockMapEntry[] = [];
  let headerOffset = 0;
  if (options.contractNonEmpty) {
    refined.push({
      blockIds: ['stable.contract'],
      spans: [{ path: ['system', headerOffset++] }],
      disposition: 'synthetic',
    });
  }
  refined.push({
    blockIds: ['host.instruction'],
    spans: [{ path: ['system', headerOffset++] }],
    disposition: 'synthetic',
  });
  for (let i = 0; i + 1 < options.bootstrapMessageCount; i += 2) {
    refined.push(
      {
        blockIds: ['bootstrap.call'],
        spans: [{ path: ['messages', i, 'content', 0] }],
        disposition: 'synthetic',
      },
      {
        blockIds: ['bootstrap.result'],
        spans: [{ path: ['messages', i + 1, 'content', 0] }],
        disposition: 'synthetic',
      }
    );
  }
  for (const entry of plan.wireBlockMap) {
    const spans: WireSpan[] = entry.spans.map((span) => {
      if (span.path[0] === 'system' && typeof span.path[1] === 'number') {
        return { ...span, path: ['system', span.path[1] + headerOffset, ...span.path.slice(2)] };
      }
      if (span.path[0] === 'messages' && typeof span.path[1] === 'number') {
        return {
          ...span,
          path: ['messages', span.path[1] + options.bootstrapMessageCount, ...span.path.slice(2)],
        };
      }
      return span;
    });
    refined.push({ ...entry, spans });
  }
  if (options.translationRole) {
    refined.push({
      blockIds: ['translation.format'],
      spans: [{ path: ['system', headerOffset + plan.system.length] }],
      disposition: 'synthetic',
    });
  }
  return refined;
}

export function refineResponsesWireBlockMap(
  plan: NativeMessagePlan | undefined,
  options: {
    bootstrapKinds: readonly ('bootstrap.call' | 'bootstrap.result' | 'bootstrap.image')[];
  }
): WireBlockMapEntry[] | undefined {
  if (!plan?.wireBlockMap) return undefined;
  const refined: WireBlockMapEntry[] = [];
  const devFirst = plan.semanticDeveloperFirst === true;
  const baseInputOffset = (devFirst ? 1 : 0) + options.bootstrapKinds.length;
  if (devFirst) {
    refined.push({
      blockIds: ['developer.instructions'],
      spans: [{ path: ['input', 0, 'content', 0] }],
      disposition: 'synthetic',
    });
  } else {
    refined.push({
      blockIds: ['instructions'],
      spans: [{ path: ['instructions'] }],
      disposition: 'synthetic',
    });
  }
  for (const [index, kind] of options.bootstrapKinds.entries()) {
    refined.push({
      blockIds: [kind],
      spans: [{ path: ['input', (devFirst ? 1 : 0) + index] }],
      disposition: 'synthetic',
    });
  }
  for (const entry of plan.wireBlockMap) {
    const spans: WireSpan[] = entry.spans.map((span) => {
      if (devFirst && span.path[0] === 'system' && typeof span.path[1] === 'number') {
        return { ...span, path: ['input', 0, 'content', 1 + span.path[1]] };
      }
      if (span.path[0] === 'input' && typeof span.path[1] === 'number') {
        return {
          ...span,
          path: ['input', span.path[1] + baseInputOffset, ...span.path.slice(2)],
        };
      }
      return span;
    });
    refined.push({ ...entry, spans });
  }
  return refined;
}

export function refineChatWireBlockMap(
  plan: NativeMessagePlan | undefined,
  options: {
    bootstrapKinds: readonly ('bootstrap.call' | 'bootstrap.result' | 'bootstrap.image')[];
    flattenedOffsets?: ReadonlyMap<number, readonly { start: number; end: number }[]>;
  }
): WireBlockMapEntry[] | undefined {
  if (!plan?.wireBlockMap) return undefined;
  const refined: WireBlockMapEntry[] = [
    {
      blockIds: ['system.instructions'],
      spans: [{ path: ['messages', 0] }],
      disposition: 'synthetic',
    },
  ];
  for (const [index, kind] of options.bootstrapKinds.entries()) {
    refined.push({
      blockIds: [kind],
      spans: [{ path: ['messages', 1 + index] }],
      disposition: 'synthetic',
    });
  }
  const offset = 1 + options.bootstrapKinds.length;
  for (const entry of plan.wireBlockMap) {
    const spans: WireSpan[] = entry.spans.map((span) => {
      if (span.path[0] === 'messages' && typeof span.path[1] === 'number') {
        const wireIndex = span.path[1] + offset;
        const flat = options.flattenedOffsets?.get(wireIndex);
        if (flat && span.path[2] === 'content' && typeof span.path[3] === 'number') {
          const partOff = flat[span.path[3]];
          return {
            path: ['messages', wireIndex, 'content'],
            ...(partOff ? { start: partOff.start, end: partOff.end } : {}),
          };
        }
        return { ...span, path: ['messages', wireIndex, ...span.path.slice(2)] };
      }
      return span;
    });
    refined.push({ ...entry, spans });
  }
  return refined;
}

type IndexedSemanticMessage = {
  message: LogicalMessage;
  index: number;
  layout: SemanticBlockLayout;
};

export function lowerSemanticPrompt(
  prompt: SemanticProviderPrompt,
  request: ProviderRequest,
  protocol: ProviderProtocol
): NativeMessagePlan {
  const diagnostics: MessageDiagnostic[] = [];
  const wireBlockMap: WireBlockMapEntry[] = [];
  const system: Json[] = [];
  const messages: Json[] = [];
  const cache = planProviderCache(request, protocol);
  const capabilities = promptCapabilities(protocol, request.modelId);
  const responses = protocol === 'openai-responses-v1';
  const anthropic = protocol === 'anthropic-messages-v1';
  const gemini = isGeminiProtocol(protocol);

  const reject = (code: string, m: LogicalMessage, index: number): never => {
    throw new ProviderContractError(
      `${code}:block=${m.provenance.blockId}:index=${index}:protocol=${protocol}:model=${request.modelId}`
    );
  };
  const note = (
    code: string,
    m: LogicalMessage,
    index: number,
    status: MessageDiagnostic['status'] = 'mapped'
  ) =>
    diagnostics.push({
      code,
      blockId: m.provenance.blockId,
      logicalIndex: index,
      protocol,
      modelId: request.modelId,
      status,
    });

  const constitution: IndexedSemanticMessage[] = [];
  const canon: IndexedSemanticMessage[] = [];
  const workingMemory: IndexedSemanticMessage[] = [];
  const immutableTranscript: IndexedSemanticMessage[] = [];
  const turnContext: IndexedSemanticMessage[] = [];
  const turnDirectives: IndexedSemanticMessage[] = [];
  let currentInput: IndexedSemanticMessage | undefined;

  for (const [index, message] of prompt.messages.entries()) {
    if (message.completion === 'prefill') reject('PROMPT_PREFILL_UNSUPPORTED', message, index);
    const layout = prompt.layout.blocks[message.id];
    if (!layout) reject('SEMANTIC_IR_LAYOUT_MISMATCH', message, index);
    const entry: IndexedSemanticMessage = { message, index, layout };
    if (layout.zone === 'constitution') constitution.push(entry);
    else if (layout.zone === 'canon') canon.push(entry);
    else if (layout.zone === 'workingMemory') workingMemory.push(entry);
    else if (layout.zone === 'immutableTranscript') immutableTranscript.push(entry);
    else if (layout.zone === 'turnFrame') {
      if (effectiveTurnFrameSlot(layout) === 'directives') turnDirectives.push(entry);
      else turnContext.push(entry);
    } else if (layout.zone === 'currentInput') {
      currentInput = entry;
    }
  }

  let cacheCount = 0;
  const cacheIds = new Set<string>();
  const applyAnchors = (item: IndexedSemanticMessage, parts: Record<string, Json>[]) => {
    for (const anchor of prompt.cachePlan.filter((a) => a.afterMessageId === item.message.id)) {
      if (cacheIds.has(item.message.id)) continue;
      if (cache.disabled) {
        cacheIds.add(item.message.id);
        note('PROMPT_CACHE_DISABLED_BY_MODEL', item.message, item.index, 'not-applied');
        continue;
      }
      const supported = cache.breakpoint !== undefined;
      const available = cacheCount < cache.explicitLimit;
      if (!supported || !available) {
        if (anchor.policy === 'require')
          reject(
            supported ? 'PROMPT_CACHE_LIMIT' : 'PROMPT_CACHE_UNSUPPORTED',
            item.message,
            item.index
          );
        note(
          supported ? 'PROMPT_CACHE_LIMIT_NOT_APPLIED' : 'PROMPT_CACHE_NOT_APPLIED',
          item.message,
          item.index,
          'not-applied'
        );
        continue;
      }
      const anchorTarget = parts.findLast(
        (part) =>
          (part.type !== 'text' && part.type !== 'input_text') ||
          (typeof part.text === 'string' && part.text.trim().length > 0)
      );
      if (!anchorTarget) continue;
      anchorTarget[cache.breakpoint!.field] = structuredClone(cache.breakpoint!.value);
      cacheIds.add(item.message.id);
      cacheCount++;
      note('CACHE_BREAKPOINT_ENCODED_HIT_UNVERIFIED', item.message, item.index);
      if (cache.automaticSuppressed && cacheCount === cache.explicitLimit)
        note(
          'PROMPT_AUTOMATIC_CACHE_SKIPPED_FOR_AUTHORED_POINTS',
          item.message,
          item.index,
          'not-applied'
        );
    }
  };

  const toParts = (item: IndexedSemanticMessage): Record<string, Json>[] => {
    const rawParts = item.message.content.map(
      (part): Record<string, Json> =>
        part.type === 'image'
          ? (providerImagePart(part.image, protocol) as Record<string, Json>)
          : responses
            ? { type: 'input_text', text: part.text }
            : { type: 'text', text: part.text }
    );
    const nonEmpty = anthropic
      ? rawParts.filter(
          (part) =>
            part.type !== 'text' || (typeof part.text === 'string' && part.text.trim().length > 0)
        )
      : rawParts;
    const parts = nonEmpty.length > 0 ? nonEmpty : rawParts;
    applyAnchors(item, parts);
    return parts;
  };

  const blockIdsOf = (item: IndexedSemanticMessage): string[] =>
    item.layout.mergedBlockIds?.length
      ? [...item.layout.mergedBlockIds]
      : [item.message.provenance.blockId];

  const directiveTexts: string[] = [];
  const directiveBlockIds: string[] = [];
  for (const item of turnDirectives) {
    const text = item.message.content
      .flatMap((part) => (part.type === 'text' && part.text.trim() ? [part.text.trim()] : []))
      .join('\n\n');
    if (text) {
      directiveTexts.push(text);
      for (const blockId of blockIdsOf(item)) {
        if (!directiveBlockIds.includes(blockId)) directiveBlockIds.push(blockId);
      }
    }
  }
  const directivesText = directiveTexts.join('\n\n');
  const foldedDirectivesText = directivesText
    ? `<turn_directives>\n${directivesText}\n</turn_directives>`
    : '';
  const directiveDisposition: WireBlockDisposition =
    directiveBlockIds.length > 1 ? 'merged' : 'native';
  const primaryDirective = turnDirectives[0];

  if (gemini) {
    let sysSegIndex = 0;
    for (const item of [...constitution, ...canon]) {
      const parts = toParts(item);
      const spans: WireSpan[] = [];
      for (const part of parts) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length === 0) {
          continue;
        }
        system.push(part);
        spans.push({ path: ['system_instruction', sysSegIndex++] });
      }
      if (spans.length > 0) {
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans,
          disposition: 'native',
          zone: item.layout.zone,
        });
        note('LEADING_SYSTEM_TO_DEDICATED_FIELD', item.message, item.index);
      }
    }

    const pushGeminiStep = (
      stepType: 'user_input' | 'model_output' | 'system_input',
      parts: Record<string, Json>[],
      blockIds: readonly string[],
      zone: PromptZone,
      disposition: WireBlockDisposition,
      source?: IndexedSemanticMessage
    ) => {
      const previous = messages.at(-1) as { type: string; content: Json[] } | undefined;
      let stepIndex: number;
      let startPartIndex: number;
      if (previous?.type === stepType) {
        stepIndex = messages.length - 1;
        startPartIndex = previous.content.length;
        previous.content.push(...parts);
        if (source) note('CONSECUTIVE_ROLE_PARTS_COMBINED', source.message, source.index);
      } else {
        stepIndex = messages.length;
        startPartIndex = 0;
        messages.push({ type: stepType, content: parts });
      }
      wireBlockMap.push({
        blockIds: [...blockIds],
        spans: parts.map((_, offset) => ({
          path: ['input', stepIndex, 'content', startPartIndex + offset],
        })),
        disposition,
        zone,
      });
    };

    for (const item of workingMemory) {
      pushGeminiStep(
        'user_input',
        toParts(item),
        blockIdsOf(item),
        'workingMemory',
        'native',
        item
      );
    }
    if (
      workingMemory.length === 0 &&
      immutableTranscript.length > 0 &&
      immutableTranscript[0].message.role === 'assistant'
    ) {
      // Vertex Interactions API drops the trailing `model_output` turn from its implicit
      // prefix cache when `input` starts directly with `model_output`. Prepending the same
      // tiny `<story_opening/>` user anchor already used on Anthropic keeps turn boundaries
      // user-aligned so cross-turn implicit caching covers the full transcript prefix.
      pushGeminiStep(
        'user_input',
        [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
        [SEMANTIC_STORY_OPENING_ID],
        'immutableTranscript',
        'synthetic'
      );
    }
    for (const item of immutableTranscript) {
      const stepType = item.message.role === 'assistant' ? 'model_output' : 'user_input';
      pushGeminiStep(
        stepType,
        toParts(item),
        blockIdsOf(item),
        'immutableTranscript',
        'native',
        item
      );
    }

    const lastStepType = (messages.at(-1) as { type?: string } | undefined)?.type;
    const hasUserTail = turnContext.length > 0 || currentInput !== undefined;
    const useNativeSystemInput =
      capabilities.instructionPlacement === 'gemini-before-user' &&
      lastStepType === 'model_output' &&
      hasUserTail &&
      directivesText.length > 0;

    if (useNativeSystemInput) {
      pushGeminiStep(
        'system_input',
        [{ type: 'text', text: directivesText }],
        directiveBlockIds,
        'turnFrame',
        directiveDisposition
      );
    } else if (foldedDirectivesText) {
      pushGeminiStep(
        'user_input',
        [{ type: 'text', text: foldedDirectivesText }],
        directiveBlockIds,
        'turnFrame',
        'folded'
      );
      if (primaryDirective) {
        note(
          'SEMANTIC_DIRECTIVES_FOLDED_TO_USER',
          primaryDirective.message,
          primaryDirective.index
        );
      }
    }

    for (const item of turnContext) {
      pushGeminiStep('user_input', toParts(item), blockIdsOf(item), 'turnFrame', 'native', item);
    }
    if (currentInput) {
      pushGeminiStep(
        'user_input',
        toParts(currentInput),
        blockIdsOf(currentInput),
        'currentInput',
        'native',
        currentInput
      );
    }

    if (messages.length === 0) throw new ProviderContractError('PROMPT_CONVERSATION_REQUIRED');
    if ((messages.at(-1) as { type?: string } | undefined)?.type === 'model_output') {
      const lastTranscript = immutableTranscript.at(-1)!;
      reject(
        'PROMPT_COMPLETED_ASSISTANT_AT_END_UNSUPPORTED',
        lastTranscript.message,
        lastTranscript.index
      );
    }

    return {
      messages,
      system,
      options: cache.options,
      diagnostics,
      capabilityVersion: 'semantic-ir-2026-12',
      wireBlockMap,
    };
  }

  if (anthropic) {
    for (const item of [...constitution, ...canon]) {
      const parts = toParts(item);
      const startIndex = system.length;
      system.push(...parts);
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({ path: ['system', startIndex + offset] })),
        disposition: 'native',
        zone: item.layout.zone,
      });
      note('LEADING_SYSTEM_TO_DEDICATED_FIELD', item.message, item.index);
    }

    if (workingMemory.length > 0) {
      const msgIndex = messages.length;
      const combinedParts: Json[] = [];
      for (const item of workingMemory) {
        const parts = toParts(item);
        const startPart = combinedParts.length;
        combinedParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: ['messages', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'workingMemory',
        });
      }
      messages.push({ role: 'user', content: combinedParts });
    } else if (
      immutableTranscript.length > 0 &&
      immutableTranscript[0].message.role === 'assistant'
    ) {
      const msgIndex = messages.length;
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
      });
      wireBlockMap.push({
        blockIds: [SEMANTIC_STORY_OPENING_ID],
        spans: [{ path: ['messages', msgIndex, 'content', 0] }],
        disposition: 'synthetic',
        zone: 'immutableTranscript',
      });
    }

    for (const item of immutableTranscript) {
      const parts = toParts(item);
      const prev = messages.at(-1) as { role?: string; content?: Json[] } | undefined;
      if (
        item.message.role === 'assistant' &&
        prev?.role === 'assistant' &&
        Array.isArray(prev.content)
      ) {
        const msgIndex = messages.length - 1;
        const startPart = prev.content.length;
        prev.content.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: ['messages', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'immutableTranscript',
        });
        continue;
      }
      const msgIndex = messages.length;
      messages.push({ role: item.message.role, content: parts });
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({ path: ['messages', msgIndex, 'content', offset] })),
        disposition: 'native',
        zone: 'immutableTranscript',
      });
    }

    const hasUserTail = turnContext.length > 0 || currentInput !== undefined;
    const canUseTerminalSystem = capabilities.instructionPlacement === 'anthropic-after-user';

    if (canUseTerminalSystem) {
      if (hasUserTail) {
        const msgIndex = messages.length;
        const tailParts: Json[] = [];
        for (const item of turnContext) {
          const parts = toParts(item);
          const startPart = tailParts.length;
          tailParts.push(...parts);
          wireBlockMap.push({
            blockIds: blockIdsOf(item),
            spans: parts.map((_, offset) => ({
              path: ['messages', msgIndex, 'content', startPart + offset],
            })),
            disposition: 'native',
            zone: 'turnFrame',
          });
        }
        if (currentInput) {
          const parts = toParts(currentInput);
          const startPart = tailParts.length;
          tailParts.push(...parts);
          wireBlockMap.push({
            blockIds: blockIdsOf(currentInput),
            spans: parts.map((_, offset) => ({
              path: ['messages', msgIndex, 'content', startPart + offset],
            })),
            disposition: 'native',
            zone: 'currentInput',
          });
        }
        messages.push({ role: 'user', content: tailParts });
        if (directivesText.length > 0) {
          const sysMsgIndex = messages.length;
          messages.push({ role: 'system', content: [{ type: 'text', text: directivesText }] });
          wireBlockMap.push({
            blockIds: directiveBlockIds,
            spans: [{ path: ['messages', sysMsgIndex, 'content', 0] }],
            disposition: directiveDisposition,
            zone: 'turnFrame',
          });
        }
      } else if (directivesText.length > 0) {
        const lastRole = (messages.at(-1) as { role?: string } | undefined)?.role;
        if (lastRole === 'user') {
          const sysMsgIndex = messages.length;
          messages.push({ role: 'system', content: [{ type: 'text', text: directivesText }] });
          wireBlockMap.push({
            blockIds: directiveBlockIds,
            spans: [{ path: ['messages', sysMsgIndex, 'content', 0] }],
            disposition: directiveDisposition,
            zone: 'turnFrame',
          });
        } else {
          const userMsgIndex = messages.length;
          messages.push({ role: 'user', content: [{ type: 'text', text: foldedDirectivesText }] });
          wireBlockMap.push({
            blockIds: directiveBlockIds,
            spans: [{ path: ['messages', userMsgIndex, 'content', 0] }],
            disposition: 'folded',
            zone: 'turnFrame',
          });
          if (primaryDirective) {
            note(
              'SEMANTIC_DIRECTIVES_FOLDED_TO_USER',
              primaryDirective.message,
              primaryDirective.index
            );
          }
        }
      }
    } else if (hasUserTail || foldedDirectivesText) {
      const msgIndex = messages.length;
      const tailParts: Json[] = [];
      for (const item of turnContext) {
        const parts = toParts(item);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: ['messages', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'turnFrame',
        });
      }
      if (currentInput) {
        const parts = toParts(currentInput);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(currentInput),
          spans: parts.map((_, offset) => ({
            path: ['messages', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'currentInput',
        });
      }
      if (foldedDirectivesText) {
        const startPart = tailParts.length;
        tailParts.push({ type: 'text', text: foldedDirectivesText });
        wireBlockMap.push({
          blockIds: directiveBlockIds,
          spans: [{ path: ['messages', msgIndex, 'content', startPart] }],
          disposition: 'folded',
          zone: 'turnFrame',
        });
        if (primaryDirective) {
          note(
            'SEMANTIC_DIRECTIVES_FOLDED_TO_USER',
            primaryDirective.message,
            primaryDirective.index
          );
        }
      }
      messages.push({ role: 'user', content: tailParts });
    }

    if (messages.length === 0) throw new ProviderContractError('PROMPT_CONVERSATION_REQUIRED');
    if ((messages.at(-1) as { role?: string } | undefined)?.role === 'assistant') {
      const lastTranscript = immutableTranscript.at(-1)!;
      reject(
        'PROMPT_COMPLETED_ASSISTANT_AT_END_UNSUPPORTED',
        lastTranscript.message,
        lastTranscript.index
      );
    }

    return {
      messages,
      system,
      options: cache.options,
      diagnostics,
      capabilityVersion: 'semantic-ir-2026-12',
      wireBlockMap,
    };
  }

  if (responses && capabilities.instructionPlacement === 'responses-turn-instructions') {
    for (const item of [...constitution, ...canon]) {
      const parts = toParts(item);
      const startIndex = system.length;
      system.push(...parts);
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({ path: ['system', startIndex + offset] })),
        disposition: 'native',
        zone: item.layout.zone,
      });
    }

    if (workingMemory.length > 0) {
      const msgIndex = messages.length;
      const combinedParts: Json[] = [];
      for (const item of workingMemory) {
        const parts = toParts(item);
        const startPart = combinedParts.length;
        combinedParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: ['input', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'workingMemory',
        });
      }
      messages.push({ role: 'user', content: combinedParts });
    }

    for (const item of immutableTranscript) {
      const msgIndex = messages.length;
      const parts = toParts(item);
      messages.push({ role: item.message.role, content: parts });
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({ path: ['input', msgIndex, 'content', offset] })),
        disposition: 'native',
        zone: 'immutableTranscript',
      });
    }

    if (turnContext.length > 0 || currentInput !== undefined) {
      const msgIndex = messages.length;
      const tailParts: Json[] = [];
      for (const item of turnContext) {
        const parts = toParts(item);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: ['input', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'turnFrame',
        });
      }
      if (currentInput) {
        const parts = toParts(currentInput);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(currentInput),
          spans: parts.map((_, offset) => ({
            path: ['input', msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'currentInput',
        });
      }
      messages.push({ role: 'user', content: tailParts });
    }

    let turnInstructions: string | undefined;
    if (directivesText.length > 0) {
      turnInstructions = directivesText;
      wireBlockMap.push({
        blockIds: directiveBlockIds,
        spans: [{ path: ['instructions'], start: 0, end: directivesText.length }],
        disposition: directiveDisposition,
        zone: 'turnFrame',
      });
    }

    return {
      messages,
      system,
      ...(turnInstructions !== undefined ? { turnInstructions } : {}),
      semanticDeveloperFirst: true,
      options: cache.options,
      diagnostics,
      capabilityVersion: 'semantic-ir-2026-12',
      wireBlockMap,
    };
  }

  // Ordered-system or fold-into-user protocols: non-6.2 OpenAI Responses, OpenAI Chat,
  // DeepSeek, Vercel, Codex, Fixture.
  const listKey = responses ? 'input' : 'messages';
  for (const item of [...constitution, ...canon]) {
    const msgIndex = messages.length;
    const parts = toParts(item);
    messages.push({ role: 'system', content: parts });
    wireBlockMap.push({
      blockIds: blockIdsOf(item),
      spans: parts.map((_, offset) => ({ path: [listKey, msgIndex, 'content', offset] })),
      disposition: 'native',
      zone: item.layout.zone,
    });
  }

  if (workingMemory.length > 0) {
    const msgIndex = messages.length;
    const combinedParts: Json[] = [];
    for (const item of workingMemory) {
      const parts = toParts(item);
      const startPart = combinedParts.length;
      combinedParts.push(...parts);
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({
          path: [listKey, msgIndex, 'content', startPart + offset],
        })),
        disposition: 'native',
        zone: 'workingMemory',
      });
    }
    messages.push({ role: 'user', content: combinedParts });
  }

  for (const item of immutableTranscript) {
    const msgIndex = messages.length;
    const parts = toParts(item);
    messages.push({ role: item.message.role, content: parts });
    wireBlockMap.push({
      blockIds: blockIdsOf(item),
      spans: parts.map((_, offset) => ({ path: [listKey, msgIndex, 'content', offset] })),
      disposition: 'native',
      zone: 'immutableTranscript',
    });
  }

  const orderedSystem = capabilities.instructionPlacement === 'ordered-system';
  if (orderedSystem) {
    if (directivesText.length > 0) {
      const msgIndex = messages.length;
      messages.push({
        role: 'system',
        content: [{ type: responses ? 'input_text' : 'text', text: directivesText }],
      });
      wireBlockMap.push({
        blockIds: directiveBlockIds,
        spans: [{ path: [listKey, msgIndex, 'content', 0] }],
        disposition: directiveDisposition,
        zone: 'turnFrame',
      });
    }
    if (turnContext.length > 0 || currentInput !== undefined) {
      const msgIndex = messages.length;
      const tailParts: Json[] = [];
      for (const item of turnContext) {
        const parts = toParts(item);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(item),
          spans: parts.map((_, offset) => ({
            path: [listKey, msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'turnFrame',
        });
      }
      if (currentInput) {
        const parts = toParts(currentInput);
        const startPart = tailParts.length;
        tailParts.push(...parts);
        wireBlockMap.push({
          blockIds: blockIdsOf(currentInput),
          spans: parts.map((_, offset) => ({
            path: [listKey, msgIndex, 'content', startPart + offset],
          })),
          disposition: 'native',
          zone: 'currentInput',
        });
      }
      messages.push({ role: 'user', content: tailParts });
    }
  } else if (foldedDirectivesText || turnContext.length > 0 || currentInput !== undefined) {
    const msgIndex = messages.length;
    const tailParts: Json[] = [];
    if (foldedDirectivesText) {
      tailParts.push({ type: responses ? 'input_text' : 'text', text: foldedDirectivesText });
      wireBlockMap.push({
        blockIds: directiveBlockIds,
        spans: [{ path: [listKey, msgIndex, 'content', 0] }],
        disposition: 'folded',
        zone: 'turnFrame',
      });
      if (primaryDirective) {
        note(
          'SEMANTIC_DIRECTIVES_FOLDED_TO_USER',
          primaryDirective.message,
          primaryDirective.index
        );
      }
    }
    for (const item of turnContext) {
      const parts = toParts(item);
      const startPart = tailParts.length;
      tailParts.push(...parts);
      wireBlockMap.push({
        blockIds: blockIdsOf(item),
        spans: parts.map((_, offset) => ({
          path: [listKey, msgIndex, 'content', startPart + offset],
        })),
        disposition: 'native',
        zone: 'turnFrame',
      });
    }
    if (currentInput) {
      const parts = toParts(currentInput);
      const startPart = tailParts.length;
      tailParts.push(...parts);
      wireBlockMap.push({
        blockIds: blockIdsOf(currentInput),
        spans: parts.map((_, offset) => ({
          path: [listKey, msgIndex, 'content', startPart + offset],
        })),
        disposition: 'native',
        zone: 'currentInput',
      });
    }
    messages.push({ role: 'user', content: tailParts });
  }

  return {
    messages,
    system,
    options: cache.options,
    diagnostics,
    capabilityVersion: 'semantic-ir-2026-12',
    wireBlockMap,
  };
}
