import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import {
  MAX_PACKAGE_AUDIO_BYTES,
  MAX_PACKAGE_FONT_BYTES,
  PACKAGE_AUDIO_MIMES,
  PACKAGE_FONT_MIMES,
  type PackageAudioMime,
  type PackageFontMime,
} from '../../core/package-media.js';
import type { ThemeAssetKind } from '../../core/themes.js';
import { AppError, HelperToolError } from '../app-errors.js';
import {
  MAX_IMAGE_INPUT_BYTES,
  processImage,
  type ProcessedImage,
} from '../illustration/image-processing.js';
import { validatePackageMediaBytes, type StoredPackageMedia } from '../library/package-media.js';
import { prepareThemeAssetBytes, type PreparedThemeAsset } from '../library/theme-assets.js';
import { deleteUpload, readUpload } from '../library/uploads.js';
import { number } from '../request-validation.js';
import type { Store } from '../store.js';

export const HELPER_ASSET_KINDS = ['work-image', 'work-audio', 'work-font', 'theme-asset'] as const;

export type HelperAssetKind = (typeof HELPER_ASSET_KINDS)[number];

const DATA_URI_PATTERN = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/iu;

const LOCAL_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const LOCAL_FONT_EXTENSIONS = new Set(['.woff2', '.woff', '.ttf', '.otf']);
const LOCAL_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.ogg',
  '.wav',
  '.webm',
  '.m4a',
  '.mp4',
  '.aac',
  '.flac',
]);
const LOCAL_THEME_ASSET_EXTENSIONS = new Set([...LOCAL_IMAGE_EXTENSIONS, ...LOCAL_FONT_EXTENSIONS]);

const LOCAL_EXT_MIME_HINTS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

function allowedExtensionsForAssetKind(assetKind?: HelperAssetKind): ReadonlySet<string> {
  if (assetKind === 'work-image') return LOCAL_IMAGE_EXTENSIONS;
  if (assetKind === 'work-font') return LOCAL_FONT_EXTENSIONS;
  if (assetKind === 'work-audio') return LOCAL_AUDIO_EXTENSIONS;
  return LOCAL_THEME_ASSET_EXTENSIONS;
}

function readSafeLocalAssetFile(
  storePath: string,
  rawFilePath: string,
  options: {
    assetKind?: HelperAssetKind;
    maxBytes: number;
    label: string;
  }
): { bytes: Buffer; mimeHint?: string; inferredTitle?: string } {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `Invalid filePath for ${options.label}.`);
  }
  if (/^\\\\[.?]\\/u.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new HelperToolError(
      400,
      'ASSET_FILE_PATH_DENIED',
      'UNC and device paths are not permitted for local asset ingestion.'
    );
  }
  const ext = extname(trimmed).toLowerCase();
  const allowedExts = allowedExtensionsForAssetKind(options.assetKind);
  if (!ext || !allowedExts.has(ext)) {
    throw new HelperToolError(
      400,
      'ASSET_FILE_EXTENSION_UNSUPPORTED',
      `Unsupported local file extension '${ext || '(none)'}' for ${options.label}.`
    );
  }
  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    throw new HelperToolError(
      404,
      'ASSET_FILE_NOT_FOUND',
      `Local asset file not found: ${basename(resolved)}`
    );
  }
  const lstat = lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new HelperToolError(
      400,
      'ASSET_FILE_INVALID',
      'Local asset filePath must point to a regular non-symlink file.'
    );
  }
  const realTarget = realpathSync(resolved);
  const normTarget = realTarget.replace(/\\/gu, '/');
  if (
    normTarget.startsWith('/proc/') ||
    normTarget.startsWith('/sys/') ||
    normTarget.startsWith('/dev/') ||
    normTarget.startsWith('/etc/')
  ) {
    throw new HelperToolError(
      403,
      'ASSET_FILE_PATH_DENIED',
      'System paths cannot be read as media assets.'
    );
  }
  if (storePath && storePath !== ':memory:' && existsSync(storePath)) {
    const realStore = realpathSync(storePath);
    const sameFile =
      process.platform === 'win32'
        ? realTarget.toLowerCase() === realStore.toLowerCase()
        : realTarget === realStore;
    if (sameFile) {
      throw new HelperToolError(403, 'ASSET_FILE_PATH_DENIED', 'Cannot read internal store file.');
    }
  }
  if (lstat.size <= 0) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `Empty local file for ${options.label}.`);
  }
  if (lstat.size > options.maxBytes) {
    throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: options.maxBytes });
  }
  const bytes = readFileSync(realTarget);
  if (bytes.length === 0) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `Empty local file for ${options.label}.`);
  }
  if (bytes.length > options.maxBytes) {
    throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: options.maxBytes });
  }
  const stem = basename(realTarget, extname(realTarget)).trim();
  return {
    bytes,
    ...(LOCAL_EXT_MIME_HINTS[ext] ? { mimeHint: LOCAL_EXT_MIME_HINTS[ext] } : {}),
    ...(stem ? { inferredTitle: stem } : {}),
  };
}

