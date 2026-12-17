import { EXECUTION_INPUT_MAX_CHARS } from './content-limits.js';
import {
  CREATIVE_MODES,
  validateCreativePolicy,
  type CreativeMode,
  type CreativePolicy,
} from './creative-policy.js';
import { jsonStringSize } from './prompt-values.js';
import { validateRequestFile, type RequestFilePart } from './request-files.js';
import { validateRequestImage, type RequestImagePart } from './request-images.js';
import type { LogicalMessage, PromptCacheAnchor } from './risu-prompt.js';
import type { SemanticProviderPrompt } from './provider-prompt.js';

export const SEMANTIC_PROMPT_IR_VERSION = 'uimori-semantic-ir-1' as const;
export type SemanticPromptIRVersion = typeof SEMANTIC_PROMPT_IR_VERSION;

export const PROMPT_ZONES = [
  'constitution',
  'canon',
  'workingMemory',
  'immutableTranscript',
  'turnFrame',
  'currentInput',
] as const;
export type PromptZone = (typeof PROMPT_ZONES)[number];

export const SEMANTIC_AUTHORITIES = [
  'host-policy',
  'creative-policy',
  'author-direction',
  'reference',
  'derived-memory',
  'conversation',
] as const;
export type SemanticAuthority = (typeof SEMANTIC_AUTHORITIES)[number];

export const CACHE_STABILITIES = [
  'session-static',
  'epoch-stable',
  'append-only',
  'volatile',
] as const;
export type CacheStability = (typeof CACHE_STABILITIES)[number];

export const SEMANTIC_BLOCK_CATEGORIES = [
  'host-policy',
  'creative-policy',
  'canon-premise',
  'canon-world',
  'canon-persona',
  'canon-character',
  'canon-lore',
  'working-memory',
  'transcript-turn',
  'authored-opening',
  'turn-context',
  'turn-directive',
  'tool-history',
  'current-input',
] as const;
export type SemanticBlockCategory = (typeof SEMANTIC_BLOCK_CATEGORIES)[number];

export const MAX_SEMANTIC_CACHE_ANCHORS = 3;
export const SEMANTIC_MERGED_DIRECTIVES_ID = 'semantic.turn.directives';
export const SEMANTIC_TOOL_HISTORY_BLOCK_ID = 'semantic.turn.tool-history';
export const SEMANTIC_LAST_CALL_BLOCK_ID = 'semantic.turn.last-call';
export const SEMANTIC_STORY_OPENING_ID = 'semantic.story-opening';
export const SEMANTIC_STORY_OPENING_TEXT = '<story_opening/>';
export const SEMANTIC_STATIC_HOST_CONTEXT_ID = 'semantic.canon.host-static';
export const SEMANTIC_DYNAMIC_HOST_CONTEXT_ID = 'semantic.turn.host-dynamic';

export type BlockProvenance = {
  blockId: string;
  origin: 'prompt' | 'history' | 'current';
  sourceKind?: string;
  sourceId?: string;
  sourceRevision?: string;
  sourceHash?: string;
  runId?: string;
  sourceMessageId?: string;
};

export type SemanticPart = { type: 'text'; text: string } | RequestImagePart | RequestFilePart;

export type SemanticBlock = {
  id: string;
  zone: PromptZone;
  authority: SemanticAuthority;
  stability: CacheStability;
  category: SemanticBlockCategory;
  content: readonly SemanticPart[];
  provenance: BlockProvenance;
};

export type SemanticTranscriptTurn = {
  id: string;
  role: 'user' | 'assistant';
  content: readonly SemanticPart[];
  provenance: BlockProvenance;
  authoredStart?: boolean;
};

export type SemanticCacheAnchor = {
  blockId: string;
  afterBlockId: string;
  policy: 'prefer' | 'require';
};

export type SemanticPromptMeta = {
  presetFamily?: 'uimori' | 'pheme' | 'custom';
  presetEdition?: string;
  presetDialect?: CreativeMode;
  creativePolicy?: CreativePolicy;
  policyDigest?: string;
  visibilityKey?: string;
  compilerDigest?: string;
  withheldSecretCount?: number;
  personaUse?: 'included' | 'unused';
  contextGuard?: boolean;
};

export type SemanticPromptIR = {
  version: SemanticPromptIRVersion;
  constitution: readonly SemanticBlock[];
  canon: readonly SemanticBlock[];
  workingMemory?: readonly SemanticBlock[];
  immutableTranscript: readonly SemanticTranscriptTurn[];
  turnFrame: {
    context: readonly SemanticBlock[];
    directives: readonly SemanticBlock[];
  };
  currentInput?: SemanticBlock;
  cacheAnchors?: readonly SemanticCacheAnchor[];
  meta?: SemanticPromptMeta;
};

export type SemanticBlockLayout = {
  zone: PromptZone;
  authority: SemanticAuthority;
  stability: CacheStability;
  category: SemanticBlockCategory;
  provenance: BlockProvenance;
  turnFrameSlot?: 'context' | 'directives';
  authoredStart?: boolean;
  mergedBlockIds?: string[];
};

export type SemanticLayout = {
  version: SemanticPromptIRVersion;
  blocks: Record<string, SemanticBlockLayout>;
  zoneOrder?: Partial<Record<PromptZone, string[]>>;
};

export type FlattenedSemanticOrigin = {
  version: SemanticPromptIRVersion;
  layout: SemanticLayout;
  meta?: SemanticPromptMeta;
};

export type WireSpan = {
  path: readonly (string | number)[];
  start?: number;
  end?: number;
};

export type WireBlockDisposition = 'native' | 'merged' | 'folded' | 'synthetic' | 'omitted';

export type WireBlockMapEntry = {
  blockIds: readonly string[];
  spans: readonly WireSpan[];
  disposition: WireBlockDisposition;
  zone?: PromptZone;
};

