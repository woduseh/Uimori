import { MAX_ILLUSTRATION_APPEARANCE_CHARS } from '#contracts';
import {
  ILLUSTRATION_CHARACTER_GENDERS,
  illustrationProfileNameKey,
  inheritIllustrationProfiles,
  validateIllustrationOutfits,
  type IllustrationCharacterGender,
} from '../../core/illustration-profiles.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isValidIllustrationCropRect,
  normalizeIllustrationCropRect,
  type IllustrationCharacterProfile,
  type IllustrationCropRect,
} from '../../core/illustration.js';
import {
  chatOutfitResolver,
  frozenIllustrationReferences,
  illustrationReferences,
  updateIllustrationReferences,
} from '../illustration/illustration-settings.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

function effectiveReferences(
  store: Store,
  chatId: string,
  profiles: IllustrationCharacterProfile[]
) {
  return frozenIllustrationReferences(store, chatId).map(({ ref, role }) => ({
    ref,
    role,
    profileIds: profiles
      .filter((profile) => profile.referenceRef === ref)
      .map((profile) => profile.id),
  }));
}

export function readIllustrationProfiles(
  store: Store,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['offset', 'limit']);
  const offset = number(args.offset === undefined ? 0 : args.offset, 'offset', 0);
  const { revision, references, characterProfiles } = illustrationReferences(store, chatId);
  const limit = args.limit === undefined ? characterProfiles.length : number(args.limit, 'limit');
  return {
    chatId,
    revision,
    references,
    effectiveReferences: effectiveReferences(store, chatId, characterProfiles),
    characterProfiles: characterProfiles.slice(offset, offset + limit),
    total: characterProfiles.length,
    nextOffset: offset + limit < characterProfiles.length ? offset + limit : null,
  };
}

function parseGender(
  value: unknown,
  previous?: IllustrationCharacterGender
): IllustrationCharacterGender | undefined {
  if (value === undefined) return previous;
  if (value === null || value === '') return undefined;
  if (
    typeof value === 'string' &&
    (ILLUSTRATION_CHARACTER_GENDERS as readonly string[]).includes(value)
  ) {
    return value as IllustrationCharacterGender;
  }
  throw new HttpError(400, 'Invalid character gender (expected girl, boy, or other)');
}

function parseCropRect(
  value: unknown,
  previous?: IllustrationCropRect
): IllustrationCropRect | undefined {
  if (value === undefined) return previous;
  if (value === null) return undefined;
  if (!isValidIllustrationCropRect(value)) {
    throw new HttpError(400, 'Invalid referenceCrop (expected normalized {x, y, w, h} in 0..1)');
  }
  return normalizeIllustrationCropRect(value);
}

function editedProfile(args: Record<string, unknown>, previous?: IllustrationCharacterProfile) {
  const profile: IllustrationCharacterProfile = {
    id: previous?.id ?? randomUUID(),
    name: text(args.name === undefined ? previous?.name : args.name, 'character name', 200),
    appearance: text(
      args.appearance === undefined ? previous?.appearance : args.appearance,
      'character appearance',
      MAX_ILLUSTRATION_APPEARANCE_CHARS
    ),
  };
  const gender = parseGender(args.gender, previous?.gender);
  if (gender) profile.gender = gender;

  const ref = args.referenceRef === undefined ? previous?.referenceRef : args.referenceRef;
  if (ref !== undefined && ref !== null) {
    profile.referenceRef = text(ref, 'character reference', 300);
    const crop = parseCropRect(
      args.referenceCrop,
      args.referenceRef === undefined || args.referenceRef === previous?.referenceRef
        ? previous?.referenceCrop
        : undefined
    );
    if (crop) profile.referenceCrop = crop;
  }

  const usedPreviousOutfitIds = new Set<string>();
  const outfits =
    args.outfits === undefined
      ? previous?.outfits
      : args.outfits === null
        ? undefined
        : validateIllustrationOutfits(
            Array.isArray(args.outfits)
              ? args.outfits.map((entry) => {
                  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
                  const slot = { ...(entry as Record<string, unknown>) };
                  if (slot.referenceCrop === null) delete slot.referenceCrop;
                  if (typeof slot.id === 'string' && slot.id.trim()) {
                    usedPreviousOutfitIds.add(slot.id.trim());
                    return slot;
                  }
                  const normalizedLabel =
                    typeof slot.label === 'string' ? slot.label.trim().toLowerCase() : '';
                  const matched = normalizedLabel
                    ? previous?.outfits?.find(
                        (prev) =>
                          !usedPreviousOutfitIds.has(prev.id) &&
                          prev.label.trim().toLowerCase() === normalizedLabel
                      )
                    : undefined;
                  if (matched) {
                    usedPreviousOutfitIds.add(matched.id);
                    return { ...slot, id: matched.id };
                  }
                  return { ...slot, id: `outfit-${randomUUID().slice(0, 8)}` };
                })
              : args.outfits
          );
  if (outfits?.length) profile.outfits = outfits;

  const rawActiveOutfitId =
    args.activeOutfitId === undefined ? previous?.activeOutfitId : args.activeOutfitId;
  if (rawActiveOutfitId !== undefined && rawActiveOutfitId !== null && rawActiveOutfitId !== '') {
    const activeOutfitId = text(rawActiveOutfitId, 'active outfit id', 100);
    if (profile.outfits?.some((slot) => slot.id === activeOutfitId)) {
      profile.activeOutfitId = activeOutfitId;
    } else if (args.activeOutfitId !== undefined) {
      throw new HttpError(400, `Unknown activeOutfitId "${activeOutfitId}" in profile outfits`);
    }
  }

  return profile;
}

