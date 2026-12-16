import { ValidationError } from './validation-error.js';

export const NARRATIVE_ENTITY_KINDS = [
  'character',
  'location',
  'faction',
  'item',
  'rule',
  'concept',
] as const;
export type NarrativeEntityKind = (typeof NARRATIVE_ENTITY_KINDS)[number];

export const RELATION_DIRECTIONS = ['directed', 'mutual'] as const;
export type RelationDirection = (typeof RELATION_DIRECTIONS)[number];

export const RELATION_VISIBILITIES = ['public', 'secret', 'known-by'] as const;
export type RelationVisibility = (typeof RELATION_VISIBILITIES)[number];

export const VOICE_SEED_CHANNELS = ['dialogue', 'interior', 'narration', 'letter'] as const;
export type VoiceSeedChannel = (typeof VOICE_SEED_CHANNELS)[number];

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

export const NARRATIVE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u;
export const NARRATIVE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/u;

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const ENTITY_KIND_SET = new Set<string>(NARRATIVE_ENTITY_KINDS);
const RELATION_DIRECTION_SET = new Set<string>(RELATION_DIRECTIONS);
const RELATION_VISIBILITY_SET = new Set<string>(RELATION_VISIBILITIES);
const VOICE_SEED_CHANNEL_SET = new Set<string>(VOICE_SEED_CHANNELS);
const DISCLOSURE_POLICY_SET = new Set<string>(DISCLOSURE_POLICIES);
const HOLDER_STATE_SET = new Set<string>(EPISTEMIC_HOLDER_STATES);

function fail(reason: string): never {
  throw new ValidationError(400, 'NARRATIVE_GRAPH_INVALID', reason);
}

