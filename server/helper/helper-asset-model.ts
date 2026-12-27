import { randomUUID } from 'node:crypto';
import {
  isNativeWorkContent,
  isNativePersonaContent,
  isNativeModuleContent,
} from '../../core/content-model.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import type {
  NativeVisualAsset,
  NativeWorkAudioTheme,
  NativeWorkAudioTrack,
  NativeWorkFont,
} from '../../core/native-work.js';
import type { PackageImage } from '../../core/package-images.js';
import {
  DEFAULT_WORK_AUDIO_CROSSFADE_MS,
  MAX_WORK_AUDIO_CROSSFADE_MS,
  MAX_WORK_AUDIO_TRACKS,
  MAX_WORK_FONTS,
  uniqueMediaSlug,
  type PackageAudioMime,
  type PackageFontMime,
} from '../../core/package-media.js';
import type { ContentEditModel, NativeWorkContentEditModel } from '../../core/resource-editing.js';
import type { ThemeAsset, ThemeAssetKind, ThemeDefinition } from '../../core/themes.js';
import { HelperToolError } from '../app-errors.js';
import type { StoredPackageMedia } from '../library/package-media.js';

export function normalizeAssetSlug(
  explicitId: unknown,
  fallbackTitle: string | undefined,
  fallbackPrefix: string,
  existingIds: ReadonlySet<string>
): string {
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
    return cleaned;
  }
  const fromTitle = (fallbackTitle ?? '')
    .normalize('NFKD')
    .replace(/\.[^.]+$/u, '')
    .replace(/[^A-Za-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .toLowerCase()
    .slice(0, 64);
  const base = fromTitle && /^[a-z0-9]/u.test(fromTitle) ? fromTitle : `${fallbackPrefix}-1`;
  return uniqueMediaSlug(existingIds, base);
}

export function normalizeThemeAssetName(
  explicitName: unknown,
  fallbackTitle: string | undefined,
  fallbackPrefix: string,
  existingNames: ReadonlySet<string>
): string {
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
    return cleaned;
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
  return candidate;
}

// A draft owns its arrays. No database access or per-image graph traversal belongs here.
export function createVisualAssetResolver(graph: PortableNarrativeGraph | null) {
  const index = (rows: readonly { id: string; slug: string }[]) => {
    const ids = new Map<string, string>();
    for (const row of rows) {
      ids.set(row.id, row.id);
      ids.set(row.slug, row.id);
    }
    return ids;
  };
  const entities = index(graph?.entities ?? []);
  const secrets = index(graph?.epistemics ?? []);
  const resolve = (ids: Map<string, string>, raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) return raw;
    return ids.get(raw.trim()) ?? raw.trim();
  };
  return (raw: Record<string, unknown>) => {
    const visual = structuredClone(raw);
    for (const key of ['entityId', 'locationId']) {
      if (key in visual) visual[key] = resolve(entities, visual[key]);
    }
    if (
      visual.visibility &&
      typeof visual.visibility === 'object' &&
      !Array.isArray(visual.visibility)
    ) {
      const visibility = visual.visibility as Record<string, unknown>;
      if (visibility.kind === 'known-by' && Array.isArray(visibility.entityIds)) {
        visibility.entityIds = visibility.entityIds.map((id) => resolve(entities, id));
      } else if (visibility.kind === 'requires-secret' && 'secretId' in visibility) {
        visibility.secretId = resolve(secrets, visibility.secretId);
      }
    }
    return visual as unknown as NativeVisualAsset;
  };
}