export type SemanticToolHistoryEvent = {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  denied: boolean;
};

export class SemanticPromptError extends Error {
  readonly statusCode = 400;
  readonly code: string;
  readonly blockId?: string;
  constructor(code: string, blockId?: string) {
    super(`${code}${blockId ? ` (${blockId})` : ''}`);
    this.code = code;
    this.blockId = blockId;
    this.name = 'SemanticPromptError';
  }
}

const OPAQUE_ASCII_ID_RE = /^[a-zA-Z0-9_.:-]+$/u;
const PROMPT_ZONE_SET = new Set<string>(PROMPT_ZONES);
const SEMANTIC_AUTHORITY_SET = new Set<string>(SEMANTIC_AUTHORITIES);
const CACHE_STABILITY_SET = new Set<string>(CACHE_STABILITIES);
const SEMANTIC_CATEGORY_SET = new Set<string>(SEMANTIC_BLOCK_CATEGORIES);
const PRESET_FAMILIES = new Set(['uimori', 'pheme', 'custom']);
const PRESET_DIALECTS = new Set<string>(CREATIVE_MODES);
const PERSONA_USES = new Set(['included', 'unused']);

function fail(code: string, blockId?: string): never {
  throw new SemanticPromptError(code, blockId);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function allowedObject(
  value: unknown,
  allowed: readonly string[],
  blockId?: string
): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    return fail('PROMPT_INVALID_FIELDS', blockId);
  return value;
}

function assertString(value: unknown, max = 200, blockId?: string): asserts value is string {
  if (typeof value !== 'string' || value.length > max) fail('PROMPT_INVALID_STRING', blockId);
}

export function assertOpaquePromptId(value: unknown, blockId?: string): asserts value is string {
  assertString(value, 160, blockId);
  if (!value || !OPAQUE_ASCII_ID_RE.test(value)) fail('PROMPT_INVALID_ID', blockId);
}

function isNonEmptyContent(content: readonly SemanticPart[]): boolean {
  return content.some((part) => part.type !== 'text' || part.text.trim().length > 0);
}

function cloneParts(
  content: readonly SemanticPart[],
  allowMedia: boolean,
  blockId: string
): SemanticPart[] {
  if (!Array.isArray(content) || content.length < 1) fail('PROMPT_INVALID_MESSAGE', blockId);
  const parts: SemanticPart[] = [];
  for (const raw of content) {
    if (!isRecord(raw)) fail('PROMPT_INVALID_MESSAGE', blockId);
    if (raw.type === 'image') {
      const part = allowedObject(raw, ['type', 'image'], blockId);
      if (!allowMedia) fail('PROMPT_INVALID_IMAGE', blockId);
      let validatedImage: RequestImagePart['image'];
      try {
        validatedImage = validateRequestImage(part.image);
      } catch {
        fail('PROMPT_INVALID_IMAGE', blockId);
      }
      parts.push({ type: 'image', image: structuredClone(validatedImage) });
    } else if (raw.type === 'file') {
      const part = allowedObject(raw, ['type', 'file'], blockId);
      if (!allowMedia) fail('PROMPT_INVALID_FILE', blockId);
      let validatedFile: RequestFilePart['file'];
      try {
        validatedFile = validateRequestFile(part.file);
      } catch {
        fail('PROMPT_INVALID_FILE', blockId);
      }
      parts.push({ type: 'file', file: structuredClone(validatedFile) });
    } else if (raw.type === 'text') {
      const part = allowedObject(raw, ['type', 'text'], blockId);
      assertString(part.text, EXECUTION_INPUT_MAX_CHARS, blockId);
      parts.push({ type: 'text', text: part.text });
    } else {
      fail('PROMPT_INVALID_MESSAGE', blockId);
    }
  }
  const nonEmpty = parts.filter((part) => part.type !== 'text' || part.text.trim().length > 0);
  return nonEmpty.length > 0 ? nonEmpty : parts;
}

function validateBlockProvenance(value: unknown, blockId?: string): BlockProvenance {
  const raw = allowedObject(
    value,
    [
      'blockId',
      'origin',
      'sourceKind',
      'sourceId',
      'sourceRevision',
      'sourceHash',
      'runId',
      'sourceMessageId',
    ],
    blockId
  );
  assertOpaquePromptId(raw.blockId, blockId);
  if (!['prompt', 'history', 'current'].includes(String(raw.origin)))
    fail('PROMPT_INVALID_PROVENANCE', blockId ?? String(raw.blockId));
  if (raw.sourceId !== undefined) assertOpaquePromptId(raw.sourceId, raw.blockId);
  for (const key of ['sourceKind', 'sourceRevision', 'sourceHash', 'runId', 'sourceMessageId']) {
    if (raw[key] !== undefined) assertString(raw[key], 200, raw.blockId);
  }
  return {
    blockId: raw.blockId,
    origin: raw.origin as BlockProvenance['origin'],
    ...(raw.sourceKind !== undefined ? { sourceKind: raw.sourceKind as string } : {}),
    ...(raw.sourceId !== undefined ? { sourceId: raw.sourceId as string } : {}),
    ...(raw.sourceRevision !== undefined ? { sourceRevision: raw.sourceRevision as string } : {}),
    ...(raw.sourceHash !== undefined ? { sourceHash: raw.sourceHash as string } : {}),
    ...(raw.runId !== undefined ? { runId: raw.runId as string } : {}),
    ...(raw.sourceMessageId !== undefined
      ? { sourceMessageId: raw.sourceMessageId as string }
      : {}),
  };
}

