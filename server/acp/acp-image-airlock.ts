import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AcpGeneratedImage } from '../../core/acp.js';
import type { IllustrationJobInput, IllustrationReferenceRole } from '../../core/illustration.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../../core/illustration-presets.js';
import {
  contentImages,
  contentPortraitImageId,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import type { PackageImage } from '../../core/package-images.js';
import { editableResource, type ContentEditModel } from '../../core/resource-editing.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { queueImageCleanup } from '../db/unused-data.js';
import {
  illustrationPresetPreferences,
  readIllustrationPreset,
  updateIllustrationPresetOrganization,
} from '../illustration/illustration-presets.js';
import {
  illustrationPresentation,
  newIllustrationPresentation,
  saveIllustrationPresentation,
} from '../illustration/illustration-presentation.js';
import {
  illustrationReferenceCandidates,
  illustrationReferences,
  updateIllustrationReferences,
} from '../illustration/illustration-settings.js';
import { MAX_IMAGE_INPUT_BYTES, processImage } from '../illustration/image-processing.js';
import { readImage, storeImage } from '../illustration/image-storage.js';
import { LibraryOrganizationStore } from '../library/library-organization.js';
import { saveResource } from '../library/resource-service.js';
import { pruneThemeAssets, storePreparedThemeAsset } from '../library/theme-assets.js';
import { readTheme } from '../library/themes.js';
import type { ThemeAsset } from '../../core/themes.js';
import type { ResourceModel } from '../../core/resource-editing.js';
import { normalizeAssetSlug, normalizeThemeAssetName } from '../helper/helper-asset-tools.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';
import type { AcpPaths } from './acp-environment.js';

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/u;
const SAFE_IMAGE_FILENAME = /^[A-Za-z0-9._-]{1,180}\.(png|jpe?g|webp|gif|avif)$/iu;
const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const STAGED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

function assertSafeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!SAFE_SESSION_ID.test(trimmed)) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Invalid ACP session ID');
  }
  return trimmed;
}

