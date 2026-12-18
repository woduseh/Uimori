import { isNativeCreativeProgram } from '../../core/creative-preset.js';
import { estimateContextTokens, estimateImageTokens } from '../../core/context-budget.js';
import { createDefaultRisuPrompt } from '../../core/prompt-defaults.js';
import { DEFAULT_MAIN_PROMPT } from '../../core/prompts.js';
import {
  NATIVE_HOST_CONTEXT_ID,
  NATIVE_STATIC_HOST_CONTEXT_ID,
} from '../../core/provider-messages.js';
import { semanticLayoutOfPrompt } from '../../core/provider-prompt.js';
import type { RequestPreviewSemantic } from '../../core/request-preview.js';
import type { LogicalMessage } from '../../core/risu-prompt.js';
import {
  MAIN_CONTEXT_PARTS,
  type MainContextPart,
  type MainContextParts,
} from '../../core/scene-usage.js';
import {
  effectiveTurnFrameSlot,
  SEMANTIC_PROMPT_IR_VERSION,
  type SemanticLayout,
} from '../../core/semantic-prompt-ir.js';
import type { ProviderRequest } from '../../core/transport.js';
import type { RunSnapshot } from '../../core/types.js';

const BLOCK_ID = /^risu-block-(\d+)(?::|$)/u;
const LORE_MESSAGES =
  /^(lore-reference:|__native_lore:|__host_background_lore__$|__host_scene_lore__$)/u;
const blockParts: Record<string, MainContextPart> = {
  plain: 'prompt',
  chatML: 'prompt',
  postEverything: 'prompt',
  chat: 'botDescription',
  description: 'botDescription',
  persona: 'persona',
  lorebook: 'lore',
  authornote: 'authorNote',
};

function blockTypes(snapshot: RunSnapshot): unknown[] {
  const program =
    snapshot.profile?.promptPresets?.main?.program ?? createDefaultRisuPrompt(DEFAULT_MAIN_PROMPT);
  if (isNativeCreativeProgram(program)) return [];
  return (program.nativeRisuPreset.preset.promptTemplate as { type?: unknown }[]).map(
    (block) => block.type
  );
}

function messagePart(message: LogicalMessage, types: unknown[]): MainContextPart {
  const { blockId, origin, sourceMessageId } = message.provenance;
  if (origin === 'current') return 'request';
  if (sourceMessageId === 'context-summary') return 'summary';
  if (origin === 'history') return 'history';
  if (blockId === NATIVE_HOST_CONTEXT_ID || blockId === NATIVE_STATIC_HOST_CONTEXT_ID)
    return 'appInstructions';
  if (LORE_MESSAGES.test(blockId)) return 'lore';
  const index = BLOCK_ID.exec(blockId)?.[1];
  const type = index === undefined ? undefined : types[Number(index) - 1];
  return (typeof type === 'string' && blockParts[type]) || 'other';
}

function semanticMessagePart(message: LogicalMessage, layout: SemanticLayout): MainContextPart {
  const entry = layout.blocks[message.id];
  if (!entry) {
    if (message.provenance.origin === 'current') return 'request';
    if (message.provenance.origin === 'history') return 'history';
    return 'other';
  }
  if (entry.zone === 'currentInput' || entry.provenance.origin === 'current') return 'request';
  if (entry.zone === 'workingMemory') return 'summary';
  if (entry.zone === 'immutableTranscript' || entry.provenance.origin === 'history')
    return 'history';
  if (entry.category === 'tool-history') return 'appInstructions';
  if (entry.category === 'canon-persona') return 'persona';
  if (entry.category === 'canon-character') return 'botDescription';
  if (entry.category === 'canon-world') {
    return entry.provenance.sourceKind === 'host-context-static'
      ? 'appInstructions'
      : 'botDescription';
  }
  if (entry.category === 'canon-lore') return 'lore';
  if (entry.category === 'turn-context') {
    switch (entry.provenance.sourceKind) {
      case 'dynamic-lore':
      case 'narrative-frame':
        return 'lore';
      case 'story-guide':
        return 'storyGuide';
      case 'author-note':
      case 'global-note':
      case 'story-notes':
        return 'authorNote';
      case 'host-context-dynamic':
      case 'tool-history':
      case 'work-script-context':
        return 'appInstructions';
      case 'reader-preference':
      case 'post-everything':
      case 'user-handoff':
      case 'work-controls':
        return 'prompt';
      default:
        return 'other';
    }
  }
  if (entry.zone === 'constitution' || entry.category === 'turn-directive') return 'prompt';
  return 'other';
}