function logicalProvenance(provenance: BlockProvenance): LogicalMessage['provenance'] {
  return {
    blockId: provenance.blockId,
    origin: provenance.origin,
    ...(provenance.sourceRevision !== undefined
      ? { sourceRevision: provenance.sourceRevision }
      : {}),
    ...(provenance.sourceHash !== undefined ? { sourceHash: provenance.sourceHash } : {}),
    ...(provenance.runId !== undefined ? { runId: provenance.runId } : {}),
    ...(provenance.sourceMessageId !== undefined
      ? { sourceMessageId: provenance.sourceMessageId }
      : {}),
  };
}

export function effectiveTurnFrameSlot(
  entry: Pick<SemanticBlockLayout, 'authority' | 'turnFrameSlot'>
): 'context' | 'directives' {
  return (
    entry.turnFrameSlot ??
    (entry.authority === 'reference' || entry.authority === 'derived-memory'
      ? 'context'
      : 'directives')
  );
}

function validateZoneInvariants(
  entry: {
    id: string;
    zone: PromptZone;
    authority: SemanticAuthority;
    stability: CacheStability;
    category: SemanticBlockCategory;
    provenance: BlockProvenance;
    turnFrameSlot?: 'context' | 'directives';
    authoredStart?: boolean;
  },
  messageRole: LogicalMessage['role'],
  content: readonly SemanticPart[]
): void {
  const { id, zone, authority, stability, category, provenance, turnFrameSlot, authoredStart } =
    entry;
  if (!PROMPT_ZONE_SET.has(zone)) fail('SEMANTIC_IR_INVALID_ZONE', id);
  if (!SEMANTIC_AUTHORITY_SET.has(authority)) fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
  if (!CACHE_STABILITY_SET.has(stability)) fail('SEMANTIC_IR_INVALID_STABILITY', id);
  if (!SEMANTIC_CATEGORY_SET.has(category)) fail('SEMANTIC_IR_INVALID_CATEGORY', id);

  if (zone === 'constitution') {
    if (messageRole !== 'system') fail('PROMPT_INVALID_MESSAGE', id);
    if (authority !== 'host-policy' && authority !== 'creative-policy')
      fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
    if (stability !== 'session-static') fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin === 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', id);
    if (content.some((part) => part.type !== 'text')) fail('SEMANTIC_IR_TEXT_ONLY_ZONE', id);
    return;
  }
  if (zone === 'canon') {
    if (messageRole !== 'system') fail('PROMPT_INVALID_MESSAGE', id);
    if (authority !== 'reference') fail('SEMANTIC_IR_CANON_AUTHORITY', id);
    if (stability !== 'session-static' && stability !== 'epoch-stable')
      fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin === 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', id);
    if (content.some((part) => part.type !== 'text')) fail('SEMANTIC_IR_TEXT_ONLY_ZONE', id);
    return;
  }
  if (zone === 'workingMemory') {
    if (messageRole !== 'user') fail('PROMPT_INVALID_MESSAGE', id);
    if (authority !== 'derived-memory') fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
    if (stability !== 'epoch-stable') fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin === 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', id);
    if (content.some((part) => part.type !== 'text')) fail('SEMANTIC_IR_TEXT_ONLY_ZONE', id);
    return;
  }
  if (zone === 'immutableTranscript') {
    if (authority !== 'conversation') fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
    if (stability !== 'append-only') fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin !== 'history') fail('PROMPT_INVALID_PROVENANCE', id);
    if (messageRole !== 'user' && messageRole !== 'assistant') fail('PROMPT_INVALID_MESSAGE', id);
    if (authoredStart && messageRole !== 'assistant') fail('PROMPT_INVALID_HISTORY_SOURCE', id);
    if (messageRole !== 'user' && content.some((part) => part.type !== 'text'))
      fail('PROMPT_INVALID_IMAGE', id);
    if (!isNonEmptyContent(content)) fail('SEMANTIC_IR_EMPTY_TRANSCRIPT_TURN', id);
    return;
  }
  if (zone === 'turnFrame') {
    if (stability !== 'volatile') fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin === 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', id);
    const slot = effectiveTurnFrameSlot({ authority, turnFrameSlot });
    if (slot === 'context') {
      if (messageRole !== 'user') fail('PROMPT_INVALID_MESSAGE', id);
      if (
        authority !== 'reference' &&
        authority !== 'derived-memory' &&
        authority !== 'author-direction'
      )
        fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
    } else if (slot === 'directives') {
      if (messageRole !== 'system') fail('PROMPT_INVALID_MESSAGE', id);
      if (
        authority !== 'author-direction' &&
        authority !== 'creative-policy' &&
        authority !== 'host-policy'
      )
        fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
      if (content.some((part) => part.type !== 'text')) fail('SEMANTIC_IR_DIRECTIVE_TEXT_ONLY', id);
      if (!isNonEmptyContent(content)) fail('SEMANTIC_IR_EMPTY_DIRECTIVE', id);
    } else {
      fail('PROMPT_INVALID_FIELDS', id);
    }
    return;
  }
  if (zone === 'currentInput') {
    if (authority !== 'conversation') fail('SEMANTIC_IR_INVALID_AUTHORITY', id);
    if (stability !== 'volatile') fail('SEMANTIC_IR_INVALID_STABILITY', id);
    if (provenance.origin !== 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', id);
    if (messageRole !== 'user') fail('PROMPT_INVALID_MESSAGE', id);
    if (!isNonEmptyContent(content)) fail('SEMANTIC_IR_EMPTY_CURRENT_INPUT', id);
  }
}