export function decodeHelperBinaryInput(
  store: Store,
  input: {
    base64?: unknown;
    uploadId?: unknown;
    filePath?: unknown;
    assetKind?: HelperAssetKind;
    maxBytes: number;
    label: string;
  }
): {
  bytes: Buffer;
  dataUriMime?: string;
  inferredTitle?: string;
  consumeStagedUpload?: () => void;
} {
  const hasBase64 = typeof input.base64 === 'string' && input.base64.trim().length > 0;
  const hasUploadId = typeof input.uploadId === 'string' && input.uploadId.trim().length > 0;
  const hasFilePath = typeof input.filePath === 'string' && input.filePath.trim().length > 0;
  const sourceCount = Number(hasBase64) + Number(hasUploadId) + Number(hasFilePath);
  if (sourceCount !== 1) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `Provide exactly one of base64, uploadId, or filePath for ${input.label}.`
    );
  }
  if (hasFilePath) {
    const local = readSafeLocalAssetFile(store.path, String(input.filePath), {
      assetKind: input.assetKind,
      maxBytes: input.maxBytes,
      label: input.label,
    });
    return {
      bytes: local.bytes,
      ...(local.mimeHint ? { dataUriMime: local.mimeHint } : {}),
      ...(local.inferredTitle ? { inferredTitle: local.inferredTitle } : {}),
    };
  }
  if (hasUploadId) {
    const id = String(input.uploadId).trim();
    const bytes = readUpload(store.path, id, input.maxBytes);
    if (bytes.length === 0) throw new AppError(400, 'UPLOAD_EMPTY');
    return {
      bytes,
      consumeStagedUpload: () => deleteUpload(store.path, id),
    };
  }
  const raw = String(input.base64).trim();
  const dataMatch = DATA_URI_PATTERN.exec(raw);
  const dataUriMime = dataMatch?.[1]?.trim().toLowerCase();
  const b64Payload = (dataMatch ? dataMatch[2]! : raw).replace(/\s+/gu, '');
  if (!b64Payload || b64Payload.length % 4 === 1 || /[^A-Za-z0-9+/=]/u.test(b64Payload)) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `Invalid base64 payload for ${input.label}.`
    );
  }
  const estimatedBytes = Math.floor((b64Payload.length * 3) / 4);
  if (estimatedBytes > input.maxBytes) {
    throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: input.maxBytes });
  }
  const bytes = Buffer.from(b64Payload, 'base64');
  if (bytes.length === 0) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', `Empty binary payload for ${input.label}.`);
  }
  if (bytes.length > input.maxBytes) {
    throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: input.maxBytes });
  }
  return { bytes, ...(dataUriMime ? { dataUriMime } : {}) };
}