function isWithinDir(filePath: string, rootDir: string): boolean {
  if (!existsSync(rootDir) || !existsSync(filePath)) return false;
  try {
    const realRoot = realpathSync(rootDir);
    const realTarget = realpathSync(filePath);
    const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    const rel = relative(normRoot, normTarget);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function resolveAllowedAcpImagePath(
  rawPath: string,
  paths: AcpPaths,
  sessionId: string
): { realPath: string; fileName: string; mime: string } {
  const safeSession = assertSafeSessionId(sessionId);
  const candidate = rawPath.trim();
  if (!candidate) {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Image path is required');
  }
  const ext = extname(candidate).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new HelperToolError(400, 'IMAGE_FORMAT_UNSUPPORTED', 'Unsupported image extension');
  }
  const sessionBrainDir = join(paths.brainDir, safeSession);
  const sessionStagedDir = join(paths.stagedImagesDir, safeSession);
  const resolved = resolve(candidate);
  if (!existsSync(resolved)) {
    throw new HelperToolError(404, 'IMAGE_NOT_FOUND', 'Image file was not found in the session');
  }
  const insideBrain = isWithinDir(resolved, sessionBrainDir);
  const insideStaged = isWithinDir(resolved, sessionStagedDir);
  if (!insideBrain && !insideStaged) {
    throw new HelperToolError(
      403,
      'ACP_IMAGE_PATH_DENIED',
      'Only images inside the current ACP session brain or airlock directory can be used.'
    );
  }
  const realPath = realpathSync(resolved);
  const stat = statSync(realPath);
  if (!stat.isFile()) {
    throw new HelperToolError(400, 'IMAGE_INVALID', 'Path does not point to a file');
  }
  if (stat.size <= 0 || stat.size > MAX_IMAGE_INPUT_BYTES) {
    throw new HelperToolError(400, 'IMAGE_TOO_LARGE', 'Image exceeds maximum allowed size');
  }
  return {
    realPath,
    fileName: basename(realPath),
    mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
  };
}

function pruneExpiredStagedSessions(stagedRoot: string, keepSessionId: string): void {
  if (!existsSync(stagedRoot)) return;
  const now = Date.now();
  try {
    for (const entry of readdirSync(stagedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keepSessionId) continue;
      const fullPath = join(stagedRoot, entry.name);
      try {
        const stat = statSync(fullPath);
        if (now - stat.mtimeMs > STAGED_MAX_AGE_MS) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore cleanup races.
      }
    }
  } catch {
    // Ignore directory read errors.
  }
}

export function cleanupSessionStagedImages(paths: AcpPaths, sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  try {
    rmSync(join(paths.stagedImagesDir, sessionId), { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function safeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
  return cleaned || 'image';
}

export type StageUimoriImageInput =
  | { sourceKind: 'package-image'; contentId: string; imageId: string }
  | { sourceKind: 'illustration-cut'; chatId: string; imageId: string }
  | { sourceKind: 'illustration-reference'; chatId: string; ref: string }
  | { sourceKind: 'folder-cover'; folderId: string }
  | { sourceKind: 'illustration-preset-preview'; presetId: string };

export function stageUimoriImageForAcp(
  store: Store,
  paths: AcpPaths,
  sessionId: string,
  input: StageUimoriImageInput
): {
  path: string;
  mime: string;
  hash: string;
  sourceKind: StageUimoriImageInput['sourceKind'];
  label: string;
} {
  const safeSession = assertSafeSessionId(sessionId);
  let hash = '';
  let label = '';

  if (input.sourceKind === 'package-image') {
    const content = store.product.available('content', input.contentId);
    const image = contentImages(content).find((entry) => entry.id === input.imageId);
    if (!image) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
    hash = image.blobHash;
    label = `${content.title} - ${image.title || image.id}`;
  } else if (input.sourceKind === 'illustration-cut') {
    store.chat(input.chatId);
    const row = store.db
      .prepare('SELECT hash, body FROM illustration_images WHERE id=? AND chat_id=?')
      .get(input.imageId, input.chatId) as { hash: string; body: string } | undefined;
    if (!row) throw new HelperToolError(404, 'IMAGE_NOT_FOUND', 'Illustration cut image not found');
    hash = row.hash;
    try {
      const parsed = JSON.parse(row.body) as { caption?: string };
      label = parsed.caption?.trim() || `illustration-${input.imageId.slice(0, 8)}`;
    } catch {
      label = `illustration-${input.imageId.slice(0, 8)}`;
    }
  } else if (input.sourceKind === 'illustration-reference') {
    const asset = illustrationReferenceCandidates(store, input.chatId).find(
      (candidate) => candidate.id === input.ref
    );
    if (!asset) throw new HelperToolError(404, 'ILLUSTRATION_REFERENCE_NOT_FOUND');
    hash = asset.hash;
    label = asset.title || asset.id;
  } else if (input.sourceKind === 'folder-cover') {
    const folder = new LibraryOrganizationStore(store)
      .snapshot()
      .folders.find((item) => item.id === input.folderId);
    if (!folder) throw new HelperToolError(404, 'FOLDER_NOT_FOUND', 'Library folder not found');
    if (!folder.coverImageHash) {
      throw new HelperToolError(404, 'IMAGE_NOT_FOUND', 'This folder does not have a cover image');
    }
    hash = folder.coverImageHash;
    label = folder.title;
  } else {
    const preferences = illustrationPresetPreferences(store);
    if (input.presetId === DEFAULT_ILLUSTRATION_PRESET_ID && preferences.hideBuiltinDefault) {
      throw new HttpError(404, 'Illustration preset not found');
    }
    const preset = readIllustrationPreset(store, input.presetId);
    const previewHash = preferences.presetPreviews[input.presetId];
    if (!previewHash) {
      throw new HelperToolError(
        404,
        'IMAGE_NOT_FOUND',
        'This illustration preset does not have a preview image'
      );
    }
    hash = previewHash;
    label = preset.title;
  }

  const stored = readImage(store.db, hash);
  const ext = EXT_BY_MIME[stored.mime] ?? '.webp';
  const sessionDir = join(paths.stagedImagesDir, safeSession);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  pruneExpiredStagedSessions(paths.stagedImagesDir, safeSession);

  const fileName = `${safeSlug(label)}-${hash.slice(0, 12)}${ext}`;
  const outPath = join(sessionDir, fileName);
  writeFileSync(outPath, stored.bytes, { mode: 0o600 });

  return {
    path: realpathSync(outPath),
    mime: stored.mime,
    hash,
    sourceKind: input.sourceKind,
    label,
  };
}

export function buildSessionImageUrl(sessionId: string, fileName: string): string {
  return `/api/acp/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(fileName)}`;
}

export async function previewAcpImage(
  paths: AcpPaths,
  sessionId: string,
  input: { path: string; caption?: string },
  onImageAdded?: (image: AcpGeneratedImage) => void
): Promise<{
  previewUrl: string;
  fileName: string;
  mime: string;
  width: number;
  height: number;
  caption?: string;
}> {
  const safeSession = assertSafeSessionId(sessionId);
  const resolved = resolveAllowedAcpImagePath(input.path, paths, safeSession);
  const rawBytes = readFileSync(resolved.realPath);
  const processed = await processImage(rawBytes);

  let serveName = resolved.fileName;
  if (!SAFE_IMAGE_FILENAME.test(serveName)) {
    const sessionDir = join(paths.stagedImagesDir, safeSession);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    serveName = `preview-${randomUUID().slice(0, 8)}.webp`;
    writeFileSync(join(sessionDir, serveName), processed.bytes, { mode: 0o600 });
  }

  const previewUrl = buildSessionImageUrl(safeSession, serveName);
  const caption = input.caption?.trim() || undefined;
  onImageAdded?.({
    id: randomUUID(),
    url: previewUrl,
    ...(caption ? { caption } : {}),
    width: processed.width,
    height: processed.height,
  });

  return {
    previewUrl,
    fileName: serveName,
    mime: resolved.mime,
    width: processed.width,
    height: processed.height,
    ...(caption ? { caption } : {}),
  };
}

export type SaveAcpImageInput =
  | {
      targetKind: 'package-image';
      path: string;
      contentId: string;
      expectedRevision?: number;
      imageId?: string;
      setAsPortrait?: boolean;
      title?: string;
      description?: string;
      allowedUse?: PackageImage['allowedUse'];
    }
  | {
      targetKind: 'illustration-reference';
      path: string;
      chatId: string;
      expectedRevision?: number;
      role: IllustrationReferenceRole;
      title?: string;
      profileId?: string;
      outfitId?: string;
      replaceRef?: string;
    }
  | {
      targetKind: 'illustration-cut';
      path: string;
      chatId: string;
      sourceId: string;
      expectedSourceHash: string;
      replaceJobId?: string;
      caption?: string;
      startAnchor?: string;
      endAnchor?: string;
      hero?: boolean;
    }
  | {
      targetKind: 'folder-cover';
      path: string;
      folderId: string;
      expectedRevision?: number;
    }
  | {
      targetKind: 'illustration-preset-preview';
      path: string;
      presetId: string;
      expectedRevision?: number;
    }
  | {
      targetKind: 'theme-asset';
      path: string;
      themeId?: string;
      assetName?: string;
      title?: string;
      expectedRevision?: number;
    };

export async function saveAcpImageToUimori(
  store: Store,
  paths: AcpPaths,
  sessionId: string,
  input: SaveAcpImageInput,
  hooks: {
    chatChanged: (chatId: string) => void;
    illustrationsUpdated?: (chatId: string, queued: boolean) => void;
  },
  onImageAdded?: (image: AcpGeneratedImage) => void
): Promise<Record<string, unknown>> {
  const safeSession = assertSafeSessionId(sessionId);
  const resolved = resolveAllowedAcpImagePath(input.path, paths, safeSession);
  const rawBytes = readFileSync(resolved.realPath);
  const processed = await processImage(rawBytes);

  if (input.targetKind === 'package-image') {
    const result = store.transaction(() => {
      storeImage(store.db, {
        hash: processed.hash,
        mime: processed.mime,
        bytes: processed.bytes,
        ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
      });
      const content = store.product.stored('content', input.contentId);
      const effectiveRevision = input.expectedRevision ?? content.revision;
      if (content.revision !== effectiveRevision) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }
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
      let targetImageId: string;
      let previousHash: string | undefined;

      const existingIdx = input.imageId
        ? images.findIndex((item) => item.id === input.imageId)
        : -1;
      if (existingIdx >= 0) {
        const current = images[existingIdx]!;
        previousHash = current.blobHash;
        targetImageId = current.id;
        images[existingIdx] = {
          ...current,
          mime: processed.mime,
          blobHash: processed.hash,
          ...(input.title !== undefined ? { title: input.title.trim() || current.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.allowedUse !== undefined ? { allowedUse: input.allowedUse } : {}),
        };
      } else {
        const usedIds = new Set(images.map((item) => item.id));
        targetImageId = input.imageId
          ? normalizeAssetSlug(input.imageId, input.title, 'image', usedIds).id
          : input.title
            ? normalizeAssetSlug(undefined, input.title, 'image', usedIds).id
            : randomUUID();
        const defaultTitle =
          input.title?.trim() || (input.setAsPortrait ? `${content.title} 프로필` : '생성 이미지');
        images.push({
          id: targetImageId,
          title: defaultTitle.slice(0, 200),
          description: (input.description ?? '').slice(0, 2000),
          mime: processed.mime,
          blobHash: processed.hash,
          allowedUse: input.allowedUse ?? (input.setAsPortrait ? 'profile' : 'both'),
        });
      }

      if (isNativeWorkContent(model)) {
        model.work = {
          ...model.work,
          images,
          ...(input.setAsPortrait ? { portraitImageId: targetImageId } : {}),
        };
      } else if (isNativePersonaContent(model)) {
        model.persona = {
          ...model.persona,
          images,
          ...(input.setAsPortrait ? { portraitImageId: targetImageId } : {}),
        };
      } else if (isNativeModuleContent(model)) {
        model.module = {
          ...model.module,
          images,
          ...(input.setAsPortrait ? { portraitImageId: targetImageId } : {}),
        };
      } else {
        model.package = {
          ...model.package,
          images,
          ...(input.setAsPortrait ? { portraitImageId: targetImageId } : {}),
        };
      }

      const saved = saveResource(store, {
        kind: 'content',
        id: content.id,
        expectedRevision: effectiveRevision,
        model,
      }).saved;

      if (previousHash && previousHash !== processed.hash) {
        queueImageCleanup(store.db, [previousHash]);
      }

      const isPortrait = contentPortraitImageId(saved as LibraryContent) === targetImageId;
      return {
        targetKind: 'package-image' as const,
        contentId: content.id,
        contentTitle: content.title,
        revision: saved.revision,
        imageId: targetImageId,
        hash: processed.hash,
        url: `/api/package-image-blobs/${processed.hash}`,
        isPortrait,
        width: processed.width,
        height: processed.height,
      };
    });

    onImageAdded?.({
      id: randomUUID(),
      url: result.url,
      caption: input.title?.trim() || result.contentTitle,
      targetLabel: result.isPortrait ? '프로필 이미지로 저장됨' : '패키지 이미지로 저장됨',
      width: processed.width,
      height: processed.height,
    });
    return result;
  }

  if (input.targetKind === 'illustration-reference') {
    const result = store.transaction(() => {
      store.writableChat(input.chatId);
      storeImage(store.db, {
        hash: processed.hash,
        mime: processed.mime,
        bytes: processed.bytes,
        ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
      });
      const caption = input.title?.trim() || '나노바나나 레퍼런스';
      const asset = store.product.reuseIllustrationAsset(input.chatId, {
        hash: processed.hash,
        mime: processed.mime,
        caption,
      });
      const current = illustrationReferences(store, input.chatId);
      const effectiveRevision = input.expectedRevision ?? current.revision;
      if (current.revision !== effectiveRevision) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }

      let nextReferences = current.references.filter(
        (entry) => entry.ref !== asset.id && (!input.replaceRef || entry.ref !== input.replaceRef)
      );
      let nextProfiles = current.characterProfiles;

      if (input.profileId) {
        const targetProfile = current.characterProfiles.find(
          (profile) => profile.id === input.profileId
        );
        if (!targetProfile) throw new HelperToolError(404, 'ILLUSTRATION_PROFILE_NOT_FOUND');
        if (input.outfitId) {
          const targetOutfit = targetProfile.outfits?.find((slot) => slot.id === input.outfitId);
          if (!targetOutfit) throw new HelperToolError(404, 'ILLUSTRATION_OUTFIT_NOT_FOUND');
          nextProfiles = current.characterProfiles.map((profile) =>
            profile.id !== input.profileId
              ? profile
              : {
                  ...profile,
                  outfits: (profile.outfits ?? []).map((slot) => {
                    if (slot.id !== input.outfitId) return slot;
                    const { referenceCrop: _crop, ...restSlot } = slot;
                    return { ...restSlot, referenceRef: asset.id };
                  }),
                }
          );
        } else {
          nextProfiles = current.characterProfiles.map((profile) => {
            if (profile.id !== input.profileId) return profile;
            const { referenceCrop: _crop, ...restProfile } = profile;
            return { ...restProfile, referenceRef: asset.id };
          });
        }
      }

      if (!(input.profileId && input.outfitId)) {
        nextReferences = [...nextReferences, { ref: asset.id, role: input.role }];
      }

      const updated = updateIllustrationReferences(store, input.chatId, {
        expectedRevision: effectiveRevision,
        references: nextReferences,
        characterProfiles: nextProfiles,
      });

      return {
        targetKind: 'illustration-reference' as const,
        chatId: input.chatId,
        revision: updated.revision,
        ref: asset.id,
        role: input.role,
        url: asset.url,
        width: processed.width,
        height: processed.height,
      };
    });

    hooks.chatChanged(input.chatId);
    onImageAdded?.({
      id: randomUUID(),
      url: result.url,
      caption: input.title?.trim() || '삽화 레퍼런스',
      targetLabel: '삽화 레퍼런스로 저장됨',
      width: processed.width,
      height: processed.height,
    });
    return result;
  }

  if (input.targetKind === 'illustration-cut') {
    const result = store.transaction(() => {
      const source = store.source(input.sourceId);
      if (source.chatId !== input.chatId) {
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Scene does not belong to this chat');
      }
      if (source.hash !== input.expectedSourceHash) {
        throw new AppError(409, 'ILLUSTRATION_SOURCE_CHANGED');
      }
      store.writableChat(input.chatId);
      storeImage(store.db, {
        hash: processed.hash,
        mime: processed.mime,
        bytes: processed.bytes,
        ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
      });
      const now = new Date().toISOString();
      const caption = input.caption?.trim() || '나노바나나 삽화';

      if (input.replaceJobId) {
        const existingJob = store.db
          .prepare(
            'SELECT id, chat_id, source_revision, status, input FROM illustration_jobs WHERE id=?'
          )
          .get(input.replaceJobId) as
          | { id: string; chat_id: string; source_revision: string; status: string; input: string }
          | undefined;
        if (!existingJob || existingJob.chat_id !== input.chatId) {
          throw new AppError(404, 'ILLUSTRATION_NOT_FOUND');
        }
        if (existingJob.source_revision !== source.id) {
          throw new HelperToolError(
            409,
            'ILLUSTRATION_REPLACE_MISMATCH',
            'replaceJobId belongs to a different scene'
          );
        }
        if (existingJob.status === 'queued' || existingJob.status === 'running') {
          throw new HelperToolError(
            409,
            'ILLUSTRATION_REPLACE_ACTIVE',
            'Cannot replace an active illustration job'
          );
        }
        let parsedExistingInput: Partial<IllustrationJobInput> | null = null;
        try {
          parsedExistingInput = JSON.parse(existingJob.input) as Partial<IllustrationJobInput>;
        } catch {
          parsedExistingInput = null;
        }
        if (parsedExistingInput?.task !== 'render') {
          throw new HelperToolError(
            400,
            'INVALID_ARGUMENTS',
            'replaceJobId must reference a render illustration job'
          );
        }
        const oldImages = store.db
          .prepare('SELECT hash FROM illustration_images WHERE job_id=?')
          .all(existingJob.id) as { hash: string }[];
        const newImageId = randomUUID();
        store.db.prepare('DELETE FROM illustration_images WHERE job_id=?').run(existingJob.id);
        store.db
          .prepare(
            'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
          )
          .run(
            newImageId,
            existingJob.id,
            input.chatId,
            0,
            processed.mime,
            processed.hash,
            JSON.stringify({
              caption,
              width: processed.width,
              height: processed.height,
            }),
            now
          );
        store.db
          .prepare(
            "UPDATE illustration_jobs SET status='completed', owner=NULL, error=NULL, updated_at=? WHERE id=?"
          )
          .run(now, existingJob.id);
        const existingTargetId = parsedExistingInput.target?.id;
        if (typeof existingTargetId === 'string' && existingTargetId) {
          const currentPresentation = illustrationPresentation(store, source.id, source.hash);
          const presentation =
            currentPresentation ??
            newIllustrationPresentation(source.hash, illustrationPresentation(store, source.id));
          const priorTarget = presentation.targets[existingTargetId];
          presentation.targets[existingTargetId] = {
            latestRequestedJobId: priorTarget?.latestRequestedJobId ?? existingJob.id,
            displayedJobId: existingJob.id,
          };
          if (input.hero === true || presentation.heroTargetId === null) {
            presentation.heroTargetId = existingTargetId;
          }
          saveIllustrationPresentation(store, source.id, presentation);
        }
        const obsoleteHashes = oldImages
          .map((row) => row.hash)
          .filter((oldHash) => oldHash !== processed.hash);
        if (obsoleteHashes.length) queueImageCleanup(store.db, obsoleteHashes);
        store.event(input.chatId, 'illustration.completed', existingJob.id);
        return {
          targetKind: 'illustration-cut' as const,
          chatId: input.chatId,
          sourceId: existingJob.source_revision,
          jobId: existingJob.id,
          imageId: newImageId,
          url: `/api/illustration-images/${newImageId}`,
          replaced: true,
          width: processed.width,
          height: processed.height,
        };
      }

      const jobId = randomUUID();
      const targetId = randomUUID();
      const imageId = randomUUID();
      const existingCount = Number(
        (
          store.db
            .prepare(
              "SELECT COUNT(*) AS count FROM illustration_jobs WHERE source_revision=? AND json_extract(input,'$.task')='render'"
            )
            .get(source.id) as { count?: number } | undefined
        )?.count ?? 0
      );
      const blocks = source.blocks ?? [];
      const firstAnchor = blocks[0]?.anchor ?? 'p1';
      const lastAnchor = blocks.at(-1)?.anchor ?? firstAnchor;
      const startAnchor = input.startAnchor?.trim() || firstAnchor;
      const endAnchor = input.endAnchor?.trim() || startAnchor || lastAnchor;

      const jobInput: IllustrationJobInput = {
        version: 1,
        task: 'render',
        generator: 'nanobanana',
        settingsRevision: 1,
        styleGuidance: '',
        maxAutoRetries: 0,
        target: {
          id: targetId,
          planId: jobId,
          order: existingCount,
          startAnchor,
          endAnchor,
          focus: caption,
          visualBrief: caption,
        },
      };

      store.db
        .prepare(
          "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,owner,attempt,input,diagnostic,error,created_at,updated_at) VALUES(?,?,?,?,'manual','completed',1,NULL,1,?,?,NULL,?,?)"
        )
        .run(
          jobId,
          input.chatId,
          source.id,
          source.hash,
          JSON.stringify(jobInput),
          JSON.stringify({
            generator: 'nanobanana',
            source: 'acp-image-generator',
          }),
          now,
          now
        );

      store.db
        .prepare(
          'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(
          imageId,
          jobId,
          input.chatId,
          0,
          processed.mime,
          processed.hash,
          JSON.stringify({
            caption,
            width: processed.width,
            height: processed.height,
          }),
          now
        );

      const currentPresentation = illustrationPresentation(store, source.id, source.hash);
      const presentation =
        currentPresentation ??
        newIllustrationPresentation(source.hash, illustrationPresentation(store, source.id));
      presentation.targets[targetId] = {
        latestRequestedJobId: jobId,
        displayedJobId: jobId,
      };
      if (input.hero === true || presentation.heroTargetId === null) {
        presentation.heroTargetId = targetId;
      }
      saveIllustrationPresentation(store, source.id, presentation);
      store.event(input.chatId, 'illustration.completed', jobId);

      return {
        targetKind: 'illustration-cut' as const,
        chatId: input.chatId,
        sourceId: source.id,
        jobId,
        targetId,
        imageId,
        url: `/api/illustration-images/${imageId}`,
        replaced: false,
        width: processed.width,
        height: processed.height,
      };
    });

    if (hooks.illustrationsUpdated) hooks.illustrationsUpdated(input.chatId, false);
    else hooks.chatChanged(input.chatId);
    onImageAdded?.({
      id: randomUUID(),
      url: result.url,
      caption: input.caption?.trim() || '장면 삽화',
      targetLabel: result.replaced ? '장면 삽화 교체됨' : '장면 삽화로 등록됨',
      width: processed.width,
      height: processed.height,
    });
    return result;
  }

  if (input.targetKind === 'illustration-preset-preview') {
    const result = store.transaction(() => {
      const currentPrefs = illustrationPresetPreferences(store);
      if (
        input.expectedRevision !== undefined &&
        currentPrefs.revision !== input.expectedRevision
      ) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }
      if (input.presetId === DEFAULT_ILLUSTRATION_PRESET_ID && currentPrefs.hideBuiltinDefault) {
        throw new HttpError(404, 'Illustration preset not found');
      }
      const preset = readIllustrationPreset(store, input.presetId);
      storeImage(store.db, {
        hash: processed.hash,
        mime: processed.mime,
        bytes: processed.bytes,
        ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
      });
      const { preferences } = updateIllustrationPresetOrganization(store, {
        action: 'set-preview',
        presetId: input.presetId,
        imageHash: processed.hash,
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {}),
      });
      return {
        targetKind: 'illustration-preset-preview' as const,
        presetId: preset.id,
        presetTitle: preset.title,
        revision: preferences.revision,
        imageHash: processed.hash,
        url: `/api/package-image-blobs/${processed.hash}`,
        width: processed.width,
        height: processed.height,
      };
    });

    onImageAdded?.({
      id: randomUUID(),
      url: result.url,
      caption: result.presetTitle,
      targetLabel: '삽화 프리셋 대표 이미지로 저장됨',
      width: processed.width,
      height: processed.height,
    });
    return result;
  }

  if (input.targetKind === 'theme-asset') {
    if (input.themeId?.startsWith('builtin:')) {
      throw new HelperToolError(400, 'THEME_BUILTIN_READONLY', 'Save a copy under a new ID.');
    }
    const result = store.transaction(() => {
      const stored = storePreparedThemeAsset(store.db, {
        kind: 'image',
        mime: processed.mime,
        bytes: processed.bytes,
        hash: processed.hash,
      });
      if (!input.themeId) {
        return {
          targetKind: 'theme-asset' as const,
          hash: stored.hash,
          mime: stored.mime,
          byteLength: stored.byteLength,
          url: `/api/theme-assets/${stored.hash}`,
          cssUrl: `url("/api/theme-assets/${stored.hash}")`,
          width: processed.width,
          height: processed.height,
        };
      }
      const currentTheme = readTheme(store, input.themeId);
      const effectiveRevision = input.expectedRevision ?? currentTheme.revision;
      if (currentTheme.revision !== effectiveRevision) {
        throw new AppError(409, 'REVISION_CONFLICT');
      }
      const model = structuredClone(editableResource('theme', currentTheme)) as {
        title: string;
        assets?: ThemeAsset[];
        [key: string]: unknown;
      };
      const existingAssets = [...(model.assets ?? [])];
      const usedNames = new Set(existingAssets.map((a) => a.name));
      const { id: assetName } = normalizeThemeAssetName(
        input.assetName,
        input.title,
        'theme-bg',
        usedNames
      );
      const nextEntry: ThemeAsset = {
        name: assetName,
        kind: 'image',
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
        id: input.themeId,
        expectedRevision: effectiveRevision,
        model: model as unknown as ResourceModel,
      }).saved;
      if (previousHash && previousHash !== stored.hash) {
        const removed = pruneThemeAssets(store.db, [previousHash]);
        if (removed.length) store.scheduleBlobUnlink(removed);
      }
      return {
        targetKind: 'theme-asset' as const,
        themeId: input.themeId,
        themeTitle: currentTheme.title,
        revision: saved.revision,
        assetName,
        hash: stored.hash,
        mime: stored.mime,
        byteLength: stored.byteLength,
        url: `/api/theme-assets/${stored.hash}`,
        cssUrl: `url("/api/theme-assets/${stored.hash}")`,
        width: processed.width,
        height: processed.height,
      };
    });

    onImageAdded?.({
      id: randomUUID(),
      url: result.url,
      caption: input.title?.trim() || ('themeTitle' in result ? result.themeTitle : '테마 에셋'),
      targetLabel: '테마 에셋으로 저장됨',
      width: processed.width,
      height: processed.height,
    });
    return result;
  }

  // folder-cover
  const result = store.transaction(() => {
    const org = new LibraryOrganizationStore(store);
    const snapshot = org.snapshot();
    const effectiveRevision = input.expectedRevision ?? snapshot.revision;
    if (snapshot.revision !== effectiveRevision) {
      throw new AppError(409, 'REVISION_CONFLICT');
    }
    const folder = snapshot.folders.find((item) => item.id === input.folderId);
    if (!folder) throw new HelperToolError(404, 'FOLDER_NOT_FOUND', 'Library folder not found');
    storeImage(store.db, {
      hash: processed.hash,
      mime: processed.mime,
      bytes: processed.bytes,
      ...(processed.generationMeta ? { generationMeta: processed.generationMeta } : {}),
    });
    const updated = org.updateFolder({
      id: input.folderId,
      coverImageHash: processed.hash,
    });
    return {
      targetKind: 'folder-cover' as const,
      folderId: folder.id,
      folderTitle: folder.title,
      revision: updated.revision,
      coverImageHash: processed.hash,
      url: `/api/package-image-blobs/${processed.hash}`,
      width: processed.width,
      height: processed.height,
    };
  });

  onImageAdded?.({
    id: randomUUID(),
    url: result.url,
    caption: result.folderTitle,
    targetLabel: '폴더 표지로 저장됨',
    width: processed.width,
    height: processed.height,
  });
  return result;
}

