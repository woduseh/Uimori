import {
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  type IllustrationCropRect,
} from './illustration-compiler.js';
import { assertPlainRecord } from './plain-record.js';
import { ValidationError } from './validation-error.js';

export const NARRATIVE_ENTITY_KINDS = [
  'character',
  'location',
  'faction',
  'item',
  'rule',
  'concept',
] as const;
export type BuiltinNarrativeEntityKind = (typeof NARRATIVE_ENTITY_KINDS)[number];
export type NarrativeEntityKind = BuiltinNarrativeEntityKind | (string & {});

export const RELATION_DIRECTIONS = ['directed', 'mutual'] as const;
export type RelationDirection = (typeof RELATION_DIRECTIONS)[number];

export const RELATION_VISIBILITIES = ['public', 'secret', 'known-by'] as const;
export type RelationVisibility = (typeof RELATION_VISIBILITIES)[number];

export const VOICE_SEED_CHANNELS = ['dialogue', 'interior', 'narration', 'letter'] as const;
export type BuiltinVoiceSeedChannel = (typeof VOICE_SEED_CHANNELS)[number];
export type VoiceSeedChannel = BuiltinVoiceSeedChannel | (string & {});

export const DISCLOSURE_POLICIES = ['strict', 'hint_only', 'dramatic_irony'] as const;
export type DisclosurePolicy = (typeof DISCLOSURE_POLICIES)[number];

export const EPISTEMIC_HOLDER_STATES = ['knows', 'believes', 'suspects', 'unaware'] as const;
export type EpistemicHolderState = (typeof EPISTEMIC_HOLDER_STATES)[number];

export type VoiceProfile = {
  baselineMd?: string;
  interiorityMd?: string;
  addressFormsMd?: string;
  avoidanceMd?: string;
};

export type EntityTranslationProjection = {
  sourceTerm?: string;
  targetTerm?: string;
  note?: string;
  registerMd?: string;
};

export type EntityIllustrationOutfit = {
  id: string;
  name: string;
  promptMd: string;
  referenceImageId?: string;
  referenceCrop?: IllustrationCropRect;
};

export type EntityIllustrationProjection = {
  appearanceMd?: string;
  gender?: string;
  referenceImageId?: string;
  outfits?: EntityIllustrationOutfit[];
  activeOutfitId?: string;
};

export type EntityStoryUiProjection = {
  assetAliases?: { alias: string; imageId: string }[];
};

export type EntityProjectionConfig = {
  translation?: EntityTranslationProjection;
  illustration?: EntityIllustrationProjection;
  storyUi?: EntityStoryUiProjection;
};

export type VisibilityRule =
  | { kind: 'public' }
  | { kind: 'known-by'; entityIds: string[] }
  | { kind: 'requires-secret'; secretId: string }
  | { kind: 'author-only' };

export type NarrativeEntity = {
  contentId: string;
  id: string;
  slug: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases: string[];
  summaryMd: string;
  sceneBriefMd: string;
  canonDetailMd: string;
  voiceProfile: VoiceProfile;
  projection: EntityProjectionConfig;
  sortOrder: number;
  archived: boolean;
  updatedAt: string;
};

export type NarrativeRelation = {
  contentId: string;
  id: string;
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  direction: RelationDirection;
  summaryMd: string;
  voiceHintMd: string;
  visibility: RelationVisibility;
  epistemicId: string | null;
  updatedAt: string;
};

export type NarrativeVoiceSeed = {
  contentId: string;
  id: string;
  entityId: string;
  title: string;
  channel: VoiceSeedChannel;
  partnerIds: string[];
  situationTags: string[];
  intentTags: string[];
  visibility: VisibilityRule;
  textMd: string;
  priority: number;
  updatedAt: string;
};

export type NarrativeEpistemicHolder = {
  contentId: string;
  epistemicId: string;
  holderEntityId: string;
  state: EpistemicHolderState;
  perceivedMd: string;
  observableBehaviorMd: string;
  coverStoryMd: string;
  permittedCluesMd: string;
  updatedAt: string;
};

export type NarrativeEpistemic = {
  contentId: string;
  id: string;
  slug: string;
  subjectEntityId: string | null;
  title: string;
  truthMd: string;
  revealConditionMd: string;
  disclosurePolicy: DisclosurePolicy;
  defaultRevealed: boolean;
  updatedAt: string;
  holders: NarrativeEpistemicHolder[];
};

export type NarrativeGraph = {
  contentId: string;
  entities: NarrativeEntity[];
  relations: NarrativeRelation[];
  voiceSeeds: NarrativeVoiceSeed[];
  epistemics: NarrativeEpistemic[];
};

export type PortableNarrativeEntity = Omit<NarrativeEntity, 'contentId' | 'updatedAt'>;
export type PortableNarrativeRelation = Omit<NarrativeRelation, 'contentId' | 'updatedAt'>;
export type PortableNarrativeVoiceSeed = Omit<NarrativeVoiceSeed, 'contentId' | 'updatedAt'>;
export type PortableNarrativeEpistemicHolder = Omit<
  NarrativeEpistemicHolder,
  'contentId' | 'epistemicId' | 'updatedAt'