function inferFontMimeFromBytes(bytes: Buffer, declared?: string): PackageFontMime {
  if (declared && (PACKAGE_FONT_MIMES as readonly string[]).includes(declared)) {
    return declared as PackageFontMime;
  }
  if (bytes.length >= 4) {
    const sig = bytes.toString('ascii', 0, 4);
    if (sig === 'wOF2') return 'font/woff2';
    if (sig === 'wOFF') return 'font/woff';
    if (sig === 'OTTO') return 'font/otf';
    if (sig === 'true' || sig === 'typ1' || bytes.readUInt32BE(0) === 0x00010000) return 'font/ttf';
  }
  throw new HelperToolError(
    400,
    'INVALID_ARGUMENTS',
    'Unsupported font format; expected WOFF2, WOFF, TTF, or OTF.'
  );
}

function inferAudioMimeFromBytes(bytes: Buffer, declared?: string): PackageAudioMime {
  const normalizedDeclared =
    declared === 'audio/mp3' || declared === 'audio/x-mp3'
      ? 'audio/mpeg'
      : declared === 'audio/x-wav' || declared === 'audio/wave'
        ? 'audio/wav'
        : declared === 'audio/x-m4a' || declared === 'audio/m4a'
          ? 'audio/mp4'
          : declared === 'audio/x-flac'
            ? 'audio/flac'
            : declared === 'audio/x-aac'
              ? 'audio/aac'
              : declared;
  if (
    normalizedDeclared &&
    (PACKAGE_AUDIO_MIMES as readonly string[]).includes(normalizedDeclared)
  ) {
    return normalizedDeclared as PackageAudioMime;
  }
  if (bytes.length >= 4) {
    const sig4 = bytes.toString('ascii', 0, 4);
    if (sig4 === 'OggS') return 'audio/ogg';
    if (sig4 === 'fLaC') return 'audio/flac';
    if (sig4 === 'RIFF' && bytes.length >= 12 && bytes.toString('ascii', 8, 12) === 'WAVE') {
      return 'audio/wav';
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return 'audio/webm';
    }
    if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
      return 'audio/mp4';
    }
    if (
      bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
      (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
    ) {
      if (bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return 'audio/aac';
      return 'audio/mpeg';
    }
  }
  throw new HelperToolError(
    400,
    'INVALID_ARGUMENTS',
    'Unsupported audio format; expected MP3, OGG, WAV, WebM, MP4/M4A, AAC, or FLAC.'
  );
}

function inferThemeAssetKind(
  bytes: Buffer,
  explicitKind: unknown,
  declaredMime?: string
): ThemeAssetKind {
  if (explicitKind === 'image' || explicitKind === 'font') return explicitKind;
  if (declaredMime?.startsWith('font/')) return 'font';
  if (declaredMime?.startsWith('image/')) return 'image';
  if (bytes.length >= 4) {
    const sig = bytes.toString('ascii', 0, 4);
    if (
      sig === 'wOF2' ||
      sig === 'wOFF' ||
      sig === 'OTTO' ||
      sig === 'true' ||
      bytes.readUInt32BE(0) === 0x00010000
    ) {
      return 'font';
    }
  }
  return 'image';
}

export type PreparedHelperAssetUpload = {
  args: Record<string, unknown>;
  inferredTitle?: string;
  explicitRevision?: number;
  consumeStagedUpload?: () => void;
} & (
  | { assetKind: 'theme-asset'; preparedTheme: PreparedThemeAsset }
  | { assetKind: 'work-image'; processedImage: ProcessedImage }
  | { assetKind: 'work-font'; validatedFont: StoredPackageMedia }
  | { assetKind: 'work-audio'; validatedAudio: StoredPackageMedia }
);

export async function prepareHelperAssetUpload(
  store: Store,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<PreparedHelperAssetUpload> {
  signal?.throwIfAborted();
  const inferredDefaultKind: HelperAssetKind | undefined =
    args.assetKind !== undefined
      ? undefined
      : args.themeId !== undefined || args.kind === 'theme'
        ? 'theme-asset'
        : args.audioKind !== undefined || args.themeLabel !== undefined
          ? 'work-audio'
          : args.family !== undefined
            ? 'work-font'
            : args.contentId !== undefined
              ? 'work-image'
              : undefined;
  const assetKindRaw = args.assetKind ?? inferredDefaultKind;
  if (
    typeof assetKindRaw !== 'string' ||
    !(HELPER_ASSET_KINDS as readonly string[]).includes(assetKindRaw)
  ) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `assetKind must be one of: ${HELPER_ASSET_KINDS.join(', ')}`
    );
  }
  const assetKind = assetKindRaw as HelperAssetKind;
  const maxBytes =
    assetKind === 'work-audio'
      ? MAX_PACKAGE_AUDIO_BYTES
      : assetKind === 'work-font'
        ? MAX_PACKAGE_FONT_BYTES
        : MAX_IMAGE_INPUT_BYTES;

  const decoded = decodeHelperBinaryInput(store, {
    base64: args.base64,
    uploadId: args.uploadId,
    filePath: args.filePath,
    assetKind,
    maxBytes,
    label: assetKind,
  });
  const declaredMime =
    typeof args.mime === 'string' && args.mime.trim()
      ? args.mime.trim().toLowerCase()
      : decoded.dataUriMime;

  const explicitRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);

  const common = {
    args,
    inferredTitle: decoded.inferredTitle,
    explicitRevision,
    consumeStagedUpload: decoded.consumeStagedUpload,
  };
  if (assetKind === 'theme-asset') {
    const themeAssetKind = inferThemeAssetKind(decoded.bytes, args.themeAssetKind, declaredMime);
    const preparedTheme = await prepareThemeAssetBytes(themeAssetKind, decoded.bytes);
    signal?.throwIfAborted();
    return { ...common, assetKind, preparedTheme };
  }
  if (assetKind === 'work-image') {
    const processedImage = await processImage(decoded.bytes);
    signal?.throwIfAborted();
    return { ...common, assetKind, processedImage };
  }
  if (assetKind === 'work-font') {
    const fontMime = inferFontMimeFromBytes(decoded.bytes, declaredMime);
    return {
      ...common,
      assetKind,
      validatedFont: validatePackageMediaBytes('font', fontMime, decoded.bytes),
    };
  }
  const audioMime = inferAudioMimeFromBytes(decoded.bytes, declaredMime);
  return {
    ...common,
    assetKind,
    validatedAudio: validatePackageMediaBytes('audio', audioMime, decoded.bytes),
  };
}

