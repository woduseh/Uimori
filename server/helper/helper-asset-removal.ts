import {
  contentImages,
  isNativeWorkContent,
  isNativeModuleContent,
  isNativePersonaContent,
  type LibraryContent,
  type NativeWorkContent,
} from '../../core/content-model.js';
import { collectProjectionImageIds } from '../../core/narrative-entities.js';
import { pruneNativeModuleImageId } from '../../core/native-module.js';
import { pruneNativePersonaImageId } from '../../core/native-persona.js';
import {
  pruneNativeWorkImageId,
  withNativeWorkAudioTracks,
  type NativeWorkAudioTrack,
  type NativeWorkFont,
} from '../../core/native-work.js';
import { normalizeAudioAlias } from '../../core/package-media.js';
import {
  editableResource,
  type ContentEditModel,
  type NativeWorkContentEditModel,
} from '../../core/resource-editing.js';
import { themeAssetVariable, type ThemeAsset, type ThemeDefinition } from '../../core/themes.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { queueImageCleanup } from '../db/unused-data.js';
import { readNarrativeGraph } from '../library/narrative-graph-store.js';
import { saveResource, readForEdit } from '../library/resource-service.js';
import { pruneThemeAssets } from '../library/theme-assets.js';
import { readTheme } from '../library/themes.js';
import { number, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { normalizeThemeAssetName } from './helper-asset-model.js';

const AUDIO_ATTRIBUTE = /data-ui-(?:bgm|(?:hover-|focus-)?sfx)\s*=\s*(["'])([^"'$\\\r\n]+)\1/giu;

function collectScriptAudioReferences(source: string, references: Set<string>): boolean {
  // Mask only complete literal calls and attributes. A computed ID, hook return value,
  // or access to ctx.audio can depend on live state, so leave the audio catalogue intact.
  const remaining = source
    .replace(
      /\b(?:playSfx|setBgm)\s*\(\s*(["'\x60])([^"'\x60$\\\r\n]+)\1\s*\)/gu,
      (_match, _quote, alias: string) => {
        references.add(normalizeAudioAlias(alias));
        return '';
      }
    )
    .replace(AUDIO_ATTRIBUTE, '');
  return /\b(?:playSfx|setBgm|playBgm|sfx|bgm|audio)\b/iu.test(remaining);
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
  dynamicAudio: boolean;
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
      addAliasCandidates(usedAudioAliases, normalizeAudioAlias(alias));
    }
  }
  for (const m of textCorpus.matchAll(/\/api\/package-image-blobs\/([a-f0-9]{64})/giu)) {
    usedImageHashes.add(m[1]!.toLowerCase());
  }
  for (const m of textCorpus.matchAll(/\/api\/package-media-blobs\/([a-f0-9]{64})/giu)) {
    usedMediaHashes.add(m[1]!.toLowerCase());
  }
  for (const m of textCorpus.matchAll(AUDIO_ATTRIBUTE)) {
    addAliasCandidates(usedAudioAliases, normalizeAudioAlias(m[2]!));
  }
  const dynamicAudio =
    work.scripts?.modules.some((mod) =>
      collectScriptAudioReferences(mod.source, usedAudioAliases)
    ) ?? false;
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
    dynamicAudio,
    usedFontFamilies,
    usedMediaHashes,
  };
}

function removeThemeAssets(
  store: Store,
  args: Record<string, unknown>,
  targetThemeId: string | undefined,
  explicitRevision: number | undefined
) {
  const pruneUnused = args.pruneUnused === true;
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
    if (explicitRevision !== undefined && theme.revision !== explicitRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    const model = editableResource('theme', theme) as ThemeDefinition;
    const assets = model.assets ?? [];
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
      removedAssets = assets.filter((a) => !isThemeAssetReferenced(a));
    } else {
      const rawTargetName =
        typeof args.assetName === 'string' && args.assetName.trim()
          ? args.assetName.trim()
          : typeof args.assetId === 'string' && args.assetId.trim()
            ? args.assetId.trim()
            : undefined;
      const normalizedTargetName = rawTargetName
        ? normalizeThemeAssetName(rawTargetName, undefined, 'asset', new Set())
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
    }

    if (!removedAssets.length) {
      return {
        assetKind: 'theme-asset' as const,
        themeId: targetThemeId,
        revision: theme.revision,
        removedNames: [] as string[],
      };
    }
    const removed = new Set(removedAssets);
    model.assets = assets.filter((asset) => !removed.has(asset));
    const saved = saveResource(store, {
      kind: 'theme',
      id: targetThemeId,
      ...(explicitRevision !== undefined ? { expectedRevision: explicitRevision } : {}),
      model,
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
function saveRemoval(
  store: Store,
  contentId: string,
  expectedRevision: number,
  model: ContentEditModel,
  dropped: string[]
) {
  const { saved } = saveResource(store, {
    kind: 'content',
    id: contentId,
    expectedRevision,
    model,
  });
  if (dropped.length) {
    queueImageCleanup(store.db, dropped);
    store.requestImageCleanup();
  }
  return saved.revision;
}

function removeContentImage(
  store: Store,
  content: Exclude<LibraryContent, NativeWorkContent>,
  args: Record<string, unknown>
) {
  if (args.pruneUnused === true || (args.assetKind && args.assetKind !== 'work-image')) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Only Native Works support media/unused asset pruning.'
    );
  }
  const targetId = text(args.assetId ?? args.imageId, 'image ID', 200);
  const matches = contentImages(content).filter((image) => image.id === targetId);
  if (!matches.length) throw new HelperToolError(404, 'IMAGE_NOT_FOUND_IN_CONTENT');
  const model = editableResource('content', content) as Exclude<
    ContentEditModel,
    NativeWorkContentEditModel
  >;
  if (isNativePersonaContent(model))
    model.persona = pruneNativePersonaImageId(model.persona, targetId);
  else if (isNativeModuleContent(model))
    model.module = pruneNativeModuleImageId(model.module, targetId);
  else {
    model.package = {
      ...model.package,
      images: (model.package.images ?? []).filter((image) => image.id !== targetId),
      ...(model.package.portraitImageId === targetId ? { portraitImageId: undefined } : {}),
    };
  }
  const revision = saveRemoval(
    store,
    content.id,
    content.revision,
    model,
    matches.map((image) => image.blobHash)
  );
  return { contentId: content.id, revision, removedImages: [targetId] };
}

function removeWorkAssets(store: Store, content: NativeWorkContent, args: Record<string, unknown>) {
  const { id: contentId } = content;
  const model = structuredClone(editableResource('content', content)) as NativeWorkContentEditModel;
  const filterKind = typeof args.assetKind === 'string' ? args.assetKind : undefined;
  const removedImages: string[] = [];
  const removedTracks: string[] = [];
  const removedFonts: string[] = [];
  let audioPruneSkipped = false;
  const droppedHashes: string[] = [];

  if (args.pruneUnused === true) {
    const refs = collectReferencedNativeWorkAssets(store, contentId, model.work);
    if (!filterKind || filterKind === 'work-image') {
      // The reference scan already retains every portrait, opening and visual target.
      // Unused images can be filtered in one pass without cloning the whole work per removal.
      model.work.images = model.work.images.filter((img) => {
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
        }
        return isUsed;
      });
    }

    const pruneAudio = !filterKind || filterKind === 'work-audio';
    audioPruneSkipped = Boolean(
      pruneAudio && model.work.audio?.tracks?.length && refs.dynamicAudio
    );
    if (pruneAudio && !audioPruneSkipped && model.work.audio?.tracks) {
      const keptTracks: NativeWorkAudioTrack[] = [];
      for (const track of model.work.audio.tracks) {
        const isUsed =
          refs.usedAudioIds.has(track.id) ||
          refs.usedMediaHashes.has(track.blobHash) ||
          [track.id, track.title, ...(track.aliases ?? [])].some((alias) =>
            refs.usedAudioAliases.has(normalizeAudioAlias(alias))
          );
        if (isUsed) {
          keptTracks.push(track);
        } else {
          removedTracks.push(track.id);
          droppedHashes.push(track.blobHash);
        }
      }
      if (removedTracks.length) model.work = withNativeWorkAudioTracks(model.work, keptTracks);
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
    if (!filterKind || filterKind === 'work-image') {
      const hit = model.work.images.find((img) => img.id === targetId);
      if (hit) {
        removedImages.push(hit.id);
        droppedHashes.push(hit.blobHash);
        model.work = pruneNativeWorkImageId(model.work, targetId).work;
      }
    }

    if (
      removedImages.length === 0 &&
      (!filterKind || filterKind === 'work-audio') &&
      model.work.audio?.tracks
    ) {
      const hit = model.work.audio.tracks.find((t) => t.id === targetId);
      if (hit) {
        removedTracks.push(hit.id);
        droppedHashes.push(hit.blobHash);
        const nextTracks = model.work.audio.tracks.filter((t) => t.id !== targetId);
        model.work = withNativeWorkAudioTracks(model.work, nextTracks);
      }
    }

    if (
      removedImages.length === 0 &&
      removedTracks.length === 0 &&
      (!filterKind || filterKind === 'work-font') &&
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
  const revision = droppedHashes.length
    ? saveRemoval(store, contentId, content.revision, model, droppedHashes)
    : content.revision;
  return {
    contentId,
    revision,
    removedImages,
    removedTracks,
    removedFonts,
    ...(audioPruneSkipped ? { audioPruneSkipped: 'dynamic-script-references' } : {}),
  };
}

export function deleteOrPruneHelperAsset(store: Store, args: Record<string, unknown>) {
  const explicitRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision', 0);

  const isThemeAssetTarget =
    args.assetKind === 'theme-asset' ||
    (args.assetKind === undefined && args.themeId !== undefined && args.contentId === undefined);

  const targetThemeId =
    isThemeAssetTarget && args.themeId !== undefined
      ? text(args.themeId, 'theme ID', 100)
      : args.assetKind === 'theme-asset' && args.id !== undefined
        ? text(args.id, 'theme ID', 100)
        : undefined;

  if (isThemeAssetTarget) return removeThemeAssets(store, args, targetThemeId, explicitRevision);
  const contentId = text(args.contentId ?? args.id, 'content ID', 100);
  return store.transaction(() => {
    const content = readForEdit(store, 'content', contentId) as LibraryContent;
    if (explicitRevision !== undefined && content.revision !== explicitRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    return isNativeWorkContent(content)
      ? removeWorkAssets(store, content, args)
      : removeContentImage(store, content, args);
  });
}
