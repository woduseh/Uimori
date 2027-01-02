import type { CastSelection } from './cast-selection.js';
import { extractNativeMediaTokens } from './native-media.js';
import {
  isDefaultExpressionTerm,
  normalizeVisualToken,
  resolveNativeVisualCue,
  type NativeVisualCatalog,
  type NativeVisualCatalogItem,
  type NativeVisualEntityLike,
  type NativeVisualResolutionStep,
} from './native-visuals.js';
import type {
  NativeFigureStyle,
  NativeOpeningStaging,
  NativeReaderPresentation,
  NativeStageStyle,
  NativeVisualAssetFraming,
  NativeVisualAtmosphere,
  NativeVisualDefinition,
  NativeVisualDensity,
  NativeVisualPreset,
  NativeVisualPresetMode,
  NativeVisualRole,
  NativeWorkPresentation,
} from './native-work.js';
import { isWorkSelectCustomValue, type WorkValues } from './work-fields.js';

export const NATIVE_VISUAL_MAX_STAGE_ACTORS = 3;
export const NATIVE_VISUAL_PALETTE_MAX_CHARS = 3_600;
export const NATIVE_VISUAL_PALETTE_MAX_BACKDROPS = 6;
export const NATIVE_VISUAL_PALETTE_MAX_CGS = 6;

const STANDING_ROLES = new Set<NativeVisualRole>(['cutout', 'portrait']);

const PRIORITY_EXPRESSIONS: readonly string[] = [
  'default',
  'smile',
  'blush',
  'curious',
  'smug',
  'surprised',
  'worried',
  'pout',
  'annoyed',
  'serious',
  'sad',
  'angry',
  'tired',
  'relieved',
  'cry',
];

export type SceneVisualStageBackdrop = {
  imageId: string;
  url: string;
  role: NativeVisualRole;
  canonicalAlias?: string;
  alt?: string;
  locationId?: string;
  framing?: NativeVisualAssetFraming;
};

export type SceneVisualStageActor = {
  entityId?: string;
  entitySlug?: string;
  entityName?: string;
  imageId: string;
  url: string;
  role: NativeVisualRole;
  outfitId?: string;
  expression?: string;
  canonicalAlias?: string;
  alt?: string;
  framing?: NativeVisualAssetFraming;
};

export type SceneVisualInitialState = {
  presetId?: string;
  mode: NativeVisualPresetMode;
  backdrop?: SceneVisualStageBackdrop;
  actors: SceneVisualStageActor[];
  focus?: number;
  focusEntityId?: string;
  atmosphere?: NativeVisualAtmosphere;
  locationId?: string;
  locationName?: string;
};

export type SceneVisualBeat = {
  ordinal: number;
  raw: string;
  imageId: string;
  url: string;
  role: NativeVisualRole;
  entityId?: string;
  entitySlug?: string;
  outfitId?: string;
  expression?: string;
  alt?: string;
  framing?: NativeVisualAssetFraming;
  match: NativeVisualResolutionStep;
  standalone?: boolean;
};

export type SceneVisualReceipt = {
  version: 1;
  sourceHash?: string;
  initial: SceneVisualInitialState;
  beats: SceneVisualBeat[];
  /** Start-of-scene active outfits before any beat in this scene ran (for accurate edit recompilation). */
  initialOutfitByEntity?: Record<string, string>;
  activeOutfitByEntity: Record<string, string>;
};

export type FrozenVisualScene = {
  initial: SceneVisualInitialState;
  activeOutfitByEntity: Record<string, string>;
  physicalCastIds: string[];
};

export type SelectedVisualScene = FrozenVisualScene & {
  /** Optional writer cues from the request, never frozen as stage actors. */
  referenceActors?: SceneVisualStageActor[];
  contextCgs: NativeVisualCatalogItem[];
  locationBackdrops: NativeVisualCatalogItem[];
  overflowCgs: NativeVisualCatalogItem[];
  overflowBackdrops: NativeVisualCatalogItem[];
  presetApplied: boolean;
  presetActorEntityIds: string[];
};

export type SelectVisualSceneInput = {
  catalog: NativeVisualCatalog;
  visuals?: NativeVisualDefinition;
  entities?: readonly NativeVisualEntityLike[];
  cast?: readonly CastSelection[];
  activeLocationId?: string;
  openingPresetId?: string | null;
  openingStaging?: NativeOpeningStaging | null;
  previousScene?: SceneVisualReceipt | null;
  /** Branch-persisted active outfits by entityId from `workState.outfits` (writer writeback / 0-LLM UI state actions). */
  stateOutfitByEntity?: Readonly<Record<string, string>>;
  request?: string;
  recentHistoryTexts?: readonly string[];
  /** Optional text of the scene itself (e.g. an authored opening without a visualPresetId) to infer initial outfits before entity defaults. */
  selfTextOutfitHint?: string;
  defaultLocationId?: string;
  maxStageActors?: number;
};

export type CompileSceneVisualStateInput = {
  catalog: NativeVisualCatalog;
  initial: SceneVisualInitialState;
  activeOutfitByEntity?: Readonly<Record<string, string>>;
  text: string;
  sourceHash?: string;
};

export type WorkVisualDefaults = {
  defaultDensity?: NativeVisualDensity;
  stage?: NativeStageStyle;
  figure?: NativeFigureStyle;
};

export type PresentationVisualScene = {
  version: 1;
  initial: SceneVisualInitialState;
  beats: SceneVisualBeat[];
  activeOutfitByEntity?: Record<string, string>;
  workVisualDefaults?: WorkVisualDefaults;
  resolvedReaderPresentation?: NativeReaderPresentation;
};

export type ResolveWorkVisualPresentationInput = {
  presentation?: NativeWorkPresentation;
  visuals?: NativeVisualDefinition;
  workValues?: WorkValues;
};

export type ResolvedWorkVisualPresentation = {
  defaultDensity?: NativeVisualDensity;
  workVisualDefaults?: WorkVisualDefaults;
  resolvedReaderPresentation?: NativeReaderPresentation;
  matchedVariantCount: number;
};

function isAutoStageEligible(item: NativeVisualCatalogItem): boolean {
  return item.use === 'ambient' || item.use === 'cue';
}

function isStandingItem(item: NativeVisualCatalogItem): boolean {
  return STANDING_ROLES.has(item.role);
}

function toStageBackdrop(item: NativeVisualCatalogItem): SceneVisualStageBackdrop {
  return {
    imageId: item.imageId,
    url: item.url,
    role: item.role,
    canonicalAlias: item.canonicalAlias,
    ...(item.alt ? { alt: item.alt } : {}),
    ...(item.locationId ? { locationId: item.locationId } : {}),
    ...(item.framing ? { framing: item.framing } : {}),
  };
}

function toStageActor(
  item: NativeVisualCatalogItem,
  entity?: NativeVisualEntityLike,
  explicitEntityId?: string
): SceneVisualStageActor {
  const entityId = explicitEntityId ?? entity?.id ?? item.entityId;
  const entitySlug = entity?.slug ?? item.entitySlug;
  const entityName = entity?.name;
  return {
    ...(entityId ? { entityId } : {}),
    ...(entitySlug ? { entitySlug } : {}),
    ...(entityName ? { entityName } : {}),
    imageId: item.imageId,
    url: item.url,
    role: item.role,
    ...(item.outfitId ? { outfitId: item.outfitId } : {}),
    ...(item.expression ? { expression: item.expression } : {}),
    canonicalAlias: item.canonicalAlias,
    ...(item.alt ? { alt: item.alt } : {}),
    ...(item.framing ? { framing: item.framing } : {}),
  };
}

