import {
  MAX_ILLUSTRATION_APPEARANCE_CHARS,
  MAX_ILLUSTRATION_BACKUP_IMAGES,
  MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS,
  MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS,
  MAX_ILLUSTRATION_OUTFITS,
  MAX_ILLUSTRATION_PROFILES,
} from '#contracts';
import {
  LEGACY_OUTFIT_PARTS,
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  promoteLegacyOutfitPrompt,
  type IllustrationCropRect,
  type LegacyOutfitParts,
} from './illustration-compiler.js';
import type {
  IllustrationCharacterProfile,
  IllustrationOutfitSlot,
  IllustrationReference,
} from './illustration.js';
import { ValidationError } from './validation-error.js';

export { MAX_ILLUSTRATION_BACKUP_IMAGES, MAX_ILLUSTRATION_PROFILES };
export const ILLUSTRATION_PROMPT_PROFILE_THRESHOLD = 32;

export const ILLUSTRATION_CHARACTER_GENDERS = ['girl', 'boy', 'other'] as const;
export type IllustrationCharacterGender = (typeof ILLUSTRATION_CHARACTER_GENDERS)[number];

// Narrative entities historically accepted free text. Only map exact labels
// at projection time so an unfamiliar value survives an unrelated edit.
export function resolveIllustrationGender(value?: string): IllustrationCharacterGender | undefined {
  const gender = value?.trim().toLowerCase();
  if (!gender) return undefined;
  if (['girl', 'female', 'woman', 'f', '여성', '여자', '여'].includes(gender)) return 'girl';
  if (['boy', 'male', 'man', 'm', '남성', '남자', '남'].includes(gender)) return 'boy';
  if (gender === 'other' || gender === '기타') return 'other';
  return undefined;
}

export type IllustrationAppearanceProfile = Pick<
  IllustrationCharacterProfile,
  'id' | 'name' | 'gender' | 'appearance' | 'outfits' | 'activeOutfitId' | 'referenceCrop'
> & {
  referenceImageId?: string;
};
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export function illustrationProfilesValue(card: Record<string, unknown>): unknown {
  return object(object(card.extensions).uimori).illustrationProfiles;
}
export function normalizeIllustrationOutfitSlot<T extends IllustrationOutfitSlot>(
  slot: T & { parts?: unknown }
): IllustrationOutfitSlot {
  if (!Object.hasOwn(slot, 'parts')) return slot;
  const { parts, ...rest } = slot;
  return {
    ...rest,
    prompt: promoteLegacyOutfitPrompt(
      typeof rest.prompt === 'string' ? rest.prompt : '',
      parts,
      MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS
    ),
  };
}
export function normalizeIllustrationProfile<T extends { outfits?: IllustrationOutfitSlot[] }>(
  profile: T
): T {
  if (!profile.outfits?.some((slot) => Object.hasOwn(slot, 'parts'))) return profile;
  return {
    ...profile,
    outfits: profile.outfits.map((slot) => normalizeIllustrationOutfitSlot(slot)),
  };
}
export function normalizeIllustrationAppearanceProfiles(
  profiles: IllustrationAppearanceProfile[]
): IllustrationAppearanceProfile[] {
  if (!profiles.some((profile) => profile.outfits?.some((slot) => Object.hasOwn(slot, 'parts')))) {
    return profiles;
  }
  return profiles.map((profile) => normalizeIllustrationProfile(profile));
}
export function readIllustrationAppearanceProfiles(
  card: Record<string, unknown>
): IllustrationAppearanceProfile[] {
  return normalizeIllustrationAppearanceProfiles(
    (illustrationProfilesValue(card) as IllustrationAppearanceProfile[] | undefined) ?? []
  );
}
export function withIllustrationAppearanceProfiles(
  card: Record<string, unknown>,
  profiles: IllustrationAppearanceProfile[]
): Record<string, unknown> {
  const extensions = object(card.extensions);
  return {
    ...card,
    extensions: {
      ...extensions,
      uimori: { ...object(extensions.uimori), illustrationProfiles: profiles },
    },
  };
}
const profilesInvalid = (detail: string) =>
  new ValidationError(400, 'ILLUSTRATION_PROFILES_INVALID', `illustrationProfiles: ${detail}`);