export function validateSemanticPromptMeta(value: unknown): SemanticPromptMeta {
  const raw = allowedObject(value, [
    'presetFamily',
    'presetEdition',
    'presetDialect',
    'creativePolicy',
    'policyDigest',
    'visibilityKey',
    'compilerDigest',
    'withheldSecretCount',
    'personaUse',
    'contextGuard',
  ]);
  if (raw.presetFamily !== undefined && !PRESET_FAMILIES.has(String(raw.presetFamily)))
    fail('PROMPT_INVALID_FIELDS');
  if (raw.presetDialect !== undefined && !PRESET_DIALECTS.has(String(raw.presetDialect)))
    fail('PROMPT_INVALID_VALUE');
  let creativePolicy: CreativePolicy | undefined;
  if (raw.creativePolicy !== undefined) {
    try {
      creativePolicy = validateCreativePolicy(raw.creativePolicy);
    } catch {
      fail('PROMPT_INVALID_VALUE');
    }
  }
  for (const key of ['presetEdition', 'policyDigest', 'visibilityKey', 'compilerDigest']) {
    if (raw[key] !== undefined) assertString(raw[key], 200);
  }
  if (
    raw.withheldSecretCount !== undefined &&
    (typeof raw.withheldSecretCount !== 'number' ||
      !Number.isSafeInteger(raw.withheldSecretCount) ||
      raw.withheldSecretCount < 0)
  )
    fail('PROMPT_INVALID_VALUE');
  if (raw.personaUse !== undefined && !PERSONA_USES.has(String(raw.personaUse)))
    fail('PROMPT_INVALID_VALUE');
  if (raw.contextGuard !== undefined && typeof raw.contextGuard !== 'boolean')
    fail('PROMPT_INVALID_VALUE');
  const validated = structuredClone(raw) as SemanticPromptMeta;
  if (creativePolicy !== undefined) validated.creativePolicy = creativePolicy;
  return validated;
}

export function validateSemanticLayout(
  layoutValue: unknown,
  messages: readonly LogicalMessage[],
  cachePlan: readonly PromptCacheAnchor[]
): SemanticLayout {
  const rawLayout = allowedObject(layoutValue, ['version', 'blocks', 'zoneOrder']);
  if (rawLayout.version !== SEMANTIC_PROMPT_IR_VERSION) fail('PROMPT_INVALID_COMPILED');
  if (!isRecord(rawLayout.blocks)) fail('PROMPT_INVALID_COMPILED');

  const messageById = new Map(messages.map((message) => [message.id, message]));
  const layoutIds = Object.keys(rawLayout.blocks);
  if (layoutIds.length !== messages.length) fail('SEMANTIC_IR_LAYOUT_MISMATCH');

  let currentInputCount = 0;
  let directiveMessageCount = 0;
  const blocks: Record<string, SemanticBlockLayout> = {};

  for (const message of messages) {
    if (!Object.hasOwn(rawLayout.blocks, message.id))
      fail('SEMANTIC_IR_LAYOUT_MISMATCH', message.id);
    const rawEntry = allowedObject(
      rawLayout.blocks[message.id],
      [
        'zone',
        'authority',
        'stability',
        'category',
        'provenance',
        'turnFrameSlot',
        'authoredStart',
        'mergedBlockIds',
      ],
      message.id
    );
    const provenance = validateBlockProvenance(rawEntry.provenance, message.id);
    if (
      provenance.blockId !== message.provenance.blockId ||
      provenance.origin !== message.provenance.origin
    )
      fail('PROMPT_INVALID_PROVENANCE', message.id);
    if (
      rawEntry.turnFrameSlot !== undefined &&
      rawEntry.turnFrameSlot !== 'context' &&
      rawEntry.turnFrameSlot !== 'directives'
    )
      fail('PROMPT_INVALID_FIELDS', message.id);
    if (rawEntry.authoredStart !== undefined && typeof rawEntry.authoredStart !== 'boolean')
      fail('PROMPT_INVALID_FIELDS', message.id);
    let mergedBlockIds: string[] | undefined;
    if (rawEntry.mergedBlockIds !== undefined) {
      if (!Array.isArray(rawEntry.mergedBlockIds) || rawEntry.mergedBlockIds.length < 1)
        fail('PROMPT_INVALID_FIELDS', message.id);
      mergedBlockIds = [];
      for (const item of rawEntry.mergedBlockIds) {
        assertOpaquePromptId(item, message.id);
        mergedBlockIds.push(item);
      }
    }
    const entry: SemanticBlockLayout = {
      zone: rawEntry.zone as PromptZone,
      authority: rawEntry.authority as SemanticAuthority,
      stability: rawEntry.stability as CacheStability,
      category: rawEntry.category as SemanticBlockCategory,
      provenance,
      ...(rawEntry.turnFrameSlot !== undefined
        ? { turnFrameSlot: rawEntry.turnFrameSlot as 'context' | 'directives' }
        : {}),
      ...(rawEntry.authoredStart !== undefined ? { authoredStart: rawEntry.authoredStart } : {}),
      ...(mergedBlockIds ? { mergedBlockIds } : {}),
    };
    validateZoneInvariants({ id: message.id, ...entry }, message.role, message.content);
    if (entry.zone === 'currentInput') currentInputCount++;
    if (entry.zone === 'turnFrame' && effectiveTurnFrameSlot(entry) === 'directives')
      directiveMessageCount++;
    blocks[message.id] = entry;
  }

  if (currentInputCount > 1) fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT');
  if (directiveMessageCount > 1) fail('SEMANTIC_IR_SINGLE_DIRECTIVE_BLOCK');

  let zoneOrder: Partial<Record<PromptZone, string[]>> | undefined;
  if (rawLayout.zoneOrder !== undefined) {
    const rawOrder = allowedObject(rawLayout.zoneOrder, PROMPT_ZONES);
    zoneOrder = {};
    for (const [zone, ids] of Object.entries(rawOrder)) {
      if (!Array.isArray(ids)) fail('PROMPT_INVALID_FIELDS');
      const list: string[] = [];
      for (const item of ids) {
        assertOpaquePromptId(item);
        if (!messageById.has(item)) fail('SEMANTIC_IR_LAYOUT_MISMATCH', item);
        if (blocks[item]!.zone !== zone) fail('SEMANTIC_IR_ZONE_MISMATCH', item);
        list.push(item);
      }
      zoneOrder[zone as PromptZone] = list;
    }
  }

  const anchorTargets = new Set<string>();
  for (const anchor of cachePlan) {
    const target = messageById.get(anchor.afterMessageId);
    const targetLayout = blocks[anchor.afterMessageId];
    if (!target || !targetLayout) fail('PROMPT_INVALID_CACHE', anchor.blockId);
    if (targetLayout.stability === 'volatile' || !isNonEmptyContent(target.content))
      fail('PROMPT_INVALID_CACHE', anchor.blockId);
    anchorTargets.add(anchor.afterMessageId);
  }
  if (anchorTargets.size > MAX_SEMANTIC_CACHE_ANCHORS) fail('PROMPT_CACHE_LIMIT');

  return {
    version: SEMANTIC_PROMPT_IR_VERSION,
    blocks,
    ...(zoneOrder ? { zoneOrder } : {}),
  };
}