function standingItemsForEntity(
  catalog: NativeVisualCatalog,
  entityId: string,
  options: { allowExplicit?: boolean } = {}
): NativeVisualCatalogItem[] {
  const indexed = catalog.entitiesById.get(entityId);
  const items = indexed
    ? indexed.standingItems
    : catalog.items.filter((item) => item.entityId === entityId && isStandingItem(item));
  return options.allowExplicit
    ? items.filter((item) => item.use !== 'hidden')
    : items.filter((item) => isAutoStageEligible(item));
}

function hasVisibleStandingForOutfit(
  catalog: NativeVisualCatalog,
  entityId: string,
  outfitId: string,
  options: { allowExplicit?: boolean } = {}
): boolean {
  const norm = normalizeVisualToken(outfitId);
  if (!norm) return false;
  return standingItemsForEntity(catalog, entityId, options).some(
    (item) => item.outfitId && normalizeVisualToken(item.outfitId) === norm
  );
}

function pickBestStandingItem(
  candidates: readonly NativeVisualCatalogItem[],
  preferredImageId?: string
): NativeVisualCatalogItem | undefined {
  if (candidates.length === 0) return undefined;
  const ranked = [...candidates].sort((a, b) => {
    const aAmbient = a.use === 'ambient' ? 0 : 1;
    const bAmbient = b.use === 'ambient' ? 0 : 1;
    if (aAmbient !== bAmbient) return aAmbient - bAmbient;

    const aDefault = isDefaultExpressionTerm(a.expression) ? 0 : 1;
    const bDefault = isDefaultExpressionTerm(b.expression) ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;

    const aCutout = a.role === 'cutout' ? 0 : 1;
    const bCutout = b.role === 'cutout' ? 0 : 1;
    if (aCutout !== bCutout) return aCutout - bCutout;

    if (preferredImageId) {
      const aPref = a.imageId === preferredImageId ? 0 : 1;
      const bPref = b.imageId === preferredImageId ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }

    return a.imageId < b.imageId ? -1 : a.imageId > b.imageId ? 1 : 0;
  });
  return ranked[0];
}

function extractHistoryOutfits(
  catalog: NativeVisualCatalog,
  texts: readonly string[]
): Map<string, string> {
  const outfits = new Map<string, string>();
  for (let i = texts.length - 1; i >= 0; i--) {
    const tokens = extractNativeMediaTokens(texts[i]!, { kinds: ['image'] });
    for (let j = tokens.length - 1; j >= 0; j--) {
      const resolved = resolveNativeVisualCue(catalog, tokens[j]!.alias);
      if (!resolved) continue;
      if (!isStandingItem(resolved.item)) continue;
      if (
        resolved.item.entityId &&
        resolved.item.outfitId &&
        !outfits.has(resolved.item.entityId)
      ) {
        outfits.set(resolved.item.entityId, resolved.item.outfitId);
      }
    }
  }
  return outfits;
}

function resolveEntityOutfitLabel(
  entity: NativeVisualEntityLike | undefined,
  outfitId: string | undefined
): string | undefined {
  if (!outfitId) return undefined;
  const norm = normalizeVisualToken(outfitId);
  const matched = entity?.projection.illustration?.outfits?.find(
    (outfit) => normalizeVisualToken(outfit.id) === norm
  );
  return matched?.name?.trim() || outfitId;
}

function normalizeSceneText(value: string): string {
  return normalizeVisualToken(value)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const KOREAN_SINGLE_TAG_RE = /^[가-힣]$/u;
const KOREAN_PARTICLE_TAIL_RE =
  /^(?:은|는|이|가|을|를|의|에|에서|도|로|으로|와|과|만|까지|부터|처럼|같이)(?![\p{L}\p{N}])/u;

function containsVisualTerm(text: string, term: string): boolean {
  // Keep Korean particles attached, but don't read "rain" in "train" or "12" in "120".
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    if (/^[a-z0-9]/u.test(term) && /[a-z0-9]/u.test(text.charAt(i - 1))) continue;
    if (/[a-z0-9]$/u.test(term) && /[a-z0-9]/u.test(text.charAt(i + term.length))) continue;
    return true;
  }
  return false;
}

function containsSingleKoreanTag(text: string, tag: string): boolean {
  for (let i = text.indexOf(tag); i >= 0; i = text.indexOf(tag, i + 1)) {
    const prev = i > 0 ? text.charAt(i - 1) : '';
    if (prev && /[\p{L}\p{N}]/u.test(prev)) continue;
    const after = text.slice(i + 1);
    if (!after || !/[\p{L}\p{N}]/u.test(after.charAt(0)) || KOREAN_PARTICLE_TAIL_RE.test(after)) {
      return true;
    }
  }
  return false;
}

type VisualMatchTerms = {
  terms: string[];
  shortKoreanTags: string[];
};

function extractVisualMatchTerms(item: NativeVisualCatalogItem): VisualMatchTerms {
  const terms = new Set<string>();
  const shortKoreanTags = new Set<string>();
  for (const tag of item.tags) {
    const phrase = normalizeSceneText(tag);
    if (KOREAN_SINGLE_TAG_RE.test(phrase)) shortKoreanTags.add(phrase);
  }
  for (const field of [item.event, ...item.tags, ...item.aliases, item.alt]) {
    if (!field) continue;
    const phrase = normalizeSceneText(field);
    if (phrase.length < 2) continue;
    terms.add(phrase);
    for (const token of phrase.split(' ')) {
      if (token.length >= 2) terms.add(token);
    }
  }
  return { terms: [...terms], shortKoreanTags: [...shortKoreanTags] };
}

type VisualTextMatch = {
  score: number;
  specificity: number;
};

function buildVisualTextMatcher(
  items: readonly NativeVisualCatalogItem[],
  request: string,
  recent: string
): (item: NativeVisualCatalogItem) => VisualTextMatch {
  if (!request && !recent) return () => ({ score: 0, specificity: 0 });
  const termMap = new Map<NativeVisualCatalogItem, VisualMatchTerms>();
  const df = new Map<string, number>();
  for (const item of items) {
    const extracted = extractVisualMatchTerms(item);
    termMap.set(item, extracted);
    for (const t of extracted.terms) df.set(t, (df.get(t) ?? 0) + 1);
    for (const t of extracted.shortKoreanTags) df.set(`#1:${t}`, (df.get(`#1:${t}`) ?? 0) + 1);
  }
  const weight = (key: string, isPhrase: boolean) =>
    (isPhrase ? 1.2 : 1) / Math.max(1, df.get(key) ?? 1);

  return (item) => {
    const { terms, shortKoreanTags } = termMap.get(item) ?? extractVisualMatchTerms(item);
    let reqMatched = false;
    let recMatched = false;
    let specificity = 0;
    for (const term of terms) {
      const isPhrase = term.includes(' ');
      if (request && containsVisualTerm(request, term)) {
        reqMatched = true;
        specificity += weight(term, isPhrase) * 2;
      }
      if (recent && containsVisualTerm(recent, term)) {
        recMatched = true;
        specificity += weight(term, isPhrase);
      }
    }
    for (const tag of shortKoreanTags) {
      const key = `#1:${tag}`;
      if (request && containsSingleKoreanTag(request, tag)) {
        reqMatched = true;
        specificity += weight(key, false) * 2;
      }
      if (recent && containsSingleKoreanTag(recent, tag)) {
        recMatched = true;
        specificity += weight(key, false);
      }
    }
    return {
      score: (reqMatched ? 5 : 0) + (recMatched ? 2 : 0),
      specificity,
    };
  };
}