function validateLegacyOutfitParts(value: unknown): LegacyOutfitParts | undefined {
  if (value === undefined) return undefined;
  const raw = object(value);
  if (Object.keys(raw).some((key) => !(LEGACY_OUTFIT_PARTS as readonly string[]).includes(key))) {
    throw profilesInvalid('outfit parts only allow head, top, bottom, legs, and feet.');
  }
  const parts: LegacyOutfitParts = {};
  for (const part of LEGACY_OUTFIT_PARTS) {
    if (raw[part] === undefined) continue;
    if (typeof raw[part] !== 'string' || raw[part].length > 500) {
      throw profilesInvalid(`outfit part "${part}" must be a string of at most 500 characters.`);
    }
    const trimmed = raw[part].trim();
    if (trimmed) parts[part] = trimmed;
  }
  return Object.keys(parts).length ? parts : undefined;
}

function validateCropField(value: unknown, label: string): IllustrationCropRect | undefined {
  if (value === undefined) return undefined;
  if (!isValidIllustrationCropRect(value)) {
    throw profilesInvalid(`${label} must be a normalized crop rect {x, y, w, h} within 0..1.`);
  }
  return normalizeIllustrationCropRect(value);
}

export function validateIllustrationOutfits(value: unknown): IllustrationOutfitSlot[] {
  if (!Array.isArray(value) || value.length > MAX_ILLUSTRATION_OUTFITS)
    throw profilesInvalid(`outfits must be an array of at most ${MAX_ILLUSTRATION_OUTFITS} slots.`);
  const ids = new Set<string>();
  const out: IllustrationOutfitSlot[] = [];
  for (const entry of value) {
    const slot = object(entry);
    if (
      Object.keys(slot).some(
        (key) =>
          ![
            'id',
            'label',
            'prompt',
            'parts',
            'referenceRef',
            'referenceImageId',
            'referenceCrop',
          ].includes(key)
      ) ||
      typeof slot.id !== 'string' ||
      !slot.id.trim() ||
      slot.id.length > 100 ||
      ids.has(slot.id) ||
      typeof slot.label !== 'string' ||
      !slot.label.trim() ||
      slot.label.length > MAX_ILLUSTRATION_OUTFIT_LABEL_CHARS ||
      typeof slot.prompt !== 'string' ||
      slot.prompt.length > MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS ||
      (slot.referenceRef !== undefined &&
        (typeof slot.referenceRef !== 'string' ||
          !slot.referenceRef.trim() ||
          slot.referenceRef.length > 300)) ||
      (slot.referenceImageId !== undefined &&
        (typeof slot.referenceImageId !== 'string' ||
          !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u.test(slot.referenceImageId)))
    ) {
      throw profilesInvalid('each outfit slot requires a unique id, label, and prompt.');
    }
    const legacyParts = validateLegacyOutfitParts(slot.parts);
    const referenceCrop = validateCropField(slot.referenceCrop, 'outfit referenceCrop');
    const prompt = promoteLegacyOutfitPrompt(
      slot.prompt,
      legacyParts,
      MAX_ILLUSTRATION_OUTFIT_PROMPT_CHARS
    );
    ids.add(slot.id);
    out.push({
      id: slot.id,
      label: slot.label.trim(),
      prompt,
      ...(typeof slot.referenceRef === 'string' && slot.referenceRef.trim()
        ? { referenceRef: slot.referenceRef.trim() }
        : {}),
      ...(typeof slot.referenceImageId === 'string'
        ? { referenceImageId: slot.referenceImageId }
        : {}),
      ...(referenceCrop ? { referenceCrop } : {}),
    });
  }
  return out;
}

