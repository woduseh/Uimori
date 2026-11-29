import {
  illustrationProfileNameKey,
  inheritIllustrationProfiles,
} from '../../core/illustration-profiles.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type IllustrationCharacterProfile } from '../../core/illustration.js';
import {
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

function editedProfile(args: Record<string, unknown>, previous?: IllustrationCharacterProfile) {
  const profile: IllustrationCharacterProfile = {
    id: previous?.id ?? randomUUID(),
    name: text(args.name === undefined ? previous?.name : args.name, 'character name', 200),
    appearance: text(
      args.appearance === undefined ? previous?.appearance : args.appearance,
      'character appearance',
      2000
    ),
  };
  const ref = args.referenceRef === undefined ? previous?.referenceRef : args.referenceRef;
  if (ref !== undefined && ref !== null)
    profile.referenceRef = text(ref, 'character reference', 300);
  return profile;
}

export function saveIllustrationProfiles(
  store: Store,
  chatId: string,
  args: Record<string, unknown>
) {
  fields(args, ['expectedRevision', 'profiles']);
  const expectedRevision = number(args.expectedRevision, 'reference revision', 0);
  if (!Array.isArray(args.profiles) || !args.profiles.length || args.profiles.length > 32)
    throw new HttpError(400, 'Supply one to 32 illustration profiles.');
  const current = illustrationReferences(store, chatId);
  if (current.revision !== expectedRevision)
    throw new HttpError(409, 'Illustration profiles changed. Read them again before saving.');
  const next = new Map(current.chatCharacterProfiles.map((profile) => [profile.id, profile]));
  const effective = new Map(current.characterProfiles.map((profile) => [profile.id, profile]));
  const seen = new Set<string>();
  const profiles = args.profiles.map((entry) => {
    const edit = record(entry);
    fields(edit, ['profileId', 'name', 'appearance', 'referenceRef']);
    const id = edit.profileId === undefined ? undefined : text(edit.profileId, 'profile ID', 100);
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
    if (seen.has(profile.id)) throw new HttpError(400, 'Duplicate illustration profile ID');
    seen.add(profile.id);
    if (!isDeepStrictEqual(previous, profile)) next.set(profile.id, profile);
    effective.set(profile.id, profile);
    return {
      profileId: profile.id,
      name: profile.name,
      referenceRef: profile.referenceRef ?? null,
      changed: !isDeepStrictEqual(previous, profile),
    };
  });
  const changed = profiles.some((item) => item.changed);
  const revision = changed
    ? updateIllustrationReferences(store, chatId, {
        expectedRevision,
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
}