function sortBackdropsForLocation(
  items: readonly NativeVisualCatalogItem[],
  matchText: (item: NativeVisualCatalogItem) => VisualTextMatch,
  preferredImageId?: string
): NativeVisualCatalogItem[] {
  const scores = new Map(items.map((item) => [item, matchText(item)]));
  return [...items].sort((a, b) => {
    if (preferredImageId) {
      const aPref = a.imageId === preferredImageId ? 0 : 1;
      const bPref = b.imageId === preferredImageId ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }
    const aMatch = scores.get(a)!;
    const bMatch = scores.get(b)!;
    const byText = bMatch.score - aMatch.score;
    if (byText !== 0) return byText;
    if (aMatch.score > 0 && bMatch.score > 0 && bMatch.specificity !== aMatch.specificity) {
      return bMatch.specificity - aMatch.specificity;
    }
    const aAmbient = a.use === 'ambient' ? 0 : 1;
    const bAmbient = b.use === 'ambient' ? 0 : 1;
    if (aAmbient !== bAmbient) return aAmbient - bAmbient;
    return a.imageId < b.imageId ? -1 : a.imageId > b.imageId ? 1 : 0;
  });
}

export function selectVisualScene(input: SelectVisualSceneInput): SelectedVisualScene {
  const {
    catalog,
    visuals,
    entities = [],
    cast = [],
    activeLocationId: explicitActiveLocationId,
    openingPresetId,
    openingStaging,
    previousScene,
    stateOutfitByEntity,
    recentHistoryTexts = [],
    selfTextOutfitHint,
    defaultLocationId,
  } = input;
  const maxStageActors = Math.max(
    1,
    Math.min(NATIVE_VISUAL_MAX_STAGE_ACTORS, input.maxStageActors ?? NATIVE_VISUAL_MAX_STAGE_ACTORS)
  );
  const entitiesById = new Map(entities.map((entity) => [entity.id, entity]));

  // 1. Check opening / explicit preset first
  let preset: NativeVisualPreset | undefined;
  let presetId: string | undefined;
  if (openingPresetId && visuals?.presets && Object.hasOwn(visuals.presets, openingPresetId)) {
    preset = visuals.presets[openingPresetId];
    presetId = openingPresetId;
  }

  // A request can select an illustration cue without putting anyone on stage.
  const physicalMembers = cast
    .filter(
      (entry) =>
        (entry.role === 'focal' || entry.role === 'present') &&
        (!entitiesById.has(entry.entityId) ||
          entitiesById.get(entry.entityId)?.kind === 'character')
    )
    .sort((a, b) => Number(b.role === 'focal') - Number(a.role === 'focal'));
  const requestedMembers = cast.filter(
    (entry) =>
      entry.role === 'reference' &&
      entry.reason === 'request' &&
      entitiesById.get(entry.entityId)?.kind === 'character'
  );

  // 3. Track activeOutfitByEntity:
  //    previousScene.beats (chronologically most recent) > current preset actor outfits >
  //    previousScene.activeOutfitByEntity / initial actors > recent history prose >
  //    selfTextOutfitHint (opening without preset) > entity activeOutfitId > sole auto outfit.
  //    Strictly exclude `use: 'explicit'` and `use: 'hidden'` from automatic outfit fallback!
  const activeOutfitByEntity: Record<string, string> = {};
  const presetOutfitEntities = new Set<string>();
  const beatSupersededEntities = new Set<string>();

  // 3a-0. Branch-persisted `workState.outfits` (explicit writer writeback / 0-LLM state action)
  if (stateOutfitByEntity) {
    for (const [entityId, outfitId] of Object.entries(stateOutfitByEntity)) {
      if (Object.hasOwn(activeOutfitByEntity, entityId)) continue;
      if (hasVisibleStandingForOutfit(catalog, entityId, outfitId, { allowExplicit: true })) {
        activeOutfitByEntity[entityId] = outfitId;
      }
    }
  }

  // 3a. Immediate previous scene's actual beats (occurred AFTER opening's initial preset!)
  if (previousScene) {
    for (let i = previousScene.beats.length - 1; i >= 0; i--) {
      const beat = previousScene.beats[i]!;
      const item = catalog.itemsById.get(beat.imageId);
      if (!item || !isStandingItem(item)) continue;
      const entityId = beat.entityId ?? item.entityId;
      const outfitId = beat.outfitId ?? item.outfitId;
      if (entityId && outfitId && !Object.hasOwn(activeOutfitByEntity, entityId)) {
        activeOutfitByEntity[entityId] = outfitId;
        beatSupersededEntities.add(entityId);
      }
    }
  }

  // 3b. Current preset actor outfits (author-explicit preset wins unless superseded by previousScene beats)
  if (preset && preset.mode !== 'none' && preset.actors?.length) {
    for (const presetActor of preset.actors) {
      const item = catalog.itemsById.get(presetActor.imageId);
      if (!item) continue;
      const entityId = presetActor.entityId ?? item.entityId;
      if (entityId && item.outfitId && !Object.hasOwn(activeOutfitByEntity, entityId)) {
        activeOutfitByEntity[entityId] = item.outfitId;
        presetOutfitEntities.add(entityId);
      }
    }
  }

  // 3c. Remaining previous scene state (activeOutfitByEntity > initial actors)
  if (previousScene) {
    for (const [entityId, outfitId] of Object.entries(previousScene.activeOutfitByEntity ?? {})) {
      if (Object.hasOwn(activeOutfitByEntity, entityId)) continue;
      if (hasVisibleStandingForOutfit(catalog, entityId, outfitId, { allowExplicit: true })) {
        const hasAuto = hasVisibleStandingForOutfit(catalog, entityId, outfitId, {
          allowExplicit: false,
        });
        const usedInPrevPresetOrBeat =
          previousScene.initial.actors.some(
            (actor) =>
              actor.entityId === entityId &&
              actor.outfitId &&
              normalizeVisualToken(actor.outfitId) === normalizeVisualToken(outfitId)
          ) ||
          previousScene.beats.some(
            (beat) =>
              beat.entityId === entityId &&
              beat.outfitId &&
              normalizeVisualToken(beat.outfitId) === normalizeVisualToken(outfitId)
          );
        if (hasAuto || usedInPrevPresetOrBeat) {
          activeOutfitByEntity[entityId] = outfitId;
        }
      }
    }
    for (const actor of previousScene.initial.actors) {
      const item = catalog.itemsById.get(actor.imageId);
      if (!item || !isStandingItem(item)) continue;
      const entityId = actor.entityId ?? item.entityId;
      const outfitId = actor.outfitId ?? item.outfitId;
      if (entityId && outfitId && !Object.hasOwn(activeOutfitByEntity, entityId)) {
        activeOutfitByEntity[entityId] = outfitId;
      }
    }
  }

  // 3d. Fallback scan of visible recent ancestry prose (covers legacy openings without visualReceipt)
  if (recentHistoryTexts.length > 0) {
    const historyOutfits = extractHistoryOutfits(catalog, recentHistoryTexts);
    for (const [entityId, outfitId] of historyOutfits.entries()) {
      if (!Object.hasOwn(activeOutfitByEntity, entityId)) {
        activeOutfitByEntity[entityId] = outfitId;
      }
    }
  }

  // 3e. Self-text outfit hint (e.g. authored opening with {{img::Hinano_Sleep_curious}} and no preset)
  if (selfTextOutfitHint && !preset) {
    const selfTokens = extractNativeMediaTokens(selfTextOutfitHint, { kinds: ['image'] });
    for (const token of selfTokens) {
      const resolved = resolveNativeVisualCue(catalog, token.alias);
      if (!resolved || !isStandingItem(resolved.item)) continue;
      if (
        resolved.item.entityId &&
        resolved.item.outfitId &&
        !Object.hasOwn(activeOutfitByEntity, resolved.item.entityId)
      ) {
        activeOutfitByEntity[resolved.item.entityId] = resolved.item.outfitId;
      }
    }
  }

  // 3d. Automatic outfit selection for remaining character entities (strictly auto-eligible only: excludes `explicit` & `hidden`!)
  const candidateEntityIds = new Set<string>([
    ...physicalMembers.map((member) => member.entityId),
    ...entities.filter((e) => e.kind === 'character').map((e) => e.id),
  ]);
  for (const entityId of candidateEntityIds) {
    if (Object.hasOwn(activeOutfitByEntity, entityId)) continue;
    const autoStanding = standingItemsForEntity(catalog, entityId, { allowExplicit: false });
    if (autoStanding.length === 0) continue;

    const entity = entitiesById.get(entityId);
    const configuredActive = entity?.projection.illustration?.activeOutfitId;
    if (configuredActive) {
      const configuredNorm = normalizeVisualToken(configuredActive);
      const matched = autoStanding.find(
        (item) => item.outfitId && normalizeVisualToken(item.outfitId) === configuredNorm
      );
      if (matched?.outfitId) {
        activeOutfitByEntity[entityId] = matched.outfitId;
        continue;
      }
    }

    // Prefer `ambient` outfits first, then sole auto-eligible outfit
    const ambientOutfits = [
      ...new Set(
        autoStanding
          .filter((item) => item.use === 'ambient')
          .map((item) => item.outfitId)
          .filter((id): id is string => Boolean(id))
      ),
    ];
    if (ambientOutfits.length === 1) {
      activeOutfitByEntity[entityId] = ambientOutfits[0]!;
      continue;
    }

    const allAutoOutfits = [
      ...new Set(
        autoStanding.map((item) => item.outfitId).filter((id): id is string => Boolean(id))
      ),
    ];
    if (allAutoOutfits.length === 1) {
      activeOutfitByEntity[entityId] = allAutoOutfits[0]!;
      continue;
    }
    if (allAutoOutfits.length > 1) {
      const refId = entity?.projection.illustration?.referenceImageId;
      const refItem = refId ? autoStanding.find((item) => item.imageId === refId) : undefined;
      if (refItem?.outfitId) {
        activeOutfitByEntity[entityId] = refItem.outfitId;
      } else if (ambientOutfits.length > 0) {
        activeOutfitByEntity[entityId] = ambientOutfits[0]!;
      }
    }
  }

  // 4. Short-circuit when preset explicitly declares `mode: 'none'` (e.g. 9-person group chat opening!)
  if (preset?.mode === 'none') {
    return {
      initial: {
        presetId,
        mode: 'none',
        actors: [],
        ...(preset.atmosphere ? { atmosphere: preset.atmosphere } : {}),
      },
      activeOutfitByEntity,
      physicalCastIds: [],
      contextCgs: [],
      locationBackdrops: [],
      overflowCgs: [],
      overflowBackdrops: [],
      presetApplied: true,
      presetActorEntityIds: [],
    };
  }

  // 5. Resolve active location & backdrop
  const activeLocationId =
    explicitActiveLocationId ??
    openingStaging?.locationId ??
    previousScene?.initial.locationId ??
    defaultLocationId;
  const locationEntity = activeLocationId ? entitiesById.get(activeLocationId) : undefined;
  const request = normalizeSceneText(input.request ?? '');
  const recent = normalizeSceneText(recentHistoryTexts.at(-1)?.slice(-1_500) ?? '');

  const locationBackgroundItems = activeLocationId
    ? catalog.items.filter(
        (item) =>
          item.role === 'background' &&
          isAutoStageEligible(item) &&
          (item.locationId === activeLocationId || item.entityId === activeLocationId)
      )
    : [];
  const backdropTextMatcher = buildVisualTextMatcher(locationBackgroundItems, request, recent);

  let backdropItem: NativeVisualCatalogItem | undefined;
  if (preset?.backdropImageId) {
    // Visibility-gated lookup (explicit backdrop allowed in authored preset!)
    backdropItem = catalog.itemsById.get(preset.backdropImageId);
  }
  const sameLocationAsPrevious =
    Boolean(previousScene?.initial.backdrop) &&
    (!activeLocationId ||
      !previousScene?.initial.locationId ||
      previousScene.initial.locationId === activeLocationId);
  const preferredPrevBackdropId = sameLocationAsPrevious
    ? previousScene?.initial.backdrop?.imageId
    : undefined;

  const sortedLocationBackdrops = sortBackdropsForLocation(
    locationBackgroundItems,
    backdropTextMatcher,
    backdropItem?.imageId ?? preferredPrevBackdropId
  );

  if (!backdropItem && sortedLocationBackdrops.length > 0) {
    backdropItem = sortedLocationBackdrops[0];
  } else if (!backdropItem && preferredPrevBackdropId) {
    const prevBg = catalog.itemsById.get(preferredPrevBackdropId);
    if (prevBg && prevBg.role === 'background' && isAutoStageEligible(prevBg)) {
      backdropItem = prevBg;
    }
  }

  const locationBackdrops: NativeVisualCatalogItem[] = [];
  const overflowBackdrops: NativeVisualCatalogItem[] = [];
  const seenBgIds = new Set<string>();
  if (backdropItem) {
    locationBackdrops.push(backdropItem);
    seenBgIds.add(backdropItem.imageId);
  }
  for (const bg of sortedLocationBackdrops) {
    if (seenBgIds.has(bg.imageId)) continue;
    seenBgIds.add(bg.imageId);
    if (locationBackdrops.length < NATIVE_VISUAL_PALETTE_MAX_BACKDROPS) locationBackdrops.push(bg);
    else overflowBackdrops.push(bg);
  }

  // 6. Resolve stage actors (max 3 visual slots; NEVER limits prose cast!)
  const actors: SceneVisualStageActor[] = [];
  const referenceActors: SceneVisualStageActor[] = [];
  const presetActorEntityIds: string[] = [];
  let focus: number | undefined;
  let focusEntityId: string | undefined;

  if (preset && preset.actors !== undefined) {
    // Resolve focus against the visible preset before capping the stage slots.
    const visible = preset.actors.flatMap((spec, index) => {
      const item = catalog.itemsById.get(spec.imageId);
      return item ? [{ index, item, entityId: spec.entityId ?? item.entityId }] : [];
    });
    const focused =
      (preset.focusEntityId
        ? visible.find((actor) => actor.entityId === preset.focusEntityId)
        : undefined) ?? visible.find((actor) => actor.index === preset.focusIndex);
    const slots = visible.slice(0, maxStageActors);
    if (focused && !slots.includes(focused)) slots[slots.length - 1] = focused;
    for (const slot of slots) {
      let { item } = slot;
      const { entityId } = slot;
      const entity = entityId ? entitiesById.get(entityId) : undefined;
      if (entityId && beatSupersededEntities.has(entityId)) {
        const latestOutfit = activeOutfitByEntity[entityId];
        if (
          latestOutfit &&
          (!item.outfitId ||
            normalizeVisualToken(item.outfitId) !== normalizeVisualToken(latestOutfit))
        ) {
          const outfitBucket = standingItemsForEntity(catalog, entityId, {
            allowExplicit: true,
          }).filter(
            (candidate) =>
              candidate.outfitId &&
              normalizeVisualToken(candidate.outfitId) === normalizeVisualToken(latestOutfit)
          );
          const upgraded = pickBestStandingItem(outfitBucket);
          if (upgraded) item = upgraded;
        }
      }
      if (slot === focused) {
        focus = actors.length;
        focusEntityId = entityId;
      }
      actors.push(toStageActor(item, entity, entityId));
      if (entityId) presetActorEntityIds.push(entityId);
    }
  } else {
    for (const member of [...physicalMembers, ...requestedMembers]) {
      if (actors.length + referenceActors.length >= maxStageActors) break;
      const autoStanding = standingItemsForEntity(catalog, member.entityId, {
        allowExplicit: false,
      });
      // If an entity has tracked outfit from a preset/beat (even explicit), check if it was explicitly tracked
      const trackedOutfit = activeOutfitByEntity[member.entityId];
      let bucket = autoStanding;
      if (trackedOutfit) {
        const normTracked = normalizeVisualToken(trackedOutfit);
        const autoMatched = autoStanding.filter(
          (item) => item.outfitId && normalizeVisualToken(item.outfitId) === normTracked
        );
        if (autoMatched.length > 0) {
          bucket = autoMatched;
        } else {
          // Tracked outfit has no auto-eligible items -> check if it was explicitly carried from previous scene
          const explicitMatched = standingItemsForEntity(catalog, member.entityId, {
            allowExplicit: true,
          }).filter((item) => item.outfitId && normalizeVisualToken(item.outfitId) === normTracked);
          if (explicitMatched.length > 0) {
            bucket = explicitMatched;
          } else {
            // Never jump to a different outfit when tracked outfit is missing!
            continue;
          }
        }
      }
      if (bucket.length === 0) continue;

      const entity = entitiesById.get(member.entityId);
      const chosen = pickBestStandingItem(
        bucket,
        entity?.projection.illustration?.referenceImageId
      );
      if (!chosen) continue;

      const target = member.role === 'reference' ? referenceActors : actors;
      target.push(toStageActor(chosen, entity, member.entityId));
    }

    if (actors.length > 0) {
      const focalMember = physicalMembers.find((member) => member.role === 'focal');
      if (focalMember) {
        const focalIdx = actors.findIndex((actor) => actor.entityId === focalMember.entityId);
        if (focalIdx >= 0) {
          focus = focalIdx;
          focusEntityId = focalMember.entityId;
        }
      } else if (actors.length === 1) {
        focus = 0;
        focusEntityId = actors[0]!.entityId;
      }
    }
  }

  // 7. Determine mode & atmosphere
  const mode: NativeVisualPresetMode =
    preset?.mode ??
    (backdropItem
      ? 'stage'
      : actors.length > 0
        ? actors.every((actor) => actor.role === 'portrait')
          ? 'portrait'
          : 'stage'
        : 'none');

  const atmosphere: NativeVisualAtmosphere | undefined =
    preset?.atmosphere ?? (sameLocationAsPrevious ? previousScene?.initial.atmosphere : undefined);

  // 8. Physical cast IDs (unbounded for prose; stage actors remain capped at <=3)
  const physicalCastIdSet = new Set<string>([
    ...physicalMembers.map((member) => member.entityId),
    ...presetActorEntityIds,
  ]);
  const physicalCastIds = [...physicalCastIdSet];
  const paletteIds = new Set([...physicalCastIds, ...requestedMembers.map((m) => m.entityId)]);

  // 9. Select allowed contextual CGs (visibility-gated already via `catalog`, excludes `hidden` & `explicit`)
  const situationTags = new Set<string>(
    (openingStaging?.situationTags ?? []).map(normalizeVisualToken).filter(Boolean)
  );
  const eligibleCgs: { item: NativeVisualCatalogItem; baseScore: number }[] = [];
  for (const item of catalog.items) {
    if (item.role !== 'cg') continue;
    if (!isAutoStageEligible(item)) continue;
    const ownerKind = item.entityId ? entitiesById.get(item.entityId)?.kind : undefined;
    const isLocationOwner =
      Boolean(item.entityId) &&
      (ownerKind === 'location' || (Boolean(item.locationId) && item.entityId === item.locationId));
    const effectiveLocationId = item.locationId ?? (isLocationOwner ? item.entityId : undefined);
    const characterOwnerId = item.entityId && !isLocationOwner ? item.entityId : undefined;
    if (effectiveLocationId && activeLocationId && effectiveLocationId !== activeLocationId)
      continue;
    if (characterOwnerId && !paletteIds.has(characterOwnerId)) {
      continue;
    }

    let baseScore = 0;
    if (effectiveLocationId && activeLocationId && effectiveLocationId === activeLocationId)
      baseScore += 3;
    if (characterOwnerId && paletteIds.has(characterOwnerId)) baseScore += 2;
    if (situationTags.size > 0) {
      const matchesTag =
        item.tags.some((tag) => situationTags.has(normalizeVisualToken(tag))) ||
        (item.event !== undefined && situationTags.has(normalizeVisualToken(item.event)));
      if (matchesTag) baseScore += 4;
    }
    if (baseScore === 0 && !characterOwnerId && !effectiveLocationId && item.tags.length === 0) {
      baseScore = 1;
    }
    eligibleCgs.push({ item, baseScore });
  }
  const cgTextMatcher = buildVisualTextMatcher(
    eligibleCgs.map((entry) => entry.item),
    request,
    recent
  );
  const scoredCgs = eligibleCgs.map(({ item, baseScore }) => {
    const match = cgTextMatcher(item);
    return {
      item,
      score: baseScore + match.score,
      textScore: match.score,
      specificity: match.specificity,
    };
  });
  scoredCgs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.textScore > 0 && b.textScore > 0 && b.specificity !== a.specificity) {
      return b.specificity - a.specificity;
    }
    return a.item.imageId < b.item.imageId ? -1 : a.item.imageId > b.item.imageId ? 1 : 0;
  });
  const contextCgs: NativeVisualCatalogItem[] = [];
  const overflowCgs: NativeVisualCatalogItem[] = [];
  for (const { item, score } of scoredCgs) {
    if (score > 0 && contextCgs.length < NATIVE_VISUAL_PALETTE_MAX_CGS) contextCgs.push(item);
    else overflowCgs.push(item);
  }

  return {
    initial: {
      ...(presetId ? { presetId } : {}),
      mode,
      ...(backdropItem ? { backdrop: toStageBackdrop(backdropItem) } : {}),
      actors,
      ...(focus !== undefined ? { focus } : {}),
      ...(focusEntityId ? { focusEntityId } : {}),
      ...(atmosphere ? { atmosphere } : {}),
      ...(activeLocationId ? { locationId: activeLocationId } : {}),
      ...(locationEntity?.name ? { locationName: locationEntity.name } : {}),
    },
    activeOutfitByEntity,
    physicalCastIds,
    ...(referenceActors.length ? { referenceActors } : {}),
    contextCgs,
    locationBackdrops,
    overflowCgs,
    overflowBackdrops,
    presetApplied: Boolean(preset),
    presetActorEntityIds,
  };
}