export async function prepareHelperAssetUploadBatch(
  store: Store,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<PreparedHelperAssetUpload[]> {
  if (!Array.isArray(args.items) || args.items.length === 0 || args.items.length > 64) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'asset_upload_batch requires items[] with 1 to 64 asset entries.'
    );
  }
  const preparedItems: PreparedHelperAssetUpload[] = [];
  for (const rawItem of args.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Each batch asset item must be an object.'
      );
    }
    const item = rawItem as Record<string, unknown>;
    const merged: Record<string, unknown> = {
      ...(args.contentId !== undefined ? { contentId: args.contentId } : {}),
      ...(args.id !== undefined ? { id: args.id } : {}),
      ...(args.kind !== undefined ? { kind: args.kind } : {}),
      ...(args.assetKind !== undefined ? { assetKind: args.assetKind } : {}),
      ...(args.themeAssetKind !== undefined ? { themeAssetKind: args.themeAssetKind } : {}),
      ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
      ...(args.allowedUse !== undefined ? { allowedUse: args.allowedUse } : {}),
      ...(args.themeId !== undefined &&
      item.assetKind !== 'work-image' &&
      item.assetKind !== 'work-font'
        ? { themeId: args.themeId }
        : {}),
      ...item,
    };
    preparedItems.push(await prepareHelperAssetUpload(store, merged, signal));
  }
  return preparedItems;
}