>;
export type PortableNarrativeEpistemic = Omit<
  NarrativeEpistemic,
  'contentId' | 'updatedAt' | 'holders'
> & {
  holders: PortableNarrativeEpistemicHolder[];
};

export type PortableNarrativeGraph = {
  entities: PortableNarrativeEntity[];
  relations: PortableNarrativeRelation[];
  voiceSeeds: PortableNarrativeVoiceSeed[];
  epistemics: PortableNarrativeEpistemic[];
};

export const NARRATIVE_MAX_ENTITIES = 1000;
export const NARRATIVE_MAX_RELATIONS = 5000;
export const NARRATIVE_MAX_VOICE_SEEDS = 5000;
export const NARRATIVE_MAX_EPISTEMICS = 1000;
export const NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC = 500;
export const NARRATIVE_MAX_ASSET_ALIASES = 250;

export const NARRATIVE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
export const NARRATIVE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/u;
export const NARRATIVE_CUSTOM_KIND_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/u;

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const RELATION_DIRECTION_SET = new Set<string>(RELATION_DIRECTIONS);
const RELATION_VISIBILITY_SET = new Set<string>(RELATION_VISIBILITIES);
const DISCLOSURE_POLICY_SET = new Set<string>(DISCLOSURE_POLICIES);
const HOLDER_STATE_SET = new Set<string>(EPISTEMIC_HOLDER_STATES);

function fail(reason: string): never {
  throw new ValidationError(400, 'NARRATIVE_GRAPH_INVALID', reason);
}

export function validateNarrativeId(value: unknown, reason = 'NARRATIVE_ID'): string {
  if (typeof value !== 'string' || !NARRATIVE_ID_PATTERN.test(value) || FORBIDDEN_IDS.has(value))
    fail(reason);
  return value;
}

export function validateNarrativeSlug(value: unknown, reason = 'NARRATIVE_SLUG'): string {
  if (typeof value !== 'string' || !NARRATIVE_SLUG_PATTERN.test(value) || FORBIDDEN_IDS.has(value))
    fail(reason);
  return value;
}

export function validateNarrativeCustomKindSlug(
  value: unknown,
  reason = 'NARRATIVE_CUSTOM_KIND'
): string {
  if (
    typeof value !== 'string' ||
    !NARRATIVE_CUSTOM_KIND_PATTERN.test(value) ||
    FORBIDDEN_IDS.has(value)
  )
    fail(reason);
  return value;
}

export function normalizeEntitySlug(name: string, fallbackId: string): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replaceAll(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 100);
  if (ascii && NARRATIVE_SLUG_PATTERN.test(ascii) && !FORBIDDEN_IDS.has(ascii)) return ascii;
  const fallback = fallbackId
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, '-')
    .replaceAll(/^[^a-z0-9]+/gu, '')
    .slice(0, 100);
  if (fallback && NARRATIVE_SLUG_PATTERN.test(fallback) && !FORBIDDEN_IDS.has(fallback))
    return fallback;
  return 'item';
}

function validateText(value: unknown, max: number, reason: string, allowEmpty = true): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()))
    fail(reason);
  return value;
}

function validateOptionalText(
  value: unknown,
  max: number,
  reason: string,
  allowEmpty = true
): string | undefined {
  if (value === undefined) return undefined;
  return validateText(value, max, reason, allowEmpty);
}

function validateSafeInt(value: unknown, reason: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(reason);
  return value;
}

export function validateNarrativeAliases(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) fail('NARRATIVE_ENTITY_ALIASES');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail('NARRATIVE_ENTITY_ALIASES');
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 100 || seen.has(trimmed)) fail('NARRATIVE_ENTITY_ALIASES');
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function validateNarrativeTagList(value: unknown, max: number, reason: string): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(reason);
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 80 || seen.has(trimmed)) fail(reason);
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function validateNarrativeIdList(value: unknown, max: number, reason: string): string[] {
  if (!Array.isArray(value) || value.length > max) fail(reason);
  const out = value.map((item) => validateNarrativeId(item, reason));
  if (new Set(out).size !== out.length) fail(`${reason}:duplicate`);
  return out;
}

export function validateVoiceProfile(value: unknown): VoiceProfile {
  const raw = assertPlainRecord(
    value,
    ['baselineMd', 'interiorityMd', 'addressFormsMd', 'avoidanceMd'],
    400,
    'NARRATIVE_GRAPH_INVALID',
    'NARRATIVE_VOICE_PROFILE_FIELDS'
  );
  const out: VoiceProfile = {};
  const baselineMd = validateOptionalText(
    raw.baselineMd,
    16_000,
    'NARRATIVE_VOICE_PROFILE_BASELINE'
  );
  const interiorityMd = validateOptionalText(
    raw.interiorityMd,
    16_000,
    'NARRATIVE_VOICE_PROFILE_INTERIORITY'
  );
  const addressFormsMd = validateOptionalText(
    raw.addressFormsMd,
    16_000,
    'NARRATIVE_VOICE_PROFILE_ADDRESS'
  );
  const avoidanceMd = validateOptionalText(
    raw.avoidanceMd,
    16_000,
    'NARRATIVE_VOICE_PROFILE_AVOIDANCE'
  );
  if (baselineMd !== undefined) out.baselineMd = baselineMd;
  if (interiorityMd !== undefined) out.interiorityMd = interiorityMd;
  if (addressFormsMd !== undefined) out.addressFormsMd = addressFormsMd;
  if (avoidanceMd !== undefined) out.avoidanceMd = avoidanceMd;
  return out;
}