function plainObject(
  value: unknown,
  allowed: readonly string[],
  reason: string
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))
  )
    fail(reason);
  return value as Record<string, unknown>;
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
  const raw = plainObject(
    value,
    ['baselineMd', 'interiorityMd', 'addressFormsMd', 'avoidanceMd'],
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
  const raw = plainObject(
    value,
    ['translation', 'illustration', 'storyUi'],
    'NARRATIVE_PROJECTION_FIELDS'
  );
  const out: EntityProjectionConfig = {};

  if (raw.translation !== undefined) {
    const tr = plainObject(
      raw.translation,
      ['sourceTerm', 'targetTerm', 'note', 'registerMd'],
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
    const ill = plainObject(
      raw.illustration,
      ['appearanceMd', 'gender', 'referenceImageId', 'outfits', 'activeOutfitId'],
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
        const o = plainObject(item, ['id', 'name', 'promptMd'], 'NARRATIVE_PROJECTION_OUTFIT');
        const id = validateNarrativeId(o.id, 'NARRATIVE_PROJECTION_OUTFIT_ID');
        if (outfitIds.has(id)) fail('NARRATIVE_PROJECTION_OUTFIT_DUPLICATE');
        outfitIds.add(id);
        return {
          id,
          name: validateText(o.name, 200, 'NARRATIVE_PROJECTION_OUTFIT_NAME', false),
          promptMd: validateText(o.promptMd, 8000, 'NARRATIVE_PROJECTION_OUTFIT_PROMPT', true),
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
    const ui = plainObject(raw.storyUi, ['assetAliases'], 'NARRATIVE_PROJECTION_STORY_UI');
    const next: EntityStoryUiProjection = {};
    if (ui.assetAliases !== undefined) {
      if (!Array.isArray(ui.assetAliases) || ui.assetAliases.length > 100)
        fail('NARRATIVE_PROJECTION_ASSET_ALIASES');
      const seenAliases = new Set<string>();
      next.assetAliases = ui.assetAliases.map((item) => {
        const a = plainObject(item, ['alias', 'imageId'], 'NARRATIVE_PROJECTION_ASSET_ALIAS');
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
  for (const item of projection.storyUi?.assetAliases ?? []) ids.push(item.imageId);
  return ids;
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
      plainObject(raw, ['kind'], 'NARRATIVE_VISIBILITY_PUBLIC');
      return { kind: 'public' };
    case 'author-only':
      plainObject(raw, ['kind'], 'NARRATIVE_VISIBILITY_AUTHOR_ONLY');
      return { kind: 'author-only' };
    case 'known-by':
      plainObject(raw, ['kind', 'entityIds'], 'NARRATIVE_VISIBILITY_KNOWN_BY');
      return {
        kind: 'known-by',
        entityIds: validateNarrativeIdList(raw.entityIds, 100, 'NARRATIVE_VISIBILITY_ENTITY_IDS'),
      };
    case 'requires-secret':
      plainObject(raw, ['kind', 'secretId'], 'NARRATIVE_VISIBILITY_REQUIRES_SECRET');
      return {
        kind: 'requires-secret',
        secretId: validateNarrativeId(raw.secretId, 'NARRATIVE_VISIBILITY_SECRET_ID'),
      };
    default:
      return fail('NARRATIVE_VISIBILITY_KIND');
  }
}

export function validatePortableNarrativeGraph(value: unknown): PortableNarrativeGraph {
  const raw = plainObject(
    value,
    ['entities', 'relations', 'voiceSeeds', 'epistemics'],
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
    const e = plainObject(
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
      'NARRATIVE_PORTABLE_ENTITY_FIELDS'
    );
    const id = validateNarrativeId(e.id, 'NARRATIVE_ENTITY_ID');
    const slug = validateNarrativeSlug(e.slug, 'NARRATIVE_ENTITY_SLUG');
    if (entityIds.has(id)) fail('NARRATIVE_ENTITY_DUPLICATE_ID');
    if (entitySlugs.has(slug)) fail('NARRATIVE_ENTITY_DUPLICATE_SLUG');
    entityIds.add(id);
    entitySlugs.add(slug);
    if (typeof e.kind !== 'string' || !ENTITY_KIND_SET.has(e.kind)) fail('NARRATIVE_ENTITY_KIND');
    if (typeof e.archived !== 'boolean') fail('NARRATIVE_ENTITY_ARCHIVED');
    return {
      id,
      slug,
      kind: e.kind as NarrativeEntityKind,
      name: validateText(e.name, 200, 'NARRATIVE_ENTITY_NAME', false),
      aliases: validateNarrativeAliases(e.aliases),
      summaryMd: validateText(e.summaryMd, 8_000, 'NARRATIVE_ENTITY_SUMMARY', true),
      sceneBriefMd: validateText(e.sceneBriefMd, 32_000, 'NARRATIVE_ENTITY_SCENE_BRIEF', true),
      canonDetailMd: validateText(e.canonDetailMd, 200_000, 'NARRATIVE_ENTITY_CANON_DETAIL', true),
      voiceProfile: validateVoiceProfile(e.voiceProfile),
      projection: validateEntityProjectionConfig(e.projection),
      sortOrder: validateSafeInt(e.sortOrder, 'NARRATIVE_ENTITY_SORT_ORDER'),
      archived: e.archived,
    };
  });

  const epistemicIds = new Set<string>();
  const epistemicSlugs = new Set<string>();
  const epistemics: PortableNarrativeEpistemic[] = raw.epistemics.map((item) => {
    const ep = plainObject(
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
      'NARRATIVE_PORTABLE_EPISTEMIC_FIELDS'
    );
    const id = validateNarrativeId(ep.id, 'NARRATIVE_EPISTEMIC_ID');
    const slug = validateNarrativeSlug(ep.slug, 'NARRATIVE_EPISTEMIC_SLUG');
    if (epistemicIds.has(id)) fail('NARRATIVE_EPISTEMIC_DUPLICATE_ID');
    if (epistemicSlugs.has(slug)) fail('NARRATIVE_EPISTEMIC_DUPLICATE_SLUG');
    epistemicIds.add(id);
    epistemicSlugs.add(slug);
    let subjectEntityId: string | null = null;
    if (ep.subjectEntityId !== null) {
      subjectEntityId = validateNarrativeId(ep.subjectEntityId, 'NARRATIVE_EPISTEMIC_SUBJECT');
      if (!entityIds.has(subjectEntityId)) fail('NARRATIVE_EPISTEMIC_SUBJECT_REF');
    }
    if (typeof ep.disclosurePolicy !== 'string' || !DISCLOSURE_POLICY_SET.has(ep.disclosurePolicy))
      fail('NARRATIVE_EPISTEMIC_DISCLOSURE_POLICY');
    if (typeof ep.defaultRevealed !== 'boolean') fail('NARRATIVE_EPISTEMIC_DEFAULT_REVEALED');
    if (!Array.isArray(ep.holders) || ep.holders.length > NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC)
      fail('NARRATIVE_EPISTEMIC_HOLDERS_LIMIT');
    const holderIds = new Set<string>();
    const holders: PortableNarrativeEpistemicHolder[] = ep.holders.map((hItem) => {
      const h = plainObject(
        hItem,
        [
          'holderEntityId',
          'state',
          'perceivedMd',
          'observableBehaviorMd',
          'coverStoryMd',
          'permittedCluesMd',
        ],
        'NARRATIVE_PORTABLE_HOLDER_FIELDS'
      );
      const holderEntityId = validateNarrativeId(h.holderEntityId, 'NARRATIVE_HOLDER_ENTITY_ID');
      if (!entityIds.has(holderEntityId)) fail('NARRATIVE_HOLDER_ENTITY_REF');
      if (holderIds.has(holderEntityId)) fail('NARRATIVE_HOLDER_DUPLICATE');
      holderIds.add(holderEntityId);
      if (typeof h.state !== 'string' || !HOLDER_STATE_SET.has(h.state))
        fail('NARRATIVE_HOLDER_STATE');
      return {
        holderEntityId,
        state: h.state as EpistemicHolderState,
        perceivedMd: validateText(h.perceivedMd, 16_000, 'NARRATIVE_HOLDER_PERCEIVED', true),
        observableBehaviorMd: validateText(
          h.observableBehaviorMd,
          16_000,
          'NARRATIVE_HOLDER_OBSERVABLE',
          true
        ),
        coverStoryMd: validateText(h.coverStoryMd, 16_000, 'NARRATIVE_HOLDER_COVER', true),
        permittedCluesMd: validateText(h.permittedCluesMd, 16_000, 'NARRATIVE_HOLDER_CLUES', true),
      };
    });
    return {
      id,
      slug,
      subjectEntityId,
      title: validateText(ep.title, 200, 'NARRATIVE_EPISTEMIC_TITLE', false),
      truthMd: validateText(ep.truthMd, 64_000, 'NARRATIVE_EPISTEMIC_TRUTH', false),
      revealConditionMd: validateText(
        ep.revealConditionMd,
        16_000,
        'NARRATIVE_EPISTEMIC_REVEAL',
        true
      ),
      disclosurePolicy: ep.disclosurePolicy as DisclosurePolicy,
      defaultRevealed: ep.defaultRevealed,
      holders,
    };
  });

  const relationIds = new Set<string>();
  const relations: PortableNarrativeRelation[] = raw.relations.map((item) => {
    const r = plainObject(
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
      'NARRATIVE_PORTABLE_RELATION_FIELDS'
    );
    const id = validateNarrativeId(r.id, 'NARRATIVE_RELATION_ID');
    if (relationIds.has(id)) fail('NARRATIVE_RELATION_DUPLICATE_ID');
    relationIds.add(id);
    const fromEntityId = validateNarrativeId(r.fromEntityId, 'NARRATIVE_RELATION_FROM');
    const toEntityId = validateNarrativeId(r.toEntityId, 'NARRATIVE_RELATION_TO');
    if (fromEntityId === toEntityId) fail('NARRATIVE_RELATION_SELF');
    if (!entityIds.has(fromEntityId) || !entityIds.has(toEntityId))
      fail('NARRATIVE_RELATION_ENTITY_REF');
    if (typeof r.direction !== 'string' || !RELATION_DIRECTION_SET.has(r.direction))
      fail('NARRATIVE_RELATION_DIRECTION');
    if (typeof r.visibility !== 'string' || !RELATION_VISIBILITY_SET.has(r.visibility))
      fail('NARRATIVE_RELATION_VISIBILITY');
    let epistemicId: string | null = null;
    if (r.epistemicId !== null) {
      epistemicId = validateNarrativeId(r.epistemicId, 'NARRATIVE_RELATION_EPISTEMIC');
      if (!epistemicIds.has(epistemicId)) fail('NARRATIVE_RELATION_EPISTEMIC_REF');
    }
    return {
      id,
      fromEntityId,
      toEntityId,
      relationKind: validateText(r.relationKind, 100, 'NARRATIVE_RELATION_KIND', false),
      direction: r.direction as RelationDirection,
      summaryMd: validateText(r.summaryMd, 8_000, 'NARRATIVE_RELATION_SUMMARY', true),
      voiceHintMd: validateText(r.voiceHintMd, 8_000, 'NARRATIVE_RELATION_VOICE_HINT', true),
      visibility: r.visibility as RelationVisibility,
      epistemicId,
    };
  });

  const voiceSeedIds = new Set<string>();
  const voiceSeeds: PortableNarrativeVoiceSeed[] = raw.voiceSeeds.map((item) => {
    const s = plainObject(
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
      'NARRATIVE_PORTABLE_VOICE_SEED_FIELDS'
    );
    const id = validateNarrativeId(s.id, 'NARRATIVE_VOICE_SEED_ID');
    if (voiceSeedIds.has(id)) fail('NARRATIVE_VOICE_SEED_DUPLICATE_ID');
    voiceSeedIds.add(id);
    const entityId = validateNarrativeId(s.entityId, 'NARRATIVE_VOICE_SEED_ENTITY');
    if (!entityIds.has(entityId)) fail('NARRATIVE_VOICE_SEED_ENTITY_REF');
    if (typeof s.channel !== 'string' || !VOICE_SEED_CHANNEL_SET.has(s.channel))
      fail('NARRATIVE_VOICE_SEED_CHANNEL');
    const partnerIds = validateNarrativeIdList(s.partnerIds, 50, 'NARRATIVE_VOICE_SEED_PARTNERS');
    if (partnerIds.some((pid) => !entityIds.has(pid))) fail('NARRATIVE_VOICE_SEED_PARTNER_REF');
    const visibility = validateVisibilityRule(s.visibility);
    if (visibility.kind === 'known-by' && visibility.entityIds.some((eid) => !entityIds.has(eid)))
      fail('NARRATIVE_VOICE_SEED_VISIBILITY_ENTITY_REF');
    if (visibility.kind === 'requires-secret' && !epistemicIds.has(visibility.secretId))
      fail('NARRATIVE_VOICE_SEED_VISIBILITY_SECRET_REF');
    return {
      id,
      entityId,
      title: validateText(s.title, 200, 'NARRATIVE_VOICE_SEED_TITLE', true),
      channel: s.channel as VoiceSeedChannel,
      partnerIds,
      situationTags: validateNarrativeTagList(
        s.situationTags,
        30,
        'NARRATIVE_VOICE_SEED_SITUATION_TAGS'
      ),
      intentTags: validateNarrativeTagList(s.intentTags, 30, 'NARRATIVE_VOICE_SEED_INTENT_TAGS'),
      visibility,
      textMd: validateText(s.textMd, 32_000, 'NARRATIVE_VOICE_SEED_TEXT', false),
      priority: validateSafeInt(s.priority, 'NARRATIVE_VOICE_SEED_PRIORITY'),
    };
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
} {
  const entityIdMap = new Map<string, string>();
  const epistemicIdMap = new Map<string, string>();

  for (const entity of graph.entities) entityIdMap.set(entity.id, allocateId());
  for (const epistemic of graph.epistemics) epistemicIdMap.set(epistemic.id, allocateId());

  const mapEntityId = (id: string): string => entityIdMap.get(id) ?? id;
  const mapEpistemicId = (id: string): string => epistemicIdMap.get(id) ?? id;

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
    id: allocateId(),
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
  };
}
