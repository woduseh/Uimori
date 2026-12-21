import { imageThumbnail, processImageUpload } from './image-processing.js';
import { openImageStream, readImageAsync, storeImage, storeImageAsync } from './image-storage.js';
import { assertPackageImageReferences } from './package-image-references.js';
import { sendBinaryPayload } from '../binary-response.js';
import { HttpError, fields, isSha256Hex, record, text } from '../request-validation.js';
import { createHash } from 'node:crypto';
import { libraryEndpoints } from '#contracts';
import { libraryOperations, transferRawInputs } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import {
  PACKAGE_IMAGE_MIMES,
  PACKAGE_IMAGE_THUMBNAIL_WIDTHS,
  type PackageImageThumbnailWidth,
} from '../../core/package-images.js';
import type { TranslationPlacementTarget } from '../../core/illustration-storyboard.js';
import { splitSource } from '../../core/source-blocks.js';
import type { ProductStore } from '../library/product-store.js';
import type { Store, Source } from '../store.js';
import { ByteBoundedCache } from '../byte-bounded-cache.js';
import { validateTranslationArtifact } from '../execution/translation-artifacts.js';
import type { AttachmentPackage } from '../../core/risu-content.js';

export type PackageImageBlob = {
  id: string;
  revision: 1;
  hash: string;
  mime: (typeof PACKAGE_IMAGE_MIMES)[number];
  base64: string;
};
function isStrictBase64(value: string): boolean {
  let end = value.length;
  if (end === 0) return false;
  let padding = 0;
  while (padding < 2 && end > 0 && value.charCodeAt(end - 1) === 61) {
    end--;
    padding++;
  }
  if (end === 0) return false;
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (
      !(
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 47
      )
    ) {
      return false;
    }
  }
  return true;
}

export function decodeImage(
  mime: unknown,
  encoded: unknown
): { bytes: Buffer; mime: PackageImageBlob['mime']; hash: string } {
  if (!PACKAGE_IMAGE_MIMES.includes(mime as PackageImageBlob['mime']))
    throw new HttpError(400, 'Unsupported image type');
  const base64 = text(encoded, 'image bytes', 90 * 1024 * 1024);
  if (!isStrictBase64(base64)) throw new HttpError(400, 'Invalid image encoding');
  const bytes = Buffer.from(base64, 'base64');
  const valid =
    mime === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === 'image/jpeg'
        ? bytes.length >= 4 &&
          bytes[0] === 255 &&
          bytes[1] === 216 &&
          bytes.at(-2) === 255 &&
          bytes.at(-1) === 217
        : mime === 'image/avif'
          ? bytes.length >= 24 &&
            bytes.toString('ascii', 4, 8) === 'ftyp' &&
            bytes.readUInt32BE(0) >= 24 &&
            bytes.readUInt32BE(0) <= bytes.length &&
            (bytes.toString('ascii', 8, 12) === 'avif' ||
              bytes.toString('ascii', 8, 12) === 'avis' ||
              Array.from({ length: Math.floor((bytes.readUInt32BE(0) - 16) / 4) }, (_, index) =>
                bytes.toString('ascii', 16 + index * 4, 20 + index * 4)
              ).some((brand) => brand === 'avif' || brand === 'avis'))
          : mime === 'image/gif'
            ? bytes.length >= 14 &&
              ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) &&
              bytes.at(-1) === 0x3b
            : bytes.length >= 20 &&
              bytes.toString('ascii', 0, 4) === 'RIFF' &&
              bytes.toString('ascii', 8, 12) === 'WEBP' &&
              bytes.readUInt32LE(4) + 8 === bytes.length &&
              ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16));
  if (base64 !== bytes.toString('base64') || bytes.length > 64 * 1024 * 1024 || !valid)
    throw new HttpError(400, 'Invalid image bytes');
  return {
    bytes,
    mime: mime as PackageImageBlob['mime'],
    hash: createHash('sha256').update(bytes).digest('hex'),
  };
}
export function validateImageBlob(value: unknown): PackageImageBlob {
  const blob = record(value);
  fields(blob, ['id', 'revision', 'hash', 'mime', 'base64']);
  const image = decodeImage(blob.mime, blob.base64);
  if (blob.revision !== 1 || blob.id !== image.hash || blob.hash !== image.hash)
    throw new HttpError(400, 'Package image blob identity mismatch');
  return blob as PackageImageBlob;
}
export function putImageBlob(product: ProductStore, value: unknown): PackageImageBlob {
  const input = record(value);
  fields(input, ['mime', 'base64', 'generationMeta']);
  const image = decodeImage(input.mime, input.base64);
  const blob: PackageImageBlob = {
    id: image.hash,
    revision: 1,
    hash: image.hash,
    mime: image.mime,
    base64: input.base64,
  };
  return putValidatedImageBlob(
    product,
    blob,
    input.generationMeta as import('./image-metadata.js').ImageMetadataReport | undefined
  );
}
export function putValidatedImageBlob(
  product: ProductStore,
  blob: PackageImageBlob,
  generationMeta?: import('./image-metadata.js').ImageMetadataReport
): PackageImageBlob {
  storeImage(product.db, {
    hash: blob.hash,
    mime: blob.mime,
    bytes: Buffer.from(blob.base64, 'base64'),
    ...(generationMeta ? { generationMeta } : {}),
  });
  return blob;
}
export async function putImageBlobAsync(
  product: ProductStore,
  value: unknown
): Promise<PackageImageBlob> {
  const input = record(value);
  fields(input, ['mime', 'base64', 'generationMeta']);
  const image = decodeImage(input.mime, input.base64);
  const blob: PackageImageBlob = {
    id: image.hash,
    revision: 1,
    hash: image.hash,
    mime: image.mime,
    base64: input.base64,
  };
  await storeImageAsync(product.db, {
    hash: blob.hash,
    mime: blob.mime,
    bytes: image.bytes,
    ...(input.generationMeta
      ? {
          generationMeta: input.generationMeta as import('./image-metadata.js').ImageMetadataReport,
        }
      : {}),
  });
  return blob;
}
export function assertPackageImages(product: ProductStore, pkg: Pick<AttachmentPackage, 'images'>) {
  assertPackageImageReferences(product.db, pkg.images ?? []);
}