function rankExpressionsForPalette(
  items: readonly NativeVisualCatalogItem[]
): NativeVisualCatalogItem[] {
  const priorityIndex = new Map(PRIORITY_EXPRESSIONS.map((expr, idx) => [expr, idx]));
  return [...items].sort((a, b) => {
    const aKey = a.expression ? normalizeVisualToken(a.expression) : '';
    const bKey = b.expression ? normalizeVisualToken(b.expression) : '';
    const aPri = priorityIndex.get(aKey) ?? 999;
    const bPri = priorityIndex.get(bKey) ?? 999;
    if (aPri !== bPri) return aPri - bPri;
    return a.canonicalAlias < b.canonicalAlias ? -1 : a.canonicalAlias > b.canonicalAlias ? 1 : 0;
  });
}

function buildActorPaletteLine(
  catalog: NativeVisualCatalog,
  actor: SceneVisualStageActor,
  scene: SelectedVisualScene,
  entity: NativeVisualEntityLike | undefined,
  maxExpressions: number
): string {
  const actorItem = catalog.itemsById.get(actor.imageId);
  const allowExplicit = Boolean(
    (actor.entityId && scene.presetActorEntityIds.includes(actor.entityId)) ||
      actorItem?.use === 'explicit'
  );
  const outfitId =
    (actor.entityId ? scene.activeOutfitByEntity[actor.entityId] : undefined) ?? actor.outfitId;
  const displayName = actor.entityName ?? entity?.name ?? actor.entitySlug ?? actor.imageId;
  const outfitLabel = resolveEntityOutfitLabel(entity, outfitId);
  const header = outfitLabel ? `${displayName} (${outfitLabel})` : displayName;
  const primaryCue = actor.canonicalAlias ?? actor.imageId;

  if (!actor.entityId || maxExpressions <= 0) {
    return `- ${header}: {{img::${primaryCue}}}`;
  }

  let outfitItems = standingItemsForEntity(catalog, actor.entityId, { allowExplicit });
  if (outfitId) {
    const normOutfit = normalizeVisualToken(outfitId);
    outfitItems = outfitItems.filter(
      (item) => item.outfitId && normalizeVisualToken(item.outfitId) === normOutfit
    );
  }
  const others = rankExpressionsForPalette(
    outfitItems.filter((item) => item.imageId !== actor.imageId)
  );
  if (others.length === 0) {
    return `- ${header}: {{img::${primaryCue}}}`;
  }

  const chosen = others.slice(0, maxExpressions);
  const slug = entity?.slug ?? actor.entitySlug;
  const exprLabels: string[] = [];
  const exactAltCues: string[] = [];
  const seenLabels = new Set<string>();

  for (const item of chosen) {
    if (item.expression && slug) {
      const shortCue = `${slug}/${item.expression}`;
      const verified = resolveNativeVisualCue(catalog, shortCue, {
        activeOutfitByEntityId: scene.activeOutfitByEntity,
      });
      if (verified?.item.imageId === item.imageId) {
        const exprText = item.expression;
        if (!seenLabels.has(exprText)) {
          seenLabels.add(exprText);
          exprLabels.push(exprText);
        }
        continue;
      }
    }
    exactAltCues.push(`{{img::${item.canonicalAlias}}}`);
  }

  const parts: string[] = [`- ${header}: {{img::${primaryCue}}}`];
  if (exprLabels.length > 0 && slug) {
    parts.push(`표정({{img::${slug}/표정}}): ${exprLabels.join(', ')}`);
  }
  if (exactAltCues.length > 0) {
    parts.push(exactAltCues.join(', '));
  }
  return parts.join(' — ');
}