export function validateIllustrationAppearanceProfiles(
  value: unknown
): IllustrationAppearanceProfile[] {
  if (!Array.isArray(value) || value.length > MAX_ILLUSTRATION_PROFILES)
    throw profilesInvalid(`expected an array of at most ${MAX_ILLUSTRATION_PROFILES} profiles.`);
  const ids = new Set<string>();
  const out: IllustrationAppearanceProfile[] = [];
  for (const entry of value) {
    const item = object(entry);
    if (
      Object.keys(item).some(
        (key) =>
          ![
            'id',
            'name',
            'gender',
            'appearance',
            'referenceImageId',
            'referenceCrop',
            'outfits',
            'activeOutfitId',
          ].includes(key)
      ) ||
      typeof item.id !== 'string' ||
      !item.id.trim() ||
      item.id.length > 100 ||
      ids.has(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.length > 200 ||
      (item.gender !== undefined &&
        (typeof item.gender !== 'string' ||
          !(ILLUSTRATION_CHARACTER_GENDERS as readonly string[]).includes(item.gender))) ||
      typeof item.appearance !== 'string' ||
      !item.appearance.trim() ||
      item.appearance.length > MAX_ILLUSTRATION_APPEARANCE_CHARS ||
      (item.referenceImageId !== undefined &&
        (typeof item.referenceImageId !== 'string' ||
          !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u.test(item.referenceImageId))) ||
      (item.activeOutfitId !== undefined &&
        (typeof item.activeOutfitId !== 'string' || item.activeOutfitId.length > 100))
    )
      throw profilesInvalid(
        'each profile holds a unique id, a name, an appearance and optional gender/referenceImageId/outfits within their limits.'
      );
    const referenceCrop = validateCropField(item.referenceCrop, 'referenceCrop');
    const outfits =
      item.outfits !== undefined ? validateIllustrationOutfits(item.outfits) : undefined;
    ids.add(item.id);
    const normalized = structuredClone(item) as IllustrationAppearanceProfile;
    if (referenceCrop) normalized.referenceCrop = referenceCrop;
    if (outfits !== undefined) normalized.outfits = outfits;
    out.push(normalized);
  }
  return out;
}

export const illustrationProfileNameKey = (name: string): string =>
  name.trim().normalize('NFKC').toLocaleLowerCase('en-US');

export function inheritIllustrationProfiles(
  defaults: IllustrationCharacterProfile[],
  overrides: IllustrationCharacterProfile[]
): IllustrationCharacterProfile[] {
  const ids = new Set(overrides.map((item) => item.id));
  const names = new Set(overrides.map((item) => illustrationProfileNameKey(item.name)));
  return [
    ...defaults.filter(
      (item) => !ids.has(item.id) && !names.has(illustrationProfileNameKey(item.name))
    ),
    ...overrides,
  ];
}

export function activeIllustrationReferenceKeys(
  references: readonly Pick<IllustrationReference, 'ref' | 'role'>[],
  profiles: readonly IllustrationCharacterProfile[]
): Set<string> {
  const keys = new Set(references.map(({ role, ref }) => `${role}:${ref}`));
  for (const profile of profiles) {
    if (profile.referenceRef) {
      keys.delete(`style:${profile.referenceRef}`);
      keys.add(`character:${profile.referenceRef}`);
    }
    const outfit = profile.outfits?.find((slot) => slot.id === profile.activeOutfitId);
    if (outfit?.referenceRef) keys.add(`outfit:${outfit.referenceRef}`);
  }
  return keys;
}

export type IllustrationSceneProfileContext = {
  sceneText: string;
  sourceText?: string;
  extraTexts?: (string | undefined)[];
  recentTexts?: string[];
  activeLoreTitles?: string[];
  visualCanonNames?: string[];
  translationTerms?: { source: string; target: string; note?: string }[];
  threshold?: number;
  maxSelected?: number;
};

const ASCII_WORD_RE = /^[a-z0-9]+$/u;
const NON_SLUG_ID_RE =
  /^(?:default:|chat:|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/iu;
const TOKEN_SPLIT_RE = /[\s·・•/|,()[\]{}「」『』<>'"`~!?:;._-]+/u;
const QUOTED_ALIAS_RE = /['"‘’“”「」『』]([^'"‘’“”「」『』]{2,24})['"‘’“”「」『』]/gu;
const MAX_SHARED_TOKEN_FREQ = 8;

const normalizeHaystack = (value: string): string =>
  value.normalize('NFKC').toLocaleLowerCase('en-US');

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function containsTerm(haystack: string, term: string): boolean {
  if (!haystack || !term) return false;
  if (ASCII_WORD_RE.test(term)) {
    return new RegExp(`(?<![a-z0-9])${escapeRegex(term)}(?![a-z0-9])`, 'u').test(haystack);
  }
  return haystack.includes(term);
}

function extractProfileMatchTokens(
  profile: Pick<IllustrationCharacterProfile, 'id' | 'name'>,
  aliasSources: string[]
): { fullKeys: string[]; tokens: string[] } {
  const fullKeys = new Set<string>();
  const tokens = new Set<string>();
  const addPhrase = (raw: string) => {
    const normalized = normalizeHaystack(raw).trim();
    if (!normalized) return;
    if (normalized.length >= 2) fullKeys.add(normalized);
    for (const part of normalized.split(TOKEN_SPLIT_RE)) {
      if (!part) continue;
      if (ASCII_WORD_RE.test(part)) {
        if (part.length >= 3) tokens.add(part);
      } else if (part.length >= 2) {
        tokens.add(part);
      }
    }
  };
  addPhrase(profile.name);
  for (const alias of aliasSources) addPhrase(alias);
  if (profile.id && !NON_SLUG_ID_RE.test(profile.id)) {
    for (const part of normalizeHaystack(profile.id).split(TOKEN_SPLIT_RE)) {
      if (ASCII_WORD_RE.test(part) && part.length >= 3) tokens.add(part);
    }
  }
  return { fullKeys: [...fullKeys], tokens: [...tokens] };
}

function matchStrength(
  haystack: string,
  fullKeys: string[],
  tokens: string[],
  tokenFreq: Map<string, number>
): number {
  if (!haystack) return 0;
  for (const phrase of fullKeys) {
    if (containsTerm(haystack, phrase)) return 1;
  }
  let best = 0;
  for (const token of tokens) {
    const freq = tokenFreq.get(token) ?? 1;
    if (freq > MAX_SHARED_TOKEN_FREQ) continue;
    if (containsTerm(haystack, token)) {
      const weight = freq === 1 ? 0.75 : Math.max(0.15, 0.4 / freq);
      if (weight > best) best = weight;
    }
  }
  return best;
}

export function selectIllustrationSceneProfiles<
  T extends Pick<IllustrationCharacterProfile, 'id' | 'name'>,
>(profiles: T[], context: IllustrationSceneProfileContext): T[] {
  const threshold = context.threshold ?? ILLUSTRATION_PROMPT_PROFILE_THRESHOLD;
  const maxSelected = context.maxSelected ?? threshold;
  if (profiles.length <= threshold) return profiles;

  const aliasesByTarget = new Map<string, string[]>();
  for (const term of context.translationTerms ?? []) {
    const targetKey = illustrationProfileNameKey(term.target);
    const sourceText = term.source.trim();
    if (!targetKey) continue;
    const list = aliasesByTarget.get(targetKey) ?? [];
    if (sourceText) list.push(sourceText);
    if (term.note) {
      for (const match of term.note.matchAll(QUOTED_ALIAS_RE)) {
        const alias = match[1]?.trim();
        if (alias) list.push(alias);
      }
    }
    if (list.length) aliasesByTarget.set(targetKey, list);
  }

  const primaryText = normalizeHaystack(
    [context.sceneText, ...(context.extraTexts ?? [])].filter(Boolean).join('\n')
  );
  const secondaryText = normalizeHaystack(context.sourceText ?? '');
  const recentText = normalizeHaystack((context.recentTexts ?? []).filter(Boolean).join('\n'));
  const activeLoreText = normalizeHaystack(
    (context.activeLoreTitles ?? []).filter(Boolean).join('\n')
  );
  const visualCanonSet = new Set(
    (context.visualCanonNames ?? []).map(illustrationProfileNameKey).filter(Boolean)
  );

  const prepared = profiles.map((profile) => {
    const nameKey = illustrationProfileNameKey(profile.name);
    const aliasSources = new Set<string>(aliasesByTarget.get(nameKey) ?? []);
    for (const part of nameKey.split(TOKEN_SPLIT_RE)) {
      if (part.length < 2) continue;
      for (const alias of aliasesByTarget.get(part) ?? []) aliasSources.add(alias);
    }
    return {
      nameKey,
      ...extractProfileMatchTokens(profile, [...aliasSources]),
    };
  });

  const tokenFreq = new Map<string, number>();
  for (const item of prepared) {
    for (const token of item.tokens) {
      tokenFreq.set(token, (tokenFreq.get(token) ?? 0) + 1);
    }
  }

  const scored: { index: number; score: number }[] = [];
  for (let index = 0; index < prepared.length; index++) {
    const { nameKey, fullKeys, tokens } = prepared[index]!;
    let score = 0;
    if (nameKey && visualCanonSet.has(nameKey)) score += 6;
    score += matchStrength(primaryText, fullKeys, tokens, tokenFreq) * 4;
    if (activeLoreText) score += matchStrength(activeLoreText, fullKeys, tokens, tokenFreq) * 3.5;
    if (secondaryText) score += matchStrength(secondaryText, fullKeys, tokens, tokenFreq) * 2;
    if (recentText) score += matchStrength(recentText, fullKeys, tokens, tokenFreq);
    if (score > 0) scored.push({ index, score });
  }

  if (scored.length <= maxSelected) return scored.map(({ index }) => profiles[index]!);
  const picked = scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maxSelected)
    .sort((a, b) => a.index - b.index);
  return picked.map(({ index }) => profiles[index]!);
}