export function validateEntityProjectionConfig(value: unknown): EntityProjectionConfig {
  const raw = assertPlainRecord(
    value,
    ['translation', 'illustration', 'storyUi'],
    400,
    'NARRATIVE_GRAPH_INVALID',
    'NARRATIVE_PROJECTION_FIELDS'
  );
  const out: EntityProjectionConfig = {};

  if (raw.translation !== undefined) {
    const tr = assertPlainRecord(
      raw.translation,
      ['sourceTerm', 'targetTerm', 'note', 'registerMd'],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PROJECTION_TRANSLATION'
    );
    const next: EntityTranslationProjection = {};
    const sourceTerm = validateOptionalText(tr.sourceTerm, 200, 'NARRATIVE_PROJECTION_SOURCE_TERM');
    const targetTerm = validateOptionalText(tr.targetTerm, 200, 'NARRATIVE_PROJECTION_TARGET_TERM');
    const note = validateOptionalText(tr.note, 2000, 'NARRATIVE_PROJECTION_NOTE');
    const registerMd = validateOptionalText(tr.registerMd, 4000, 'NARRATIVE_PROJECTION_REGISTER');
    if (sourceTerm !== undefined) next.sourceTerm = sourceTerm;
    if (targetTerm !== undefined) next.targetTerm = targetTerm;
    if (note !== undefined) next.note = note;
    if (registerMd !== undefined) next.registerMd = registerMd;
    out.translation = next;
  }

  if (raw.illustration !== undefined) {
    const ill = assertPlainRecord(
      raw.illustration,
      ['appearanceMd', 'gender', 'referenceImageId', 'outfits', 'activeOutfitId'],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PROJECTION_ILLUSTRATION'
    );
    const next: EntityIllustrationProjection = {};
    const appearanceMd = validateOptionalText(
      ill.appearanceMd,
      16_000,
      'NARRATIVE_PROJECTION_APPEARANCE'
    );
    const gender = validateOptionalText(ill.gender, 100, 'NARRATIVE_PROJECTION_GENDER');
    const referenceImageId =
      ill.referenceImageId !== undefined
        ? validateNarrativeId(ill.referenceImageId, 'NARRATIVE_PROJECTION_REF_IMAGE')
        : undefined;
    let outfits: EntityIllustrationOutfit[] | undefined;
    if (ill.outfits !== undefined) {
      if (!Array.isArray(ill.outfits) || ill.outfits.length > 50)
        fail('NARRATIVE_PROJECTION_OUTFITS');
      const outfitIds = new Set<string>();
      outfits = ill.outfits.map((item) => {
        const o = assertPlainRecord(
          item,
          ['id', 'name', 'promptMd', 'referenceImageId', 'referenceCrop'],
          400,
          'NARRATIVE_GRAPH_INVALID',
          'NARRATIVE_PROJECTION_OUTFIT'
        );
        const id = validateNarrativeId(o.id, 'NARRATIVE_PROJECTION_OUTFIT_ID');
        if (outfitIds.has(id)) fail('NARRATIVE_PROJECTION_OUTFIT_DUPLICATE');
        outfitIds.add(id);
        const outfitRefImageId =
          o.referenceImageId !== undefined
            ? validateNarrativeId(o.referenceImageId, 'NARRATIVE_PROJECTION_OUTFIT_REF_IMAGE')
            : undefined;
        let outfitRefCrop: IllustrationCropRect | undefined;
        if (o.referenceCrop !== undefined) {
          if (!isValidIllustrationCropRect(o.referenceCrop)) {
            fail('NARRATIVE_PROJECTION_OUTFIT_REF_CROP');
          }
          outfitRefCrop = normalizeIllustrationCropRect(o.referenceCrop);
        }
        return {
          id,
          name: validateText(o.name, 200, 'NARRATIVE_PROJECTION_OUTFIT_NAME', false),
          promptMd: validateText(o.promptMd, 8000, 'NARRATIVE_PROJECTION_OUTFIT_PROMPT', true),
          ...(outfitRefImageId !== undefined ? { referenceImageId: outfitRefImageId } : {}),
          ...(outfitRefImageId !== undefined && outfitRefCrop !== undefined
            ? { referenceCrop: outfitRefCrop }
            : {}),
        };
      });
    }
    const activeOutfitId =
      ill.activeOutfitId !== undefined
        ? validateNarrativeId(ill.activeOutfitId, 'NARRATIVE_PROJECTION_ACTIVE_OUTFIT')
        : undefined;
    if (activeOutfitId !== undefined && (!outfits || !outfits.some((o) => o.id === activeOutfitId)))
      fail('NARRATIVE_PROJECTION_ACTIVE_OUTFIT_REF');
    if (appearanceMd !== undefined) next.appearanceMd = appearanceMd;
    if (gender !== undefined) next.gender = gender;
    if (referenceImageId !== undefined) next.referenceImageId = referenceImageId;
    if (outfits !== undefined) next.outfits = outfits;
    if (activeOutfitId !== undefined) next.activeOutfitId = activeOutfitId;
    out.illustration = next;
  }

  if (raw.storyUi !== undefined) {
    const ui = assertPlainRecord(
      raw.storyUi,
      ['assetAliases'],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PROJECTION_STORY_UI'
    );
    const next: EntityStoryUiProjection = {};
    if (ui.assetAliases !== undefined) {
      if (!Array.isArray(ui.assetAliases) || ui.assetAliases.length > NARRATIVE_MAX_ASSET_ALIASES)
        fail('NARRATIVE_PROJECTION_ASSET_ALIASES');
      const seenAliases = new Set<string>();
      next.assetAliases = ui.assetAliases.map((item) => {
        const a = assertPlainRecord(
          item,
          ['alias', 'imageId'],
          400,
          'NARRATIVE_GRAPH_INVALID',
          'NARRATIVE_PROJECTION_ASSET_ALIAS'
        );
        const alias = validateText(
          a.alias,
          120,
          'NARRATIVE_PROJECTION_ASSET_ALIAS_NAME',
          false
        ).trim();
        if (!alias || seenAliases.has(alias)) fail('NARRATIVE_PROJECTION_ASSET_ALIAS_DUPLICATE');
        seenAliases.add(alias);
        return {
          alias,
          imageId: validateNarrativeId(a.imageId, 'NARRATIVE_PROJECTION_ASSET_IMAGE_ID'),
        };
      });
    }
    out.storyUi = next;
  }

  return out;
}