function buildLocationPaletteLine(
  scene: SelectedVisualScene,
  maxAlternates: number
): string | null {
  if (scene.locationBackdrops.length === 0) return null;
  const primary = scene.locationBackdrops[0]!;
  const label = scene.initial.locationName ?? primary.alt ?? primary.title ?? primary.imageId;
  const alts = scene.locationBackdrops
    .slice(1, 1 + maxAlternates)
    .map((item) => `{{img::${item.canonicalAlias}}}`);
  return alts.length > 0
    ? `- 장소(${label}): {{img::${primary.canonicalAlias}}} (전환: ${alts.join(', ')})`
    : `- 장소(${label}): {{img::${primary.canonicalAlias}}}`;
}

function buildCgPaletteLine(cgs: readonly NativeVisualCatalogItem[]): string | null {
  if (cgs.length === 0) return null;
  const entries = cgs.map((cg) => {
    const note = cg.event || cg.alt || cg.title;
    return note && note.toLowerCase() !== cg.canonicalAlias.toLowerCase()
      ? `{{img::${cg.canonicalAlias}}} (${note})`
      : `{{img::${cg.canonicalAlias}}}`;
  });
  return `- 장면 CG: ${entries.join(', ')}`;
}

export type ProjectedWriterVisualPalette = {
  markdown: string;
  renderedCgIds: string[];
  renderedBackdropIds: string[];
};