/**
 * Validates preserved semantic layout/meta attached to an in-memory flattened prompt
 * (`editRequest` bridge). Unlike `validateSemanticLayout`, this does not require a 1:1
 * message-ID bijection because Risu `editRequest` hooks may add, delete, or rewrite messages.
 */
export function validateFlattenedSemanticOrigin(value: unknown): FlattenedSemanticOrigin {
  const raw = allowedObject(value, ['version', 'layout', 'meta']);
  if (raw.version !== SEMANTIC_PROMPT_IR_VERSION) fail('PROMPT_INVALID_COMPILED');
  const rawLayout = allowedObject(raw.layout, ['version', 'blocks', 'zoneOrder']);
  if (rawLayout.version !== SEMANTIC_PROMPT_IR_VERSION) fail('PROMPT_INVALID_COMPILED');
  if (!isRecord(rawLayout.blocks)) fail('PROMPT_INVALID_COMPILED');

  const blocks: Record<string, SemanticBlockLayout> = {};
  for (const [blockKey, rawBlock] of Object.entries(rawLayout.blocks)) {
    assertOpaquePromptId(blockKey);
    const rawEntry = allowedObject(
      rawBlock,
      [
        'zone',
        'authority',
        'stability',
        'category',
        'provenance',
        'turnFrameSlot',
        'authoredStart',
        'mergedBlockIds',
      ],
      blockKey
    );
    if (!PROMPT_ZONE_SET.has(String(rawEntry.zone))) fail('SEMANTIC_IR_INVALID_ZONE', blockKey);
    if (!SEMANTIC_AUTHORITY_SET.has(String(rawEntry.authority)))
      fail('SEMANTIC_IR_INVALID_AUTHORITY', blockKey);
    if (!CACHE_STABILITY_SET.has(String(rawEntry.stability)))
      fail('SEMANTIC_IR_INVALID_STABILITY', blockKey);
    if (!SEMANTIC_CATEGORY_SET.has(String(rawEntry.category)))
      fail('SEMANTIC_IR_INVALID_CATEGORY', blockKey);
    const provenance = validateBlockProvenance(rawEntry.provenance, blockKey);
    if (
      rawEntry.turnFrameSlot !== undefined &&
      rawEntry.turnFrameSlot !== 'context' &&
      rawEntry.turnFrameSlot !== 'directives'
    )
      fail('PROMPT_INVALID_FIELDS', blockKey);
    if (rawEntry.authoredStart !== undefined && typeof rawEntry.authoredStart !== 'boolean')
      fail('PROMPT_INVALID_FIELDS', blockKey);
    let mergedBlockIds: string[] | undefined;
    if (rawEntry.mergedBlockIds !== undefined) {
      if (!Array.isArray(rawEntry.mergedBlockIds) || rawEntry.mergedBlockIds.length < 1)
        fail('PROMPT_INVALID_FIELDS', blockKey);
      mergedBlockIds = [];
      for (const item of rawEntry.mergedBlockIds) {
        assertOpaquePromptId(item, blockKey);
        mergedBlockIds.push(item);
      }
    }
    blocks[blockKey] = {
      zone: rawEntry.zone as PromptZone,
      authority: rawEntry.authority as SemanticAuthority,
      stability: rawEntry.stability as CacheStability,
      category: rawEntry.category as SemanticBlockCategory,
      provenance,
      ...(rawEntry.turnFrameSlot !== undefined
        ? { turnFrameSlot: rawEntry.turnFrameSlot as 'context' | 'directives' }
        : {}),
      ...(rawEntry.authoredStart !== undefined ? { authoredStart: rawEntry.authoredStart } : {}),
      ...(mergedBlockIds ? { mergedBlockIds } : {}),
    };
  }

  let zoneOrder: Partial<Record<PromptZone, string[]>> | undefined;
  if (rawLayout.zoneOrder !== undefined) {
    const rawOrder = allowedObject(rawLayout.zoneOrder, PROMPT_ZONES);
    zoneOrder = {};
    for (const [zone, ids] of Object.entries(rawOrder)) {
      if (!Array.isArray(ids)) fail('PROMPT_INVALID_FIELDS');
      const list: string[] = [];
      for (const item of ids) {
        assertOpaquePromptId(item);
        if (!Object.hasOwn(blocks, item)) fail('SEMANTIC_IR_LAYOUT_MISMATCH', item);
        if (blocks[item]!.zone !== zone) fail('SEMANTIC_IR_ZONE_MISMATCH', item);
        list.push(item);
      }
      zoneOrder[zone as PromptZone] = list;
    }
  }

  const meta = raw.meta !== undefined ? validateSemanticPromptMeta(raw.meta) : undefined;
  return {
    version: SEMANTIC_PROMPT_IR_VERSION,
    layout: {
      version: SEMANTIC_PROMPT_IR_VERSION,
      blocks,
      ...(zoneOrder ? { zoneOrder } : {}),
    },
    ...(meta !== undefined ? { meta } : {}),
  };
}