export function saveIllustrationProfiles(
  store: Store,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['expectedRevision', 'profiles']);
  const explicitExpected =
    args.expectedRevision === undefined
      ? undefined
      : number(args.expectedRevision, 'reference revision', 0);
  if (!Array.isArray(args.profiles) || !args.profiles.length || args.profiles.length > 32)
    throw new HttpError(400, 'Supply one to 32 illustration profiles.');
  return store.transaction(() => {
    const current = illustrationReferences(store, chatId);
    if (explicitExpected !== undefined && current.revision !== explicitExpected)
      throw new HttpError(409, 'Illustration profiles changed. Read them again before saving.');
    const next = new Map(current.chatCharacterProfiles.map((profile) => [profile.id, profile]));
    const effective = new Map(current.characterProfiles.map((profile) => [profile.id, profile]));
    const resolveOutfit = chatOutfitResolver(store, chatId);
    const seen = new Set<string>();
    const profiles = (args.profiles as unknown[]).map((entry) => {
      const edit = record(entry);
      fields(edit, [
        'profileId',
        'id',
        'name',
        'gender',
        'appearance',
        'referenceRef',
        'referenceCrop',
        'outfits',
        'activeOutfitId',
      ]);
      const rawId = edit.profileId ?? edit.id;
      const id = rawId === undefined ? undefined : text(rawId, 'profile ID', 100);
      const previous = id
        ? effective.get(id)
        : typeof edit.name === 'string'
          ? [...effective.values()].find(
              (item) =>
                illustrationProfileNameKey(item.name) ===
                illustrationProfileNameKey(edit.name as string)
            )
          : undefined;
      if (id && !previous) throw new HttpError(404, 'Unknown illustration profile');
      const profile = editedProfile(edit, previous);
      if (edit.outfits && profile.outfits) {
        profile.outfits = profile.outfits.map((slot) => resolveOutfit(slot));
      }
      if (seen.has(profile.id)) throw new HttpError(400, 'Duplicate illustration profile ID');
      seen.add(profile.id);
      if (!isDeepStrictEqual(previous, profile)) next.set(profile.id, profile);
      effective.set(profile.id, profile);
      return {
        profileId: profile.id,
        name: profile.name,
        gender: profile.gender ?? null,
        referenceRef: profile.referenceRef ?? null,
        activeOutfitId: profile.activeOutfitId ?? null,
        outfitCount: profile.outfits?.length ?? 0,
        changed: !isDeepStrictEqual(previous, profile),
      };
    });
    const changed = profiles.some((item) => item.changed);
    const revision = changed
      ? updateIllustrationReferences(store, chatId, {
          ...(explicitExpected !== undefined ? { expectedRevision: explicitExpected } : {}),
          references: current.references,
          chatCharacterProfiles: [...next.values()],
        }).revision
      : current.revision;
    return {
      chatId,
      revision,
      profiles,
      changed,
      effectiveReferences: effectiveReferences(
        store,
        chatId,
        inheritIllustrationProfiles(current.defaultCharacterProfiles, [...next.values()])
      ),
    };
  });
}
