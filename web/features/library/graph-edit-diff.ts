import type { EntityProjectionPatch } from '#contracts';
import type {
  NarrativeEntity,
  NarrativeRelation,
  NarrativeEpistemic,
  VoiceProfile,
} from '../../../core/narrative-entities.js';

export function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => stableEqual(item, b[index]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(recB, key) && stableEqual(recA[key], recB[key]));
  }
  return false;
}

// Leave fields the author did not edit to the current saved row.
export function diffGraphFields<T extends object>(base: T, candidate: T): Partial<T> {
  const patch: Partial<T> = {};
  for (const key of Object.keys(candidate) as (keyof T)[]) {
    if (!stableEqual(base[key], candidate[key])) patch[key] = candidate[key];
  }
  return patch;
}

type RowMetadata = 'contentId' | 'id' | 'updatedAt';
export type EntityPatchCandidate = Omit<NarrativeEntity, RowMetadata | 'sortOrder'>;
export type RelationPatchCandidate = Omit<NarrativeRelation, RowMetadata>;
export type EpistemicPatchCandidate = Omit<NarrativeEpistemic, RowMetadata | 'holders'>;

type EntityPatch = Partial<Omit<EntityPatchCandidate, 'projection'>> & {
  projection?: EntityProjectionPatch;
};

// The form omits blank fields. Send just the changes, including explicit clears.
function sectionPatch<T extends object>(
  base: T | undefined,
  candidate: T | undefined,
  empty: Required<T>
): Partial<T> | undefined {
  const patch = diffGraphFields<T>({ ...empty, ...base }, { ...empty, ...candidate });
  return Object.keys(patch).length ? patch : undefined;
}

export function diffEntityPatch(
  base: NarrativeEntity,
  candidate: EntityPatchCandidate
): EntityPatch {
  const { voiceProfile, projection, ...fields } = candidate;
  const patch: EntityPatch = diffGraphFields<typeof fields>(base, fields);
  const voice = sectionPatch<VoiceProfile>(base.voiceProfile, voiceProfile, {
    baselineMd: '',
    interiorityMd: '',
    addressFormsMd: '',
    avoidanceMd: '',
  });
  if (voice) patch.voiceProfile = voice;

  const changes: EntityProjectionPatch = {};
  const translation = sectionPatch<NonNullable<EntityProjectionPatch['translation']>>(
    base.projection.translation,
    projection.translation,
    { sourceTerm: '', targetTerm: '', note: '', registerMd: '' }
  );
  const illustration = sectionPatch<NonNullable<EntityProjectionPatch['illustration']>>(
    base.projection.illustration,
    projection.illustration,
    {
      appearanceMd: '',
      gender: '',
      referenceImageId: null,
      referenceCrop: null,
      activeOutfitId: null,
      outfits: [],
    }
  );
  const storyUi = sectionPatch<NonNullable<EntityProjectionPatch['storyUi']>>(
    base.projection.storyUi,
    projection.storyUi,
    { assetAliases: [] }
  );
  if (translation) changes.translation = translation;
  if (illustration) changes.illustration = illustration;
  if (storyUi) changes.storyUi = storyUi;
  if (Object.keys(changes).length) patch.projection = changes;
  return patch;
}

export function upsertGraphItem<T extends { id: string }>(items: readonly T[], next: T): T[] {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) return [...items, next];
  return items.map((item, i) => (i === index ? next : item));
}
