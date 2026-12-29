import { RISU_ASSET_MAX } from './risu-limits.js';
import type { PackageImage } from './package-images.js';
import type { RisuContent } from './risu-content.js';
import { ValidationError } from './validation-error.js';

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    : [];
const moduleUri = (uri: string) => /^embeded:\/\/(?:__risu_module__\/)?module-assets\//u.test(uri);
const extension = (image: PackageImage) =>
  image.mime === 'image/jpeg' ? 'jpg' : image.mime.slice(6);

export function indexNativeRisuAssets(
  images: readonly Pick<PackageImage, 'id'>[],
  assets: RisuContent['nativeRisu']['assets'],
  cardAssets: unknown,
  moduleAssets: unknown
) {
  const imageIds = new Set(images.map((image) => image.id));
  const namesByImage = new Map<string, Set<string>>();
  const namesByUri = new Map<string, Set<string>>();
  const moduleNames = new Set<string>();
  for (const { imageId, name, uri } of assets) {
    if (!imageIds.has(imageId)) continue;
    let aliases = namesByImage.get(imageId);
    if (!aliases) namesByImage.set(imageId, (aliases = new Set()));
    aliases.add(name);
    let names = namesByUri.get(uri);
    if (!names) namesByUri.set(uri, (names = new Set()));
    names.add(name);
    if (moduleUri(uri)) moduleNames.add(name);
  }
  const available = (uri: string, name: unknown) =>
    typeof name === 'string' && namesByUri.get(uri)?.has(name);
  const card = records(cardAssets).filter(
    (asset) => typeof asset.uri !== 'string' || !available(asset.uri, asset.name)
  ).length;
  const module = Array.isArray(moduleAssets) ? moduleAssets : [];
  // The first alias is the script reference. An unmapped image may use its title in the
  // directory, but the title must not appear among the actual script references.
  const imageNameMap = new Map<string, string[]>();
  for (const [id, aliases] of namesByImage) imageNameMap.set(id, [...aliases]);
  return {
    imageNameMap,
    missing:
      card + module.filter((entry) => !Array.isArray(entry) || !moduleNames.has(entry[0])).length,
  };
}

export function unmappedNativeAssetCount(pkg: RisuContent): number {
  const native = pkg.nativeRisu;
  return indexNativeRisuAssets(
    pkg.images ?? [],
    native.assets,
    native.card.assets,
    native.module?.assets
  ).missing;
}
export function addNativeRisuImage(value: RisuContent, uploaded: PackageImage): RisuContent {
  if (
    (value.images?.length ?? 0) >= RISU_ASSET_MAX ||
    value.images?.some((image) => image.id === uploaded.id)
  )
    throw new ValidationError(
      400,
      'RISU_ASSET_ADD_INVALID',
      `The package already has ${RISU_ASSET_MAX} images or an image with ID ${uploaded.id}.`
    );
  const next = structuredClone(value),
    native = next.nativeRisu;
  const names = new Set(
    [
      ...native.assets.map((asset) => asset.name),
      ...records(native.card.assets).flatMap((asset) =>
        typeof asset.name === 'string' ? [asset.name] : []
      ),
      ...(Array.isArray(native.module?.assets)
        ? native.module.assets.flatMap((asset) =>
            Array.isArray(asset) && typeof asset[0] === 'string' ? [asset[0]] : []
          )
        : []),
    ].map((name) => name.toLocaleLowerCase())
  );
  const base = uploaded.title.trim() || 'image';
  let name = base,
    suffix = 2;
  while (names.has(name.toLocaleLowerCase())) name = `${base.slice(0, 180)}-${suffix++}`;
  const standalone = !Object.keys(native.card).length && !!native.module;
  const uri = `embeded://${standalone ? 'module-assets' : 'assets/uimori'}/${uploaded.id}.${extension(uploaded)}`;
  if (standalone) {
    native.module!.assets = [
      ...(Array.isArray(native.module!.assets) ? native.module!.assets : []),
      [name, uri, extension(uploaded)],
    ];
  } else {
    native.card.assets = [
      ...(Array.isArray(native.card.assets) ? native.card.assets : []),
      { type: 'x-risu-asset', name, uri, ext: extension(uploaded) },
    ];
  }
  native.assets.push({ name, uri, imageId: uploaded.id });
  next.images = [...(next.images ?? []), { ...uploaded, title: name }];
  return next;
}
export function replaceNativeRisuImage(
  value: RisuContent,
  imageId: string,
  uploaded: PackageImage
): RisuContent {
  if (!value.images?.some((image) => image.id === imageId))
    throw new ValidationError(
      409,
      'RISU_ASSET_REPLACE_STALE',
      `Image ${imageId} is no longer in the package; choose the image to replace again.`
    );
  return {
    ...value,
    images: value.images.map((image) =>
      image.id === imageId ? { ...image, blobHash: uploaded.blobHash, mime: uploaded.mime } : image
    ),
  };
}
export function removeNativeRisuImage(value: RisuContent, imageId: string): RisuContent {
  const next = structuredClone(value),
    native = next.nativeRisu;
  const removed = native.assets.filter((asset) => asset.imageId === imageId);
  const moduleNames = new Set(
    removed.filter((asset) => moduleUri(asset.uri)).map((asset) => asset.name)
  );
  const moduleHadMainAsset =
    Array.isArray(native.module?.assets) &&
    native.module.assets.some((entry) => Array.isArray(entry) && entry[0] === 'main');
  if (moduleNames.has('main') && native.module?.icon && moduleHadMainAsset)
    throw new ValidationError(
      400,
      'RISU_ASSET_MODULE_ICON_CONFLICT',
      'The module has both an icon and an asset named main; resolve that entry in the module source first.'
    );
  if (native.module && Array.isArray(native.module.assets)) {
    for (const name of moduleNames)
      if (
        native.module.assets.filter((entry) => Array.isArray(entry) && entry[0] === name).length > 1
      )
        throw new ValidationError(
          400,
          'RISU_ASSET_MODULE_DUPLICATE',
          `The module has several assets named ${name}; resolve them in the module source first.`
        );
    native.module.assets = native.module.assets.filter(
      (entry) => !Array.isArray(entry) || !moduleNames.has(entry[0])
    );
  }
  if (native.module?.icon && moduleNames.has('main') && !moduleHadMainAsset)
    delete native.module.icon;
  if (Array.isArray(native.card.assets))
    native.card.assets = native.card.assets.filter(
      (entry) =>
        !removed.some(
          (asset) =>
            entry &&
            typeof entry === 'object' &&
            (entry as Record<string, unknown>).uri === asset.uri
        )
    );
  native.assets = native.assets.filter((asset) => asset.imageId !== imageId);
  next.images = next.images?.filter((image) => image.id !== imageId);
  if (next.portraitImageId === imageId) delete next.portraitImageId;
  return next;
}

