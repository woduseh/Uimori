import type { NarrativeEntity } from '../../core/narrative-entities.js';

export type OutfitResolvableEntity = Omit<
  Pick<NarrativeEntity, 'id' | 'kind' | 'slug' | 'name' | 'aliases' | 'projection'>,
  'aliases'
> & {
  aliases: readonly string[];
};

export function normalizeOutfitRef(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

export function findEntityForOutfit<T extends OutfitResolvableEntity>(
  entities: readonly T[],
  rawRef: string
): T | undefined {
  const trimmed = rawRef.trim();
  if (!trimmed) return undefined;
  const needle = normalizeOutfitRef(trimmed);
  const matches = (entity: T) =>
    entity.id === trimmed ||
    normalizeOutfitRef(entity.slug) === needle ||
    normalizeOutfitRef(entity.name) === needle ||
    entity.aliases.some((alias) => normalizeOutfitRef(alias) === needle);
  return (
    entities.find((entity) => entity.kind === 'character' && matches(entity)) ??
    entities.find(matches)
  );
}

export function resolveCanonicalOutfitValue(
  entity: OutfitResolvableEntity | undefined,
  rawOutfit: string
): string {
  const outfits = entity?.projection?.illustration?.outfits;
  if (!outfits?.length) return rawOutfit;
  const needle = normalizeOutfitRef(rawOutfit);
  const matched = outfits.find(
    (outfit) => outfit.id === rawOutfit || normalizeOutfitRef(outfit.name) === needle
  );
  return matched ? matched.id : rawOutfit;
}

/** @deprecated 1.x compatibility helper for pruning legacy slug/name/alias outfit keys (v2.0 removal). */
export function collectLegacyOutfitKeysForEntity(
  entity: OutfitResolvableEntity,
  existingKeys: readonly string[]
): string[] {
  const normalizedCandidates = new Set<string>();
  if (entity.slug.trim()) normalizedCandidates.add(normalizeOutfitRef(entity.slug));
  if (entity.name.trim()) normalizedCandidates.add(normalizeOutfitRef(entity.name));
  for (const alias of entity.aliases) {
    if (alias.trim()) normalizedCandidates.add(normalizeOutfitRef(alias));
  }
  const stale: string[] = [];
  for (const key of existingKeys) {
    if (key === entity.id) continue;
    if (normalizedCandidates.has(normalizeOutfitRef(key))) {
      stale.push(key);
    }
  }
  return stale;
}

export function resolveOutfitMapForVisibleEntities(
  rawOutfits: unknown,
  visibleEntities: readonly OutfitResolvableEntity[]
): {
  stateOutfitByEntity: Record<string, string>;
  stateOutfitLabels: string[];
} {
  const stateOutfitByEntity: Record<string, string> = {};
  const stateOutfitLabels: string[] = [];
  if (!rawOutfits || typeof rawOutfits !== 'object' || Array.isArray(rawOutfits)) {
    return { stateOutfitByEntity, stateOutfitLabels };
  }

  const entries: [string, string][] = [];
  for (const [rawEntityKey, rawOutfit] of Object.entries(rawOutfits as Record<string, unknown>)) {
    if (typeof rawOutfit !== 'string' || !rawOutfit.trim()) continue;
    entries.push([rawEntityKey, rawOutfit.trim()]);
  }
  if (!entries.length) return { stateOutfitByEntity, stateOutfitLabels };

  const entityById = new Map(visibleEntities.map((entity) => [entity.id, entity]));
  const matchedEntities: OutfitResolvableEntity[] = [];

  // Pass 1: exact canonical entity.id keys always win over legacy slug/name/alias keys.
  for (const [rawEntityKey, outfit] of entries) {
    const exact = entityById.get(rawEntityKey);
    if (!exact) continue;
    if (stateOutfitByEntity[exact.id] === undefined) {
      matchedEntities.push(exact);
    }
    stateOutfitByEntity[exact.id] = outfit;
  }

  // @deprecated Pass 2 (1.x compat; v2.0 removal): legacy slug/name/alias keys fill only entities not resolved by canonical ID.
  for (const [rawEntityKey, outfit] of entries) {
    if (entityById.has(rawEntityKey)) continue;
    const matched = findEntityForOutfit(visibleEntities, rawEntityKey);
    if (!matched || stateOutfitByEntity[matched.id] !== undefined) continue;
    stateOutfitByEntity[matched.id] = outfit;
    matchedEntities.push(matched);
  }

  for (const entity of matchedEntities) {
    const outfit = stateOutfitByEntity[entity.id];
    if (outfit) stateOutfitLabels.push(`${entity.name}: ${outfit}`);
  }

  return { stateOutfitByEntity, stateOutfitLabels };
}
