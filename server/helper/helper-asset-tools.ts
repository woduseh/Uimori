import { randomUUID } from 'node:crypto';
import {
  contentPortraitImageId,
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  NATIVE_MODULE_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_WORK_FORMAT,
  type LibraryContent,
  type NativeModuleContent,
  type NativePersonaContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import { createEmptyNativeModule, pruneNativeModuleImageId } from '../../core/native-module.js';
import { createEmptyNativePersona, pruneNativePersonaImageId } from '../../core/native-persona.js';
import {
  collectProjectionImageIds,
  normalizeEntitySlug,
  type EntityProjectionConfig,
  type PortableNarrativeGraph,
} from '../../core/narrative-entities.js';
import {
  createEmptyNativeWork,
  pruneNativeWorkImageId,
  type NativeVisualAsset,
  type NativeWorkAudioTheme,
  type NativeWorkAudioTrack,
  type NativeWorkFont,
} from '../../core/native-work.js';
import type { PackageImage } from '../../core/package-images.js';
import {
  MAX_PACKAGE_AUDIO_BYTES,
  MAX_PACKAGE_FONT_BYTES,
  MAX_WORK_AUDIO_TRACKS,
  MAX_WORK_FONTS,
  PACKAGE_AUDIO_MIMES,
  PACKAGE_FONT_MIMES,
  type PackageAudioMime,
  type PackageFontMime,
} from '../../core/package-media.js';
import {
  editableResource,
  type ContentEditModel,
  type NativeModuleContentEditModel,
  type NativePersonaContentEditModel,
  type NativeWorkContentEditModel,
  type ResourceModel,
} from '../../core/resource-editing.js';
import { themeAssetVariable, type ThemeAsset, type ThemeAssetKind } from '../../core/themes.js';
import { AppError, asAppError, HelperToolError } from '../app-errors.js';
import { queueImageCleanup } from '../db/unused-data.js';
import { MAX_IMAGE_INPUT_BYTES, processImage } from '../illustration/image-processing.js';
import { storeImage } from '../illustration/image-storage.js';
import {
  exportPortableNarrativeGraph,
  readNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../library/narrative-graph-store.js';
import { storeMediaBlob, validatePackageMediaBytes } from '../library/package-media.js';
import { readForEdit, saveResource } from '../library/resource-service.js';
import {
  prepareThemeAssetBytes,
  pruneThemeAssets,
  storePreparedThemeAsset,
  type PreparedThemeAsset,
} from '../library/theme-assets.js';
import { readTheme } from '../library/themes.js';
import { deleteUpload, readUpload } from '../library/uploads.js';
import {
  buildWorkUndoPayload,
  pushResourceUndoSnapshotInTransaction,
} from '../library/work-undo.js';
import { number, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import {
  emptyPortableGraph,
  stripGraphOverlay,
  UNIFIED_GRAPH_ROOT_KEYS,
  validateAndNormalizeUnifiedWorkOverlay,
} from './unified-work-document.js';

export const HELPER_ASSET_KINDS = ['work-image', 'work-audio', 'work-font', 'theme-asset'] as const;

export type HelperAssetKind = (typeof HELPER_ASSET_KINDS)[number];

const DATA_URI_PATTERN = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/iu;

export function decodeHelperBinaryInput(
  store: Store,
  input: {
    base64?: unknown;
    uploadId?: unknown;
    maxBytes: number;
    label: string;
  }
): { bytes: Buffer; dataUriMime?: string; consumeStagedUpload?: () => void } {
  const hasBase64 = typeof input.base64 === 'string' && input.base64.trim().length > 0;
  const hasUploadId = typeof input.uploadId === 'string' && input.uploadId.trim().length > 0;
  if (hasBase64 === hasUploadId) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `Provide exactly one of base64 or uploadId for ${input.label}.`
    );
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

function uniqueSlug(existing: ReadonlySet<string>, candidate: string): string {
  if (!existing.has(candidate)) return candidate;
  let suffix = 2;
  while (existing.has(`${candidate}-${suffix}`)) suffix++;
  return `${candidate}-${suffix}`;
}

export function normalizeAssetSlug(
  explicitId: unknown,
  fallbackTitle: string | undefined,
  fallbackPrefix: string,
  existingIds: ReadonlySet<string>
): { id: string; explicit: boolean } {
  if (typeof explicitId === 'string' && explicitId.trim().length > 0) {
    const cleaned = explicitId
      .trim()
      .replace(/[^A-Za-z0-9_.-]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 80);
    if (!cleaned || !/^[A-Za-z0-9]/u.test(cleaned)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'assetId/imageId must start with an ASCII letter or digit and use [A-Za-z0-9_.-].'
      );
    }
    return { id: cleaned, explicit: true };
  }
  const fromTitle = (fallbackTitle ?? '')
    .normalize('NFKD')
    .replace(/\.[^.]+$/u, '')
    .replace(/[^A-Za-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .toLowerCase()
    .slice(0, 64);
  const base = fromTitle && /^[a-z0-9]/u.test(fromTitle) ? fromTitle : `${fallbackPrefix}-1`;
  return { id: uniqueSlug(existingIds, base), explicit: false };
}

export function normalizeThemeAssetName(
  explicitName: unknown,
  fallbackTitle: string | undefined,
  fallbackPrefix: string,
  existingNames: ReadonlySet<string>
): { id: string; explicit: boolean } {
  const sanitizeThemeSlug = (raw: string): string => {
    const cleaned = raw
      .trim()
      .normalize('NFKD')
      .replace(/\.[^.]+$/u, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/-+/gu, '-')
      .replace(/^-+|-+$/gu, '');
    if (!cleaned) return '';
    const withLead = /^[a-z]/u.test(cleaned) ? cleaned : `a-${cleaned}`;
    return withLead.slice(0, 32).replace(/-+$/gu, '');
  };
  if (typeof explicitName === 'string' && explicitName.trim().length > 0) {
    const cleaned = sanitizeThemeSlug(explicitName);
    if (!cleaned || !/^[a-z][a-z0-9-]{0,31}$/u.test(cleaned)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Theme assetName must contain ASCII letters, digits, or hyphens.'
      );
    }
    return { id: cleaned, explicit: true };
  }
  const fromTitle = sanitizeThemeSlug(fallbackTitle ?? '');
  const base =
    fromTitle && /^[a-z][a-z0-9-]{0,28}$/u.test(fromTitle) ? fromTitle : `${fallbackPrefix}-1`;
  let candidate = base;
  let suffix = 2;
  while (existingNames.has(candidate)) {
    const tail = `-${suffix}`;
    candidate = `${base.slice(0, Math.max(1, 32 - tail.length)).replace(/-+$/gu, '')}${tail}`;
    suffix++;
  }
  return { id: candidate, explicit: false };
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

function resolveVisualAssetEntityRefs(
  store: Store,
  contentId: string,
  rawVisual: Record<string, unknown>
): NativeVisualAsset {
  const graph = readNarrativeGraph(store.db, contentId);
  const bySlugOrId = new Map<string, string>();
  for (const entity of graph.entities) {
    bySlugOrId.set(entity.id, entity.id);
    bySlugOrId.set(entity.slug, entity.id);
  }
  const epistemicBySlugOrId = new Map<string, string>();
  for (const ep of graph.epistemics) {
    epistemicBySlugOrId.set(ep.id, ep.id);
    epistemicBySlugOrId.set(ep.slug, ep.id);
  }
  const copy = structuredClone(rawVisual);
  if (typeof copy.entityId === 'string' && copy.entityId.trim()) {
    copy.entityId = bySlugOrId.get(copy.entityId.trim()) ?? copy.entityId.trim();
  }
  if (typeof copy.locationId === 'string' && copy.locationId.trim()) {
    copy.locationId = bySlugOrId.get(copy.locationId.trim()) ?? copy.locationId.trim();
  }
  if (copy.visibility && typeof copy.visibility === 'object' && !Array.isArray(copy.visibility)) {
    const vis = copy.visibility as Record<string, unknown>;
    if (vis.kind === 'known-by' && Array.isArray(vis.entityIds)) {
      vis.entityIds = vis.entityIds.map((id) =>
        typeof id === 'string' && id.trim() ? (bySlugOrId.get(id.trim()) ?? id.trim()) : id
      );
    } else if (
      vis.kind === 'requires-secret' &&
      typeof vis.secretId === 'string' &&
      vis.secretId.trim()
    ) {
      vis.secretId = epistemicBySlugOrId.get(vis.secretId.trim()) ?? vis.secretId.trim();
    }
  }
  return copy as unknown as NativeVisualAsset;
}

export type PreparedHelperAssetUpload =
  | {
      assetKind: 'theme-asset';
      args: Record<string, unknown>;
      explicitRevision?: number;
      preparedTheme: PreparedThemeAsset;
      consumeStagedUpload?: () => void;
    }
  | {
      assetKind: 'work-image';
      args: Record<string, unknown>;
      explicitRevision?: number;
      processedImage: Awaited<ReturnType<typeof processImage>>;
      consumeStagedUpload?: () => void;
    }
  | {
      assetKind: 'work-font';
      args: Record<string, unknown>;
      explicitRevision?: number;
      validatedFont: ReturnType<typeof validatePackageMediaBytes>;
      consumeStagedUpload?: () => void;
    }
  | {
      assetKind: 'work-audio';
      args: Record<string, unknown>;
      explicitRevision?: number;
      validatedAudio: ReturnType<typeof validatePackageMediaBytes>;
      consumeStagedUpload?: () => void;
    };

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
    maxBytes,
    label: assetKind,
  });
  const declaredMime =
    typeof args.mime === 'string' && args.mime.trim()
      ? args.mime.trim().toLowerCase()
      : decoded.dataUriMime;

  const explicitRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);

  if (assetKind === 'theme-asset') {
    const themeAssetKind = inferThemeAssetKind(decoded.bytes, args.themeAssetKind, declaredMime);
    const preparedTheme = await prepareThemeAssetBytes(themeAssetKind, decoded.bytes);
    signal?.throwIfAborted();
    return {
      assetKind: 'theme-asset',
      args,
      explicitRevision,
      preparedTheme,
      consumeStagedUpload: decoded.consumeStagedUpload,
    };
  }

  if (assetKind === 'work-image') {
    const processedImage = await processImage(decoded.bytes);
    signal?.throwIfAborted();
    return {
      assetKind: 'work-image',
      args,
      explicitRevision,
      processedImage,
      consumeStagedUpload: decoded.consumeStagedUpload,
    };
  }

  if (assetKind === 'work-font') {
    const fontMime = inferFontMimeFromBytes(decoded.bytes, declaredMime);
    const validatedFont = validatePackageMediaBytes('font', fontMime, decoded.bytes);
    return {
      assetKind: 'work-font',
      args,
      explicitRevision,
      validatedFont,
      consumeStagedUpload: decoded.consumeStagedUpload,
    };
  }

  const audioMime = inferAudioMimeFromBytes(decoded.bytes, declaredMime);
  const validatedAudio = validatePackageMediaBytes('audio', audioMime, decoded.bytes);
  return {
    assetKind: 'work-audio',
    args,
    explicitRevision,
    validatedAudio,
    consumeStagedUpload: decoded.consumeStagedUpload,
  };
}