export function collectProjectionImageIds(projection: EntityProjectionConfig): string[] {
  const ids: string[] = [];
  if (projection.illustration?.referenceImageId) ids.push(projection.illustration.referenceImageId);
  for (const outfit of projection.illustration?.outfits ?? []) {
    if (outfit.referenceImageId) ids.push(outfit.referenceImageId);
  }
  for (const item of projection.storyUi?.assetAliases ?? []) ids.push(item.imageId);
  return ids;
}

export function pruneProjectionMissingImages(
  projection: EntityProjectionConfig,
  validImageIds: ReadonlySet<string>
): { projection: EntityProjectionConfig; changed: boolean } {
  let changed = false;
  const next: EntityProjectionConfig = { ...projection };
  if (next.illustration) {
    let illChanged = false;
    const nextIll: EntityIllustrationProjection = { ...next.illustration };
    if (nextIll.referenceImageId !== undefined && !validImageIds.has(nextIll.referenceImageId)) {
      delete nextIll.referenceImageId;
      illChanged = true;
    }
    if (nextIll.outfits !== undefined) {
      let outfitsChanged = false;
      const nextOutfits = nextIll.outfits.map((outfit) => {
        if (outfit.referenceImageId !== undefined && !validImageIds.has(outfit.referenceImageId)) {
          outfitsChanged = true;
          const { referenceImageId: _ref, referenceCrop: _crop, ...restOutfit } = outfit;
          return restOutfit;
        }
        return outfit;
      });
      if (outfitsChanged) {
        nextIll.outfits = nextOutfits;
        illChanged = true;
      }
    }
    if (illChanged) {
      if (Object.keys(nextIll).length > 0) next.illustration = nextIll;
      else delete next.illustration;
      changed = true;
    }
  }
  if (next.storyUi?.assetAliases !== undefined) {
    const filtered = next.storyUi.assetAliases.filter((item) => validImageIds.has(item.imageId));
    if (filtered.length !== next.storyUi.assetAliases.length) {
      if (filtered.length > 0) {
        next.storyUi = { ...next.storyUi, assetAliases: filtered };
      } else {
        const { assetAliases: _removed, ...rest } = next.storyUi;
        if (Object.keys(rest).length > 0) next.storyUi = rest;
        else delete next.storyUi;
      }
      changed = true;
    }
  }
  return { projection: next, changed };
}

function validateBoolean(value: unknown, reason: string): boolean {
  if (typeof value !== 'boolean') fail(reason);
  return value;
}

