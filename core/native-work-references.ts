import {
  type NativeVisualAsset,
  type NativeVisualPresetActor,
  type NativeWork,
} from './native-work-model.js';
import type { VisibilityRule } from './narrative-entities.js';

export function remapNativeWorkEntityIds(
  work: NativeWork,
  entityIdMap: ReadonlyMap<string, string>,
  epistemicIdMap?: ReadonlyMap<string, string>
): NativeWork {
  const mapId = (id: string) => entityIdMap.get(id) ?? id;
  const mapEpistemicId = (id: string) => epistemicIdMap?.get(id) ?? id;
  const mapList = (ids: readonly string[]) => [...new Set(ids.map(mapId))];
  const next = structuredClone(work);
  next.defaultCastIds = mapList(next.defaultCastIds);
  next.protagonistIds = mapList(next.protagonistIds);
  if (next.defaultLocationId !== undefined) next.defaultLocationId = mapId(next.defaultLocationId);
  if (next.policy?.perspective?.focalEntityId !== undefined) {
    next.policy.perspective.focalEntityId = mapId(next.policy.perspective.focalEntityId);
  }
  for (const { staging } of next.openings) {
    if (!staging) continue;
    if (staging.focalEntityId !== undefined) staging.focalEntityId = mapId(staging.focalEntityId);
    if (staging.presentIds !== undefined) staging.presentIds = mapList(staging.presentIds);
    if (staging.absentIds !== undefined) staging.absentIds = mapList(staging.absentIds);
    if (staging.locationId !== undefined) staging.locationId = mapId(staging.locationId);
  }
  const remapVisibility = (item: { visibility?: VisibilityRule }) => {
    const rule = item.visibility;
    if (rule?.kind === 'known-by') {
      rule.entityIds = mapList(rule.entityIds);
    } else if (rule?.kind === 'requires-secret') {
      rule.secretId = mapEpistemicId(rule.secretId);
    }
  };
  for (const doc of next.documents ?? []) {
    if (doc.entityIds) doc.entityIds = mapList(doc.entityIds);
    remapVisibility(doc);
  }
  for (const asset of Object.values(next.visuals?.assets ?? {})) {
    if (asset.entityId !== undefined) asset.entityId = mapId(asset.entityId);
    if (asset.locationId !== undefined) asset.locationId = mapId(asset.locationId);
    remapVisibility(asset);
  }
  if (next.visuals?.presets) {
    for (const preset of Object.values(next.visuals.presets)) {
      if (preset.focusEntityId !== undefined) preset.focusEntityId = mapId(preset.focusEntityId);
      if (preset.actors) {
        preset.actors = preset.actors.map((actor) => ({
          ...actor,
          ...(actor.entityId !== undefined ? { entityId: mapId(actor.entityId) } : {}),
        }));
      }
    }
  }
  return next;
}

export function pruneNativeWorkEntityId(
  work: NativeWork,
  entityId: string
): { work: NativeWork; changed: boolean } {
  return pruneNativeWorkGraphReferences(work, new Set([entityId]), new Set());
}

export function pruneNativeWorkEpistemicId(
  work: NativeWork,
  epistemicId: string
): { work: NativeWork; changed: boolean } {
  return pruneNativeWorkGraphReferences(work, new Set(), new Set([epistemicId]));
}

// A document, visual or voice seed must stay private when its last reader or
// required secret disappears. Preserve the original object for untouched rules.
export function pruneVisibilityReferences(
  rule: VisibilityRule,
  entityIds: ReadonlySet<string>,
  epistemicIds: ReadonlySet<string>
): VisibilityRule {
  if (rule.kind === 'requires-secret' && epistemicIds.has(rule.secretId))
    return { kind: 'author-only' };
  if (rule.kind !== 'known-by' || !rule.entityIds.some((id) => entityIds.has(id))) return rule;
  const remaining = rule.entityIds.filter((id) => !entityIds.has(id));
  return remaining.length ? { kind: 'known-by', entityIds: remaining } : { kind: 'author-only' };
}

