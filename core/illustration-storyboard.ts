import { createHash } from 'node:crypto';
import { scanPartialJsonArray, scanPartialJsonObject } from './illustration-json.js';
import { splitSource, type SourceBlock } from './source-blocks.js';
import { extractStoryboardSegments } from './prose-segments.js';
import type { ModelSnapshot } from './product.js';
import type { ProviderRequest } from './transport.js';
import type { Source } from './types.js';

export type TranslationPlacementTarget = {
  mode: 'translation';
  textHash: string;
  translationJobId: string;
  translationRevision: number;
};
import {
  directingModeContractAddendum,
  illustrationPromptRequest,
  excerptScene,
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
  ILLUSTRATION_CONTEXT_GUARD,
  ILLUSTRATION_EXCERPT_TOKENS,
  illustrationExcerptLimits,
  ILLUSTRATION_VISUAL_DIRECTION,
  ILLUSTRATION_PROMPT_FIELDS,
  CODEX_ILLUSTRATION_PROMPT_FIELDS,
  novelAIIllustrationPromptFields,
  novelAIRuntimePromptNote,
  parseIllustrationPromptFields,
  illustrationReferenceLabels,
  IllustrationError,
  type IllustrationDirectingMode,
  type IllustrationPrompt,
  type IllustrationScene,
} from './illustration.js';
import { NOVELAI_MAX_CHARACTERS, NOVELAI_V5_MAX_CHARACTERS } from './novelai-settings.js';

export type PlannedIllustration = {
  startAnchor: string;
  endAnchor: string;
  endExcerpt?: string;
  focus: string;
  visualBrief: string;
  prompt?: IllustrationPrompt;
};
export type IllustrationStoryboard = {
  visualCanon?: { name: string; appearance: string }[];
  heroIndex: number | null;
  targets: PlannedIllustration[];
  skipReason?: string;
};
export type IllustrationTarget = PlannedIllustration & {
  id: string;
  planId?: string;
  order: number;
};
export type IllustrationMoment = Pick<
  PlannedIllustration,
  'startAnchor' | 'endAnchor' | 'endExcerpt' | 'focus'
>;
export type SelectedIllustrationMoment = IllustrationMoment & { direction?: string };
export type PinnedIllustrationPlacement = {
  contentHash: string;
  blockAnchor?: string;
  endExcerpt?: string;
  boundaryIndex?: number;
};
export type IllustrationPlacementInput = {
  target: TranslationPlacementTarget;
  targetSetHash: string;
  targets: (IllustrationMoment & { id: string })[];
};
export type IllustrationPresentation = {
  version: 1;
  revision: number;
  sourceHash: string;
  heroTargetId: string | null;
  targets: Record<
    string,
    {
      latestRequestedJobId: string;
      displayedJobId: string | null;
      placedTarget?: IllustrationTarget;
      pinned?: {
        original?: PinnedIllustrationPlacement;
        translation?: PinnedIllustrationPlacement;
      };
    }
  >;
  detached?: Record<
    string,
    {
      sourceHash: string;
      latestRequestedJobId: string;
      displayedJobId: string | null;
      placedTarget: IllustrationTarget;
      pinned?: {
        original?: PinnedIllustrationPlacement;
        translation?: PinnedIllustrationPlacement;
      };
    }
  >;
  translation?: {
    target: TranslationPlacementTarget;
    targetSetHash: string;
    afterByTarget: Record<string, string | null>;
  };
};
export type IllustrationDisplay = {
  revision: number;
  hero: boolean;
  latestRequestedJobId: string;
  displayedJobId: string | null;
  translation?: { textHash: string; afterAnchor: string | null };
  pinned?: {
    original?: PinnedIllustrationPlacement;
    translation?: PinnedIllustrationPlacement;
  };
};

export function illustrationTargetSlotKey(
  target: Pick<IllustrationMoment, 'endAnchor' | 'endExcerpt'>
): string {
  return target.endExcerpt ? `${target.endAnchor}\0${target.endExcerpt}` : target.endAnchor;
}