export function defaultSemanticCacheAnchors(ir: SemanticPromptIR): SemanticCacheAnchor[] {
  const anchors: SemanticCacheAnchor[] = [];
  const staticBlock =
    [...ir.canon].reverse().find((block) => isNonEmptyContent(block.content)) ??
    [...ir.constitution].reverse().find((block) => isNonEmptyContent(block.content));
  if (staticBlock) {
    anchors.push({
      blockId: 'semantic.cache.static',
      afterBlockId: staticBlock.id,
      policy: 'prefer',
    });
  }
  const memoryBlock = [...(ir.workingMemory ?? [])]
    .reverse()
    .find((block) => isNonEmptyContent(block.content));
  if (memoryBlock) {
    anchors.push({
      blockId: 'semantic.cache.working-memory',
      afterBlockId: memoryBlock.id,
      policy: 'prefer',
    });
  }
  const transcriptTurn = [...ir.immutableTranscript]
    .reverse()
    .find((turn) => isNonEmptyContent(turn.content));
  if (transcriptTurn) {
    anchors.push({
      blockId: 'semantic.cache.transcript',
      afterBlockId: transcriptTurn.id,
      policy: 'prefer',
    });
  }
  return anchors.slice(0, MAX_SEMANTIC_CACHE_ANCHORS);
}

function estimateSize(value: unknown): number {
  const encoded = JSON.stringify(value);
  return encoded ? jsonStringSize(encoded) : 0;
}