export function pruneNativeWorkGraphReferences(
  work: NativeWork,
  entityIds: ReadonlySet<string>,
  epistemicIds: ReadonlySet<string>
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const next = structuredClone(work);
  const filterList = (list: string[]): string[] => {
    if (!list.some((id) => entityIds.has(id))) return list;
    changed = true;
    return list.filter((id) => !entityIds.has(id));
  };
  const pruneVisibility = (item: { visibility?: VisibilityRule }) => {
    if (!item.visibility) return;
    const rule = pruneVisibilityReferences(item.visibility, entityIds, epistemicIds);
    if (rule === item.visibility) return;
    item.visibility = rule;
    changed = true;
  };
  next.defaultCastIds = filterList(next.defaultCastIds);
  next.protagonistIds = filterList(next.protagonistIds);
  if (next.defaultLocationId && entityIds.has(next.defaultLocationId)) {
    delete next.defaultLocationId;
    changed = true;
  }
  if (
    next.policy?.perspective?.focalEntityId &&
    entityIds.has(next.policy.perspective.focalEntityId)
  ) {
    delete next.policy.perspective.focalEntityId;
    if (!Object.keys(next.policy.perspective).length) delete next.policy.perspective;
    if (!Object.keys(next.policy).length) delete next.policy;
    changed = true;
  }
  for (const { staging } of next.openings) {
    if (!staging) continue;
    if (staging.focalEntityId && entityIds.has(staging.focalEntityId)) {
      delete staging.focalEntityId;
      changed = true;
    }
    if (staging.locationId && entityIds.has(staging.locationId)) {
      delete staging.locationId;
      changed = true;
    }
    if (staging.presentIds) staging.presentIds = filterList(staging.presentIds);
    if (staging.absentIds) staging.absentIds = filterList(staging.absentIds);
  }
  for (const doc of next.documents ?? []) {
    if (doc.entityIds?.length) {
      const remaining = filterList(doc.entityIds);
      if (remaining.length) doc.entityIds = remaining;
      else delete doc.entityIds;
    }
    pruneVisibility(doc);
  }
  for (const asset of Object.values(next.visuals?.assets ?? {})) {
    if (asset.entityId && entityIds.has(asset.entityId)) {
      delete asset.entityId;
      changed = true;
    }
    if (asset.locationId && entityIds.has(asset.locationId)) {
      delete asset.locationId;
      changed = true;
    }
    pruneVisibility(asset);
  }
  for (const preset of Object.values(next.visuals?.presets ?? {})) {
    if (preset.focusEntityId && entityIds.has(preset.focusEntityId)) {
      delete preset.focusEntityId;
      changed = true;
    }
    for (const actor of preset.actors ?? []) {
      if (!actor.entityId || !entityIds.has(actor.entityId)) continue;
      delete actor.entityId;
      changed = true;
    }
  }
  return { work: next, changed };
}

export function pruneNativeWorkImageId(
  work: NativeWork,
  imageId: string
): { work: NativeWork; changed: boolean } {
  let changed = false;
  const next = structuredClone(work);
  const remainingImages = next.images.filter((image) => image.id !== imageId);
  if (remainingImages.length !== next.images.length) {
    next.images = remainingImages;
    changed = true;
  }
  if (next.portraitImageId === imageId) {
    delete next.portraitImageId;
    changed = true;
  }
  for (const opening of next.openings) {
    if (opening.card?.coverImageId !== imageId) continue;
    changed = true;
    const { coverImageId: _removed, ...card } = opening.card;
    if (Object.keys(card).length) opening.card = card;
    else delete opening.card;
  }
  if (next.visuals) {
    if (next.visuals.assets && Object.hasOwn(next.visuals.assets, imageId)) {
      delete next.visuals.assets[imageId];
      if (Object.keys(next.visuals.assets).length === 0) delete next.visuals.assets;
      changed = true;
    }
    if (next.visuals.presets) {
      for (const preset of Object.values(next.visuals.presets)) {
        if (preset.backdropImageId === imageId) {
          delete preset.backdropImageId;
          changed = true;
        }
        if (preset.actors?.length) {
          const originalActors = preset.actors;
          let nextFocusIndex = preset.focusIndex;
          const nextActors: NativeVisualPresetActor[] = [];
          for (let i = 0; i < originalActors.length; i++) {
            const actor = originalActors[i]!;
            if (actor.imageId === imageId) {
              changed = true;
              if (nextFocusIndex !== undefined) {
                if (i === preset.focusIndex) nextFocusIndex = undefined;
                else if (i < preset.focusIndex!) nextFocusIndex--;
              }
            } else {
              nextActors.push(actor);
            }
          }
          if (nextActors.length !== originalActors.length) {
            if (nextActors.length > 0) {
              preset.actors = nextActors;
              if (nextFocusIndex !== undefined) preset.focusIndex = nextFocusIndex;
              else delete preset.focusIndex;
            } else {
              delete preset.actors;
              delete preset.focusIndex;
            }
          }
        }
      }
    }
    if (Object.keys(next.visuals).length === 0) {
      delete next.visuals;
    }
  }
  return { work: next, changed };
}

export function remapNativeWorkImageIds(
  work: NativeWork,
  imageIdMap: ReadonlyMap<string, string>
): NativeWork {
  const mapId = (id: string) => imageIdMap.get(id) ?? id;
  const next = structuredClone(work);
  next.images = next.images.map((image) => ({ ...image, id: mapId(image.id) }));
  if (next.portraitImageId !== undefined) {
    next.portraitImageId = mapId(next.portraitImageId);
  }
  next.openings = next.openings.map((opening) => {
    if (opening.card?.coverImageId === undefined) return opening;
    return {
      ...opening,
      card: {
        ...opening.card,
        coverImageId: mapId(opening.card.coverImageId),
      },
    };
  });
  if (next.visuals?.assets) {
    const remappedAssets: Record<string, NativeVisualAsset> = {};
    for (const [id, asset] of Object.entries(next.visuals.assets)) {
      remappedAssets[mapId(id)] = asset;
    }
    next.visuals.assets = remappedAssets;
  }
  if (next.visuals?.presets) {
    for (const preset of Object.values(next.visuals.presets)) {
      if (preset.backdropImageId !== undefined) {
        preset.backdropImageId = mapId(preset.backdropImageId);
      }
      if (preset.actors) {
        preset.actors = preset.actors.map((actor) => ({
          ...actor,
          imageId: mapId(actor.imageId),
        }));
      }
    }
  }
  return next;
}
