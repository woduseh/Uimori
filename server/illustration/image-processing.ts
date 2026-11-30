import { createHash } from 'node:crypto';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { IMAGE_INPUT_MAX_BYTES } from '../../core/image-limits.js';
import type { IllustrationCropRect } from '../../core/illustration.js';
import { novelAIIsV5CharacterReferenceModel } from '../../core/novelai-settings.js';
import {
  hasUsefulImageMetadata,
  inspectImageMetadata,
  type ImageMetadataReport,
} from './image-metadata.js';

type SharpModule = typeof import('sharp')['default'];
let sharpPromise: Promise<SharpModule> | undefined;

export function loadSharp(): Promise<SharpModule> {
  return (sharpPromise ??= import('sharp').then((module) => module.default));
}

export const MAX_IMAGE_INPUT_BYTES = IMAGE_INPUT_MAX_BYTES;
const MAX_PIXELS = 64 * 1024 * 1024;
const MAX_FRAMES = 500;
// https://sharp.pixelplumbing.com/performance#parallelism-and-concurrency (2026-11-20): libuv's
// UV_THREADPOOL_SIZE, default 4, caps how many images sharp processes in parallel.
// Three slots leave one thread for file I/O.
export const IMAGE_PROCESSING_SLOTS = 3;
let active = 0;
const waiting: (() => void)[] = [];

export type ProcessedImage = {
  bytes: Buffer;
  mime: 'image/webp';
  hash: string;
  width: number;
  height: number;
  generationMeta?: ImageMetadataReport;
};

export async function withImageProcessing<T>(work: () => Promise<T>): Promise<T> {
  if (active >= IMAGE_PROCESSING_SLOTS) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

const WEBP_FRAME_CHUNKS = new Set(['VP8 ', 'VP8L']);

function assertWebpStructure(bytes: Buffer): void {
  const fail = () => {
    throw new Error('WEBP_STRUCTURE_INVALID');
  };
  if (
    bytes.length < 20 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  )
    fail();
  const end = 8 + bytes.readUInt32LE(4);
  if (end > bytes.length) fail();
  const chunks = (start: number, limit: number) => {
    const found: { id: string; offset: number; size: number }[] = [];
    for (let offset = start; offset < limit; ) {
      if (offset + 8 > limit) fail();
      const size = bytes.readUInt32LE(offset + 4);
      if (offset + 8 + size > limit) fail();
      found.push({ id: bytes.toString('ascii', offset, offset + 4), offset, size });
      offset += 8 + size + (size % 2);
    }
    return found;
  };
  const top = chunks(12, end);
  const frames = top.filter((chunk) => chunk.id === 'ANMF');
  const hasImage = (list: { id: string; size: number }[]) =>
    list.some((chunk) => WEBP_FRAME_CHUNKS.has(chunk.id) && chunk.size > 0);
  if (frames.length) {
    for (const frame of frames) {
      if (frame.size < 16) fail();
      if (!hasImage(chunks(frame.offset + 24, frame.offset + 8 + frame.size))) fail();
    }
  } else if (!hasImage(top)) fail();
}

export async function processImage(bytes: Buffer): Promise<ProcessedImage> {
  if (!bytes.length) throw new AppError(400, 'IMAGE_INVALID');
  if (bytes.length > MAX_IMAGE_INPUT_BYTES)
    throw new AppError(400, 'IMAGE_TOO_LARGE', { maxBytes: MAX_IMAGE_INPUT_BYTES });
  return withImageProcessing(async () => {
    try {
      const sharp = await loadSharp();
      const input = sharp(bytes, { animated: true, limitInputPixels: MAX_PIXELS, failOn: 'error' });
      const metadata = await input.metadata();
      const frames = metadata.pages ?? 1;
      const width = metadata.width ?? 0;
      const height = metadata.pageHeight ?? metadata.height ?? 0;
      if (
        !width ||
        !height ||
        width > 16383 ||
        height > 16383 ||
        frames > MAX_FRAMES ||
        width * height * frames > MAX_PIXELS
      )
        throw new AppError(400, 'IMAGE_DIMENSIONS_TOO_LARGE');
      if (!['png', 'jpeg', 'webp', 'gif', 'heif', 'avif', 'tiff'].includes(metadata.format ?? ''))
        throw new AppError(400, 'IMAGE_FORMAT_UNSUPPORTED');
      if (metadata.format === 'webp') assertWebpStructure(bytes);
      let generationMeta: ImageMetadataReport | undefined;
      if (metadata.format === 'png' || metadata.format === 'jpeg' || metadata.format === 'webp') {
        try {
          const parsedMeta = await inspectImageMetadata(bytes);
          if (hasUsefulImageMetadata(parsedMeta)) generationMeta = parsedMeta;
        } catch {}
      }
      const output =
        metadata.format === 'webp'
          ? bytes
          : await input
              .rotate()
              .webp({ quality: 90, alphaQuality: 100, effort: 4, smartSubsample: true })
              .toBuffer();
      return {
        width:
          metadata.format !== 'webp' && [5, 6, 7, 8].includes(metadata.orientation ?? 1)
            ? height
            : width,
        height:
          metadata.format !== 'webp' && [5, 6, 7, 8].includes(metadata.orientation ?? 1)
            ? width
            : height,
        bytes: output,
        mime: 'image/webp',
        hash: createHash('sha256').update(output).digest('hex'),
        ...(generationMeta ? { generationMeta } : {}),
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new AppError(400, 'IMAGE_INVALID');
    }
  });
}

export async function processImageUpload(value: { base64: unknown }) {
  if (typeof value.base64 !== 'string') throw new HttpError(400, 'Invalid image upload');
  if (value.base64.length > Math.ceil(MAX_IMAGE_INPUT_BYTES / 3) * 4)
    throw new AppError(400, 'IMAGE_TOO_LARGE', { maxBytes: MAX_IMAGE_INPUT_BYTES });
  const image = await processImage(Buffer.from(value.base64, 'base64'));
  return {
    mime: image.mime,
    base64: image.bytes.toString('base64'),
    ...(image.generationMeta ? { generationMeta: image.generationMeta } : {}),
  };
}

export async function imageThumbnail(bytes: Buffer, width: number): Promise<Buffer> {
  return withImageProcessing(async () => {
    const sharp = await loadSharp();
    return sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'none' })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 80, effort: 2 })
      .toBuffer();
  });
}