export function compileSemanticPromptIR(ir: SemanticPromptIR): SemanticProviderPrompt {
  allowedObject(ir, [
    'version',
    'constitution',
    'canon',
    'workingMemory',
    'immutableTranscript',
    'turnFrame',
    'currentInput',
    'cacheAnchors',
    'meta',
  ]);
  if (ir.version !== SEMANTIC_PROMPT_IR_VERSION) fail('PROMPT_INVALID_COMPILED');
  if (
    !Array.isArray(ir.constitution) ||
    !Array.isArray(ir.canon) ||
    (ir.workingMemory !== undefined && !Array.isArray(ir.workingMemory)) ||
    !Array.isArray(ir.immutableTranscript)
  )
    fail('PROMPT_INVALID_COMPILED');
  const turnFrame = allowedObject(ir.turnFrame, ['context', 'directives']);
  if (!Array.isArray(turnFrame.context) || !Array.isArray(turnFrame.directives))
    fail('PROMPT_INVALID_COMPILED');

  const seenIds = new Set<string>();
  const messages: LogicalMessage[] = [];
  const blocks: Record<string, SemanticBlockLayout> = {};
  const zoneOrder: Partial<Record<PromptZone, string[]>> = {};

  const recordZoneOrder = (zone: PromptZone, id: string) => {
    const list = zoneOrder[zone] ?? [];
    list.push(id);
    zoneOrder[zone] = list;
  };

  const reserveId = (value: unknown) => {
    assertOpaquePromptId(value);
    if (seenIds.has(value)) fail('PROMPT_DUPLICATE_MESSAGE', value);
    seenIds.add(value);
  };

  const emitBlock = (
    raw: SemanticBlock,
    expectedZone: PromptZone,
    role: LogicalMessage['role'],
    allowMedia: boolean,
    turnFrameSlot?: 'context' | 'directives'
  ) => {
    allowedObject(raw, [
      'id',
      'zone',
      'authority',
      'stability',
      'category',
      'content',
      'provenance',
    ]);
    reserveId(raw.id);
    if (raw.zone !== expectedZone) fail('SEMANTIC_IR_ZONE_MISMATCH', raw.id);
    const provenance = validateBlockProvenance(raw.provenance, raw.id);
    const content = cloneParts(raw.content, allowMedia, raw.id);
    validateZoneInvariants(
      {
        id: raw.id,
        zone: raw.zone,
        authority: raw.authority,
        stability: raw.stability,
        category: raw.category,
        provenance,
        turnFrameSlot,
      },
      role,
      content
    );
    if (!isNonEmptyContent(content)) return;
    messages.push({
      id: raw.id,
      role,
      content,
      completion: 'complete',
      provenance: logicalProvenance(provenance),
    });
    blocks[raw.id] = {
      zone: raw.zone,
      authority: raw.authority,
      stability: raw.stability,
      category: raw.category,
      provenance,
      ...(turnFrameSlot ? { turnFrameSlot } : {}),
    };
    recordZoneOrder(expectedZone, raw.id);
  };

  for (const block of ir.constitution) emitBlock(block, 'constitution', 'system', false);
  for (const block of ir.canon) emitBlock(block, 'canon', 'system', false);
  for (const block of ir.workingMemory ?? []) emitBlock(block, 'workingMemory', 'user', false);

  for (const turn of ir.immutableTranscript) {
    allowedObject(turn, ['id', 'role', 'content', 'provenance', 'authoredStart']);
    reserveId(turn.id);
    if (turn.role !== 'user' && turn.role !== 'assistant') fail('PROMPT_INVALID_MESSAGE', turn.id);
    if (turn.authoredStart !== undefined && typeof turn.authoredStart !== 'boolean')
      fail('PROMPT_INVALID_FIELDS', turn.id);
    const provenance = validateBlockProvenance(turn.provenance, turn.id);
    const content = cloneParts(turn.content, turn.role === 'user', turn.id);
    const category: SemanticBlockCategory = turn.authoredStart
      ? 'authored-opening'
      : 'transcript-turn';
    validateZoneInvariants(
      {
        id: turn.id,
        zone: 'immutableTranscript',
        authority: 'conversation',
        stability: 'append-only',
        category,
        provenance,
        authoredStart: turn.authoredStart,
      },
      turn.role,
      content
    );
    messages.push({
      id: turn.id,
      role: turn.role,
      content,
      completion: 'complete',
      provenance: logicalProvenance(provenance),
    });
    blocks[turn.id] = {
      zone: 'immutableTranscript',
      authority: 'conversation',
      stability: 'append-only',
      category,
      provenance,
      ...(turn.authoredStart ? { authoredStart: true } : {}),
    };
    recordZoneOrder('immutableTranscript', turn.id);
  }

  for (const block of turnFrame.context as readonly SemanticBlock[]) {
    emitBlock(block, 'turnFrame', 'user', true, 'context');
  }

  if (ir.currentInput !== undefined) {
    emitBlock(ir.currentInput, 'currentInput', 'user', true);
  }

  // Merge all non-whitespace text-only directives into a single directive block (or omit if empty).
  const directiveTexts: string[] = [];
  const directiveSourceBlocks: SemanticBlock[] = [];
  for (const raw of turnFrame.directives as readonly SemanticBlock[]) {
    allowedObject(raw, [
      'id',
      'zone',
      'authority',
      'stability',
      'category',
      'content',
      'provenance',
    ]);
    reserveId(raw.id);
    if (raw.zone !== 'turnFrame') fail('SEMANTIC_IR_ZONE_MISMATCH', raw.id);
    const provenance = validateBlockProvenance(raw.provenance, raw.id);
    if (!Array.isArray(raw.content) || raw.content.length < 1)
      fail('PROMPT_INVALID_MESSAGE', raw.id);
    if (
      raw.authority !== 'author-direction' &&
      raw.authority !== 'creative-policy' &&
      raw.authority !== 'host-policy'
    )
      fail('SEMANTIC_IR_INVALID_AUTHORITY', raw.id);
    if (raw.stability !== 'volatile') fail('SEMANTIC_IR_INVALID_STABILITY', raw.id);
    if (!SEMANTIC_CATEGORY_SET.has(raw.category)) fail('SEMANTIC_IR_INVALID_CATEGORY', raw.id);
    if (provenance.origin === 'current') fail('SEMANTIC_IR_SINGLE_CURRENT_INPUT', raw.id);
    const segments: string[] = [];
    for (const part of raw.content) {
      if (!isRecord(part) || part.type !== 'text') fail('SEMANTIC_IR_DIRECTIVE_TEXT_ONLY', raw.id);
      const checked = allowedObject(part, ['type', 'text'], raw.id);
      assertString(checked.text, EXECUTION_INPUT_MAX_CHARS, raw.id);
      const trimmed = checked.text.trim();
      if (trimmed.length > 0) segments.push(trimmed);
    }
    if (segments.length > 0) {
      directiveTexts.push(segments.join('\n\n'));
      directiveSourceBlocks.push({ ...raw, provenance });
    }
  }

  if (directiveTexts.length > 0) {
    const single = directiveSourceBlocks.length === 1 ? directiveSourceBlocks[0] : undefined;
    let directiveId = single ? single.id : SEMANTIC_MERGED_DIRECTIVES_ID;
    if (!single) {
      let suffix = 1;
      while (seenIds.has(directiveId)) directiveId = `${SEMANTIC_MERGED_DIRECTIVES_ID}.${suffix++}`;
      seenIds.add(directiveId);
    }
    const provenance: BlockProvenance = single
      ? single.provenance
      : { blockId: directiveId, origin: 'prompt', sourceKind: 'merged-directives' };
    const mergedText = directiveTexts.join('\n\n');
    messages.push({
      id: directiveId,
      role: 'system',
      content: [{ type: 'text', text: mergedText }],
      completion: 'complete',
      provenance: logicalProvenance(provenance),
    });
    const mergedBlockIds = directiveSourceBlocks.map((block) => block.provenance.blockId);
    blocks[directiveId] = {
      zone: 'turnFrame',
      authority: single ? single.authority : 'author-direction',
      stability: 'volatile',
      category: single ? single.category : 'turn-directive',
      provenance,
      turnFrameSlot: 'directives',
      ...(mergedBlockIds.length > 1 ? { mergedBlockIds } : {}),
    };
    recordZoneOrder('turnFrame', directiveId);
  }

  if (messages.length < 1) fail('PROMPT_INVALID_COMPILED');

  const emittedById = new Map(messages.map((message) => [message.id, message]));
  const cachePlan: PromptCacheAnchor[] = [];
  const anchorTargets = new Set<string>();
  if (ir.cacheAnchors !== undefined) {
    if (!Array.isArray(ir.cacheAnchors)) fail('PROMPT_INVALID_CACHE');
    for (const rawAnchor of ir.cacheAnchors) {
      const anchor = allowedObject(rawAnchor, ['blockId', 'afterBlockId', 'policy']);
      assertOpaquePromptId(anchor.blockId);
      assertOpaquePromptId(anchor.afterBlockId, anchor.blockId);
      if (anchor.policy !== 'prefer' && anchor.policy !== 'require')
        fail('PROMPT_INVALID_CACHE', anchor.blockId);
      const target = emittedById.get(anchor.afterBlockId);
      const targetLayout = blocks[anchor.afterBlockId];
      if (!target || !targetLayout) fail('PROMPT_INVALID_CACHE', anchor.blockId);
      if (targetLayout.stability === 'volatile' || !isNonEmptyContent(target.content))
        fail('PROMPT_INVALID_CACHE', anchor.blockId);
      anchorTargets.add(anchor.afterBlockId);
      cachePlan.push({
        blockId: anchor.blockId,
        afterMessageId: anchor.afterBlockId,
        policy: anchor.policy,
      });
    }
    if (anchorTargets.size > MAX_SEMANTIC_CACHE_ANCHORS) fail('PROMPT_CACHE_LIMIT');
  }

  const meta = ir.meta !== undefined ? validateSemanticPromptMeta(ir.meta) : undefined;
  const compiled: SemanticProviderPrompt = {
    compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
    messages,
    cachePlan,
    layout: {
      version: SEMANTIC_PROMPT_IR_VERSION,
      blocks,
      ...(Object.keys(zoneOrder).length > 0 ? { zoneOrder } : {}),
    },
    ...(meta !== undefined ? { meta } : {}),
  };
  if (estimateSize(compiled) > EXECUTION_INPUT_MAX_CHARS) fail('PROMPT_PROGRAM_LIMIT');
  return compiled;
}