export function withVisualPaletteOverflow(
  scene: SelectedVisualScene,
  palette: ProjectedWriterVisualPalette
): SelectedVisualScene {
  const renderedCgs = new Set(palette.renderedCgIds);
  const renderedBgs = new Set(palette.renderedBackdropIds);
  const droppedCgs = scene.contextCgs.filter((item) => !renderedCgs.has(item.imageId));
  const droppedBgs = scene.locationBackdrops.filter((item) => !renderedBgs.has(item.imageId));
  if (!droppedCgs.length && !droppedBgs.length) return scene;
  return {
    ...scene,
    overflowCgs: [...droppedCgs, ...scene.overflowCgs],
    overflowBackdrops: [...droppedBgs, ...scene.overflowBackdrops],
  };
}

export function projectWriterVisualPaletteWithState(
  catalog: NativeVisualCatalog,
  scene: SelectedVisualScene,
  entities: readonly NativeVisualEntityLike[] = [],
  options: { maxChars?: number; effectiveDensity?: NativeVisualDensity } = {}
): ProjectedWriterVisualPalette {
  const empty: ProjectedWriterVisualPalette = {
    markdown: '',
    renderedCgIds: [],
    renderedBackdropIds: [],
  };
  if (options.effectiveDensity === 'off') return empty;
  if (catalog.items.length === 0) return empty;
  if (
    scene.initial.mode === 'none' &&
    scene.contextCgs.length === 0 &&
    !scene.referenceActors?.length
  )
    return empty;

  const maxChars = Math.max(120, options.maxChars ?? NATIVE_VISUAL_PALETTE_MAX_CHARS);
  const entitiesById = new Map(entities.map((entity) => [entity.id, entity]));
  const heading = '## 장면 그림 · 선택 사항';

  const renderAttempt = (
    maxExprPrimary: number,
    maxExprOther: number,
    maxAltBackdrops: number,
    maxCgs: number,
    maxActors: number
  ): ProjectedWriterVisualPalette => {
    const lines: string[] = [heading];
    const locLine = buildLocationPaletteLine(scene, maxAltBackdrops);
    const renderedBackdropIds = locLine
      ? scene.locationBackdrops.slice(0, 1 + maxAltBackdrops).map((item) => item.imageId)
      : [];
    if (locLine) lines.push(locLine);

    const visibleActors = [...scene.initial.actors, ...(scene.referenceActors ?? [])]
      .filter((actor) => catalog.itemsById.has(actor.imageId))
      .slice(0, maxActors);
    for (let i = 0; i < visibleActors.length; i++) {
      const actor = visibleActors[i]!;
      const entity = actor.entityId ? entitiesById.get(actor.entityId) : undefined;
      const limit =
        i === 0 || actor.entityId === scene.initial.focusEntityId ? maxExprPrimary : maxExprOther;
      lines.push(buildActorPaletteLine(catalog, actor, scene, entity, limit));
    }

    const visibleCgs = scene.contextCgs
      .filter((cg) => catalog.itemsById.has(cg.imageId))
      .slice(0, maxCgs);
    const cgLine = buildCgPaletteLine(visibleCgs);
    if (cgLine) lines.push(cgLine);

    return lines.length > 1
      ? {
          markdown: lines.join('\n'),
          renderedCgIds: cgLine ? visibleCgs.map((cg) => cg.imageId) : [],
          renderedBackdropIds,
        }
      : empty;
  };

  // Progressive deterministic budget shrinking (never truncates mid-{{img::...}} tag!)
  const maxAltBackdrops = Math.max(0, NATIVE_VISUAL_PALETTE_MAX_BACKDROPS - 1);
  const schedules: readonly [number, number, number, number, number][] = [
    [16, 12, maxAltBackdrops, NATIVE_VISUAL_PALETTE_MAX_CGS, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [
      12,
      8,
      Math.min(4, maxAltBackdrops),
      Math.min(5, NATIVE_VISUAL_PALETTE_MAX_CGS),
      NATIVE_VISUAL_MAX_STAGE_ACTORS,
    ],
    [
      8,
      5,
      Math.min(3, maxAltBackdrops),
      Math.min(4, NATIVE_VISUAL_PALETTE_MAX_CGS),
      NATIVE_VISUAL_MAX_STAGE_ACTORS,
    ],
    [6, 4, 2, 3, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [4, 3, 1, 2, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [3, 2, 0, 1, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [2, 1, 0, 1, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [0, 0, 0, 1, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [0, 0, 0, 0, NATIVE_VISUAL_MAX_STAGE_ACTORS],
    [0, 0, 0, 0, 2],
    [0, 0, 0, 0, 1],
  ];

  for (const [e1, e2, altBg, cgCap, actorCap] of schedules) {
    const rendered = renderAttempt(e1, e2, altBg, cgCap, actorCap);
    if (!rendered.markdown || rendered.markdown.length <= maxChars) return rendered;
  }

  // Final safety fallback: heading + first line that fits
  const minimal = renderAttempt(0, 0, 0, 0, 1);
  if (minimal.markdown.length <= maxChars) return minimal;
  const locOnly = buildLocationPaletteLine(scene, 0);
  if (locOnly && `${heading}\n${locOnly}`.length <= maxChars) {
    return {
      markdown: `${heading}\n${locOnly}`,
      renderedCgIds: [],
      renderedBackdropIds: scene.locationBackdrops[0] ? [scene.locationBackdrops[0].imageId] : [],
    };
  }
  return empty;
}

export function projectWriterVisualPalette(
  catalog: NativeVisualCatalog,
  scene: SelectedVisualScene,
  entities: readonly NativeVisualEntityLike[] = [],
  options: { maxChars?: number; effectiveDensity?: NativeVisualDensity } = {}
): string {
  return projectWriterVisualPaletteWithState(catalog, scene, entities, options).markdown;
}

function revalidateInitialState(
  initial: SceneVisualInitialState,
  catalog: NativeVisualCatalog
): SceneVisualInitialState {
  const backdropItem = initial.backdrop
    ? catalog.itemsById.get(initial.backdrop.imageId)
    : undefined;
  const backdrop = backdropItem ? toStageBackdrop(backdropItem) : undefined;

  const actors: SceneVisualStageActor[] = [];
  const oldToNew = new Map<number, number>();
  for (
    let i = 0;
    i < initial.actors.length && actors.length < NATIVE_VISUAL_MAX_STAGE_ACTORS;
    i++
  ) {
    const actor = initial.actors[i]!;
    const item = catalog.itemsById.get(actor.imageId);
    if (!item) continue;
    oldToNew.set(i, actors.length);
    actors.push({
      ...((actor.entityId ?? item.entityId) ? { entityId: actor.entityId ?? item.entityId } : {}),
      ...((actor.entitySlug ?? item.entitySlug)
        ? { entitySlug: actor.entitySlug ?? item.entitySlug }
        : {}),
      ...(actor.entityName ? { entityName: actor.entityName } : {}),
      imageId: item.imageId,
      url: item.url,
      role: item.role,
      ...((item.outfitId ?? actor.outfitId) ? { outfitId: item.outfitId ?? actor.outfitId } : {}),
      ...((item.expression ?? actor.expression)
        ? { expression: item.expression ?? actor.expression }
        : {}),
      canonicalAlias: item.canonicalAlias,
      ...(item.alt ? { alt: item.alt } : {}),
      ...(item.framing ? { framing: item.framing } : {}),
    });
  }

  let focus: number | undefined;
  let focusEntityId: string | undefined;
  if (initial.focusEntityId) {
    const idx = actors.findIndex((actor) => actor.entityId === initial.focusEntityId);
    if (idx >= 0) {
      focus = idx;
      focusEntityId = initial.focusEntityId;
    }
  }
  if (focus === undefined && initial.focus !== undefined) {
    const mapped = oldToNew.get(initial.focus);
    if (mapped !== undefined && actors[mapped]) {
      focus = mapped;
      focusEntityId = actors[mapped]!.entityId;
    }
  }

  return {
    ...(initial.presetId ? { presetId: initial.presetId } : {}),
    mode: initial.mode,
    ...(backdrop ? { backdrop } : {}),
    actors,
    ...(focus !== undefined ? { focus } : {}),
    ...(focusEntityId ? { focusEntityId } : {}),
    ...(initial.atmosphere ? { atmosphere: initial.atmosphere } : {}),
    ...(initial.locationId ? { locationId: initial.locationId } : {}),
    ...(initial.locationName ? { locationName: initial.locationName } : {}),
  };
}

export function compileSceneVisualState(input: CompileSceneVisualStateInput): SceneVisualReceipt {
  const { catalog, text, sourceHash } = input;
  const validatedInitial = revalidateInitialState(input.initial, catalog);

  const runningOutfits: Record<string, string> = {};
  for (const [entityId, outfitId] of Object.entries(input.activeOutfitByEntity ?? {})) {
    if (hasVisibleStandingForOutfit(catalog, entityId, outfitId, { allowExplicit: true })) {
      runningOutfits[entityId] = outfitId;
    }
  }
  for (const actor of validatedInitial.actors) {
    if (actor.entityId && actor.outfitId && !Object.hasOwn(runningOutfits, actor.entityId)) {
      runningOutfits[actor.entityId] = actor.outfitId;
    }
  }
  const initialOutfitByEntity: Record<string, string> = { ...runningOutfits };

  const tokens = extractNativeMediaTokens(text, { kinds: ['image'] });
  const beats: SceneVisualBeat[] = [];
  for (const token of tokens) {
    const resolved = resolveNativeVisualCue(catalog, token.alias, {
      activeOutfitByEntityId: runningOutfits,
    });
    if (!resolved) continue;
    const item = resolved.item;
    beats.push({
      ordinal: token.ordinal,
      raw: token.raw,
      imageId: item.imageId,
      url: resolved.url,
      role: resolved.role,
      ...(item.entityId ? { entityId: item.entityId } : {}),
      ...(item.entitySlug ? { entitySlug: item.entitySlug } : {}),
      ...(item.outfitId ? { outfitId: item.outfitId } : {}),
      ...(item.expression ? { expression: item.expression } : {}),
      ...(item.alt ? { alt: item.alt } : {}),
      ...(item.framing ? { framing: item.framing } : {}),
      match: resolved.step,
      ...(token.standalone ? { standalone: true } : {}),
    });

    if (isStandingItem(item) && item.entityId && item.outfitId) {
      runningOutfits[item.entityId] = item.outfitId;
    }
  }

  return {
    version: 1,
    ...(sourceHash ? { sourceHash } : {}),
    initial: validatedInitial,
    beats,
    ...(Object.keys(initialOutfitByEntity).length > 0 ? { initialOutfitByEntity } : {}),
    activeOutfitByEntity: runningOutfits,
  };
}

function resolveReceiptInitialOutfits(receipt: SceneVisualReceipt): Record<string, string> {
  if (receipt.initialOutfitByEntity) {
    return { ...receipt.initialOutfitByEntity };
  }
  const starting: Record<string, string> = {};
  for (const actor of receipt.initial.actors) {
    if (actor.entityId && actor.outfitId && !Object.hasOwn(starting, actor.entityId)) {
      starting[actor.entityId] = actor.outfitId;
    }
  }
  const beatEntities = new Set(
    receipt.beats.filter((beat) => beat.entityId && beat.outfitId).map((beat) => beat.entityId!)
  );
  for (const [entityId, outfitId] of Object.entries(receipt.activeOutfitByEntity ?? {})) {
    if (!Object.hasOwn(starting, entityId) && !beatEntities.has(entityId)) {
      starting[entityId] = outfitId;
    }
  }
  return starting;
}

/**
 * Re-validates a settled `SceneVisualReceipt` against the current visibility-gated catalog.
 * If the source text was edited (or `sourceHash` was omitted), recompiles beats cleanly against
 * the anchored `initial` stage and start-of-scene outfits so past scenes never drift and hidden/revoked assets
 * can never leak.
 */
export function revalidateSceneVisualReceipt(
  receipt: SceneVisualReceipt,
  catalog: NativeVisualCatalog,
  text: string,
  sourceHash?: string
): SceneVisualReceipt {
  if (!sourceHash || receipt.sourceHash !== sourceHash) {
    return compileSceneVisualState({
      catalog,
      initial: receipt.initial,
      activeOutfitByEntity: resolveReceiptInitialOutfits(receipt),
      text,
      sourceHash,
    });
  }

  const validatedInitial = revalidateInitialState(receipt.initial, catalog);
  const beats: SceneVisualBeat[] = [];
  const activeOutfitByEntity: Record<string, string> = {};
  const initialOutfitByEntity: Record<string, string> = {};

  for (const [entityId, outfitId] of Object.entries(receipt.initialOutfitByEntity ?? {})) {
    if (hasVisibleStandingForOutfit(catalog, entityId, outfitId, { allowExplicit: true })) {
      initialOutfitByEntity[entityId] = outfitId;
    }
  }

  for (const [entityId, outfitId] of Object.entries(receipt.activeOutfitByEntity ?? {})) {
    if (hasVisibleStandingForOutfit(catalog, entityId, outfitId, { allowExplicit: true })) {
      activeOutfitByEntity[entityId] = outfitId;
    }
  }

  for (const beat of receipt.beats) {
    const item = catalog.itemsById.get(beat.imageId);
    if (!item) continue;
    beats.push({
      ordinal: beat.ordinal,
      raw: beat.raw,
      imageId: item.imageId,
      url: item.url,
      role: item.role,
      ...((item.entityId ?? beat.entityId) ? { entityId: item.entityId ?? beat.entityId } : {}),
      ...((item.entitySlug ?? beat.entitySlug)
        ? { entitySlug: item.entitySlug ?? beat.entitySlug }
        : {}),
      ...((item.outfitId ?? beat.outfitId) ? { outfitId: item.outfitId ?? beat.outfitId } : {}),
      ...((item.expression ?? beat.expression)
        ? { expression: item.expression ?? beat.expression }
        : {}),
      ...((item.alt ?? beat.alt) ? { alt: item.alt ?? beat.alt } : {}),
      ...((item.framing ?? beat.framing) ? { framing: item.framing ?? beat.framing } : {}),
      match: beat.match,
      ...(beat.standalone ? { standalone: true } : {}),
    });
    if (isStandingItem(item) && item.entityId && item.outfitId) {
      activeOutfitByEntity[item.entityId] = item.outfitId;
    }
  }

  return {
    version: 1,
    sourceHash,
    initial: validatedInitial,
    beats,
    ...(Object.keys(initialOutfitByEntity).length > 0 ? { initialOutfitByEntity } : {}),
    activeOutfitByEntity,
  };
}

export function toFrozenVisualScene(scene: SelectedVisualScene): FrozenVisualScene {
  return {
    initial: structuredClone(scene.initial),
    activeOutfitByEntity: { ...scene.activeOutfitByEntity },
    physicalCastIds: [...scene.physicalCastIds],
  };
}

function matchesVariantCondition(
  workValues: WorkValues | undefined,
  field: string,
  equals: string
): boolean {
  if (!workValues || !Object.hasOwn(workValues, field)) return false;
  const value = workValues[field];
  if (value === undefined) return false;
  if (typeof value === 'string') return value === equals;
  if (typeof value === 'boolean') return String(value) === equals;
  if (typeof value === 'number') return equals.trim() !== '' && Number(equals) === value;
  if (Array.isArray(value)) return value.includes(equals);
  if (isWorkSelectCustomValue(value)) return value.customText.trim() === equals;
  return false;
}

function mergeReaderPresentation(
  base: NativeReaderPresentation | undefined,
  override: NativeReaderPresentation | undefined
): NativeReaderPresentation | undefined {
  if (!base && !override) return undefined;
  if (!override) return structuredClone(base);
  if (!base) return structuredClone(override);
  const merged: NativeReaderPresentation = {
    ...(base.baseThemeId ? { baseThemeId: base.baseThemeId } : {}),
    ...(override.baseThemeId ? { baseThemeId: override.baseThemeId } : {}),
  };
  if (base.colors || override.colors) {
    const light = {
      ...(base.colors?.light ?? {}),
      ...(override.colors?.light ?? {}),
    };
    const dark = {
      ...(base.colors?.dark ?? {}),
      ...(override.colors?.dark ?? {}),
    };
    if (Object.keys(light).length > 0 || Object.keys(dark).length > 0) {
      merged.colors = { light, dark };
    }
  }
  if (base.prose || override.prose) {
    merged.prose = {
      ...(base.prose ?? {}),
      ...(override.prose ?? {}),
    };
  }
  if (base.stage || override.stage) {
    merged.stage = {
      ...(base.stage ?? {}),
      ...(override.stage ?? {}),
    };
  }
  if (base.figure || override.figure) {
    merged.figure = {
      ...(base.figure ?? {}),
      ...(override.figure ?? {}),
    };
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function resolveWorkVisualPresentation(
  input: ResolveWorkVisualPresentationInput
): ResolvedWorkVisualPresentation {
  const { presentation, visuals, workValues } = input;
  let resolvedReader = presentation?.reader ? structuredClone(presentation.reader) : undefined;
  let defaultDensity: NativeVisualDensity | undefined = visuals?.defaultDensity;
  let matchedVariantCount = 0;

  for (const variant of visuals?.variants ?? []) {
    if (!matchesVariantCondition(workValues, variant.when.field, variant.when.equals)) continue;
    matchedVariantCount++;
    if (variant.reader) {
      resolvedReader = mergeReaderPresentation(resolvedReader, variant.reader);
    }
    if (variant.defaultDensity !== undefined) {
      defaultDensity = variant.defaultDensity;
    }
  }

  const workVisualDefaults: WorkVisualDefaults = {
    ...(defaultDensity !== undefined ? { defaultDensity } : {}),
    ...(resolvedReader?.stage ? { stage: structuredClone(resolvedReader.stage) } : {}),
    ...(resolvedReader?.figure ? { figure: structuredClone(resolvedReader.figure) } : {}),
  };

  return {
    ...(defaultDensity !== undefined ? { defaultDensity } : {}),
    ...(Object.keys(workVisualDefaults).length > 0 ? { workVisualDefaults } : {}),
    ...(resolvedReader ? { resolvedReaderPresentation: resolvedReader } : {}),
    matchedVariantCount,
  };
}