export function validateEntityWriteFields(input: {
  slug: unknown;
  kind: unknown;
  name: unknown;
  aliases: unknown;
  summaryMd: unknown;
  sceneBriefMd: unknown;
  canonDetailMd: unknown;
  voiceProfile: unknown;
  projection: unknown;
  sortOrder: unknown;
  archived: unknown;
}): Omit<PortableNarrativeEntity, 'id'> {
  const kind = validateNarrativeCustomKindSlug(input.kind, 'NARRATIVE_ENTITY_KIND');
  return {
    slug: validateNarrativeSlug(input.slug, 'NARRATIVE_ENTITY_SLUG'),
    kind: kind as NarrativeEntityKind,
    name: validateText(input.name, 200, 'NARRATIVE_ENTITY_NAME', false),
    aliases: validateNarrativeAliases(input.aliases),
    summaryMd: validateText(input.summaryMd, 8_000, 'NARRATIVE_ENTITY_SUMMARY', true),
    sceneBriefMd: validateText(input.sceneBriefMd, 32_000, 'NARRATIVE_ENTITY_SCENE_BRIEF', true),
    canonDetailMd: validateText(
      input.canonDetailMd,
      200_000,
      'NARRATIVE_ENTITY_CANON_DETAIL',
      true
    ),
    voiceProfile: validateVoiceProfile(input.voiceProfile),
    projection: validateEntityProjectionConfig(input.projection),
    sortOrder: validateSafeInt(input.sortOrder, 'NARRATIVE_ENTITY_SORT_ORDER'),
    archived: validateBoolean(input.archived, 'NARRATIVE_ENTITY_ARCHIVED'),
  };
}

export function validateRelationWriteFields(input: {
  fromEntityId: unknown;
  toEntityId: unknown;
  relationKind: unknown;
  direction: unknown;
  summaryMd: unknown;
  voiceHintMd: unknown;
  visibility: unknown;
  epistemicId: unknown;
}): Omit<PortableNarrativeRelation, 'id'> {
  const fromEntityId = validateNarrativeId(input.fromEntityId, 'NARRATIVE_RELATION_FROM');
  const toEntityId = validateNarrativeId(input.toEntityId, 'NARRATIVE_RELATION_TO');
  if (fromEntityId === toEntityId) fail('NARRATIVE_RELATION_SELF');
  if (typeof input.direction !== 'string' || !RELATION_DIRECTION_SET.has(input.direction))
    fail('NARRATIVE_RELATION_DIRECTION');
  if (typeof input.visibility !== 'string' || !RELATION_VISIBILITY_SET.has(input.visibility))
    fail('NARRATIVE_RELATION_VISIBILITY');
  let epistemicId: string | null = null;
  if (input.epistemicId !== null) {
    epistemicId = validateNarrativeId(input.epistemicId, 'NARRATIVE_RELATION_EPISTEMIC');
  }
  return {
    fromEntityId,
    toEntityId,
    relationKind: validateText(input.relationKind, 100, 'NARRATIVE_RELATION_KIND', false),
    direction: input.direction as RelationDirection,
    summaryMd: validateText(input.summaryMd, 8_000, 'NARRATIVE_RELATION_SUMMARY', true),
    voiceHintMd: validateText(input.voiceHintMd, 8_000, 'NARRATIVE_RELATION_VOICE_HINT', true),
    visibility: input.visibility as RelationVisibility,
    epistemicId,
  };
}

export function validateVoiceSeedWriteFields(input: {
  entityId: unknown;
  title: unknown;
  channel: unknown;
  partnerIds: unknown;
  situationTags: unknown;
  intentTags: unknown;
  visibility: unknown;
  textMd: unknown;
  priority: unknown;
}): Omit<PortableNarrativeVoiceSeed, 'id'> {
  const channel = validateNarrativeCustomKindSlug(input.channel, 'NARRATIVE_VOICE_SEED_CHANNEL');
  return {
    entityId: validateNarrativeId(input.entityId, 'NARRATIVE_VOICE_SEED_ENTITY'),
    title: validateText(input.title, 200, 'NARRATIVE_VOICE_SEED_TITLE', true),
    channel: channel as VoiceSeedChannel,
    partnerIds: validateNarrativeIdList(input.partnerIds, 50, 'NARRATIVE_VOICE_SEED_PARTNERS'),
    situationTags: validateNarrativeTagList(
      input.situationTags,
      30,
      'NARRATIVE_VOICE_SEED_SITUATION_TAGS'
    ),
    intentTags: validateNarrativeTagList(input.intentTags, 30, 'NARRATIVE_VOICE_SEED_INTENT_TAGS'),
    visibility: validateVisibilityRule(input.visibility),
    textMd: validateText(input.textMd, 32_000, 'NARRATIVE_VOICE_SEED_TEXT', false),
    priority: validateSafeInt(input.priority, 'NARRATIVE_VOICE_SEED_PRIORITY'),
  };
}

export function validateEpistemicWriteFields(input: {
  slug: unknown;
  subjectEntityId: unknown;
  title: unknown;
  truthMd: unknown;
  revealConditionMd: unknown;
  disclosurePolicy: unknown;
  defaultRevealed: unknown;
}): Omit<PortableNarrativeEpistemic, 'id' | 'holders'> {
  let subjectEntityId: string | null = null;
  if (input.subjectEntityId !== null) {
    subjectEntityId = validateNarrativeId(input.subjectEntityId, 'NARRATIVE_EPISTEMIC_SUBJECT');
  }
  if (
    typeof input.disclosurePolicy !== 'string' ||
    !DISCLOSURE_POLICY_SET.has(input.disclosurePolicy)
  )
    fail('NARRATIVE_EPISTEMIC_DISCLOSURE_POLICY');
  return {
    slug: validateNarrativeSlug(input.slug, 'NARRATIVE_EPISTEMIC_SLUG'),
    subjectEntityId,
    title: validateText(input.title, 200, 'NARRATIVE_EPISTEMIC_TITLE', false),
    truthMd: validateText(input.truthMd, 64_000, 'NARRATIVE_EPISTEMIC_TRUTH', false),
    revealConditionMd: validateText(
      input.revealConditionMd,
      16_000,
      'NARRATIVE_EPISTEMIC_REVEAL',
      true
    ),
    disclosurePolicy: input.disclosurePolicy as DisclosurePolicy,
    defaultRevealed: validateBoolean(input.defaultRevealed, 'NARRATIVE_EPISTEMIC_DEFAULT_REVEALED'),
  };
}

