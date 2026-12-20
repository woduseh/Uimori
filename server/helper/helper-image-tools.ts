import { createHash } from 'node:crypto';
import type { RequestImage, ResolvedRequestImage } from '../../core/request-images.js';
import {
  contentImages,
  contentPortraitImageId,
  isLegacyRisuContent,
  type Asset,
  type Content,
} from '../../core/product.js';
import type { PackageImage } from '../../core/package-images.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../../core/illustration-presets.js';
import type { AttachmentPackage } from '../../core/risu-content.js';
import {
  illustrationPresetPreferences,
  readIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { readImage } from '../illustration/image-storage.js';
import { loadSharp, withImageProcessing } from '../illustration/image-processing.js';
import { readResource } from '../library/resource-service.js';
import { illustrationReferenceCandidates } from '../illustration/illustration-settings.js';
import { resolvePackageProfile } from '../library/package-features.js';
import { HelperToolError } from '../app-errors.js';
import { fields, HttpError, number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';

const MAX_BYTES = 2 * 1024 * 1024;
type ImageReadMode = 'full' | 'thumbnail';
export function readMode(args: ReturnType<typeof record>): ImageReadMode {
  if (args.mode === undefined || args.mode === 'thumbnail') return 'thumbnail';
  if (args.mode === 'full') return 'full';
  throw new HttpError(400, 'Invalid image read mode');
}

function owner(store: Store, contentId: unknown): Content {
  return readResource(store, 'content', text(contentId, 'content ID', 100)) as Content;
}

function imageMetadata(content: Content, image: PackageImage, names?: string[]) {
  const nativeNames =
    names ??
    (isLegacyRisuContent(content) ? (content.package.nativeRisu?.assets ?? []) : [])
      .filter((asset) => asset.imageId === image.id)
      .map((asset) => asset.name);
  return {
    imageId: image.id,
    isPortrait: contentPortraitImageId(content) === image.id,
    title: image.title,
    description: image.description.slice(0, 500),
    descriptionTruncated: image.description.length > 500,
    mime: image.mime,
    allowedUse: image.allowedUse,
    nativeNames: nativeNames.slice(0, 4).map((name) => name.slice(0, 200)),
    nativeNamesTruncated: nativeNames.length > 4 || nativeNames.some((name) => name.length > 200),
  };
}

function imagePage(args: ReturnType<typeof record>) {
  const query = args.query === undefined ? '' : text(args.query, 'image query', 200, true);
  const offset = args.offset === undefined ? 0 : number(args.offset, 'offset', 0);
  const limit = args.limit === undefined ? 10 : number(args.limit, 'limit', 1, 100);
  return { query, offset, limit, terms: query.toLocaleLowerCase().split(/\s+/u).filter(Boolean) };
}

export function listHelperImages(store: Store, value: unknown) {
  const args = record(value);
  const content = owner(store, args.contentId);
  const { query, offset, limit, terms } = imagePage(args);
  const all = contentImages(content);
  const nativeNames = new Map<string, string[]>();
  for (const asset of isLegacyRisuContent(content)
    ? (content.package.nativeRisu?.assets ?? [])
    : []) {
    const names = nativeNames.get(asset.imageId);
    if (names) names.push(asset.name);
    else nativeNames.set(asset.imageId, [asset.name]);
  }
  const matching = all.filter((image) => {
    const names = nativeNames.get(image.id) ?? [];
    const searchable = [image.id, image.title, image.description, ...names]
      .join('\n')
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
  const images = matching
    .slice(offset, offset + limit)
    .map((image) => imageMetadata(content, image, nativeNames.get(image.id) ?? []));
  return {
    contentId: content.id,
    revision: content.revision,
    query,
    total: all.length,
    matching: matching.length,
    images,
    nextOffset: offset + images.length < matching.length ? offset + images.length : null,
  };
}

function referenceMetadata(asset: Asset, packages: AttachmentPackage[]) {
  const owner = asset.packageOwner;
  const pkg =
    owner && packages.find((item) => item.id === owner.id && item.revision === owner.revision);
  const nativeNames =
    pkg?.nativeRisu?.assets
      .filter((item) => item.imageId === owner?.imageId)
      .map((item) => item.name) ?? [];
  return {
    ref: asset.id,
    title: asset.title,
    description: asset.description.slice(0, 500),
    descriptionTruncated: asset.description.length > 500,
    actor: asset.actor,
    ...(owner ? { packageTitle: owner.title } : {}),
    isPortrait: !!(pkg && owner && pkg.portraitImageId === owner.imageId),
    nativeNames: nativeNames.slice(0, 4).map((name) => name.slice(0, 200)),
    nativeNamesTruncated: nativeNames.length > 4 || nativeNames.some((name) => name.length > 200),
    outfit: asset.outfit,
    location: asset.location,
  };
}

export function listIllustrationHelperImages(store: Store, chatId: string, value: unknown) {
  const args = record(value);
  fields(args, ['query', 'offset', 'limit']);
  const { offset, limit, terms } = imagePage(args);
  const packages =
    resolvePackageProfile(store.product, store.product.profile(chatId)).packages ?? [];
  const all = illustrationReferenceCandidates(store, chatId).map((asset) =>
    referenceMetadata(asset, packages)
  );
  const matching = terms.length
    ? all.filter((image) => {
        const haystack = [
          image.ref,
          image.title,
          image.description,
          image.actor,
          image.packageTitle,
          ...image.nativeNames,
          image.outfit,
          image.location,
        ]
          .join('\n')
          .toLocaleLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
    : all;
  const images = matching.slice(offset, offset + limit);
  return {
    images,
    matching: matching.length,
    total: all.length,
    nextOffset: offset + images.length < matching.length ? offset + images.length : null,
  };
}

export async function readIllustrationHelperImage(
  store: Store,
  chatId: string,
  value: unknown,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const args = record(value);
  fields(args, ['ref', 'mode']);
  const mode = readMode(args);
  const ref = text(args.ref, 'illustration image ref', 300);
  const asset = illustrationReferenceCandidates(store, chatId).find(
    (candidate) => candidate.id === ref
  );
  if (!asset) throw new HelperToolError(404, 'ILLUSTRATION_REFERENCE_NOT_FOUND');
  const packages =
    resolvePackageProfile(store.product, store.product.profile(chatId)).packages ?? [];
  return prepareHelperImage(
    store,
    asset.hash,
    asset.title,
    referenceMetadata(asset, packages),
    signal,
    mode
  );
}

export async function readHelperImage(store: Store, value: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const args = record(value);
  fields(args, ['contentId', 'imageId', 'presetId', 'mode']);
  const mode = readMode(args);
  if (args.presetId !== undefined) {
    if (args.contentId !== undefined || args.imageId !== undefined) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Pass either presetId or contentId+imageId, not both.'
      );
    }
    const presetId = text(args.presetId, 'preset ID', 100);
    const preferences = illustrationPresetPreferences(store);
    if (presetId === DEFAULT_ILLUSTRATION_PRESET_ID && preferences.hideBuiltinDefault) {
      throw new HttpError(404, 'Illustration preset not found');
    }
    const preset = readIllustrationPreset(store, presetId);
    const hash = preferences.presetPreviews[presetId];
    if (!hash) {
      throw new HelperToolError(
        404,
        'IMAGE_NOT_FOUND',
        'This illustration preset does not have a preview image.'
      );
    }
    return prepareHelperImage(
      store,
      hash,
      preset.title,
      {
        presetId: preset.id,
        presetTitle: preset.title,
        revision: preferences.revision,
        imageHash: hash,
      },
      signal,
      mode
    );
  }
  const content = owner(store, args.contentId);
  const imageId = text(args.imageId, 'image ID', 100);
  const source = contentImages(content).find((image) => image.id === imageId);
  if (!source) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
  return prepareHelperImage(
    store,
    source.blobHash,
    `${content.title} — ${source.title}`,
    {
      contentId: content.id,
      revision: content.revision,
      ...imageMetadata(content, source),
    },
    signal,
    mode
  );
}

export async function prepareHelperImage<T extends object>(
  store: Store,
  sourceHash: string,
  title: string,
  metadataFields: T,
  signal?: AbortSignal,
  mode: ImageReadMode = 'thumbnail'
) {
  const stored = readImage(store.db, sourceHash);
  return withImageProcessing(async () => {
    signal?.throwIfAborted();
    try {
      const options = {
        page: 0,
        pages: 1,
        limitInputPixels: 64 * 1024 * 1024,
        failOn: 'error' as const,
      };
      const sharp = await loadSharp();
      const metadata = await sharp(stored.bytes, options).metadata();
      const width = metadata.width ?? 0;
      const height = metadata.pageHeight ?? metadata.height ?? 0;
      if (!width || !height) throw new HelperToolError(400, 'HELPER_IMAGE_INVALID');
      const frames = metadata.pages ?? 1;
      const edgeLimit = mode === 'thumbnail' ? 512 : 2048;
      const reuse =
        metadata.format === 'webp' &&
        frames === 1 &&
        (metadata.orientation ?? 1) === 1 &&
        Math.max(width, height) <= edgeLimit &&
        stored.bytes.length <= MAX_BYTES;
      let edge = edgeLimit;
      const convert = () =>
        sharp(stored.bytes, options)
          .rotate()
          .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 90, alphaQuality: 90 })
          .toBuffer({ resolveWithObject: true });
      let output = reuse ? { data: stored.bytes, info: { width, height } } : await convert();
      while (output.data.length > MAX_BYTES) {
        signal?.throwIfAborted();
        edge = Math.max(1, Math.floor(Math.max(output.info.width, output.info.height) * 0.75));
        output = await convert();
      }
      signal?.throwIfAborted();
      const hash = reuse ? sourceHash : createHash('sha256').update(output.data).digest('hex');
      const image: RequestImage = {
        hash,
        mime: 'image/webp',
        name: title.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, ''),
        width: output.info.width,
        height: output.info.height,
        input: { hash, width: output.info.width, height: output.info.height },
      };
      const resolved: ResolvedRequestImage = {
        mime: 'image/webp',
        base64: output.data.toString('base64'),
        width: image.width,
        height: image.height,
      };
      return {
        result: {
          ...metadataFields,
          source: { hash: sourceHash, mime: stored.mime, width, height, frames },
          transmission: {
            mime: image.mime,
            width: image.width,
            height: image.height,
            ...(mode === 'thumbnail' ? { mode } : {}),
          },
          ...(frames > 1
            ? { notice: 'Only the first frame of this animated image is supplied.' }
            : {}),
        },
        image,
        resolved,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof HttpError) throw error;
      throw new HelperToolError(400, 'HELPER_IMAGE_INVALID');
    }
  });
}