export type NativeRisuImageUpdate = {
  imageId: string;
  title?: string;
  description?: string;
  allowedUse?: PackageImage['allowedUse'];
  syncNativeName?: boolean;
  cleanUriExt?: boolean;
};

export type NativeRisuImageUpdateResult =
  | { ok: true; value: RisuContent }
  | { ok: false; status: 400 | 404; code: string; message: string };

export function updateNativeRisuImages(
  value: RisuContent,
  updates: readonly NativeRisuImageUpdate[]
): NativeRisuImageUpdateResult {
  if (!updates.length) return { ok: true, value };
  const images = value.images ?? [];
  const byId = new Map(images.map((image) => [image.id, image]));
  const seenIds = new Set<string>();
  for (const update of updates) {
    if (!byId.has(update.imageId)) {
      return {
        ok: false,
        status: 404,
        code: 'IMAGE_NOT_FOUND_IN_CONTENT',
        message: `Image ${update.imageId} is not in this content package.`,
      };
    }
    if (seenIds.has(update.imageId)) {
      return {
        ok: false,
        status: 400,
        code: 'RISU_ASSET_DUPLICATE_UPDATE',
        message: `Duplicate update entry for image ${update.imageId}.`,
      };
    }
    seenIds.add(update.imageId);
  }

  const beforeUnmapped = value.nativeRisu ? unmappedNativeAssetCount(value) : 0;
  const next = structuredClone(value);
  const nextById = new Map((next.images ?? []).map((image) => [image.id, image]));
  const native = next.nativeRisu;

  for (const update of updates) {
    const image = nextById.get(update.imageId)!;
    if (update.title !== undefined) image.title = update.title;
    if (update.description !== undefined) image.description = update.description;
    if (update.allowedUse !== undefined) image.allowedUse = update.allowedUse;

    const shouldSyncName = update.title !== undefined && update.syncNativeName !== false;
    const shouldCleanUri = update.cleanUriExt === true;
    if (!native || (!shouldSyncName && !shouldCleanUri)) continue;

    const matched = native.assets.filter((asset) => asset.imageId === update.imageId);
    for (const asset of matched) {
      const oldName = asset.name;
      const oldUri = asset.uri;
      const nextName = shouldSyncName ? update.title! : oldName;
      let nextUri = oldUri;
      if (shouldCleanUri) {
        const ext = extension(image);
        const slash = oldUri.lastIndexOf('/');
        const dir = slash >= 0 ? oldUri.slice(0, slash + 1) : '';
        nextUri = `${dir}${nextName}.${ext}`;
      }
      asset.name = nextName;
      asset.uri = nextUri;

      if (Array.isArray(native.card.assets)) {
        for (const entry of records(native.card.assets)) {
          if (entry.uri === oldUri && entry.name === oldName) {
            entry.name = nextName;
            entry.uri = nextUri;
            if (shouldCleanUri) entry.ext = extension(image);
          }
        }
      }
      if (Array.isArray(native.module?.assets)) {
        for (const entry of native.module.assets) {
          if (Array.isArray(entry) && entry[0] === oldName && entry[1] === oldUri) {
            entry[0] = nextName;
            entry[1] = nextUri;
          }
        }
      }
    }
  }

  if (native) {
    // Guard against accidentally renaming two non-icon assets to the same case-insensitive name.
    const iconUris = new Set(
      records(native.card.assets)
        .filter((entry) => entry.type === 'icon' && typeof entry.uri === 'string')
        .map((entry) => entry.uri as string)
    );
    const seenNames = new Map<string, string>();
    for (const asset of native.assets) {
      if (iconUris.has(asset.uri)) continue;
      const key = asset.name.toLocaleLowerCase();
      const owner = seenNames.get(key);
      if (owner && owner !== asset.imageId) {
        return {
          ok: false,
          status: 400,
          code: 'RISU_ASSET_RENAME_DUPLICATE',
          message: `Asset name "${asset.name}" conflicts with another image in the same package.`,
        };
      }
      seenNames.set(key, asset.imageId);
    }
    if (unmappedNativeAssetCount(next) > beforeUnmapped) {
      return {
        ok: false,
        status: 400,
        code: 'RISU_ASSET_RENAME_UNMAPPED',
        message: 'Asset rename left unmapped native Risu asset entries.',
      };
    }
  }
  return { ok: true, value: next };
}