export function validateEpistemicHolderWriteFields(input: {
  state: unknown;
  perceivedMd: unknown;
  observableBehaviorMd: unknown;
  coverStoryMd: unknown;
  permittedCluesMd: unknown;
}): Omit<PortableNarrativeEpistemicHolder, 'holderEntityId'> {
  if (typeof input.state !== 'string' || !HOLDER_STATE_SET.has(input.state))
    fail('NARRATIVE_HOLDER_STATE');
  return {
    state: input.state as EpistemicHolderState,
    perceivedMd: validateText(input.perceivedMd, 16_000, 'NARRATIVE_HOLDER_PERCEIVED', true),
    observableBehaviorMd: validateText(
      input.observableBehaviorMd,
      16_000,
      'NARRATIVE_HOLDER_OBSERVABLE',
      true
    ),
    coverStoryMd: validateText(input.coverStoryMd, 16_000, 'NARRATIVE_HOLDER_COVER', true),
    permittedCluesMd: validateText(input.permittedCluesMd, 16_000, 'NARRATIVE_HOLDER_CLUES', true),
  };
}

export function validateVisibilityRule(value: unknown): VisibilityRule {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    fail('NARRATIVE_VISIBILITY_RULE');
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case 'public':
      assertPlainRecord(
        raw,
        ['kind'],
        400,
        'NARRATIVE_GRAPH_INVALID',
        'NARRATIVE_VISIBILITY_PUBLIC'
      );
      return { kind: 'public' };
    case 'author-only':
      assertPlainRecord(
        raw,
        ['kind'],
        400,
        'NARRATIVE_GRAPH_INVALID',
        'NARRATIVE_VISIBILITY_AUTHOR_ONLY'
      );
      return { kind: 'author-only' };
    case 'known-by':
      assertPlainRecord(
        raw,
        ['kind', 'entityIds'],
        400,
        'NARRATIVE_GRAPH_INVALID',
        'NARRATIVE_VISIBILITY_KNOWN_BY'
      );
      return {
        kind: 'known-by',
        entityIds: validateNarrativeIdList(raw.entityIds, 100, 'NARRATIVE_VISIBILITY_ENTITY_IDS'),
      };
    case 'requires-secret':
      assertPlainRecord(
        raw,
        ['kind', 'secretId'],
        400,
        'NARRATIVE_GRAPH_INVALID',
        'NARRATIVE_VISIBILITY_REQUIRES_SECRET'
      );
      return {
        kind: 'requires-secret',
        secretId: validateNarrativeId(raw.secretId, 'NARRATIVE_VISIBILITY_SECRET_ID'),
      };
    default:
      return fail('NARRATIVE_VISIBILITY_KIND');
  }
}