export function commitHelperAssetUpload(store: Store, prepared: PreparedHelperAssetUpload) {
  const { args, explicitRevision } = prepared;

  if (prepared.assetKind === 'theme-asset') {
    const targetThemeId =
      args.themeId !== undefined
        ? text(args.themeId, 'theme ID', 100)
        : args.kind === 'theme' && args.id !== undefined
          ? text(args.id, 'theme ID', 100)
          : undefined;

    if (targetThemeId?.startsWith('builtin:')) {
      throw new HelperToolError(400, 'THEME_BUILTIN_READONLY', 'Save a copy under a new ID.');
    }

    const outcome = store.transaction(() => {
      const stored = storePreparedThemeAsset(store.db, prepared.preparedTheme);
      if (!targetThemeId) {
        return {
          assetKind: 'theme-asset' as const,
          themeAssetKind: stored.kind,
          hash: stored.hash,
          mime: stored.mime,
          byteLength: stored.byteLength,
          url: `/api/theme-assets/${stored.hash}`,
          cssUrl: `url("/api/theme-assets/${stored.hash}")`,
        };
      }
      const currentTheme = readTheme(store, targetThemeId);
      const expectedRevision = explicitRevision ?? currentTheme.revision;
      if (currentTheme.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const model = structuredClone(editableResource('theme', currentTheme)) as {
        title: string;
        description: string;
        assets?: ThemeAsset[];
        [key: string]: unknown;
      };
      const existingAssets = [...(model.assets ?? [])];
      const usedNames = new Set(existingAssets.map((a) => a.name));
      const { id: assetName } = normalizeThemeAssetName(
        args.assetName ?? args.assetId,
        typeof args.title === 'string' ? args.title : undefined,
        stored.kind === 'font' ? 'theme-font' : 'theme-bg',
        usedNames
      );
      const nextEntry: ThemeAsset = {
        name: assetName,
        kind: stored.kind,
        hash: stored.hash,
      };
      const existingIdx = existingAssets.findIndex((a) => a.name === assetName);
      let previousHash: string | undefined;
      if (existingIdx >= 0) {
        previousHash = existingAssets[existingIdx]!.hash;
        existingAssets[existingIdx] = nextEntry;
      } else {
        existingAssets.push(nextEntry);
      }
      model.assets = existingAssets;
      const saved = saveResource(store, {
        kind: 'theme',
        id: targetThemeId,
        expectedRevision,
        model: model as unknown as ResourceModel,
      }).saved;
      if (previousHash && previousHash !== stored.hash) {
        const removed = pruneThemeAssets(store.db, [previousHash]);
        if (removed.length) store.scheduleBlobUnlink(removed);
      }
      return {
        assetKind: 'theme-asset' as const,
        themeAssetKind: stored.kind,
        hash: stored.hash,
        mime: stored.mime,
        byteLength: stored.byteLength,
        url: `/api/theme-assets/${stored.hash}`,
        cssUrl: `url("/api/theme-assets/${stored.hash}")`,
        cssVar: `var(${themeAssetVariable(nextEntry)})`,
        themeId: targetThemeId,
        revision: saved.revision,
        assetName,
      };
    });

    prepared.consumeStagedUpload?.();
    return outcome;
  }

  if (prepared.assetKind === 'work-image') {
    const processed = prepared.processedImage;
    const contentId =
      args.contentId !== undefined
        ? text(args.contentId, 'content ID', 100)
        : args.id !== undefined
          ? text(args.id, 'content ID', 100)
          : undefined;

    if (!contentId) {
      store.transaction(() => {
        storeImage(store.db, {
          hash: processed.hash,
          mime: processed.mime,
          bytes: processed.bytes,
          ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
        });
        queueImageCleanup(store.db, [processed.hash]);
      });
      prepared.consumeStagedUpload?.();
      return {
        assetKind: 'work-image' as const,
        hash: processed.hash,
        mime: processed.mime,
        byteLength: processed.bytes.byteLength,
        width: processed.width,
        height: processed.height,
        url: `/api/package-image-blobs/${processed.hash}`,
      };
    }

    const savedResult = store.transaction(() => {
      storeImage(store.db, {
        hash: processed.hash,
        mime: processed.mime,
        bytes: processed.bytes,
        ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
      });
      const content = readForEdit(store, 'content', contentId) as LibraryContent;
      const expectedRevision = explicitRevision ?? content.revision;
      if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const model = structuredClone(editableResource('content', content)) as ContentEditModel;
      const images = [
        ...(isNativeWorkContent(model)
          ? model.work.images
          : isNativePersonaContent(model)
            ? model.persona.images
            : isNativeModuleContent(model)
              ? model.module.images
              : (model.package.images ?? [])),
      ];
      const usedIds = new Set(images.map((img) => img.id));
      const { id: targetId } = normalizeAssetSlug(
        args.assetId ?? args.imageId,
        typeof args.title === 'string' ? args.title : undefined,
        args.setAsPortrait === true ? 'portrait' : 'image',
        usedIds
      );
      const existingIdx = images.findIndex((img) => img.id === targetId);
      let previousHash: string | undefined;
      const allowedUse =
        args.allowedUse === 'profile' || args.allowedUse === 'inline' || args.allowedUse === 'both'
          ? args.allowedUse
          : existingIdx >= 0
            ? images[existingIdx]!.allowedUse
            : args.setAsPortrait === true
              ? 'profile'
              : 'both';
      const titleStr =
        typeof args.title === 'string' && args.title.trim()
          ? args.title.trim().slice(0, 200)
          : existingIdx >= 0
            ? images[existingIdx]!.title
            : targetId;
      const descStr =
        typeof args.description === 'string'
          ? args.description.slice(0, 2000)
          : existingIdx >= 0
            ? images[existingIdx]!.description
            : '';

      const nextImg: PackageImage = {
        id: targetId,
        title: titleStr,
        description: descStr,
        mime: processed.mime,
        blobHash: processed.hash,
        allowedUse,
      };
      if (existingIdx >= 0) {
        previousHash = images[existingIdx]!.blobHash;
        images[existingIdx] = nextImg;
      } else {
        images.push(nextImg);
      }

      if (isNativeWorkContent(model)) {
        const nextVisuals =
          args.visualAsset &&
          typeof args.visualAsset === 'object' &&
          !Array.isArray(args.visualAsset)
            ? {
                ...model.work.visuals,
                assets: {
                  ...model.work.visuals?.assets,
                  [targetId]: resolveVisualAssetEntityRefs(
                    store,
                    contentId,
                    args.visualAsset as Record<string, unknown>
                  ),
                },
              }
            : model.work.visuals;
        model.work = {
          ...model.work,
          images,
          ...(args.setAsPortrait === true ? { portraitImageId: targetId } : {}),
          ...(nextVisuals ? { visuals: nextVisuals } : {}),
        };
      } else if (isNativePersonaContent(model)) {
        model.persona = {
          ...model.persona,
          images,
          ...(args.setAsPortrait === true ? { portraitImageId: targetId } : {}),
        };
      } else if (isNativeModuleContent(model)) {
        model.module = {
          ...model.module,
          images,
          ...(args.setAsPortrait === true ? { portraitImageId: targetId } : {}),
        };
      } else {
        model.package = {
          ...model.package,
          images,
          ...(args.setAsPortrait === true ? { portraitImageId: targetId } : {}),
        };
      }

      const saved = saveResource(store, {
        kind: 'content',
        id: contentId,
        expectedRevision,
        model,
      }).saved as LibraryContent;

      if (previousHash && previousHash !== processed.hash) {
        queueImageCleanup(store.db, [previousHash]);
        store.requestImageCleanup();
      }

      return {
        assetKind: 'work-image' as const,
        contentId,
        revision: saved.revision,
        imageId: targetId,
        title: titleStr,
        allowedUse,
        isPortrait: contentPortraitImageId(saved) === targetId,
        hash: processed.hash,
        mime: processed.mime,
        byteLength: processed.bytes.byteLength,
        width: processed.width,
        height: processed.height,
        url: `/api/package-image-blobs/${processed.hash}`,
      };
    });

    prepared.consumeStagedUpload?.();
    return savedResult;
  }

  if (prepared.assetKind === 'work-font') {
    const validated = prepared.validatedFont;
    const contentId =
      args.contentId !== undefined
        ? text(args.contentId, 'content ID', 100)
        : args.id !== undefined
          ? text(args.id, 'content ID', 100)
          : undefined;

    if (!contentId) {
      storeMediaBlob(store.db, validated);
      prepared.consumeStagedUpload?.();
      return {
        assetKind: 'work-font' as const,
        hash: validated.hash,
        mime: validated.mime,
        byteLength: validated.bytes.byteLength,
        url: `/api/package-media-blobs/${validated.hash}`,
      };
    }

    const savedFont = store.transaction(() => {
      storeMediaBlob(store.db, validated);
      const content = readForEdit(store, 'content', contentId) as LibraryContent;
      if (!isNativeWorkContent(content)) {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'work-font assets can only be attached to Native Works (native-work-v1).'
        );
      }
      const expectedRevision = explicitRevision ?? content.revision;
      if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const model = structuredClone(
        editableResource('content', content)
      ) as NativeWorkContentEditModel;
      const fonts = [...(model.work.fonts ?? [])];
      const usedIds = new Set(fonts.map((f) => f.id));
      const { id: fontId } = normalizeAssetSlug(
        args.assetId,
        typeof args.title === 'string'
          ? args.title
          : typeof args.family === 'string'
            ? args.family
            : undefined,
        'font',
        usedIds
      );
      const existingIdx = fonts.findIndex((f) => f.id === fontId);
      if (existingIdx < 0 && fonts.length >= MAX_WORK_FONTS) {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          `A Native Work can embed at most ${MAX_WORK_FONTS} fonts.`
        );
      }
      const titleStr =
        typeof args.title === 'string' && args.title.trim()
          ? args.title.trim().slice(0, 120)
          : existingIdx >= 0
            ? fonts[existingIdx]!.title
            : fontId;
      const familyStr =
        typeof args.family === 'string' && args.family.replace(/["\\]/gu, '').trim()
          ? args.family.replace(/["\\]/gu, '').trim().slice(0, 80)
          : existingIdx >= 0
            ? fonts[existingIdx]!.family
            : titleStr.replace(/["\\]/gu, '').trim() || fontId;
      const nextFont: NativeWorkFont = {
        id: fontId,
        title: titleStr,
        family: familyStr,
        blobHash: validated.hash,
        mime: validated.mime as PackageFontMime,
        weight:
          typeof args.weight === 'string' && args.weight.trim()
            ? args.weight.trim()
            : existingIdx >= 0
              ? fonts[existingIdx]!.weight
              : '100 900',
        style:
          args.fontStyle === 'normal' || args.fontStyle === 'italic'
            ? args.fontStyle
            : existingIdx >= 0
              ? fonts[existingIdx]!.style
              : 'normal',
        display: 'swap',
      };
      if (existingIdx >= 0) fonts[existingIdx] = nextFont;
      else fonts.push(nextFont);
      model.work = { ...model.work, fonts };
      const saved = saveResource(store, {
        kind: 'content',
        id: contentId,
        expectedRevision,
        model,
      }).saved;
      return {
        assetKind: 'work-font' as const,
        contentId,
        revision: saved.revision,
        fontId,
        family: familyStr,
        hash: validated.hash,
        mime: validated.mime,
        byteLength: validated.bytes.byteLength,
        url: `/api/package-media-blobs/${validated.hash}`,
      };
    });

    prepared.consumeStagedUpload?.();
    return savedFont;
  }

  const validated = prepared.validatedAudio;
  const contentId =
    args.contentId !== undefined
      ? text(args.contentId, 'content ID', 100)
      : args.id !== undefined
        ? text(args.id, 'content ID', 100)
        : undefined;

  if (!contentId) {
    storeMediaBlob(store.db, validated);
    prepared.consumeStagedUpload?.();
    return {
      assetKind: 'work-audio' as const,
      hash: validated.hash,
      mime: validated.mime,
      byteLength: validated.bytes.byteLength,
      url: `/api/package-media-blobs/${validated.hash}`,
    };
  }

  const savedAudio = store.transaction(() => {
    storeMediaBlob(store.db, validated);
    const content = readForEdit(store, 'content', contentId) as LibraryContent;
    if (!isNativeWorkContent(content)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'work-audio assets can only be attached to Native Works (native-work-v1).'
      );
    }
    const expectedRevision = explicitRevision ?? content.revision;
    if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
    const model = structuredClone(
      editableResource('content', content)
    ) as NativeWorkContentEditModel;
    const tracks = [...(model.work.audio?.tracks ?? [])];
    const usedIds = new Set(tracks.map((t) => t.id));
    const trackKind: 'bgm' | 'sfx' = args.audioKind === 'sfx' ? 'sfx' : 'bgm';
    const { id: trackId } = normalizeAssetSlug(
      args.assetId,
      typeof args.title === 'string' ? args.title : undefined,
      trackKind,
      usedIds
    );
    const existingIdx = tracks.findIndex((t) => t.id === trackId);
    if (existingIdx < 0 && tracks.length >= MAX_WORK_AUDIO_TRACKS) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        `A Native Work can embed at most ${MAX_WORK_AUDIO_TRACKS} audio tracks.`
      );
    }
    const titleStr =
      typeof args.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, 120)
        : existingIdx >= 0
          ? tracks[existingIdx]!.title
          : trackId;
    const nextTrack: NativeWorkAudioTrack = {
      id: trackId,
      kind: trackKind,
      title: titleStr,
      blobHash: validated.hash,
      mime: validated.mime as PackageAudioMime,
      loop:
        typeof args.loop === 'boolean'
          ? args.loop
          : existingIdx >= 0
            ? tracks[existingIdx]!.loop
            : trackKind === 'bgm',
      volume:
        typeof args.volume === 'number' && Number.isFinite(args.volume)
          ? Math.max(0, Math.min(1, args.volume))
          : existingIdx >= 0
            ? tracks[existingIdx]!.volume
            : 1,
    };
    if (existingIdx >= 0) tracks[existingIdx] = nextTrack;
    else tracks.push(nextTrack);

    const nextThemes: Record<string, NativeWorkAudioTheme> = {
      ...(model.work.audio?.themes ?? {}),
    };
    let boundThemeId: string | undefined;
    if (typeof args.themeId === 'string' && args.themeId.trim()) {
      const { id: cleanThemeId } = normalizeAssetSlug(args.themeId, undefined, 'theme', new Set());
      boundThemeId = cleanThemeId;
      const existingTheme = nextThemes[cleanThemeId];
      const mergedIds = existingTheme
        ? Array.from(new Set([...existingTheme.trackIds, trackId]))
        : [trackId];
      nextThemes[cleanThemeId] = {
        label:
          typeof args.themeLabel === 'string' && args.themeLabel.trim()
            ? args.themeLabel.trim().slice(0, 80)
            : (existingTheme?.label ?? cleanThemeId),
        trackIds: mergedIds,
        crossfadeMs:
          typeof args.crossfadeMs === 'number' && Number.isFinite(args.crossfadeMs)
            ? Math.max(0, Math.min(10_000, Math.round(args.crossfadeMs)))
            : (existingTheme?.crossfadeMs ?? 1200),
      };
    }

    model.work = {
      ...model.work,
      audio: {
        ...model.work.audio,
        tracks,
        ...(Object.keys(nextThemes).length > 0 ? { themes: nextThemes } : {}),
      },
    };
    const saved = saveResource(store, {
      kind: 'content',
      id: contentId,
      expectedRevision,
      model,
    }).saved;
    return {
      assetKind: 'work-audio' as const,
      contentId,
      revision: saved.revision,
      trackId,
      audioKind: trackKind,
      ...(boundThemeId ? { themeId: boundThemeId } : {}),
      hash: validated.hash,
      mime: validated.mime,
      byteLength: validated.bytes.byteLength,
      url: `/api/package-media-blobs/${validated.hash}`,
    };
  });

  prepared.consumeStagedUpload?.();
  return savedAudio;
}

function renameEntityProjectionImageInTransaction(
  store: Store,
  contentId: string,
  oldImageId: string,
  newImageId: string
): void {
  const rows = store.db
    .prepare('SELECT id, projection_json FROM narrative_entities WHERE content_id=?')
    .all(contentId) as { id: string; projection_json: string }[];
  if (!rows.length) return;
  const now = new Date().toISOString();
  const update = store.db.prepare(
    'UPDATE narrative_entities SET projection_json=?, updated_at=? WHERE content_id=? AND id=?'
  );
  for (const row of rows) {
    let proj: EntityProjectionConfig;
    try {
      proj = JSON.parse(row.projection_json) as EntityProjectionConfig;
    } catch {
      continue;
    }
    let changed = false;
    const next = structuredClone(proj);
    if (next.illustration?.referenceImageId === oldImageId) {
      next.illustration.referenceImageId = newImageId;
      changed = true;
    }
    if (next.illustration?.outfits) {
      for (const outfit of next.illustration.outfits) {
        if (outfit.referenceImageId === oldImageId) {
          outfit.referenceImageId = newImageId;
          changed = true;
        }
      }
    }
    if (next.storyUi?.assetAliases) {
      for (const alias of next.storyUi.assetAliases) {
        if (alias.imageId === oldImageId) {
          alias.imageId = newImageId;
          changed = true;
        }
      }
    }
    if (changed) {
      update.run(JSON.stringify(next), now, contentId, row.id);
    }
  }
}

export function updateNativeWorkImageMetadataInTransaction(
  store: Store,
  content: NativeWorkContent,
  expectedRevision: number,
  rawUpdates: readonly Record<string, unknown>[]
) {
  const model = structuredClone(editableResource('content', content)) as NativeWorkContentEditModel;
  const images = [...model.work.images];
  let portraitImageId = model.work.portraitImageId;
  const visualAssets: Record<string, NativeVisualAsset> = {
    ...(model.work.visuals?.assets ?? {}),
  };
  let visualAssetsTouched = false;
  const visualPresets = model.work.visuals?.presets
    ? structuredClone(model.work.visuals.presets)
    : undefined;
  let visualPresetsTouched = false;
  let openings = model.work.openings.map((op) => structuredClone(op));
  const renames: { from: string; to: string }[] = [];

  for (const raw of rawUpdates) {
    const imageId = text(raw.imageId, 'image ID', 200);
    const idx = images.findIndex((img) => img.id === imageId);
    if (idx < 0) {
      throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT', `Image ${imageId} not found.`);
    }
    const current = images[idx]!;
    let nextId = current.id;
    if (raw.newImageId !== undefined) {
      const usedByOthers = new Set(images.filter((_, i) => i !== idx).map((img) => img.id));
      const { id: candidate } = normalizeAssetSlug(
        raw.newImageId,
        undefined,
        'image',
        usedByOthers
      );
      if (usedByOthers.has(candidate)) {
        throw new HelperToolError(
          409,
          'INVALID_ARGUMENTS',
          `Image ID ${candidate} already exists in this work.`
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

    if (nextId !== imageId) {
      renames.push({ from: imageId, to: nextId });
      if (portraitImageId === imageId) portraitImageId = nextId;
      if (visualAssets[imageId]) {
        visualAssets[nextId] = visualAssets[imageId]!;
        delete visualAssets[imageId];
        visualAssetsTouched = true;
      }
      if (visualPresets) {
        for (const preset of Object.values(visualPresets)) {
          if (preset.backdropImageId === imageId) {
            preset.backdropImageId = nextId;
            visualPresetsTouched = true;
          }
          if (preset.actors) {
            for (const actor of preset.actors) {
              if (actor.imageId === imageId) {
                actor.imageId = nextId;
                visualPresetsTouched = true;
              }
            }
          }
        }
      }
      openings = openings.map((op) =>
        op.card?.coverImageId === imageId
          ? { ...op, card: { ...op.card, coverImageId: nextId } }
          : op
      );
    }

    if (raw.setAsPortrait === true) {
      portraitImageId = nextId;
    } else if (raw.setAsPortrait === false && portraitImageId === nextId) {
      portraitImageId = undefined;
    }

    if (raw.visualAsset !== undefined) {
      if (raw.visualAsset === null) {
        if (visualAssets[nextId]) {
          delete visualAssets[nextId];
          visualAssetsTouched = true;
        }
      } else if (typeof raw.visualAsset === 'object' && !Array.isArray(raw.visualAsset)) {
        visualAssets[nextId] = resolveVisualAssetEntityRefs(
          store,
          content.id,
          raw.visualAsset as Record<string, unknown>
        );
        visualAssetsTouched = true;
      } else {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'visualAsset must be an object or null'
        );
      }
    }
  }

  const previousGraph =
    renames.length > 0 ? (exportPortableNarrativeGraph(store.db, content.id) ?? null) : undefined;
  for (const rename of renames) {
    renameEntityProjectionImageInTransaction(store, content.id, rename.from, rename.to);
  }

  const nextVisuals =
    visualAssetsTouched || visualPresetsTouched || model.work.visuals
      ? {
          ...model.work.visuals,
          ...(visualAssetsTouched || model.work.visuals?.assets
            ? { assets: Object.keys(visualAssets).length > 0 ? visualAssets : undefined }
            : {}),
          ...(visualPresetsTouched && visualPresets ? { presets: visualPresets } : {}),
        }
      : undefined;

  model.work = {
    ...model.work,
    images,
    openings,
    portraitImageId,
    ...(nextVisuals && Object.values(nextVisuals).some((v) => v !== undefined)
      ? { visuals: nextVisuals }
      : { visuals: undefined }),
  };

  return saveResource(
    store,
    {
      kind: 'content',
      id: content.id,
      expectedRevision,
      model,
    },
    previousGraph !== undefined ? { previousGraphOverride: previousGraph } : undefined
  );
}

export function updateNativeContentImageMetadataInTransaction(
  store: Store,
  content: NativePersonaContent | NativeModuleContent,
  expectedRevision: number,
  rawUpdates: readonly Record<string, unknown>[]
) {
  const model = structuredClone(editableResource('content', content)) as
    | NativePersonaContentEditModel
    | NativeModuleContentEditModel;
  const inner = isNativePersonaContent(model) ? model.persona : model.module;
  const images = [...inner.images];
  let portraitImageId = inner.portraitImageId;
  let appearanceProfiles = inner.appearanceProfiles
    ? structuredClone(inner.appearanceProfiles)
    : undefined;

  for (const raw of rawUpdates) {
    const imageId = text(raw.imageId, 'image ID', 200);
    const idx = images.findIndex((img) => img.id === imageId);
    if (idx < 0) {
      throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT', `Image ${imageId} not found.`);
    }
    const current = images[idx]!;
    let nextId = current.id;
    if (raw.newImageId !== undefined) {
      const usedByOthers = new Set(images.filter((_, i) => i !== idx).map((img) => img.id));
      const { id: candidate } = normalizeAssetSlug(
        raw.newImageId,
        undefined,
        'image',
        usedByOthers
      );
      if (usedByOthers.has(candidate)) {
        throw new HelperToolError(
          409,
          'INVALID_ARGUMENTS',
          `Image ID ${candidate} already exists in this content.`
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

    if (nextId !== imageId) {
      if (portraitImageId === imageId) portraitImageId = nextId;
      if (appearanceProfiles) {
        appearanceProfiles = appearanceProfiles.map((profile) => ({
          ...profile,
          ...(profile.referenceImageId === imageId ? { referenceImageId: nextId } : {}),
          ...(profile.outfits
            ? {
                outfits: profile.outfits.map((outfit) =>
                  outfit.referenceImageId === imageId
                    ? { ...outfit, referenceImageId: nextId }
                    : outfit
                ),
              }
            : {}),
        }));
      }
    }

    if (raw.setAsPortrait === true) {
      portraitImageId = nextId;
    } else if (raw.setAsPortrait === false && portraitImageId === nextId) {
      portraitImageId = undefined;
    }
  }

  if (isNativePersonaContent(model)) {
    model.persona = {
      ...model.persona,
      images,
      portraitImageId,
      ...(appearanceProfiles ? { appearanceProfiles } : {}),
    };
  } else {
    model.module = {
      ...model.module,
      images,
      portraitImageId,
      ...(appearanceProfiles ? { appearanceProfiles } : {}),
    };
  }

  return saveResource(store, {
    kind: 'content',
    id: content.id,
    expectedRevision,
    model,
  });
}

function pruneAudioThemesAfterTrackRemoval(
  themes: Record<string, NativeWorkAudioTheme> | undefined,
  survivingTrackIds: ReadonlySet<string>
): Record<string, NativeWorkAudioTheme> | undefined {
  if (!themes) return undefined;
  const cleaned: Record<string, NativeWorkAudioTheme> = {};
  for (const [thId, th] of Object.entries(themes)) {
    const keptIds = th.trackIds.filter((id) => survivingTrackIds.has(id));
    if (keptIds.length > 0) {
      cleaned[thId] = { ...th, trackIds: keptIds };
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function collectReferencedNativeWorkAssets(
  store: Store,
  contentId: string,
  work: NativeWorkContent['work']
): {
  usedImageIds: Set<string>;
  usedImageAliases: Set<string>;
  usedImageHashes: Set<string>;
  usedAudioIds: Set<string>;
  usedAudioAliases: Set<string>;
  usedFontFamilies: Set<string>;
  usedMediaHashes: Set<string>;
} {
  const usedImageIds = new Set<string>();
  const usedImageAliases = new Set<string>();
  const usedImageHashes = new Set<string>();
  const usedAudioIds = new Set<string>();
  const usedAudioAliases = new Set<string>();
  const usedFontFamilies = new Set<string>();
  const usedMediaHashes = new Set<string>();

  if (work.portraitImageId) usedImageIds.add(work.portraitImageId);
  for (const id of Object.keys(work.visuals?.assets ?? {})) usedImageIds.add(id);
  for (const preset of Object.values(work.visuals?.presets ?? {})) {
    if (preset.backdropImageId) usedImageIds.add(preset.backdropImageId);
    for (const actor of preset.actors ?? []) {
      if (actor.imageId) usedImageIds.add(actor.imageId);
    }
  }
  for (const opening of work.openings) {
    if (opening.card?.coverImageId) usedImageIds.add(opening.card.coverImageId);
  }
  for (const theme of Object.values(work.audio?.themes ?? {})) {
    for (const trackId of theme.trackIds) usedAudioIds.add(trackId);
  }

  const graph = readNarrativeGraph(store.db, contentId);
  for (const entity of graph.entities) {
    for (const imgId of collectProjectionImageIds(entity.projection)) {
      usedImageIds.add(imgId);
    }
  }

  const textCorpus = [
    work.premiseMd,
    work.worldMd,
    ...work.openings.map((o) => o.textMd),
    ...(work.documents ?? []).map((d) => d.textMd),
    work.visuals?.guideMd ?? '',
    work.presentation?.css?.readerCss ?? '',
    work.presentation?.css?.viewCss ?? '',
    work.audio?.guideMd ?? '',
    ...(work.views ?? []).flatMap((v) => [v.css ?? '', v.description ?? '']),
    ...(work.scripts?.modules ?? []).map((m) => m.source),
    JSON.stringify(graph),
  ].join('\n');

  const addAliasCandidates = (targetSet: Set<string>, rawToken: string) => {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    targetSet.add(trimmed);
    targetSet.add(trimmed.toLowerCase());
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx >= 0 && slashIdx < trimmed.length - 1) {
      const tail = trimmed.slice(slashIdx + 1).trim();
      if (tail) {
        targetSet.add(tail);
        targetSet.add(tail.toLowerCase());
      }
    }
  };

  for (const m of textCorpus.matchAll(/\{\{\s*(img|bgm|sfx)::([^}\r\n]+?)\s*\}\}/giu)) {
    const kind = m[1]!.toLowerCase();
    const alias = m[2]!.trim();
    if (kind === 'img') {
      usedImageIds.add(alias);
      addAliasCandidates(usedImageAliases, alias);
    } else {
      usedAudioIds.add(alias);
      addAliasCandidates(usedAudioAliases, alias);
    }
  }
  for (const m of textCorpus.matchAll(/\/api\/package-image-blobs\/([a-f0-9]{64})/giu)) {
    usedImageHashes.add(m[1]!.toLowerCase());
  }
  for (const m of textCorpus.matchAll(/\/api\/package-media-blobs\/([a-f0-9]{64})/giu)) {
    usedMediaHashes.add(m[1]!.toLowerCase());
  }
  for (const m of textCorpus.matchAll(/data-ui-(?:bgm|sfx)\s*=\s*["']([^"']+)["']/giu)) {
    const alias = m[1]!.trim();
    usedAudioIds.add(alias);
    addAliasCandidates(usedAudioAliases, alias);
  }
  for (const font of work.fonts ?? []) {
    if (textCorpus.includes(font.family)) {
      usedFontFamilies.add(font.family);
    }
  }

  return {
    usedImageIds,
    usedImageAliases,
    usedImageHashes,
    usedAudioIds,
    usedAudioAliases,
    usedFontFamilies,
    usedMediaHashes,
  };
}

export function deleteOrPruneHelperAsset(store: Store, args: Record<string, unknown>) {
  const explicitRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);
  const pruneUnused = args.pruneUnused === true;

  const isThemeAssetTarget =
    args.assetKind === 'theme-asset' ||
    (args.assetKind === undefined && args.themeId !== undefined && args.contentId === undefined);

  const targetThemeId =
    isThemeAssetTarget && args.themeId !== undefined
      ? text(args.themeId, 'theme ID', 100)
      : args.assetKind === 'theme-asset' && args.id !== undefined
        ? text(args.id, 'theme ID', 100)
        : undefined;

  if (isThemeAssetTarget) {
    if (!targetThemeId) {
      if (!pruneUnused) {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'themeId (or pruneUnused=true) is required for theme-asset deletion.'
        );
      }
      const allHashes = (
        store.db.prepare('SELECT hash FROM theme_assets').all() as { hash: string }[]
      ).map((r) => String(r.hash));
      const removed = pruneThemeAssets(store.db, allHashes);
      if (removed.length) store.scheduleBlobUnlink(removed);
      return { assetKind: 'theme-asset' as const, prunedHashes: removed };
    }
    if (targetThemeId.startsWith('builtin:')) {
      throw new HelperToolError(400, 'THEME_BUILTIN_READONLY');
    }
    return store.transaction(() => {
      const theme = readTheme(store, targetThemeId);
      const expectedRevision = explicitRevision ?? theme.revision;
      if (theme.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
      const model = structuredClone(editableResource('theme', theme)) as {
        assets?: ThemeAsset[];
        appCss?: string;
        messageCss?: string;
        templateHtml?: string;
        templateCss?: string;
        storyUi?: { css?: string; boardCss?: string };
        [key: string]: unknown;
      };
      const assets = [...(model.assets ?? [])];
      let kept: ThemeAsset[];
      let removedAssets: ThemeAsset[];
      if (pruneUnused) {
        const cssCorpus = [
          model.appCss ?? '',
          model.messageCss ?? '',
          model.templateHtml ?? '',
          model.templateCss ?? '',
          model.storyUi?.css ?? '',
          model.storyUi?.boardCss ?? '',
        ].join('\n');
        const isThemeAssetReferenced = (a: ThemeAsset) =>
          cssCorpus.includes(a.hash) || cssCorpus.includes(themeAssetVariable(a));
        kept = assets.filter(isThemeAssetReferenced);
        removedAssets = assets.filter((a) => !isThemeAssetReferenced(a));
      } else {
        const rawTargetName =
          typeof args.assetName === 'string' && args.assetName.trim()
            ? args.assetName.trim()
            : typeof args.assetId === 'string' && args.assetId.trim()
              ? args.assetId.trim()
              : undefined;
        const normalizedTargetName = rawTargetName
          ? normalizeThemeAssetName(rawTargetName, undefined, 'asset', new Set()).id
          : undefined;
        const targetHash =
          typeof args.hash === 'string' && args.hash.trim() ? args.hash.trim() : undefined;
        if (!rawTargetName && !targetHash) {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'Pass assetName, assetId, hash, or pruneUnused=true for theme-asset deletion.'
          );
        }
        removedAssets = assets.filter(
          (a) =>
            (rawTargetName && (a.name === rawTargetName || a.name === normalizedTargetName)) ||
            (targetHash && a.hash === targetHash)
        );
        if (!removedAssets.length) {
          throw new HelperToolError(404, 'THEME_ASSET_NOT_FOUND', 'Target theme asset not found.');
        }
        kept = assets.filter(
          (a) =>
            !(
              (rawTargetName && (a.name === rawTargetName || a.name === normalizedTargetName)) ||
              (targetHash && a.hash === targetHash)
            )
        );
      }

      if (!removedAssets.length) {
        return {
          assetKind: 'theme-asset' as const,
          themeId: targetThemeId,
          revision: theme.revision,
          removedNames: [] as string[],
        };
      }
      model.assets = kept;
      const saved = saveResource(store, {
        kind: 'theme',
        id: targetThemeId,
        expectedRevision,
        model: model as unknown as ResourceModel,
      }).saved;
      const unlinked = pruneThemeAssets(
        store.db,
        removedAssets.map((a) => a.hash)
      );
      if (unlinked.length) store.scheduleBlobUnlink(unlinked);
      return {
        assetKind: 'theme-asset' as const,
        themeId: targetThemeId,
        revision: saved.revision,
        removedNames: removedAssets.map((a) => a.name),
      };
    });
  }

  const contentId = text(args.contentId ?? args.id, 'content ID', 100);
  return store.transaction(() => {
    const content = readForEdit(store, 'content', contentId) as LibraryContent;
    const expectedRevision = explicitRevision ?? content.revision;
    if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');

    if (!isNativeWorkContent(content)) {
      if (pruneUnused || (args.assetKind && args.assetKind !== 'work-image')) {
        throw new HelperToolError(
          400,
          'INVALID_ARGUMENTS',
          'Only Native Works support media/unused asset pruning.'
        );
      }
      const targetId = text(args.assetId ?? args.imageId, 'image ID', 200);
      const model = structuredClone(editableResource('content', content)) as ContentEditModel;
      if (isNativePersonaContent(model)) {
        const hit = model.persona.images.find((img) => img.id === targetId);
        if (!hit) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
        model.persona = pruneNativePersonaImageId(model.persona, targetId);
        const saved = saveResource(store, {
          kind: 'content',
          id: contentId,
          expectedRevision,
          model,
        }).saved;
        queueImageCleanup(store.db, [hit.blobHash]);
        store.requestImageCleanup();
        return {
          contentId,
          revision: saved.revision,
          removedImages: [targetId],
        };
      }
      if (isNativeModuleContent(model)) {
        const hit = model.module.images.find((img) => img.id === targetId);
        if (!hit) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
        model.module = pruneNativeModuleImageId(model.module, targetId);
        const saved = saveResource(store, {
          kind: 'content',
          id: contentId,
          expectedRevision,
          model,
        }).saved;
        queueImageCleanup(store.db, [hit.blobHash]);
        store.requestImageCleanup();
        return {
          contentId,
          revision: saved.revision,
          removedImages: [targetId],
        };
      }
      if (isLegacyRisuContent(model)) {
        const before = model.package.images ?? [];
        const removed = before.filter((img) => img.id === targetId);
        if (!removed.length) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
        model.package = {
          ...model.package,
          images: before.filter((img) => img.id !== targetId),
          ...(model.package.portraitImageId === targetId ? { portraitImageId: undefined } : {}),
        };
        const saved = saveResource(store, {
          kind: 'content',
          id: contentId,
          expectedRevision,
          model,
        }).saved;
        queueImageCleanup(
          store.db,
          removed.map((img) => img.blobHash)
        );
        store.requestImageCleanup();
        return {
          contentId,
          revision: saved.revision,
          removedImages: [targetId],
        };
      }
    }

    const nativeContent = content as NativeWorkContent;
    const model = structuredClone(
      editableResource('content', nativeContent)
    ) as NativeWorkContentEditModel;

    let removedImages: string[] = [];
    let removedTracks: string[] = [];
    let removedFonts: string[] = [];
    const droppedHashes: string[] = [];

    if (pruneUnused) {
      const refs = collectReferencedNativeWorkAssets(store, contentId, model.work);
      const filterKind = typeof args.assetKind === 'string' ? args.assetKind : undefined;

      if (!filterKind || filterKind === 'work-image') {
        for (const img of [...model.work.images]) {
          const titleKey = img.title.trim();
          const visualAliases = model.work.visuals?.assets?.[img.id]?.aliases ?? [];
          const isUsed =
            refs.usedImageIds.has(img.id) ||
            refs.usedImageAliases.has(img.id.toLowerCase()) ||
            refs.usedImageHashes.has(img.blobHash) ||
            (titleKey.length > 0 &&
              (refs.usedImageAliases.has(titleKey) ||
                refs.usedImageAliases.has(titleKey.toLowerCase()))) ||
            visualAliases.some(
              (al) => refs.usedImageAliases.has(al) || refs.usedImageAliases.has(al.toLowerCase())
            );
          if (!isUsed) {
            removedImages.push(img.id);
            droppedHashes.push(img.blobHash);
            model.work = pruneNativeWorkImageId(model.work, img.id).work;
          }
        }
      }

      if ((!filterKind || filterKind === 'work-audio') && model.work.audio?.tracks) {
        const keptTracks: NativeWorkAudioTrack[] = [];
        for (const track of model.work.audio.tracks) {
          const titleKey = track.title.trim();
          const trackAliases = track.aliases ?? [];
          const isUsed =
            refs.usedAudioIds.has(track.id) ||
            refs.usedAudioAliases.has(track.id.toLowerCase()) ||
            refs.usedMediaHashes.has(track.blobHash) ||
            (titleKey.length > 0 &&
              (refs.usedAudioAliases.has(titleKey) ||
                refs.usedAudioAliases.has(titleKey.toLowerCase()))) ||
            trackAliases.some(
              (al) => refs.usedAudioAliases.has(al) || refs.usedAudioAliases.has(al.toLowerCase())
            );
          if (isUsed) {
            keptTracks.push(track);
          } else {
            removedTracks.push(track.id);
            droppedHashes.push(track.blobHash);
          }
        }
        const survivingTrackIds = new Set(keptTracks.map((t) => t.id));
        const nextThemes = pruneAudioThemesAfterTrackRemoval(
          model.work.audio.themes,
          survivingTrackIds
        );
        if (keptTracks.length > 0 || nextThemes || model.work.audio.guideMd) {
          model.work.audio = {
            ...model.work.audio,
            tracks: keptTracks,
            ...(nextThemes ? { themes: nextThemes } : { themes: undefined }),
          };
          if (!nextThemes) delete model.work.audio.themes;
        } else {
          delete model.work.audio;
        }
      }

      if ((!filterKind || filterKind === 'work-font') && model.work.fonts) {
        const keptFonts: NativeWorkFont[] = [];
        for (const font of model.work.fonts) {
          if (refs.usedFontFamilies.has(font.family) || refs.usedMediaHashes.has(font.blobHash)) {
            keptFonts.push(font);
          } else {
            removedFonts.push(font.id);
            droppedHashes.push(font.blobHash);
          }
        }
        if (keptFonts.length > 0) model.work.fonts = keptFonts;
        else delete model.work.fonts;
      }
    } else {
      const targetId = text(args.assetId ?? args.imageId, 'asset ID', 200);
      const kindFilter = typeof args.assetKind === 'string' ? args.assetKind : undefined;

      if (!kindFilter || kindFilter === 'work-image') {
        const hit = model.work.images.find((img) => img.id === targetId);
        if (hit) {
          removedImages.push(hit.id);
          droppedHashes.push(hit.blobHash);
          model.work = pruneNativeWorkImageId(model.work, targetId).work;
        }
      }

      if (
        removedImages.length === 0 &&
        (!kindFilter || kindFilter === 'work-audio') &&
        model.work.audio?.tracks
      ) {
        const hit = model.work.audio.tracks.find((t) => t.id === targetId);
        if (hit) {
          removedTracks.push(hit.id);
          droppedHashes.push(hit.blobHash);
          const nextTracks = model.work.audio.tracks.filter((t) => t.id !== targetId);
          const survivingTrackIds = new Set(nextTracks.map((t) => t.id));
          const nextThemes = pruneAudioThemesAfterTrackRemoval(
            model.work.audio.themes,
            survivingTrackIds
          );
          if (nextTracks.length > 0 || nextThemes || model.work.audio.guideMd) {
            model.work.audio = {
              ...model.work.audio,
              tracks: nextTracks,
              ...(nextThemes ? { themes: nextThemes } : { themes: undefined }),
            };
            if (!nextThemes) delete model.work.audio.themes;
          } else {
            delete model.work.audio;
          }
        }
      }

      if (
        removedImages.length === 0 &&
        removedTracks.length === 0 &&
        (!kindFilter || kindFilter === 'work-font') &&
        model.work.fonts
      ) {
        const hit = model.work.fonts.find((f) => f.id === targetId);
        if (hit) {
          removedFonts.push(hit.id);
          droppedHashes.push(hit.blobHash);
          const nextFonts = model.work.fonts.filter((f) => f.id !== targetId);
          if (nextFonts.length > 0) model.work.fonts = nextFonts;
          else delete model.work.fonts;
        }
      }

      if (!removedImages.length && !removedTracks.length && !removedFonts.length) {
        throw new HelperToolError(
          404,
          'ASSET_NOT_FOUND',
          `Asset ${targetId} was not found in content ${contentId}.`
        );
      }
    }

    if (!removedImages.length && !removedTracks.length && !removedFonts.length) {
      return {
        contentId,
        revision: nativeContent.revision,
        removedImages,
        removedTracks,
        removedFonts,
      };
    }

    const saved = saveResource(store, {
      kind: 'content',
      id: contentId,
      expectedRevision,
      model,
    }).saved;

    if (droppedHashes.length > 0) {
      queueImageCleanup(store.db, droppedHashes);
      store.requestImageCleanup();
    }

    return {
      contentId,
      revision: saved.revision,
      removedImages,
      removedTracks,
      removedFonts,
    };
  });
}

export function normalizeNativeWorkModelForSave(
  rawModel: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) return rawModel;
  if (rawModel.format === NATIVE_PERSONA_FORMAT) {
    const defaults = createEmptyNativePersona();
    const rawPersona =
      rawModel.persona && typeof rawModel.persona === 'object' && !Array.isArray(rawModel.persona)
        ? (rawModel.persona as Record<string, unknown>)
        : {};
    const mergedPersona: Record<string, unknown> = {
      ...defaults,
      ...rawPersona,
    };
    if (mergedPersona.portraitImageId === null) {
      delete mergedPersona.portraitImageId;
    }
    return {
      kind: 'persona',
      description: '',
      ...rawModel,
      persona: mergedPersona,
    };
  }
  if (rawModel.format === NATIVE_MODULE_FORMAT) {
    const defaults = createEmptyNativeModule();
    const rawModule =
      rawModel.module && typeof rawModel.module === 'object' && !Array.isArray(rawModel.module)
        ? (rawModel.module as Record<string, unknown>)
        : {};
    const mergedModule: Record<string, unknown> = {
      ...defaults,
      ...rawModule,
    };
    if (mergedModule.portraitImageId === null) {
      delete mergedModule.portraitImageId;
    }
    return {
      kind: 'module',
      description: '',
      ...rawModel,
      module: mergedModule,
    };
  }
  if (rawModel.format !== NATIVE_WORK_FORMAT) return rawModel;
  const defaults = createEmptyNativeWork();
  const rawWork =
    rawModel.work && typeof rawModel.work === 'object' && !Array.isArray(rawModel.work)
      ? (rawModel.work as Record<string, unknown>)
      : {};
  const mergedWork: Record<string, unknown> = {
    ...defaults,
    ...rawWork,
  };
  if (mergedWork.defaultLocationId === null) {
    delete mergedWork.defaultLocationId;
  }
  if (mergedWork.portraitImageId === null) {
    delete mergedWork.portraitImageId;
  }
  return {
    kind: 'bot',
    description: '',
    ...rawModel,
    work: mergedWork,
  };
}

export function extractGraphInputFromSaveArgs(
  rawModel: Record<string, unknown>,
  explicitGraph: unknown
): {
  cleanModel: Record<string, unknown>;
  graphInput: PortableNarrativeGraph | null;
} {
  const hasModelOverlay = [...UNIFIED_GRAPH_ROOT_KEYS].some((k) => rawModel[k] !== undefined);
  if (!hasModelOverlay && explicitGraph === undefined) {
    return { cleanModel: rawModel, graphInput: null };
  }
  const { cleanModel, overlayGraph } = stripGraphOverlay(rawModel as unknown as ResourceModel);
  if (explicitGraph === undefined) {
    return {
      cleanModel: cleanModel as unknown as Record<string, unknown>,
      graphInput: overlayGraph,
    };
  }
  const rec = record(explicitGraph);
  const graph: PortableNarrativeGraph = {
    entities: Array.isArray(rec.entities)
      ? (rec.entities as PortableNarrativeGraph['entities'])
      : overlayGraph.entities,
    relations: Array.isArray(rec.relations)
      ? (rec.relations as PortableNarrativeGraph['relations'])
      : overlayGraph.relations,
    voiceSeeds: Array.isArray(rec.voiceSeeds)
      ? (rec.voiceSeeds as PortableNarrativeGraph['voiceSeeds'])
      : overlayGraph.voiceSeeds,
    epistemics: Array.isArray(rec.epistemics)
      ? (rec.epistemics as PortableNarrativeGraph['epistemics'])
      : overlayGraph.epistemics,
  };
  return { cleanModel: cleanModel as unknown as Record<string, unknown>, graphInput: graph };
}

export function saveContentWithUnifiedGraph(
  store: Store,
  input: {
    id?: string | null;
    expectedRevision?: number;
    cleanModel: Record<string, unknown>;
    graphInput: PortableNarrativeGraph;
  }
) {
  return store.transaction(() => {
    const existing = input.id ? (readForEdit(store, 'content', input.id) as LibraryContent) : null;
    if (
      existing &&
      input.expectedRevision !== undefined &&
      existing.revision !== input.expectedRevision
    ) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }

    const createId = existing ? existing.id : randomUUID();
    const isNativeCreate = input.cleanModel.format === NATIVE_WORK_FORMAT;
    const isNativePersonaCreate = input.cleanModel.format === NATIVE_PERSONA_FORMAT;
    const isNativeModuleCreate = input.cleanModel.format === NATIVE_MODULE_FORMAT;
    const placeholderOwner: LibraryContent =
      existing ??
      (isNativeCreate
        ? ({
            id: createId,
            revision: 0,
            format: NATIVE_WORK_FORMAT,
            kind: 'bot',
            title: typeof input.cleanModel.title === 'string' ? input.cleanModel.title : 'New Work',
            description:
              typeof input.cleanModel.description === 'string' ? input.cleanModel.description : '',
            work: {
              ...createEmptyNativeWork(),
              ...(input.cleanModel.work &&
              typeof input.cleanModel.work === 'object' &&
              !Array.isArray(input.cleanModel.work)
                ? (input.cleanModel.work as Record<string, unknown>)
                : {}),
            } as NativeWorkContent['work'],
          } as NativeWorkContent)
        : isNativePersonaCreate
          ? ({
              id: createId,
              revision: 0,
              format: NATIVE_PERSONA_FORMAT,
              kind: 'persona',
              title:
                typeof input.cleanModel.title === 'string' ? input.cleanModel.title : 'New Persona',
              description:
                typeof input.cleanModel.description === 'string'
                  ? input.cleanModel.description
                  : '',
              persona: {
                ...createEmptyNativePersona(),
                ...(input.cleanModel.persona &&
                typeof input.cleanModel.persona === 'object' &&
                !Array.isArray(input.cleanModel.persona)
                  ? (input.cleanModel.persona as Record<string, unknown>)
                  : {}),
              } as NativePersonaContent['persona'],
            } as NativePersonaContent)
          : isNativeModuleCreate
            ? ({
                id: createId,
                revision: 0,
                format: NATIVE_MODULE_FORMAT,
                kind: 'module',
                title:
                  typeof input.cleanModel.title === 'string'
                    ? input.cleanModel.title
                    : 'New Module',
                description:
                  typeof input.cleanModel.description === 'string'
                    ? input.cleanModel.description
                    : '',
                module: {
                  ...createEmptyNativeModule(),
                  ...(input.cleanModel.module &&
                  typeof input.cleanModel.module === 'object' &&
                  !Array.isArray(input.cleanModel.module)
                    ? (input.cleanModel.module as Record<string, unknown>)
                    : {}),
                } as NativeModuleContent['module'],
              } as NativeModuleContent)
            : ({
                id: createId,
                revision: 0,
                kind:
                  input.cleanModel.kind === 'persona' || input.cleanModel.kind === 'module'
                    ? input.cleanModel.kind
                    : 'bot',
                title:
                  typeof input.cleanModel.title === 'string' ? input.cleanModel.title : 'New Bot',
                description:
                  typeof input.cleanModel.description === 'string'
                    ? input.cleanModel.description
                    : '',
                package:
                  input.cleanModel.package &&
                  typeof input.cleanModel.package === 'object' &&
                  !Array.isArray(input.cleanModel.package)
                    ? input.cleanModel.package
                    : { images: [] },
              } as unknown as LibraryContent));

    const previousGraph = existing
      ? (exportPortableNarrativeGraph(store.db, existing.id) ?? emptyPortableGraph())
      : null;
    const existingEntityIdBySlug = new Map<string, string>(
      (previousGraph?.entities ?? []).map((e) => [e.slug, e.id])
    );
    const existingEpistemicIdBySlug = new Map<string, string>(
      (previousGraph?.epistemics ?? []).map((e) => [e.slug, e.id])
    );
    const hydratedGraphInput: PortableNarrativeGraph = previousGraph
      ? {
          ...input.graphInput,
          entities: (input.graphInput.entities as unknown[]).map((raw) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
            const rec = raw as Record<string, unknown>;
            if (typeof rec.id === 'string' && rec.id.trim()) return rec;
            const nameStr = typeof rec.name === 'string' ? rec.name : '';
            const candidateSlug =
              typeof rec.slug === 'string' && rec.slug.trim()
                ? rec.slug.trim()
                : nameStr
                  ? normalizeEntitySlug(nameStr, 'entity')
                  : '';
            const inheritedId = candidateSlug
              ? existingEntityIdBySlug.get(candidateSlug)
              : undefined;
            return inheritedId ? { ...rec, id: inheritedId } : rec;
          }) as PortableNarrativeGraph['entities'],
          epistemics: (input.graphInput.epistemics as unknown[]).map((raw) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
            const rec = raw as Record<string, unknown>;
            if (typeof rec.id === 'string' && rec.id.trim()) return rec;
            const titleStr = typeof rec.title === 'string' ? rec.title : '';
            const candidateSlug =
              typeof rec.slug === 'string' && rec.slug.trim()
                ? rec.slug.trim()
                : titleStr
                  ? normalizeEntitySlug(titleStr, 'secret')
                  : '';
            const inheritedId = candidateSlug
              ? existingEpistemicIdBySlug.get(candidateSlug)
              : undefined;
            return inheritedId ? { ...rec, id: inheritedId } : rec;
          }) as PortableNarrativeGraph['epistemics'],
        }
      : input.graphInput;
    const removedEntityIds = new Set<string>((previousGraph?.entities ?? []).map((e) => e.id));
    const removedEpistemicIds = new Set<string>((previousGraph?.epistemics ?? []).map((e) => e.id));

    let validatedModel: ContentEditModel;
    let validatedGraph: PortableNarrativeGraph;
    try {
      const normalized = validateAndNormalizeUnifiedWorkOverlay(
        store,
        placeholderOwner,
        input.cleanModel as unknown as ContentEditModel,
        hydratedGraphInput,
        removedEntityIds,
        removedEpistemicIds,
        true
      );
      validatedModel = normalized.validatedModel;
      validatedGraph = normalized.validatedGraph;
    } catch (error) {
      throw asAppError(error);
    }

    if (existing) {
      replaceNarrativeGraphInTransaction(store, existing.id, validatedGraph);
      const savedResult = saveResource(
        store,
        {
          kind: 'content',
          id: existing.id,
          expectedRevision: existing.revision,
          model: validatedModel,
        },
        { previousGraphOverride: previousGraph }
      );
      return {
        ...savedResult,
        graphCounts: {
          entities: validatedGraph.entities.length,
          relations: validatedGraph.relations.length,
          voiceSeeds: validatedGraph.voiceSeeds.length,
          epistemics: validatedGraph.epistemics.length,
        },
      };
    }

    const createdContent = store.product.content(
      validatedModel,
      undefined,
      true,
      createId
    ) as LibraryContent;
    replaceNarrativeGraphInTransaction(store, createdContent.id, validatedGraph);
    // Record baseline undo awareness isn't needed on initial revision 1 creation, matching saveResource
    void buildWorkUndoPayload;
    void pushResourceUndoSnapshotInTransaction;
    return {
      saved: createdContent,
      created: true,
      graphCounts: {
        entities: validatedGraph.entities.length,
        relations: validatedGraph.relations.length,
        voiceSeeds: validatedGraph.voiceSeeds.length,
        epistemics: validatedGraph.epistemics.length,
      },
    };
  });
}