export function applyPreparedThemeAssetToModel(
  model: ThemeDefinition,
  stored: { kind: ThemeAssetKind; hash: string },
  options: {
    assetName?: unknown;
    title?: unknown;
    inferredTitle?: string;
  }
): { assetName: string; entry: ThemeAsset; previousHash?: string } {
  const existingAssets = (model.assets ??= []);
  const usedNames = new Set(existingAssets.map((a) => a.name));
  const explicitTitle =
    typeof options.title === 'string' && options.title.trim() ? options.title.trim() : undefined;
  const assetName = normalizeThemeAssetName(
    options.assetName,
    explicitTitle ?? options.inferredTitle,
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
  return { assetName, entry: nextEntry, previousHash };
}

export type ImageAttachmentOptions = {
  imageId?: unknown;
  title?: unknown;
  inferredTitle?: string;
  description?: unknown;
  allowedUse?: unknown;
  setAsPortrait?: boolean;
  fallbackUuidWhenUnnamed?: boolean;
  useDefaultKoreanUnnamedTitle?: boolean;
};

export function applyProcessedImageToContentModel(
  model: ContentEditModel,
  processed: { hash: string; mime: PackageImage['mime'] },
  options: ImageAttachmentOptions,
  visualAsset?: NativeVisualAsset
) {
  const target = isNativeWorkContent(model)
    ? model.work
    : isNativePersonaContent(model)
      ? model.persona
      : isNativeModuleContent(model)
        ? model.module
        : model.package;
  const images = (target.images ??= []);
  const defaultUnnamedTitle = options.useDefaultKoreanUnnamedTitle
    ? options.setAsPortrait
      ? model.title + ' 프로필'
      : '생성 이미지'
    : undefined;
  const explicitTitle =
    typeof options.title === 'string' && options.title.trim() ? options.title.trim() : undefined;
  const explicitId = typeof options.imageId === 'string' ? options.imageId.trim() : '';
  const directExistingIdx = explicitId ? images.findIndex((img) => img.id === explicitId) : -1;
  const targetId =
    directExistingIdx >= 0
      ? images[directExistingIdx]!.id
      : options.fallbackUuidWhenUnnamed && !explicitId && !explicitTitle
        ? randomUUID()
        : normalizeAssetSlug(
            options.imageId,
            explicitTitle ?? options.inferredTitle,
            options.setAsPortrait === true ? 'portrait' : 'image',
            new Set(images.map((img) => img.id))
          );
  const existingIdx =
    directExistingIdx >= 0 ? directExistingIdx : images.findIndex((img) => img.id === targetId);
  let previousHash: string | undefined;
  const allowedUse: PackageImage['allowedUse'] =
    options.allowedUse === 'profile' ||
    options.allowedUse === 'inline' ||
    options.allowedUse === 'both'
      ? options.allowedUse
      : existingIdx >= 0
        ? images[existingIdx]!.allowedUse
        : options.setAsPortrait === true
          ? 'profile'
          : 'both';
  const titleStr = (
    explicitTitle ??
    (existingIdx >= 0
      ? images[existingIdx]!.title
      : (options.inferredTitle ?? defaultUnnamedTitle ?? targetId))
  ).slice(0, 200);
  const descStr =
    typeof options.description === 'string'
      ? options.description.slice(0, 2000)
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

  if (options.setAsPortrait === true) target.portraitImageId = targetId;
  if (visualAsset && isNativeWorkContent(model)) {
    const visuals = (model.work.visuals ??= {});
    const assets = (visuals.assets ??= {});
    assets[targetId] = visualAsset;
  }

  return {
    imageId: targetId,
    title: titleStr,
    allowedUse,
    previousHash,
  };
}

export function applyValidatedFontToWorkModel(
  model: NativeWorkContentEditModel,
  validated: StoredPackageMedia,
  args: Record<string, unknown>,
  inferredTitle?: string
): { fontId: string; family: string } {
  const fonts = (model.work.fonts ??= []);
  const usedIds = new Set(fonts.map((f) => f.id));
  const explicitTitle =
    typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
  const fontId = normalizeAssetSlug(
    args.assetId,
    explicitTitle ?? (typeof args.family === 'string' ? args.family : undefined) ?? inferredTitle,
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
  const titleStr = (
    explicitTitle ?? (existingIdx >= 0 ? fonts[existingIdx]!.title : (inferredTitle ?? fontId))
  ).slice(0, 120);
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
  return { fontId, family: familyStr };
}

export function applyValidatedAudioToWorkModel(
  model: NativeWorkContentEditModel,
  validated: StoredPackageMedia,
  args: Record<string, unknown>,
  inferredTitle?: string
): { trackId: string; trackKind: 'bgm' | 'sfx'; boundThemeId?: string } {
  const tracks = ((model.work.audio ??= {}).tracks ??= []);
  const usedIds = new Set(tracks.map((t) => t.id));
  const explicitTitle =
    typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
  const trackId = normalizeAssetSlug(
    args.assetId,
    explicitTitle ?? inferredTitle,
    args.audioKind === 'sfx' ? 'sfx' : 'bgm',
    usedIds
  );
  const existingIdx = tracks.findIndex((t) => t.id === trackId);
  const previous = tracks[existingIdx];
  const trackKind =
    args.audioKind === 'sfx' || args.audioKind === 'bgm'
      ? args.audioKind
      : (previous?.kind ?? 'bgm');
  if (existingIdx < 0 && tracks.length >= MAX_WORK_AUDIO_TRACKS) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `A Native Work can embed at most ${MAX_WORK_AUDIO_TRACKS} audio tracks.`
    );
  }
  const nextTrack: NativeWorkAudioTrack = {
    ...previous,
    id: trackId,
    kind: trackKind,
    title: (explicitTitle ?? previous?.title ?? inferredTitle ?? trackId).slice(0, 160),
    blobHash: validated.hash,
    mime: validated.mime as PackageAudioMime,
    loop:
      typeof args.loop === 'boolean'
        ? args.loop
        : previous?.kind === trackKind
          ? previous.loop
          : trackKind === 'bgm',
    volume:
      typeof args.volume === 'number' && Number.isFinite(args.volume)
        ? Math.max(0, Math.min(1, args.volume))
        : previous
          ? previous.volume
          : 1,
  };
  if (existingIdx >= 0) tracks[existingIdx] = nextTrack;
  else tracks.push(nextTrack);

  let boundThemeId: string | undefined;
  if (typeof args.themeId === 'string' && args.themeId.trim()) {
    const cleanThemeId = normalizeAssetSlug(args.themeId, undefined, 'theme', new Set());
    boundThemeId = cleanThemeId;
    const nextThemes: Record<string, NativeWorkAudioTheme> = { ...model.work.audio?.themes };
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
          ? Math.max(0, Math.min(MAX_WORK_AUDIO_CROSSFADE_MS, Math.round(args.crossfadeMs)))
          : (existingTheme?.crossfadeMs ?? DEFAULT_WORK_AUDIO_CROSSFADE_MS),
    };
    model.work.audio = { ...model.work.audio, themes: nextThemes };
  }

  return { trackId, trackKind, boundThemeId };
}