export function readAcpSessionImage(
  paths: AcpPaths,
  sessionId: string,
  fileName: string
): { bytes: Buffer; mime: string } {
  if (!SAFE_SESSION_ID.test(sessionId) || !SAFE_IMAGE_FILENAME.test(fileName)) {
    throw new AppError(400, 'INVALID_REQUEST');
  }
  const candidates = [
    join(paths.brainDir, sessionId, fileName),
    join(paths.stagedImagesDir, sessionId, fileName),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const root = candidate.startsWith(join(paths.brainDir, sessionId))
      ? join(paths.brainDir, sessionId)
      : join(paths.stagedImagesDir, sessionId);
    if (!isWithinDir(candidate, root)) continue;
    const realPath = realpathSync(candidate);
    const stat = statSync(realPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_INPUT_BYTES) continue;
    const ext = extname(realPath).toLowerCase();
    return {
      bytes: readFileSync(realPath),
      mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }
  throw new AppError(404, 'IMAGE_NOT_FOUND');
}

export function collectUnattachedSessionBrainImages(
  paths: AcpPaths,
  sessionId: string,
  text: string,
  existingUrls: ReadonlySet<string>
): AcpGeneratedImage[] {
  if (!SAFE_SESSION_ID.test(sessionId) || !text) return [];
  const sessionBrainDir = join(paths.brainDir, sessionId);
  if (!existsSync(sessionBrainDir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(sessionBrainDir).filter((name) => SAFE_IMAGE_FILENAME.test(name));
  } catch {
    return [];
  }
  if (!entries.length) return [];

  const found: AcpGeneratedImage[] = [];
  for (const fileName of entries) {
    if (!text.includes(fileName)) continue;
    const url = buildSessionImageUrl(sessionId, fileName);
    if (existingUrls.has(url)) continue;
    const fullPath = join(sessionBrainDir, fileName);
    if (!isWithinDir(fullPath, sessionBrainDir)) continue;
    found.push({
      id: randomUUID(),
      url,
      caption: fileName.replace(/_\d+\.[a-z0-9]+$/iu, '').replaceAll('_', ' '),
    });
  }
  return found;
}