export function validatePortableNarrativeGraph(value: unknown): PortableNarrativeGraph {
  const raw = assertPlainRecord(
    value,
    ['entities', 'relations', 'voiceSeeds', 'epistemics'],
    400,
    'NARRATIVE_GRAPH_INVALID',
    'NARRATIVE_PORTABLE_GRAPH_FIELDS'
  );
  if (!Array.isArray(raw.entities) || raw.entities.length > NARRATIVE_MAX_ENTITIES)
    fail('NARRATIVE_GRAPH_ENTITIES_LIMIT');
  if (!Array.isArray(raw.relations) || raw.relations.length > NARRATIVE_MAX_RELATIONS)
    fail('NARRATIVE_GRAPH_RELATIONS_LIMIT');
  if (!Array.isArray(raw.voiceSeeds) || raw.voiceSeeds.length > NARRATIVE_MAX_VOICE_SEEDS)
    fail('NARRATIVE_GRAPH_VOICE_SEEDS_LIMIT');
  if (!Array.isArray(raw.epistemics) || raw.epistemics.length > NARRATIVE_MAX_EPISTEMICS)
    fail('NARRATIVE_GRAPH_EPISTEMICS_LIMIT');

  const entityIds = new Set<string>();
  const entitySlugs = new Set<string>();
  const entities: PortableNarrativeEntity[] = raw.entities.map((item) => {
    const e = assertPlainRecord(
      item,
      [
        'id',
        'slug',
        'kind',
        'name',
        'aliases',
        'summaryMd',
        'sceneBriefMd',
        'canonDetailMd',
        'voiceProfile',
        'projection',
        'sortOrder',
        'archived',
      ],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PORTABLE_ENTITY_FIELDS'
    );
    const id = validateNarrativeId(e.id, 'NARRATIVE_ENTITY_ID');
    const fields = validateEntityWriteFields({
      slug: e.slug,
      kind: e.kind,
      name: e.name,
      aliases: e.aliases,
      summaryMd: e.summaryMd,
      sceneBriefMd: e.sceneBriefMd,
      canonDetailMd: e.canonDetailMd,
      voiceProfile: e.voiceProfile,
      projection: e.projection,
      sortOrder: e.sortOrder,
      archived: e.archived,
    });
    if (entityIds.has(id)) fail('NARRATIVE_ENTITY_DUPLICATE_ID');
    if (entitySlugs.has(fields.slug)) fail('NARRATIVE_ENTITY_DUPLICATE_SLUG');
    entityIds.add(id);
    entitySlugs.add(fields.slug);
    return { id, ...fields };
  });

  const epistemicIds = new Set<string>();
  const epistemicSlugs = new Set<string>();
  const epistemics: PortableNarrativeEpistemic[] = raw.epistemics.map((item) => {
    const ep = assertPlainRecord(
      item,
      [
        'id',
        'slug',
        'subjectEntityId',
        'title',
        'truthMd',
        'revealConditionMd',
        'disclosurePolicy',
        'defaultRevealed',
        'holders',
      ],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PORTABLE_EPISTEMIC_FIELDS'
    );
    const id = validateNarrativeId(ep.id, 'NARRATIVE_EPISTEMIC_ID');
    const fields = validateEpistemicWriteFields({
      slug: ep.slug,
      subjectEntityId: ep.subjectEntityId,
      title: ep.title,
      truthMd: ep.truthMd,
      revealConditionMd: ep.revealConditionMd,
      disclosurePolicy: ep.disclosurePolicy,
      defaultRevealed: ep.defaultRevealed,
    });
    if (epistemicIds.has(id)) fail('NARRATIVE_EPISTEMIC_DUPLICATE_ID');
    if (epistemicSlugs.has(fields.slug)) fail('NARRATIVE_EPISTEMIC_DUPLICATE_SLUG');
    epistemicIds.add(id);
    epistemicSlugs.add(fields.slug);
    if (fields.subjectEntityId !== null && !entityIds.has(fields.subjectEntityId))
      fail('NARRATIVE_EPISTEMIC_SUBJECT_REF');
    if (!Array.isArray(ep.holders) || ep.holders.length > NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC)
      fail('NARRATIVE_EPISTEMIC_HOLDERS_LIMIT');
    const holderIds = new Set<string>();
    const holders: PortableNarrativeEpistemicHolder[] = ep.holders.map((hItem) => {
      const h = assertPlainRecord(
        hItem,
        [
          'holderEntityId',
          'state',
          'perceivedMd',
          'observableBehaviorMd',
          'coverStoryMd',
          'permittedCluesMd',
        ],
        400,
        'NARRATIVE_GRAPH_INVALID',
        'NARRATIVE_PORTABLE_HOLDER_FIELDS'
      );
      const holderEntityId = validateNarrativeId(h.holderEntityId, 'NARRATIVE_HOLDER_ENTITY_ID');
      if (!entityIds.has(holderEntityId)) fail('NARRATIVE_HOLDER_ENTITY_REF');
      if (holderIds.has(holderEntityId)) fail('NARRATIVE_HOLDER_DUPLICATE');
      holderIds.add(holderEntityId);
      const holderFields = validateEpistemicHolderWriteFields({
        state: h.state,
        perceivedMd: h.perceivedMd,
        observableBehaviorMd: h.observableBehaviorMd,
        coverStoryMd: h.coverStoryMd,
        permittedCluesMd: h.permittedCluesMd,
      });
      return { holderEntityId, ...holderFields };
    });
    return { id, ...fields, holders };
  });

  const relationIds = new Set<string>();
  const relations: PortableNarrativeRelation[] = raw.relations.map((item) => {
    const r = assertPlainRecord(
      item,
      [
        'id',
        'fromEntityId',
        'toEntityId',
        'relationKind',
        'direction',
        'summaryMd',
        'voiceHintMd',
        'visibility',
        'epistemicId',
      ],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PORTABLE_RELATION_FIELDS'
    );
    const id = validateNarrativeId(r.id, 'NARRATIVE_RELATION_ID');
    if (relationIds.has(id)) fail('NARRATIVE_RELATION_DUPLICATE_ID');
    relationIds.add(id);
    const fields = validateRelationWriteFields({
      fromEntityId: r.fromEntityId,
      toEntityId: r.toEntityId,
      relationKind: r.relationKind,
      direction: r.direction,
      summaryMd: r.summaryMd,
      voiceHintMd: r.voiceHintMd,
      visibility: r.visibility,
      epistemicId: r.epistemicId,
    });
    if (!entityIds.has(fields.fromEntityId) || !entityIds.has(fields.toEntityId))
      fail('NARRATIVE_RELATION_ENTITY_REF');
    if (fields.epistemicId !== null && !epistemicIds.has(fields.epistemicId))
      fail('NARRATIVE_RELATION_EPISTEMIC_REF');
    return { id, ...fields };
  });

  const voiceSeedIds = new Set<string>();
  const voiceSeeds: PortableNarrativeVoiceSeed[] = raw.voiceSeeds.map((item) => {
    const s = assertPlainRecord(
      item,
      [
        'id',
        'entityId',
        'title',
        'channel',
        'partnerIds',
        'situationTags',
        'intentTags',
        'visibility',
        'textMd',
        'priority',
      ],
      400,
      'NARRATIVE_GRAPH_INVALID',
      'NARRATIVE_PORTABLE_VOICE_SEED_FIELDS'
    );
    const id = validateNarrativeId(s.id, 'NARRATIVE_VOICE_SEED_ID');
    if (voiceSeedIds.has(id)) fail('NARRATIVE_VOICE_SEED_DUPLICATE_ID');
    voiceSeedIds.add(id);
    const fields = validateVoiceSeedWriteFields({
      entityId: s.entityId,
      title: s.title,
      channel: s.channel,
      partnerIds: s.partnerIds,
      situationTags: s.situationTags,
      intentTags: s.intentTags,
      visibility: s.visibility,
      textMd: s.textMd,
      priority: s.priority,
    });
    if (!entityIds.has(fields.entityId)) fail('NARRATIVE_VOICE_SEED_ENTITY_REF');
    if (fields.partnerIds.some((pid) => !entityIds.has(pid)))
      fail('NARRATIVE_VOICE_SEED_PARTNER_REF');
    if (
      fields.visibility.kind === 'known-by' &&
      fields.visibility.entityIds.some((eid) => !entityIds.has(eid))
    )
      fail('NARRATIVE_VOICE_SEED_VISIBILITY_ENTITY_REF');
    if (
      fields.visibility.kind === 'requires-secret' &&
      !epistemicIds.has(fields.visibility.secretId)
    )
      fail('NARRATIVE_VOICE_SEED_VISIBILITY_SECRET_REF');
    return { id, ...fields };
  });

  return { entities, relations, voiceSeeds, epistemics };
}

