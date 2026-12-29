import {
  contentImages,
  contentPortraitImageId,
  isNativePersonaContent,
  isNativeWorkContent,
  type AnyNativeContent,
} from '../../core/content-model.js';
import {
  collectProjectionImageIds,
  type PortableNarrativeGraph,
} from '../../core/narrative-entities.js';
import { remapNativeWorkImageIds, type NativeVisualAsset } from '../../core/native-work.js';
import type { PackageImage } from '../../core/package-images.js';
import {
  editableResource,
  type NativeModuleContentEditModel,
  type NativePersonaContentEditModel,
  type NativeWorkContentEditModel,
} from '../../core/resource-editing.js';
import { HelperToolError } from '../app-errors.js';
import { exportPortableNarrativeGraph } from '../library/narrative-graph-store.js';
import { saveResource } from '../library/resource-service.js';
import { text } from '../request-validation.js';
import type { Store } from '../store.js';
import { createVisualAssetResolver, normalizeAssetSlug } from './helper-asset-model.js';

function renameProjectionImages(
  store: Store,
  contentId: string,
  graph: PortableNarrativeGraph,
  renames: ReadonlyMap<string, string>
) {
  const now = new Date().toISOString();
  const update = store.db.prepare(
    'UPDATE narrative_entities SET projection_json=?, updated_at=? WHERE content_id=? AND id=?'
  );
  const mapId = (id: string) => renames.get(id) ?? id;
  for (const { id, projection } of graph.entities) {
    if (!collectProjectionImageIds(projection).some((imageId) => renames.has(imageId))) continue;
    const next = structuredClone(projection);
    if (next.illustration?.referenceImageId)
      next.illustration.referenceImageId = mapId(next.illustration.referenceImageId);
    for (const outfit of next.illustration?.outfits ?? []) {
      if (outfit.referenceImageId) outfit.referenceImageId = mapId(outfit.referenceImageId);
    }
    for (const alias of next.storyUi?.assetAliases ?? []) alias.imageId = mapId(alias.imageId);
    update.run(JSON.stringify(next), now, contentId, id);
  }
}

function applyPackageImageMetadataUpdate(
  images: PackageImage[],
  raw: Record<string, unknown>,
  scopeLabel: 'work' | 'content'
) {
  const imageId = text(raw.imageId, 'image ID', 200);
  const idx = images.findIndex((img) => img.id === imageId);
  if (idx < 0) {
    throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT', `Image ${imageId} not found.`);
  }
  const current = images[idx]!;
  let nextId = current.id;
  if (raw.newImageId !== undefined) {
    const usedByOthers = new Set(images.filter((_, i) => i !== idx).map((img) => img.id));
    const candidate = normalizeAssetSlug(raw.newImageId, undefined, 'image', usedByOthers);
    if (usedByOthers.has(candidate)) {
      throw new HelperToolError(
        409,
        'INVALID_ARGUMENTS',
        `Image ID ${candidate} already exists in this ${scopeLabel}.`
      );
    }
    nextId = candidate;
  }

  const allowedUse =
    raw.allowedUse !== undefined
      ? (() => {
          if (
            raw.allowedUse !== 'profile' &&
            raw.allowedUse !== 'inline' &&
            raw.allowedUse !== 'both'
          ) {
            throw new HelperToolError(
              400,
              'INVALID_ARGUMENTS',
              'allowedUse must be profile, inline, or both.'
            );
          }
          return raw.allowedUse;
        })()
      : current.allowedUse;

  images[idx] = {
    ...current,
    id: nextId,
    ...(raw.title !== undefined ? { title: text(raw.title, 'image title', 200) } : {}),
    ...(raw.description !== undefined
      ? { description: text(raw.description, 'image description', 2000, true) }
      : {}),
    allowedUse,
  };

  return { index: idx, imageId, nextId };
}
export function updateNativeContentImageMetadataInTransaction(
  store: Store,
  content: AnyNativeContent,
  expectedRevision: number | undefined,
  rawUpdates: readonly Record<string, unknown>[]
) {
  const model = editableResource('content', content) as
    | NativeWorkContentEditModel
    | NativePersonaContentEditModel
    | NativeModuleContentEditModel;
  const original = contentImages(content);
  const images = [...original];
  let portraitImageId = contentPortraitImageId(content);
  const graph = exportPortableNarrativeGraph(store.db, content.id) ?? null;
  const visualAssets: Record<string, NativeVisualAsset> = isNativeWorkContent(model)
    ? { ...model.work.visuals?.assets }
    : {};
  let resolveVisual: ReturnType<typeof createVisualAssetResolver> | undefined;
  let visualsChanged = false;

  // IDs can be renamed again or swapped via a temporary name. Track edits in order
  // but keep references keyed to the original image slot until all names are final.
  for (const raw of rawUpdates) {
    const { index, imageId, nextId } = applyPackageImageMetadataUpdate(
      images,
      raw,
      isNativeWorkContent(model) ? 'work' : 'content'
    );
    if (portraitImageId === imageId) portraitImageId = nextId;
    if (raw.setAsPortrait === true) portraitImageId = nextId;
    else if (raw.setAsPortrait === false && portraitImageId === nextId) portraitImageId = undefined;
    if (!isNativeWorkContent(model) || raw.visualAsset === undefined) continue;
    const originalId = original[index]!.id;
    if (raw.visualAsset === null) {
      if (visualAssets[originalId]) {
        delete visualAssets[originalId];
        visualsChanged = true;
      }
    } else if (typeof raw.visualAsset === 'object' && !Array.isArray(raw.visualAsset)) {
      resolveVisual ??= createVisualAssetResolver(graph);
      visualAssets[originalId] = resolveVisual(raw.visualAsset as Record<string, unknown>);
      visualsChanged = true;
    } else {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'visualAsset must be an object or null');
    }
  }
  const renames = new Map<string, string>();
  for (const [index, image] of images.entries()) {
    const before = original[index]!.id;
    if (before !== image.id) renames.set(before, image.id);
  }
  if (isNativeWorkContent(model)) {
    let work = model.work;
    if (visualsChanged) {
      const visuals = { ...work.visuals };
      if (Object.keys(visualAssets).length) visuals.assets = visualAssets;
      else delete visuals.assets;
      work = {
        ...work,
        visuals: Object.values(visuals).some((value) => value !== undefined) ? visuals : undefined,
      };
    }
    if (renames.size) work = remapNativeWorkImageIds(work, renames);
    model.work = { ...work, images, portraitImageId };
  } else {
    const inner = isNativePersonaContent(model) ? model.persona : model.module;
    const changes = { images, portraitImageId, appearanceProfiles: inner.appearanceProfiles };
    if (renames.size && inner.appearanceProfiles) {
      const profiles = structuredClone(inner.appearanceProfiles);
      for (const profile of profiles) {
        if (profile.referenceImageId)
          profile.referenceImageId =
            renames.get(profile.referenceImageId) ?? profile.referenceImageId;
        for (const outfit of profile.outfits ?? []) {
          if (outfit.referenceImageId)
            outfit.referenceImageId =
              renames.get(outfit.referenceImageId) ?? outfit.referenceImageId;
        }
      }
      changes.appearanceProfiles = profiles;
    }
    if (isNativePersonaContent(model)) model.persona = { ...model.persona, ...changes };
    else model.module = { ...model.module, ...changes };
  }
  if (renames.size && graph) renameProjectionImages(store, content.id, graph, renames);
  return saveResource(
    store,
    {
      kind: 'content',
      id: content.id,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      model,
    },
    { previousGraphOverride: graph }
  );
}
