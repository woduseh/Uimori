import {
  OUTFIT_PARTS,
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  type IllustrationCropRect,
  type IllustrationOutfitParts,
} from './illustration-compiler.js';
import type { IllustrationCharacterProfile, IllustrationOutfitSlot } from './illustration.js';
import { ValidationError } from './validation-error.js';

export const ILLUSTRATION_CHARACTER_GENDERS = ['girl', 'boy', 'other'] as const;
export type IllustrationCharacterGender = (typeof ILLUSTRATION_CHARACTER_GENDERS)[number];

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
export function readIllustrationAppearanceProfiles(
  card: Record<string, unknown>
): IllustrationAppearanceProfile[] {
  return (illustrationProfilesValue(card) as IllustrationAppearanceProfile[] | undefined) ?? [];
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
function validateOutfitParts(value: unknown): IllustrationOutfitParts | undefined {
  if (value === undefined) return undefined;
  const raw = object(value);
  if (Object.keys(raw).some((key) => !(OUTFIT_PARTS as readonly string[]).includes(key))) {
    throw profilesInvalid('outfit parts only allow head, top, bottom, legs, and feet.');
  }
  const parts: IllustrationOutfitParts = {};
  for (const part of OUTFIT_PARTS) {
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
  if (!Array.isArray(value) || value.length > 16)
    throw profilesInvalid('outfits must be an array of at most 16 slots.');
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
      slot.label.length > 100 ||
      typeof slot.prompt !== 'string' ||
      slot.prompt.length > 2_000 ||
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
    const parts = validateOutfitParts(slot.parts);
    const referenceCrop = validateCropField(slot.referenceCrop, 'outfit referenceCrop');
    ids.add(slot.id);
    out.push({
      id: slot.id,
      label: slot.label.trim(),
      prompt: slot.prompt.trim(),
      ...(parts ? { parts } : {}),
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
  if (!Array.isArray(value) || value.length > 32)
    throw profilesInvalid('expected an array of at most 32 profiles.');
  const ids = new Set<string>();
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
      item.appearance.length > 4_000 ||
      (item.referenceImageId !== undefined &&
        (typeof item.referenceImageId !== 'string' ||
          !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/u.test(item.referenceImageId))) ||
      (item.activeOutfitId !== undefined &&
        (typeof item.activeOutfitId !== 'string' || item.activeOutfitId.length > 100))
    )
      throw profilesInvalid(
        'each profile holds a unique id, a name, an appearance and optional gender/referenceImageId/outfits within their limits.'
      );
    validateCropField(item.referenceCrop, 'referenceCrop');
    if (item.outfits !== undefined) validateIllustrationOutfits(item.outfits);
    ids.add(item.id);
  }
  return structuredClone(value) as IllustrationAppearanceProfile[];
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