export function semanticZoneTokenSummary(
  request: ProviderRequest
): RequestPreviewSemantic['zones'] {
  const zones: RequestPreviewSemantic['zones'] = {
    constitution: 0,
    canon: 0,
    workingMemory: 0,
    immutableTranscript: 0,
    turnFrameDirectives: 0,
    turnFrameContext: 0,
    currentInput: 0,
  };
  const semanticLayout = semanticLayoutOfPrompt(request.prompt);
  if (!request.prompt || !semanticLayout) return zones;
  const budget = request.contextBudget;
  type ZoneKey = keyof RequestPreviewSemantic['zones'];
  const texts = new Map<ZoneKey, string[]>();
  const images = new Map<ZoneKey, number>();
  const pushText = (key: ZoneKey, text: string) => {
    if (!text) return;
    const list = texts.get(key);
    if (list) list.push(text);
    else texts.set(key, [text]);
  };
  if (request.stable.contract.trim()) {
    pushText('constitution', request.stable.contract);
  }
  for (const message of request.prompt.messages) {
    const entry = semanticLayout.blocks[message.id];
    if (!entry) continue;
    const zoneKey: ZoneKey =
      entry.zone === 'turnFrame'
        ? effectiveTurnFrameSlot(entry) === 'directives'
          ? 'turnFrameDirectives'
          : 'turnFrameContext'
        : entry.zone;
    for (const part of message.content) {
      if (part.type === 'text') pushText(zoneKey, part.text);
      else if (part.type === 'image') {
        images.set(
          zoneKey,
          (images.get(zoneKey) ?? 0) +
            estimateImageTokens(part.image.input.width, part.image.input.height)
        );
      }
    }
  }
  for (const key of Object.keys(zones) as ZoneKey[]) {
    const zoneTexts = texts.get(key);
    zones[key] =
      (zoneTexts?.length ? estimateContextTokens(zoneTexts.join('\n'), budget) : 0) +
      (images.get(key) ?? 0);
  }
  return zones;
}

export function continuedContextParts(first: MainContextParts, total: number): MainContextParts {
  const before = Object.values(first).reduce((sum, tokens) => sum + (tokens ?? 0), 0);
  if (total <= before || before <= 0) {
    const parts: MainContextParts = {};
    let assigned = 0;
    for (const part of MAIN_CONTEXT_PARTS) {
      const share = before > 0 ? Math.floor(((first[part] ?? 0) * total) / before) : 0;
      if (share > 0) parts[part] = share;
      assigned += share;
    }
    if (total > assigned) parts.other = (parts.other ?? 0) + total - assigned;
    return parts;
  }
  return { ...first, toolResults: (first.toolResults ?? 0) + total - before };
}

export function mainContextParts(
  snapshot: RunSnapshot,
  request: ProviderRequest,
  total: number
): MainContextParts | undefined {
  if (!request.prompt || request.opaqueState != null || !request.contextBudget) return undefined;
  const budget = request.contextBudget;
  const semanticLayout =
    semanticLayoutOfPrompt(request.prompt) ??
    (snapshot.promptCompilation?.compilerVersion === SEMANTIC_PROMPT_IR_VERSION
      ? snapshot.promptCompilation.layout
      : undefined);
  const types = semanticLayout ? [] : blockTypes(snapshot);
  const texts = new Map<MainContextPart, string[]>([
    ['appInstructions', [request.stable.contract]],
  ]);
  const images = new Map<MainContextPart, number>();
  for (const message of request.prompt.messages) {
    const part = semanticLayout
      ? semanticMessagePart(message, semanticLayout)
      : messagePart(message, types);
    if (part === 'other') continue;
    for (const content of message.content) {
      if (content.type === 'text') texts.set(part, [...(texts.get(part) ?? []), content.text]);
      else if (content.type === 'image')
        images.set(
          part,
          (images.get(part) ?? 0) +
            estimateImageTokens(content.image.input.width, content.image.input.height)
        );
    }
  }
  const guide =
    !semanticLayout && snapshot.storyGuide?.config.enabled
      ? snapshot.storyGuide.brief?.text
      : undefined;
  if (guide) texts.set('storyGuide', [guide]);
  const measured = new Map<MainContextPart, number>();
  for (const part of MAIN_CONTEXT_PARTS) {
    const text = texts.get(part);
    const tokens =
      (text ? estimateContextTokens(text.join('\n'), budget) : 0) + (images.get(part) ?? 0);
    if (tokens > 0) measured.set(part, tokens);
  }
  if (
    !semanticLayout &&
    guide &&
    request.prompt.messages.some((message) => message.provenance.blockId === NATIVE_HOST_CONTEXT_ID)
  ) {
    const adjusted = Math.max(
      0,
      (measured.get('appInstructions') ?? 0) - (measured.get('storyGuide') ?? 0)
    );
    if (adjusted > 0) measured.set('appInstructions', adjusted);
    else measured.delete('appInstructions');
  }
  if (request.stable.tools.length)
    measured.set('tools', estimateContextTokens(request.stable.tools, budget));
  const sum = [...measured.values()].reduce((value, tokens) => value + tokens, 0);
  const ratio = sum > total ? total / sum : 1;
  const parts: MainContextParts = {};
  let assigned = 0;
  for (const [part, tokens] of measured) {
    const share = Math.floor(tokens * ratio);
    if (share > 0) parts[part] = share;
    assigned += share;
  }
  if (total > assigned) parts.other = total - assigned;
  return parts;
}