// https://image.novelai.net/docs/doc.json (2026-11-20): V4.5 director_reference_images must be
// 1024x1536, 1536x1024 or 1472x1472 with black padding to fit; V5 Precise Reference uses its
// 97 center-cropped resolution buckets without black letterbox bars.
const NOVELAI_REFERENCE_CANVASES = [
  { width: 1024, height: 1536 },
  { width: 1536, height: 1024 },
  { width: 1472, height: 1472 },
];
const NOVELAI_V5_REFERENCE_BUCKETS = (() => {
  const portrait: { width: number; height: number }[] = [];
  const ranges: [number, number, number][] = [
    [256, 4096, 3328],
    [320, 3264, 2752],
    [384, 2688, 2368],
    [448, 2304, 2112],
    [512, 2048, 1856],
    [576, 1792, 1664],
  ];
  for (const [width, startH, endH] of ranges) {
    for (let height = startH; height >= endH; height -= 64) {
      portrait.push({ width, height });
    }
  }
  portrait.push(
    { width: 640, height: 1600 },
    { width: 640, height: 1536 },
    { width: 704, height: 1472 },
    { width: 704, height: 1408 },
    { width: 768, height: 1344 },
    { width: 768, height: 1280 },
    { width: 832, height: 1216 },
    { width: 896, height: 1152 },
    { width: 960, height: 1088 }
  );
  return [
    ...portrait,
    { width: 1024, height: 1024 },
    ...[...portrait].reverse().map(({ width, height }) => ({ width: height, height: width })),
  ];
})();
export async function novelAIReferenceImage(
  bytes: Buffer,
  model = 'nai-diffusion-4-5-full',
  crop?: IllustrationCropRect
): Promise<Buffer> {
  const sharp = await loadSharp();
  let input = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
  const metadata = await input.metadata();
  const swapped = (metadata.orientation ?? 1) >= 5;
  let width = (swapped ? metadata.height : metadata.width) ?? 1;
  let height = (swapped ? metadata.width : metadata.height) ?? 1;
  if (crop) {
    // Rotate first into buffer before extract when EXIF orientation is non-identity so pixel coords match displayed orientation.
    if (metadata.orientation && metadata.orientation !== 1) {
      const oriented = await input.png().toBuffer();
      input = sharp(oriented, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
    }
    const left = Math.min(Math.max(0, Math.round(crop.x * width)), Math.max(0, width - 1));
    const top = Math.min(Math.max(0, Math.round(crop.y * height)), Math.max(0, height - 1));
    const maxW = Math.max(1, width - left);
    const maxH = Math.max(1, height - top);
    const extractW = Math.max(1, Math.min(maxW, Math.round(crop.w * width)));
    const extractH = Math.max(1, Math.min(maxH, Math.round(crop.h * height)));
    input = input.extract({ left, top, width: extractW, height: extractH });
    width = extractW;
    height = extractH;
  }
  const ratio = width / height;
  if (novelAIIsV5CharacterReferenceModel(model)) {
    const bucket = NOVELAI_V5_REFERENCE_BUCKETS.reduce((best, next) =>
      Math.abs(Math.log(next.width / next.height / ratio)) <
      Math.abs(Math.log(best.width / best.height / ratio))
        ? next
        : best
    );
    return input
      .resize({ ...bucket, fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();
  }
  const canvas = NOVELAI_REFERENCE_CANVASES.reduce((best, next) =>
    Math.abs(Math.log(next.width / next.height / ratio)) <
    Math.abs(Math.log(best.width / best.height / ratio))
      ? next
      : best
  );
  return input
    .resize({ ...canvas, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 1 } })
    .flatten({ background: { r: 0, g: 0, b: 0 } })
    .png()
    .toBuffer();
}

export async function encodePngForImg2Img(
  bytes: Buffer,
  targetWidth?: number,
  targetHeight?: number
): Promise<Buffer> {
  const sharp = await loadSharp();
  let input = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
  if (targetWidth && targetHeight) {
    const meta = await input.metadata();
    const swapped = (meta.orientation ?? 1) >= 5;
    const w = swapped ? meta.height : meta.width;
    const h = swapped ? meta.width : meta.height;
    if (w !== targetWidth || h !== targetHeight) {
      input = input.resize({
        width: targetWidth,
        height: targetHeight,
        fit: 'cover',
        position: 'centre',
      });
    }
  }
  return input.png().toBuffer();
}
export async function resizeIllustrationReference(
  bytes: Buffer,
  mime: string,
  crop?: IllustrationCropRect
) {
  const sharp = await loadSharp();
  let input = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
  const metadata = await input.metadata();
  const longest = Math.max(metadata.width ?? 0, metadata.height ?? 0);
  if (!crop && longest <= 1536 && (metadata.pages ?? 1) === 1 && !metadata.orientation)
    return { bytes, mime };
  input = input.rotate();
  if (crop) {
    const swapped = (metadata.orientation ?? 1) >= 5;
    const width = (swapped ? metadata.height : metadata.width) ?? 1;
    const height = (swapped ? metadata.width : metadata.height) ?? 1;
    if (metadata.orientation && metadata.orientation !== 1) {
      const oriented = await input.png().toBuffer();
      input = sharp(oriented, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
    }
    const left = Math.min(Math.max(0, Math.round(crop.x * width)), Math.max(0, width - 1));
    const top = Math.min(Math.max(0, Math.round(crop.y * height)), Math.max(0, height - 1));
    const maxW = Math.max(1, width - left);
    const maxH = Math.max(1, height - top);
    const extractW = Math.max(1, Math.min(maxW, Math.round(crop.w * width)));
    const extractH = Math.max(1, Math.min(maxH, Math.round(crop.h * height)));
    input = input.extract({ left, top, width: extractW, height: extractH });
  }
  return {
    bytes: await input
      .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90, alphaQuality: 100 })
      .toBuffer(),
    mime: 'image/webp',
  };
}