function uniqueOpaqueId(base: string, existing: ReadonlySet<string>): string {
  if (!existing.has(base)) return base;
  let counter = 1;
  while (existing.has(`${base}.${counter}`)) counter++;
  return `${base}.${counter}`;
}

export function renderCompletedToolHistoryMarkdown(
  events: readonly SemanticToolHistoryEvent[]
): string {
  const sections = events.map((event, index) => {
    const header = `### ${index + 1}. ${event.name}${event.denied ? ' (denied)' : ''}`;
    const argsEntries = Object.entries(event.args);
    const argsLine = argsEntries.length > 0 ? `Arguments: ${JSON.stringify(event.args)}\n` : '';
    const resultText =
      typeof event.result === 'string' ? event.result : JSON.stringify(event.result);
    return `${header}\n${argsLine}${resultText}`;
  });
  return `## Earlier Reference Findings\n\n${sections.join('\n\n')}`;
}

function isTurnFrameSteeringOrTail(entry: SemanticBlockLayout | undefined): boolean {
  if (!entry) return false;
  if (entry.zone === 'currentInput') return true;
  if (entry.zone !== 'turnFrame') return false;
  if (effectiveTurnFrameSlot(entry) === 'directives') return true;
  if (entry.authority === 'author-direction') return true;
  return entry.provenance.sourceKind === 'reader-preference';
}

export function appendSemanticToolHistory(
  prompt: SemanticProviderPrompt,
  events: readonly SemanticToolHistoryEvent[]
): SemanticProviderPrompt {
  if (!events.length) return prompt;
  const next = structuredClone(prompt);
  const existingIds = new Set(next.messages.map((message) => message.id));
  const id = uniqueOpaqueId(SEMANTIC_TOOL_HISTORY_BLOCK_ID, existingIds);
  const provenance: BlockProvenance = {
    blockId: id,
    origin: 'prompt',
    sourceKind: 'tool-history',
  };
  const message: LogicalMessage = {
    id,
    role: 'user',
    content: [{ type: 'text', text: renderCompletedToolHistoryMarkdown(events) }],
    completion: 'complete',
    provenance: logicalProvenance(provenance),
  };
  const insertAt = next.messages.findIndex((item) =>
    isTurnFrameSteeringOrTail(next.layout.blocks[item.id])
  );
  next.messages.splice(insertAt < 0 ? next.messages.length : insertAt, 0, message);
  next.layout.blocks[id] = {
    zone: 'turnFrame',
    authority: 'reference',
    stability: 'volatile',
    category: 'tool-history',
    provenance,
    turnFrameSlot: 'context',
  };
  if (next.layout.zoneOrder) {
    const currentOrder = next.layout.zoneOrder.turnFrame ?? [];
    const tailIndex = currentOrder.findIndex((itemId) =>
      isTurnFrameSteeringOrTail(next.layout.blocks[itemId])
    );
    if (tailIndex >= 0) currentOrder.splice(tailIndex, 0, id);
    else currentOrder.push(id);
    next.layout.zoneOrder.turnFrame = currentOrder;
  }
  return next;
}

export function appendSemanticTurnDirective(
  prompt: SemanticProviderPrompt,
  text: string,
  blockId = SEMANTIC_LAST_CALL_BLOCK_ID
): SemanticProviderPrompt {
  const trimmed = text.trim();
  if (!trimmed) return prompt;
  assertOpaquePromptId(blockId);
  const next = structuredClone(prompt);
  const existingDirective = next.messages.find((item) => {
    const entry = next.layout.blocks[item.id];
    return entry?.zone === 'turnFrame' && effectiveTurnFrameSlot(entry) === 'directives';
  });
  if (existingDirective) {
    const textParts = existingDirective.content.filter(
      (part): part is { type: 'text'; text: string } => part.type === 'text'
    );
    const existingText = textParts
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join('\n\n');
    existingDirective.content = [
      { type: 'text', text: existingText ? `${existingText}\n\n${trimmed}` : trimmed },
    ];
    const layoutEntry = next.layout.blocks[existingDirective.id]!;
    const merged = layoutEntry.mergedBlockIds ?? [layoutEntry.provenance.blockId];
    if (!merged.includes(blockId)) merged.push(blockId);
    layoutEntry.mergedBlockIds = merged;
    return next;
  }
  const existingIds = new Set(next.messages.map((message) => message.id));
  const id = uniqueOpaqueId(blockId, existingIds);
  const provenance: BlockProvenance = {
    blockId: id,
    origin: 'prompt',
    sourceKind: 'host-directive',
  };
  next.messages.push({
    id,
    role: 'system',
    content: [{ type: 'text', text: trimmed }],
    completion: 'complete',
    provenance: logicalProvenance(provenance),
  });
  next.layout.blocks[id] = {
    zone: 'turnFrame',
    authority: 'host-policy',
    stability: 'volatile',
    category: 'turn-directive',
    provenance,
    turnFrameSlot: 'directives',
  };
  if (next.layout.zoneOrder) {
    next.layout.zoneOrder.turnFrame = [...(next.layout.zoneOrder.turnFrame ?? []), id];
  }
  return next;
}