export function illustrationTargetSet(targets: IllustrationTarget[]): {
  moments: (IllustrationMoment & { id: string })[];
  hash: string;
} {
  const moments = targets
    .map(({ id, startAnchor, endAnchor, endExcerpt, focus }) => ({
      id,
      startAnchor,
      endAnchor,
      ...(endExcerpt ? { endExcerpt } : {}),
      focus,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    moments,
    hash: createHash('sha256').update(JSON.stringify(moments)).digest('hex'),
  };
}

export type IllustrationPromptMode = 'comfyui' | 'novelai' | 'codex';
const negativePromptMode = (mode: IllustrationPromptMode) =>
  mode === 'comfyui' || mode === 'novelai';
function storyboardContract(
  mode: IllustrationPromptMode,
  selected: boolean,
  directingMode?: IllustrationDirectingMode,
  novelaiMaxCharacters = NOVELAI_V5_MAX_CHARACTERS,
  options: { omitPrompts?: boolean } = {}
): string {
  const omitPrompts = options.omitPrompts === true;
  const promptField = omitPrompts
    ? ''
    : mode === 'codex'
      ? ',"prompt":{"prompt":string,"caption":string}'
      : mode === 'novelai'
        ? ',"prompt":{"aspect"?:string,"basePrompt":string,"negativePrompt":string,"characters"?:[{"name"?:string,"prompt":string,"negativePrompt"?:string,"position"?:{"x":number,"y":number}|"auto"}],"references"?:number[],"caption":string}'
        : ',"prompt":{"aspect"?:string,"prompt":string,"negativePrompt":string,"caption":string}';
  const fields = `"visualBrief":string${promptField}`;
  const task = selected
    ? [
        omitPrompts
          ? 'Summarize each selected illustration moment using its supplied moment ID and direction (per-cut prompts will be written separately).'
          : 'Write one illustration prompt for each selected moment using its supplied moment ID and direction.',
        `Return only JSON: {"heroIndex":number,"targets":[{"id":string,${fields}}]}. Blocks are [id, text] pairs; heroIndex marks the cut that best opens the scene.`,
      ]
    : [
        omitPrompts
          ? 'Choose up to maxTargets distinct new moments in narrative order beyond existingTargets, guided by any supplied direction. Return ONLY the moment selection and visualBrief (do NOT write image prompts in this step; each cut prompt will be written separately).'
          : 'Choose up to maxTargets distinct new moments in narrative order beyond existingTargets, guided by any supplied direction.',
        `Return only JSON: {"heroIndex": number|null, "targets": [{"startAnchor":string,"endAnchor":string,"focus":string,${fields}}], "skipReason"?:string}. Blocks are [id, text] pairs—use exact supplied short IDs. Each endAnchor is unique and marks where the depicted beat finishes (inserted AFTER it); startAnchor is at or before endAnchor; focus names that instant in the scene language.`,
        'Set heroIndex to the cut that best introduces the scene without spoiling a surprise. When allowSkip is true and no worthwhile new moment remains, return {"heroIndex":null,"targets":[],"skipReason":string}; otherwise return at least one cut.',
      ];
  const captionRule =
    directingMode === 'comic'
      ? 'Write each caption as a brief sentence in the scene language. Keep watermarks and unrelated UI overlays out of the illustration.'
      : 'Write each caption as a brief sentence in the scene language. Keep text overlays, watermarks, and speech bubbles out of the illustration.';
  const modeNote = directingModeContractAddendum(directingMode, mode);
  if (omitPrompts) {
    return [
      ...task,
      ILLUSTRATION_CONTEXT_GUARD,
      'visualBrief summarizes the subjects, framing, lighting, mood, attire/appearance changes, and any supplied user direction so the separate per-cut prompt stage can render each cut faithfully. visualCanon (top-level array of {name, appearance}) records stable identity only for recurring characters (canon IP tag when applicable, build, hair/eye color, permanent marks)—never changeable attire or removable accessories.',
      ...(modeNote ? [modeNote] : []),
      ILLUSTRATION_ADULT_FICTION_CONTEXT,
    ].join('\n\n');
  }
  return [
    ...task,
    ILLUSTRATION_CONTEXT_GUARD,
    'visualBrief summarizes the subjects and defining visual facts that must survive a redraw. visualCanon (top-level array of {name, appearance}) records stable identity only for recurring characters (canon IP tag when applicable, build, hair/eye color, permanent marks)—never changeable attire or removable accessories.',
    ILLUSTRATION_VISUAL_DIRECTION,
    captionRule,
    mode === 'codex'
      ? CODEX_ILLUSTRATION_PROMPT_FIELDS
      : mode === 'novelai'
        ? novelAIIllustrationPromptFields(novelaiMaxCharacters)
        : ILLUSTRATION_PROMPT_FIELDS,
    ...(modeNote ? [modeNote] : []),
    ILLUSTRATION_ADULT_FICTION_CONTEXT,
  ].join('\n\n');
}
export function storyboardRequest(
  model: ModelSnapshot,
  scene: IllustrationScene,
  source: Source,
  options: {
    maxTargets: number;
    minTargets?: number;
    existingTargets: IllustrationMoment[];
    selectedMoments?: SelectedIllustrationMoment[];
    generator: string;
    promptMode: IllustrationPromptMode;
    omitPrompts?: boolean;
  },
  generation: ProviderRequest['generation']
): ProviderRequest {
  const omitPrompts = options.omitPrompts === true;
  const base = illustrationPromptRequest(model, scene, generation);
  const blocks = splitSource(source);
  const segments = options.selectedMoments
    ? blocks.map((block, index) => ({
        alias: `s${index.toString(36)}`,
        blockAnchor: block.anchor,
        blockIndex: block.index,
        text: block.text,
        endExcerpt: undefined,
        isSubBlock: false,
      }))
    : extractStoryboardSegments(blocks);
  const aliasesBySlot = new Map<string, string>();
  const aliasesByAnchor = new Map<string, string>();
  for (const segment of segments) {
    aliasesBySlot.set(
      illustrationTargetSlotKey({
        endAnchor: segment.blockAnchor,
        endExcerpt: segment.endExcerpt,
      }),
      segment.alias
    );
    if (!aliasesByAnchor.has(segment.blockAnchor)) {
      aliasesByAnchor.set(segment.blockAnchor, segment.alias);
    }
  }
  const aliasFor = (anchor: string, endExcerpt?: string) =>
    aliasesBySlot.get(illustrationTargetSlotKey({ endAnchor: anchor, endExcerpt })) ??
    aliasesByAnchor.get(anchor) ??
    anchor;
  return {
    ...base,
    stable: {
      contract: storyboardContract(
        options.promptMode,
        !!options.selectedMoments,
        scene.directingMode,
        scene.novelaiTargetMode === 'v4' ? NOVELAI_MAX_CHARACTERS : NOVELAI_V5_MAX_CHARACTERS,
        { omitPrompts }
      ),
      tools: [],
    },
    input: {
      task: options.selectedMoments
        ? omitPrompts
          ? 'Summarize the selected illustration moments.'
          : 'Prepare the selected illustrations.'
        : omitPrompts
          ? 'Select the remaining illustration moments and their positions without writing image prompts.'
          : 'Plan the illustrations and their positions.',
      controls: {
        purpose: 'illustration-plan',
        contentPolicy: ILLUSTRATION_ADULT_FICTION_CONTEXT,
      },
      source: {
        blocks: segments.map(({ alias, text }) => [alias, text]),
        ...(options.selectedMoments
          ? {
              selectedMoments: options.selectedMoments.map((target, index) => ({
                ...target,
                id: `m${index}`,
                startAnchor: aliasFor(target.startAnchor),
                endAnchor: aliasFor(target.endAnchor, target.endExcerpt),
              })),
            }
          : {
              maxTargets: options.maxTargets,
              ...(options.minTargets !== undefined
                ? {
                    minTargets: options.minTargets,
                    countGuidance:
                      'Choose between minTargets and maxTargets cuts based on meaningful visual content and narrative length. maxTargets is a cap. When allowSkip is true, minTargets is zero and no suitable moment remains, return zero cuts with skipReason.',
                  }
                : {
                    countGuidance:
                      options.maxTargets <= 1
                        ? 'Choose 1 strong visual moment that best represents the scene (or the supplied direction). When allowSkip is true and no worthwhile new moment remains, return zero cuts with skipReason.'
                        : 'Choose up to maxTargets distinct visual moments that match the scene’s visual beats and narrative length—use the budget meaningfully when the passage has enough distinct moments rather than under-selecting, without padding repetitive cuts. When allowSkip is true and no worthwhile new moment remains, return zero cuts with skipReason.',
                  }),
              existingTargets: options.existingTargets.map((target) => ({
                ...target,
                startAnchor: aliasFor(target.startAnchor),
                endAnchor: aliasFor(target.endAnchor, target.endExcerpt),
              })),
              allowSkip: scene.allowSkip || options.existingTargets.length > 0,
            }),
        generator: options.generator,
        styleGuidance: scene.styleGuidance,
        ...(scene.directingMode && scene.directingMode !== 'standard'
          ? { directingMode: scene.directingMode }
          : {}),
        ...(scene.characterProfiles?.length ? { characterProfiles: scene.characterProfiles } : {}),
        ...(scene.sceneAppearanceNotes?.length
          ? { sceneAppearanceNotes: scene.sceneAppearanceNotes }
          : {}),
        ...(scene.visualCanon?.length ? { visualCanon: scene.visualCanon } : {}),
        ...(scene.direction ? { direction: scene.direction } : {}),
        ...(!omitPrompts && negativePromptMode(options.promptMode)
          ? {
              negativeGuidance: scene.negativeGuidance,
              ...(scene.aspectMode === 'auto' && scene.allowedAspects?.length
                ? { allowedAspects: scene.allowedAspects }
                : {}),
            }
          : {}),
        ...(!omitPrompts &&
        options.promptMode === 'novelai' &&
        novelAIRuntimePromptNote(scene.novelaiTargetMode)
          ? { novelaiRuntimeNote: novelAIRuntimePromptNote(scene.novelaiTargetMode)! }
          : {}),
        ...(!omitPrompts &&
        (options.promptMode === 'codex' ||
          (options.promptMode === 'novelai' && scene.references?.length))
          ? { attachedReferences: illustrationReferenceLabels(scene.references ?? []) }
          : {}),
        characterNotes: (() => {
          const limits = illustrationExcerptLimits(
            base.contextBudget?.inputTokenLimit ?? ILLUSTRATION_EXCERPT_TOKENS.scene * 4
          );
          return {
            bot: scene.bot === null ? null : excerptScene(scene.bot, limits.bot),
            persona: scene.persona === null ? null : excerptScene(scene.persona, limits.persona),
          };
        })(),
      },
    },
  };
}

function object(text: string): Record<string, unknown> {
  try {
    const raw = text
      .replace(/^\uFEFF/u, '')
      .trim()
      .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, '$1');
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {}
  throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
}
function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
  return value.trim();
}
function buildStoryboardSegmentLookup(
  blocks: SourceBlock[],
  selected?: SelectedIllustrationMoment[]
) {
  const segments = selected
    ? blocks.map((block, index) => ({
        alias: `s${index.toString(36)}`,
        blockAnchor: block.anchor,
        blockIndex: block.index,
        text: block.text,
        endExcerpt: undefined,
        isSubBlock: false,
      }))
    : extractStoryboardSegments(blocks);
  const segmentByAlias = new Map(
    segments.map((segment, index) => [segment.alias, { segment, index }])
  );
  const blockAnchors = new Map(blocks.map((block, index) => [block.anchor, index]));
  const resolveSegment = (suppliedValue: unknown) => {
    if (typeof suppliedValue !== 'string' || !suppliedValue.trim()) return null;
    const supplied = suppliedValue.trim();
    const byAlias = segmentByAlias.get(supplied);
    if (byAlias) return byAlias;
    const blockIdx = blockAnchors.get(supplied);
    if (blockIdx !== undefined) {
      const segIdx = segments.findIndex((seg) => seg.blockAnchor === supplied);
      return {
        segment: {
          alias: supplied,
          blockAnchor: supplied,
          blockIndex: blockIdx,
          text: blocks[blockIdx]!.text,
          endExcerpt: undefined,
          isSubBlock: false,
        },
        index: segIdx >= 0 ? segIdx : blockIdx,
      };
    }
    return null;
  };
  return { resolveSegment };
}

function parseVisualCanonEntries(
  rawEntries: unknown[]
): { name: string; appearance: string }[] | undefined {
  const byName = new Map<string, { name: string; appearance: string }>();
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const appearance = typeof record.appearance === 'string' ? record.appearance.trim() : '';
    if (!name || !appearance) continue;
    byName.set(name.toLowerCase(), { name, appearance });
  }
  const values = [...byName.values()];
  return values.length ? values : undefined;
}

