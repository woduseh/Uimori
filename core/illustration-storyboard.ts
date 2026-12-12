import { createHash } from 'node:crypto';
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
  novelaiMaxCharacters = NOVELAI_V5_MAX_CHARACTERS
): string {
  const promptField =
    mode === 'codex'
      ? ',"prompt":{"prompt":string,"caption":string}'
      : mode === 'novelai'
        ? ',"prompt":{"aspect"?:string,"basePrompt":string,"negativePrompt":string,"characters"?:[{"name"?:string,"prompt":string,"negativePrompt"?:string,"position"?:{"x":number,"y":number}|"auto"}],"references"?:number[],"caption":string}'
        : ',"prompt":{"aspect"?:string,"prompt":string,"negativePrompt":string,"caption":string}';
  const fields = `"visualBrief":string${promptField}`;
  const task = selected
    ? [
        'Write one illustration prompt for each selected moment using its supplied moment ID and direction.',
        `Return only JSON: {"heroIndex":number,"targets":[{"id":string,${fields}}]}. Blocks are [id, text] pairs; heroIndex marks the cut that best opens the scene.`,
      ]
    : [
        'Choose up to maxTargets distinct new moments in narrative order beyond existingTargets, guided by any supplied direction.',
        `Return only JSON: {"heroIndex": number|null, "targets": [{"startAnchor":string,"endAnchor":string,"focus":string,${fields}}], "skipReason"?:string}. Blocks are [id, text] pairs—use exact supplied short IDs. Each endAnchor is unique and marks where the depicted beat finishes (inserted AFTER it); startAnchor is at or before endAnchor; focus names that instant in the scene language.`,
        'Set heroIndex to the cut that best introduces the scene without spoiling a surprise. When allowSkip is true and no worthwhile new moment remains, return {"heroIndex":null,"targets":[],"skipReason":string}; otherwise return at least one cut.',
      ];
  const captionRule =
    directingMode === 'comic'
      ? 'Write each caption as a brief sentence in the scene language. Keep watermarks and unrelated UI overlays out of the illustration.'
      : 'Write each caption as a brief sentence in the scene language. Keep text overlays, watermarks, and speech bubbles out of the illustration.';
  const modeNote = directingModeContractAddendum(directingMode, mode);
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
  },
  generation: ProviderRequest['generation']
): ProviderRequest {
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
        scene.novelaiTargetMode === 'v4' ? NOVELAI_MAX_CHARACTERS : NOVELAI_V5_MAX_CHARACTERS
      ),
      tools: [],
    },
    input: {
      task: options.selectedMoments
        ? 'Prepare the selected illustrations.'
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
                : {}),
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
        ...(negativePromptMode(options.promptMode)
          ? {
              negativeGuidance: scene.negativeGuidance,
              ...(scene.aspectMode === 'auto' && scene.allowedAspects?.length
                ? { allowedAspects: scene.allowedAspects }
                : {}),
            }
          : {}),
        ...(options.promptMode === 'novelai' && novelAIRuntimePromptNote(scene.novelaiTargetMode)
          ? { novelaiRuntimeNote: novelAIRuntimePromptNote(scene.novelaiTargetMode)! }
          : {}),
        ...(options.promptMode === 'codex' ||
        (options.promptMode === 'novelai' && scene.references?.length)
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
export function parseStoryboard(
  text: string,
  blocks: SourceBlock[],
  maxTargets: number,
  promptMode: IllustrationPromptMode,
  allowSkip: boolean,
  existing: IllustrationMoment[] = [],
  selected?: SelectedIllustrationMoment[],
  minTargets = 0,
  options?: { novelaiModel?: string }
): IllustrationStoryboard {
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
  const seen = new Set(existing.map((target) => illustrationTargetSlotKey(target)));
  const resolveSegment = (suppliedValue: unknown) => {
    const supplied = required(suppliedValue);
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
    const fields = entry.prompt as Record<string, unknown> | undefined;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields))
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    const normalizedFields: Record<string, unknown> =
      negativePromptMode(promptMode) && typeof fields.negativePrompt !== 'string'
        ? { ...fields, negativePrompt: '' }
        : fields;
    let parsedPrompt: IllustrationPrompt;
    try {
      parsedPrompt = parseIllustrationPromptFields(normalizedFields, {
        preservePrompt: promptMode === 'codex',
        novelai: promptMode === 'novelai',
        novelaiModel: options?.novelaiModel,
      });
    } catch {
      throw new IllustrationError('ILLUSTRATION_STORYBOARD_INVALID', true);
    }
    const prompt: IllustrationPrompt = {
      ...parsedPrompt,
      negativePrompt: negativePromptMode(promptMode) ? parsedPrompt.negativePrompt : '',
      caption: required(fields.caption),
    };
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
        prompt,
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
    const byName = new Map<string, { name: string; appearance: string }>();
    for (const entry of value.visualCanon) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      const appearance = typeof entry?.appearance === 'string' ? entry.appearance.trim() : '';
      if (!name || !appearance) continue;
      byName.set(name.toLowerCase(), { name, appearance });
    }
    visualCanon = [...byName.values()];
  }
  const sortedHeroIndex = resolved.findIndex((item) => item.raw === hero);
  return {
    heroIndex: sortedHeroIndex >= 0 ? sortedHeroIndex : 0,
    targets,
    ...(visualCanon?.length ? { visualCanon } : {}),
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