export function remapPortableNarrativeGraphIds(
  graph: PortableNarrativeGraph,
  allocateId: () => string
): {
  graph: PortableNarrativeGraph;
  entityIdMap: Map<string, string>;
  epistemicIdMap: Map<string, string>;
  relationIdMap: Map<string, string>;
} {
  const entityIdMap = new Map<string, string>();
  const epistemicIdMap = new Map<string, string>();
  const relationIdMap = new Map<string, string>();

  for (const entity of graph.entities) entityIdMap.set(entity.id, allocateId());
  for (const epistemic of graph.epistemics) epistemicIdMap.set(epistemic.id, allocateId());
  for (const relation of graph.relations) relationIdMap.set(relation.id, allocateId());

  const mapEntityId = (id: string): string => entityIdMap.get(id) ?? id;
  const mapEpistemicId = (id: string): string => epistemicIdMap.get(id) ?? id;
  const mapRelationId = (id: string): string => relationIdMap.get(id) ?? id;

  const entities: PortableNarrativeEntity[] = graph.entities.map((entity) => ({
    ...structuredClone(entity),
    id: mapEntityId(entity.id),
  }));

  const epistemics: PortableNarrativeEpistemic[] = graph.epistemics.map((epistemic) => ({
    ...structuredClone(epistemic),
    id: mapEpistemicId(epistemic.id),
    subjectEntityId:
      epistemic.subjectEntityId === null ? null : mapEntityId(epistemic.subjectEntityId),
    holders: epistemic.holders.map((holder) => ({
      ...structuredClone(holder),
      holderEntityId: mapEntityId(holder.holderEntityId),
    })),
  }));

  const relations: PortableNarrativeRelation[] = graph.relations.map((relation) => ({
    ...structuredClone(relation),
    id: mapRelationId(relation.id),
    fromEntityId: mapEntityId(relation.fromEntityId),
    toEntityId: mapEntityId(relation.toEntityId),
    epistemicId: relation.epistemicId === null ? null : mapEpistemicId(relation.epistemicId),
  }));

  const voiceSeeds: PortableNarrativeVoiceSeed[] = graph.voiceSeeds.map((seed) => {
    let visibility: VisibilityRule;
    if (seed.visibility.kind === 'known-by') {
      visibility = {
        kind: 'known-by',
        entityIds: [...new Set(seed.visibility.entityIds.map(mapEntityId))],
      };
    } else if (seed.visibility.kind === 'requires-secret') {
      visibility = {
        kind: 'requires-secret',
        secretId: mapEpistemicId(seed.visibility.secretId),
      };
    } else {
      visibility = { ...seed.visibility };
    }
    return {
      ...structuredClone(seed),
      id: allocateId(),
      entityId: mapEntityId(seed.entityId),
      partnerIds: [...new Set(seed.partnerIds.map(mapEntityId))],
      visibility,
    };
  });

  return {
    graph: { entities, relations, voiceSeeds, epistemics },
    entityIdMap,
    epistemicIdMap,
    relationIdMap,
  };
}