function parseStoryboardPromptField(
  rawPrompt: unknown,
  promptMode: IllustrationPromptMode,
  novelaiModel?: string
): IllustrationPrompt | undefined {
  if (!rawPrompt || typeof rawPrompt !== 'object' || Array.isArray(rawPrompt)) return undefined;
  const fields = rawPrompt as Record<string, unknown>;
  const normalizedFields: Record<string, unknown> =
    negativePromptMode(promptMode) && typeof fields.negativePrompt !== 'string'
      ? { ...fields, negativePrompt: '' }
      : fields;
  try {
    const parsedPrompt = parseIllustrationPromptFields(normalizedFields, {
      preservePrompt: promptMode === 'codex',
      novelai: promptMode === 'novelai',
      novelaiModel,
    });
    const caption = typeof fields.caption === 'string' ? fields.caption.trim() : '';
    if (!caption) return undefined;
    return {
      ...parsedPrompt,
      negativePrompt: negativePromptMode(promptMode) ? parsedPrompt.negativePrompt : '',
      caption,
    };
  } catch {
    return undefined;
  }
}

export function parseStoryboard(
  text: string,
  blocks: SourceBlock[],
  maxTargets: number,
  promptMode: IllustrationPromptMode,
  allowSkip: boolean,
  existing: IllustrationMoment[] = [],
  selected?: SelectedIllustrationMoment[],
  minTargets = 0,
  options?: { novelaiModel?: string; allowPromptless?: boolean }
): IllustrationStoryboard {
  const allowPromptless = options?.allowPromptless === true;
  const value = object(text);
  if (
    !Array.isArray(value.targets) ||
    value.targets.length > maxTargets ||
    value.targets.length < minTargets ||
    (selected && value.targets.length !== selected.length)
  )
    throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
  if (!value.targets.length) {
    if (!allowSkip) throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    const skipReason =
      typeof value.skipReason === 'string' && value.skipReason.trim()
        ? value.skipReason.trim()
        : '새로운 시각적 순간이 없어요.';
    return { heroIndex: null, targets: [], skipReason };
  }
  const rawHeroIndex =
    Number.isInteger(value.heroIndex) &&
    Number(value.heroIndex) >= 0 &&
    Number(value.heroIndex) < value.targets.length
      ? Number(value.heroIndex)
      : 0;
  const hero = value.targets[rawHeroIndex];
  let entries = value.targets;
  if (selected) {
    const byId = new Map(entries.map((entry) => [entry?.id, entry]));
    entries = selected.map((_, index) => byId.get(`m${index}`));
  }
  const { resolveSegment } = buildStoryboardSegmentLookup(blocks, selected);
  const seen = new Set(existing.map((target) => illustrationTargetSlotKey(target)));
  const resolved = entries.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    const entry = raw as Record<string, unknown>;
    const fixed = selected?.[index];
    const startResolved = fixed
      ? resolveSegment(fixed.startAnchor)
      : resolveSegment(entry.startAnchor);
    const endResolved = fixed ? resolveSegment(fixed.endAnchor) : resolveSegment(entry.endAnchor);
    if (!startResolved || !endResolved)
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    const startAnchor = fixed?.startAnchor ?? startResolved.segment.blockAnchor;
    const endAnchor = fixed?.endAnchor ?? endResolved.segment.blockAnchor;
    const endExcerpt = fixed?.endExcerpt ?? endResolved.segment.endExcerpt;
    const startOrder = startResolved.index;
    const endOrder = endResolved.index;
    const slotKey = illustrationTargetSlotKey({ endAnchor, endExcerpt });
    if (startOrder > endOrder || seen.has(slotKey))
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    seen.add(slotKey);
    let prompt: IllustrationPrompt | undefined;
    if (entry.prompt !== undefined) {
      prompt = parseStoryboardPromptField(entry.prompt, promptMode, options?.novelaiModel);
      if (!prompt) throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    } else if (!allowPromptless) {
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    }
    return {
      raw,
      startOrder,
      endOrder,
      target: {
        startAnchor,
        endAnchor,
        ...(endExcerpt ? { endExcerpt } : {}),
        focus: fixed?.focus ?? required(entry.focus),
        visualBrief:
          typeof entry.visualBrief === 'string' && entry.visualBrief.trim()
            ? entry.visualBrief.trim()
            : (fixed?.focus ?? required(entry.visualBrief)),
        ...(prompt ? { prompt } : {}),
      } satisfies PlannedIllustration,
    };
  });
  if (!selected) {
    resolved.sort((a, b) => a.endOrder - b.endOrder || a.startOrder - b.startOrder);
  }
  const targets = resolved.map((item) => item.target);
  let visualCanon: IllustrationStoryboard['visualCanon'];
  if (value.visualCanon !== undefined) {
    if (!Array.isArray(value.visualCanon))
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    visualCanon = parseVisualCanonEntries(value.visualCanon);
  }
  const sortedHeroIndex = resolved.findIndex((item) => item.raw === hero);
  return {
    heroIndex: sortedHeroIndex >= 0 ? sortedHeroIndex : 0,
    targets,
    ...(visualCanon?.length ? { visualCanon } : {}),
  };
}