export function translationTargetSource(
  store: Store,
  sourceRevision: string,
  sourceHash: string,
  target: TranslationPlacementTarget
): Source {
  const source = store.sourceAtHash(sourceRevision, sourceHash);
  if (
    target.mode !== 'translation' ||
    typeof target.textHash !== 'string' ||
    !isSha256Hex(target.textHash) ||
    typeof target.translationJobId !== 'string' ||
    !target.translationJobId.trim() ||
    !Number.isSafeInteger(target.translationRevision) ||
    target.translationRevision < 1
  )
    throw new HttpError(400, 'Invalid translation placement target');
  const translation = store.job(target.translationJobId);
  validateTranslationArtifact(translation, source);
  const body = (translation.result as { text: string }).text;
  if (
    translation.sourceRevision !== source.id ||
    (translation.status !== 'completed' && translation.status !== 'stale') ||
    translation.revision !== target.translationRevision ||
    createHash('sha256').update(body).digest('hex') !== target.textHash
  )
    throw new HttpError(409, 'Translation placement target changed');
  const projected = { ...source, text: body, hash: target.textHash };
  return { ...projected, blocks: splitSource(projected) };
}
const thumbnails = new ByteBoundedCache<Promise<Buffer>>({
  maxBytes: 16 * 1024 * 1024,
  maxEntries: 512,
});

function packageImageThumbnail(
  store: Store,
  hash: string,
  width: PackageImageThumbnailWidth
): Promise<Buffer> {
  const key = `${hash}:${width}`;
  const cached = thumbnails.get(key);
  if (cached && store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(hash)) return cached;
  const thumbnail = (async () => {
    const blob = await readImageAsync(store.db, hash);
    return imageThumbnail(blob.bytes, width);
  })();
  thumbnails.set(key, thumbnail, width * width);
  void thumbnail.then(
    (bytes) => thumbnails.set(key, thumbnail, bytes.length),
    () => thumbnails.delete(key)
  );
  return thumbnail;
}

export function packageImageRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    libraryEndpoints.uploadPackageImage,
    libraryOperations.uploadPackageImage,
    async (input) => {
      const blob = await putImageBlobAsync(store.product, await processImageUpload(input));
      return { hash: blob.hash, mime: blob.mime, url: `/api/package-image-blobs/${blob.hash}` };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/package-image-blobs/:hash',
      cache: 'no-store-refusals',
      input: transferRawInputs.packageImageBlob,
    },
    async ({ hash, w: rawWidth }, request, reply) => {
      const requestedWidth =
        rawWidth === undefined
          ? undefined
          : PACKAGE_IMAGE_THUMBNAIL_WIDTHS.find((candidate) => String(candidate) === rawWidth);
      if (rawWidth !== undefined && requestedWidth === undefined)
        throw new HttpError(400, 'Unsupported image width');
      if (requestedWidth === undefined) {
        const image = await openImageStream(store.db, hash);
        reply
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, max-age=31536000, immutable')
          .type(image.mime);
        return sendBinaryPayload(request, reply, image);
      }
      const bytes = await packageImageThumbnail(store, hash, requestedWidth);
      reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .type('image/webp');
      return sendBinaryPayload(request, reply, { body: bytes, size: bytes.byteLength });
    }
  );
}