export type PartialStoryboardResult = {
  heroIndex: number | null;
  targets: PlannedIllustration[];
  completedPromptCount: number;
  interruptedTarget?: PlannedIllustration;
  visualCanon?: { name: string; appearance: string }[];
  selectedTargetsById?: Map<string, PlannedIllustration>;
};

export function parsePartialStoryboard(
  text: string,
  blocks: SourceBlock[],
  maxTargets: number,
  promptMode: IllustrationPromptMode,
  existing: IllustrationMoment[] = [],
  selected?: SelectedIllustrationMoment[],
  options?: { novelaiModel?: string }
): PartialStoryboardResult {
  if (!text.trim()) {
    return { heroIndex: null, targets: [], completedPromptCount: 0 };
  }
  const scanned = scanPartialJsonObject(text);
  const { fields, truncated } = scanned;
  const rawHeroIndex =
    Number.isInteger(fields.heroIndex) && Number(fields.heroIndex) >= 0
      ? Number(fields.heroIndex)
      : null;

  let visualCanon: { name: string; appearance: string }[] | undefined;
  if (Array.isArray(fields.visualCanon)) {
    visualCanon = parseVisualCanonEntries(fields.visualCanon);
  } else if (truncated?.key === 'visualCanon') {
    visualCanon = parseVisualCanonEntries(scanPartialJsonArray(truncated.raw).items);
  }

  let completedRawTargets: unknown[] = [];
  let truncatedRawTarget: string | null = null;
  if (Array.isArray(fields.targets)) {
    completedRawTargets = fields.targets;
  } else if (truncated?.key === 'targets') {
    const arr = scanPartialJsonArray(truncated.raw);
    completedRawTargets = arr.items;
    truncatedRawTarget = arr.truncatedRaw;
  }

  const { resolveSegment } = buildStoryboardSegmentLookup(blocks, selected);
  const seen = new Set(existing.map((target) => illustrationTargetSlotKey(target)));
  const selectedById = selected
    ? new Map(selected.map((moment, index) => [`m${index}`, moment]))
    : undefined;
  const selectedTargetsById = selected ? new Map<string, PlannedIllustration>() : undefined;
  const resolved: {
    rawIndex: number;
    startOrder: number;
    endOrder: number;
    target: PlannedIllustration;
  }[] = [];
  let completedPromptCount = 0;

  const tryAcceptTarget = (
    entry: Record<string, unknown>,
    rawIndex: number,
    allowPromptlessFallback: boolean
  ): PlannedIllustration | null => {
    if (resolved.length >= maxTargets) return null;
    const selectedId =
      selected && typeof entry.id === 'string' && selectedById?.has(entry.id)
        ? entry.id
        : selected && rawIndex < selected.length && !selectedTargetsById?.has(`m${rawIndex}`)
          ? `m${rawIndex}`
          : undefined;
    const fixed = selectedId ? selectedById?.get(selectedId) : undefined;
    if (selected && !fixed) return null;
    if (selectedId && selectedTargetsById?.has(selectedId)) return null;

    const startResolved = fixed
      ? resolveSegment(fixed.startAnchor)
      : resolveSegment(entry.startAnchor);
    const endResolved = fixed ? resolveSegment(fixed.endAnchor) : resolveSegment(entry.endAnchor);
    if (!startResolved || !endResolved) return null;
    const startAnchor = fixed?.startAnchor ?? startResolved.segment.blockAnchor;
    const endAnchor = fixed?.endAnchor ?? endResolved.segment.blockAnchor;
    const endExcerpt = fixed?.endExcerpt ?? endResolved.segment.endExcerpt;
    const startOrder = startResolved.index;
    const endOrder = endResolved.index;
    const slotKey = illustrationTargetSlotKey({ endAnchor, endExcerpt });
    if (startOrder > endOrder || seen.has(slotKey)) return null;

    const focus =
      fixed?.focus ??
      (typeof entry.focus === 'string' && entry.focus.trim() ? entry.focus.trim() : '');
    if (!focus) return null;
    const visualBrief =
      typeof entry.visualBrief === 'string' && entry.visualBrief.trim()
        ? entry.visualBrief.trim()
        : fixed?.direction?.trim() || focus;
    const prompt =
      entry.prompt !== undefined
        ? parseStoryboardPromptField(entry.prompt, promptMode, options?.novelaiModel)
        : undefined;
    if (!prompt && !allowPromptlessFallback) return null;

    seen.add(slotKey);
    const target: PlannedIllustration = {
      startAnchor,
      endAnchor,
      ...(endExcerpt ? { endExcerpt } : {}),
      focus,
      visualBrief,
      ...(prompt ? { prompt } : {}),
    };
    if (prompt) completedPromptCount++;
    if (selectedId) selectedTargetsById?.set(selectedId, target);
    resolved.push({ rawIndex, startOrder, endOrder, target });
    return target;
  };

  for (let index = 0; index < completedRawTargets.length; index++) {
    const raw = completedRawTargets[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    tryAcceptTarget(raw as Record<string, unknown>, index, true);
  }

  let interruptedTarget: PlannedIllustration | undefined;
  if (resolved.length < maxTargets && truncatedRawTarget?.trimStart().startsWith('{')) {
    const tailScan = scanPartialJsonObject(truncatedRawTarget);
    const salvaged = tryAcceptTarget(tailScan.fields, completedRawTargets.length, true);
    if (salvaged && !salvaged.prompt) {
      interruptedTarget = salvaged;
    }
  }

  const heroTarget =
    rawHeroIndex !== null
      ? resolved.find((item) => item.rawIndex === rawHeroIndex)?.target
      : undefined;
  if (!selected) {
    resolved.sort((a, b) => a.endOrder - b.endOrder || a.startOrder - b.startOrder);
  }
  const targets = resolved.map((item) => item.target);
  const heroIndex =
    targets.length === 0 ? null : heroTarget ? Math.max(0, targets.indexOf(heroTarget)) : 0;

  return {
    heroIndex,
    targets,
    completedPromptCount,
    ...(interruptedTarget ? { interruptedTarget } : {}),
    ...(visualCanon?.length ? { visualCanon } : {}),
    ...(selectedTargetsById ? { selectedTargetsById } : {}),
  };
}

export function mergeStoryboardParts(
  blocks: SourceBlock[],
  maxTargets: number,
  existing: IllustrationMoment[],
  parts: readonly {
    targets: readonly PlannedIllustration[];
    heroIndex: number | null;
    visualCanon?: readonly { name: string; appearance: string }[];
  }[]
): IllustrationStoryboard {
  const { resolveSegment } = buildStoryboardSegmentLookup(blocks);
  const seen = new Set(existing.map((target) => illustrationTargetSlotKey(target)));
  const merged: { startOrder: number; endOrder: number; target: PlannedIllustration }[] = [];
  const canonByName = new Map<string, { name: string; appearance: string }>();
  let heroTarget: PlannedIllustration | undefined;

  for (const part of parts) {
    for (const entry of part.visualCanon ?? []) {
      const key = entry.name.trim().toLowerCase();
      if (key && entry.appearance.trim() && !canonByName.has(key)) {
        canonByName.set(key, { name: entry.name.trim(), appearance: entry.appearance.trim() });
      }
    }
    const preferredHero =
      part.heroIndex !== null && part.heroIndex >= 0 && part.heroIndex < part.targets.length
        ? part.targets[part.heroIndex]
        : undefined;
    for (const target of part.targets) {
      if (merged.length >= maxTargets) break;
      const slotKey = illustrationTargetSlotKey(target);
      if (seen.has(slotKey)) continue;
      const startResolved = resolveSegment(target.startAnchor);
      const endResolved = resolveSegment(target.endAnchor);
      if (!startResolved || !endResolved || startResolved.index > endResolved.index) continue;
      seen.add(slotKey);
      merged.push({
        startOrder: startResolved.index,
        endOrder: endResolved.index,
        target,
      });
      if (!heroTarget && target === preferredHero) heroTarget = target;
    }
  }

  merged.sort((a, b) => a.endOrder - b.endOrder || a.startOrder - b.startOrder);
  const targets = merged.map((item) => item.target);
  const visualCanon = [...canonByName.values()];
  return {
    heroIndex: targets.length ? Math.max(0, heroTarget ? targets.indexOf(heroTarget) : 0) : null,
    targets,
    ...(visualCanon.length ? { visualCanon } : {}),
  };
}

export function deterministicIllustrationPlacement(
  source: Source,
  translation: Source,
  targets: readonly (IllustrationMoment & { id: string })[]
): { afterByTarget: Record<string, string | null>; confidence: 'exact' | 'ratio' | 'low' } {
  const sourceBlocks = splitSource(source);
  const translationBlocks = splitSource(translation);
  if (!sourceBlocks.length || !translationBlocks.length || !targets.length) {
    return {
      afterByTarget: Object.fromEntries(targets.map((target) => [target.id, null])),
      confidence: 'low',
    };
  }
  const sourceIndexByAnchor = new Map(sourceBlocks.map((block, index) => [block.anchor, index]));
  if (sourceBlocks.length === translationBlocks.length) {
    const afterByTarget: Record<string, string | null> = {};
    let balanced = true;
    for (const target of targets) {
      const idx = sourceIndexByAnchor.get(target.endAnchor);
      if (idx === undefined || !translationBlocks[idx]) {
        afterByTarget[target.id] = null;
        balanced = false;
        continue;
      }
      const srcLen = Math.max(1, sourceBlocks[idx].text.trim().length);
      const trLen = Math.max(1, translationBlocks[idx].text.trim().length);
      const ratio = trLen / srcLen;
      if (ratio < 0.15 || ratio > 6.0) balanced = false;
      afterByTarget[target.id] = translationBlocks[idx].anchor;
    }
    return { afterByTarget, confidence: balanced ? 'exact' : 'ratio' };
  }
  const totalSrc = Math.max(1, sourceBlocks.at(-1)!.end);
  const totalTr = Math.max(1, translationBlocks.at(-1)!.end);
  const trRatios = translationBlocks.map((block) => block.end / totalTr);
  const ordered = [...targets]
    .map((target) => ({
      target,
      srcIndex: sourceIndexByAnchor.get(target.endAnchor) ?? -1,
    }))
    .sort((a, b) => a.srcIndex - b.srcIndex);
  const afterByTarget: Record<string, string | null> = {};
  let minTrIdx = 0;
  for (const { target, srcIndex } of ordered) {
    if (srcIndex < 0) {
      afterByTarget[target.id] = null;
      continue;
    }
    const targetRatio = sourceBlocks[srcIndex]!.end / totalSrc;
    let bestIdx = minTrIdx;
    let bestDist = Math.abs(trRatios[minTrIdx]! - targetRatio);
    for (let i = minTrIdx + 1; i < translationBlocks.length; i++) {
      const dist = Math.abs(trRatios[i]! - targetRatio);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    afterByTarget[target.id] = translationBlocks[bestIdx]!.anchor;
    minTrIdx = bestIdx;
  }
  return { afterByTarget, confidence: 'ratio' };
}

export function illustrationTargetText(
  source: Source,
  target: IllustrationMoment & { visualBrief?: string }
): string {
  const blocks = splitSource(source);
  const start = blocks.find((block) => block.anchor === target.startAnchor);
  const end = blocks.find((block) => block.anchor === target.endAnchor);
  if (!start || !end || start.start > end.start)
    throw new IllustrationError('ILLUSTRATION_TARGET_UNAVAILABLE');
  return JSON.stringify({
    focus: target.focus,
    ...(target.endExcerpt ? { endExcerpt: target.endExcerpt } : {}),
    ...(target.visualBrief ? { visualBrief: target.visualBrief } : {}),
    excerpt: excerptScene(
      source.text.slice(start.start, end.end),
      ILLUSTRATION_EXCERPT_TOKENS.target
    ),
  });
}

export function illustrationPlacementRequest(
  model: ModelSnapshot,
  scene: IllustrationScene,
  source: Source,
  translation: Source,
  placement: IllustrationPlacementInput,
  generation: ProviderRequest['generation']
): ProviderRequest {
  const base = illustrationPromptRequest(model, scene, generation);
  return {
    ...base,
    stable: {
      tools: [],
      contract: [
        'Map each illustration moment to the translated paragraph in translationBlocks ([id, text] pairs) AFTER which the depicted event finishes being narrated. Return only JSON {"afterByTarget":{"<targetId>":"<blockId>|null"}}, matching the narrated event rather than paragraph index, and using null when uncertain.',
        ILLUSTRATION_CONTEXT_GUARD,
        ILLUSTRATION_ADULT_FICTION_CONTEXT,
      ].join('\n\n'),
    },
    input: {
      task: 'Connect these existing illustrations to translated paragraphs.',
      controls: {
        purpose: 'illustration-placement',
        contentPolicy: ILLUSTRATION_ADULT_FICTION_CONTEXT,
      },
      source: {
        targets: placement.targets.map((target, index) => ({
          id: `i${index.toString(36)}`,
          moment: illustrationTargetText(source, target),
        })),
        translationBlocks: splitSource(translation).map(({ text }, index) => [
          `t${index.toString(36)}`,
          text,
        ]),
      },
    },
  };
}
export function parseIllustrationPlacement(
  text: string,
  targetIds: string[],
  blocks: SourceBlock[]
): Record<string, string | null> {
  const value = object(text).afterByTarget;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID', true);
  const supplied = value as Record<string, unknown>;
  const targetAliases = new Map(targetIds.map((id, index) => [`i${index.toString(36)}`, id]));
  const blockAliases = new Map(
    blocks.map((block, index) => [`t${index.toString(36)}`, block.anchor])
  );
  const entries: Record<string, unknown> = Object.create(null);
  for (const [key, raw] of Object.entries(supplied)) {
    const id = targetAliases.get(key) ?? key;
    if (Object.hasOwn(entries, id))
      throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID', true);
    entries[id] = typeof raw === 'string' ? (blockAliases.get(raw) ?? raw) : raw;
  }
  const anchors = new Set(blocks.map((block) => block.anchor));
  if (Object.keys(entries).some((id) => !targetIds.includes(id)))
    throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID', true);
  return Object.fromEntries(
    targetIds.map((id) => {
      const anchor = entries[id];
      if (anchor !== null && (typeof anchor !== 'string' || !anchors.has(anchor)))
        throw new IllustrationError('ILLUSTRATION_PLACEMENT_INVALID', true);
      return [id, anchor as string | null];
    })
  );
}
