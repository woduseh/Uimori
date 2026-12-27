import {
  contentPortraitImageId,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import type { NativeVisualAsset } from '../../core/native-work.js';
import type { PortableNarrativeGraph } from '../../core/narrative-entities.js';
import { editableResource, type ContentEditModel } from '../../core/resource-editing.js';
import { themeAssetVariable, type ThemeDefinition } from '../../core/themes.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { queueImageCleanup } from '../db/unused-data.js';
import type { ProcessedImage } from '../illustration/image-processing.js';
import { storeImage } from '../illustration/image-storage.js';
import { exportPortableNarrativeGraph } from '../library/narrative-graph-store.js';
import { storeMediaBlob } from '../library/package-media.js';
import { readForEdit, saveResource } from '../library/resource-service.js';
import {
  pruneThemeAssets,
  storePreparedThemeAsset,
  type PreparedThemeAsset,
} from '../library/theme-assets.js';
import { readTheme } from '../library/themes.js';
import { text } from '../request-validation.js';
import type { Store } from '../store.js';
import type { PreparedHelperAssetUpload } from './helper-asset-input.js';
import {
  applyPreparedThemeAssetToModel,
  applyProcessedImageToContentModel,
  applyValidatedAudioToWorkModel,
  applyValidatedFontToWorkModel,
  createVisualAssetResolver,
  type ImageAttachmentOptions,
} from './helper-asset-model.js';

type ContentDraft = {
  revision: number;
  model: ContentEditModel;
  replaced: string[];
  portraitImageId?: string;
  previousGraph?: PortableNarrativeGraph | null;
  resolveVisual?: ReturnType<typeof createVisualAssetResolver>;
};
type ThemeDraft = {
  revision: number;
  model: ThemeDefinition;
  replaced: string[];
};
type ThemeAttachment = {
  themeId?: string;
  expectedRevision?: number;
  assetName?: unknown;
  title?: unknown;
  inferredTitle?: string;
};

// One transaction can edit several resources and attach several assets to each.
// Drafts start at their checked revision. Receipts read the final revision and portrait after save.
class AssetDrafts {
  readonly contents = new Map<string, ContentDraft>();
  readonly themes = new Map<string, ThemeDraft>();
  readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  content(id: string, expectedRevision?: number) {
    let draft = this.contents.get(id);
    if (!draft) {
      const current = readForEdit(this.store, 'content', id);
      draft = {
        revision: current.revision,
        model: structuredClone(editableResource('content', current)) as ContentEditModel,
        replaced: [],
      };
      this.contents.set(id, draft);
    }
    if (expectedRevision !== undefined && draft.revision !== expectedRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    return draft;
  }

  addThemeAsset(prepared: PreparedThemeAsset, options: ThemeAttachment) {
    const { themeId, expectedRevision } = options;
    if (themeId?.startsWith('builtin:'))
      throw new HelperToolError(400, 'THEME_BUILTIN_READONLY', 'Save a copy under a new ID.');
    const stored = storePreparedThemeAsset(this.store.db, prepared);
    if (!themeId) return { attached: false as const, stored };
    let draft = this.themes.get(themeId);
    if (!draft) {
      const current = readTheme(this.store, themeId);
      draft = {
        revision: current.revision,
        model: structuredClone(editableResource('theme', current)) as ThemeDefinition,
        replaced: [],
      };
      this.themes.set(themeId, draft);
    }
    if (expectedRevision !== undefined && draft.revision !== expectedRevision)
      throw new AppError(409, 'REVISION_CONFLICT');
    const { entry, assetName, previousHash } = applyPreparedThemeAssetToModel(
      draft.model,
      stored,
      options
    );
    if (previousHash && previousHash !== stored.hash) draft.replaced.push(previousHash);
    return { attached: true as const, stored, themeId, draft, assetName, entry };
  }

  attachImage(
    contentId: string,
    image: ProcessedImage,
    options: ImageAttachmentOptions & { expectedRevision?: number; visualAsset?: unknown }
  ) {
    const draft = this.content(contentId, options.expectedRevision);
    const { visualAsset } = options;
    let visual: NativeVisualAsset | undefined;
    if (
      isNativeWorkContent(draft.model) &&
      visualAsset &&
      typeof visualAsset === 'object' &&
      !Array.isArray(visualAsset)
    ) {
      // Transactional reads bypass the graph cache. Reuse the original snapshot for undo.
      if (!draft.resolveVisual) {
        draft.previousGraph = exportPortableNarrativeGraph(this.store.db, contentId) ?? null;
        draft.resolveVisual = createVisualAssetResolver(draft.previousGraph);
      }
      visual = draft.resolveVisual(visualAsset as Record<string, unknown>);
    }
    const { imageId, title, allowedUse, previousHash } = applyProcessedImageToContentModel(
      draft.model,
      image,
      options,
      visual
    );
    if (previousHash && previousHash !== image.hash) draft.replaced.push(previousHash);
    return () => ({
      contentId,
      revision: draft.revision,
      imageId,
      title,
      allowedUse,
      isPortrait: draft.portraitImageId === imageId,
    });
  }

  save() {
    const store = this.store;
    for (const [id, draft] of this.themes) {
      const { saved } = saveResource(store, {
        kind: 'theme',
        id,
        expectedRevision: draft.revision,
        model: draft.model,
      });
      draft.revision = saved.revision;
      if (draft.replaced.length) {
        const removed = pruneThemeAssets(store.db, draft.replaced);
        if (removed.length) store.scheduleBlobUnlink(removed);
      }
    }
    const cleanup: string[] = [];
    for (const [id, draft] of this.contents) {
      const { saved } = saveResource(
        store,
        { kind: 'content', id, expectedRevision: draft.revision, model: draft.model },
        { previousGraphOverride: draft.previousGraph }
      );
      draft.revision = saved.revision;
      draft.portraitImageId = contentPortraitImageId(saved as LibraryContent);
      cleanup.push(...draft.replaced);
    }
    if (cleanup.length) {
      queueImageCleanup(store.db, cleanup);
      store.requestImageCleanup();
    }
  }
}

export function savePreparedThemeAssetInTransaction(
  store: Store,
  prepared: PreparedThemeAsset,
  options: ThemeAttachment
) {
  const drafts = new AssetDrafts(store);
  const result = drafts.addThemeAsset(prepared, options);
  if (!result.attached) return result;
  drafts.save();
  const { draft, ...saved } = result;
  return { ...saved, themeTitle: draft.model.title, revision: draft.revision };
}

export function saveProcessedImageToContentInTransaction(
  store: Store,
  contentId: string,
  processed: ProcessedImage,
  options: ImageAttachmentOptions & { expectedRevision?: number; visualAsset?: unknown }
) {
  const drafts = new AssetDrafts(store);
  storeImage(store.db, processed);
  const receipt = drafts.attachImage(contentId, processed, options);
  drafts.save();
  return { ...receipt(), contentTitle: drafts.content(contentId).model.title };
}

function applyPreparedAsset(drafts: AssetDrafts, prepared: PreparedHelperAssetUpload) {
  const { args, explicitRevision, inferredTitle, assetKind } = prepared;
  if (assetKind === 'theme-asset') {
    const themeId =
      args.themeId !== undefined
        ? text(args.themeId, 'theme ID', 100)
        : args.kind === 'theme' && args.id !== undefined
          ? text(args.id, 'theme ID', 100)
          : undefined;
    const result = drafts.addThemeAsset(prepared.preparedTheme, {
      themeId,
      expectedRevision: explicitRevision,
      assetName: args.assetName ?? args.assetId,
      title: args.title,
      inferredTitle,
    });
    const { kind: themeAssetKind, hash, mime, byteLength } = result.stored;
    const url = `/api/theme-assets/${hash}`;
    const blob = {
      assetKind,
      themeAssetKind,
      hash,
      mime,
      byteLength,
      url,
      cssUrl: `url("${url}")`,
    };
    if (!result.attached) return () => blob;
    return () => ({
      ...blob,
      cssVar: `var(${themeAssetVariable(result.entry)})`,
      themeId: result.themeId,
      revision: result.draft.revision,
      assetName: result.assetName,
    });
  }
  const contentId =
    args.contentId !== undefined
      ? text(args.contentId, 'content ID', 100)
      : args.id !== undefined
        ? text(args.id, 'content ID', 100)
        : undefined;
  if (assetKind === 'work-image') {
    const processed = prepared.processedImage;
    storeImage(drafts.store.db, processed);
    const { hash, mime, width, height } = processed;
    const blob = {
      hash,
      mime,
      byteLength: processed.bytes.byteLength,
      width,
      height,
      url: `/api/package-image-blobs/${hash}`,
    };
    const receipt = contentId
      ? drafts.attachImage(contentId, processed, {
          expectedRevision: explicitRevision,
          imageId: args.assetId ?? args.imageId,
          title: args.title,
          inferredTitle,
          description: args.description,
          allowedUse: args.allowedUse,
          setAsPortrait: args.setAsPortrait === true,
          visualAsset: args.visualAsset,
        })
      : undefined;
    return () => ({ assetKind, ...receipt?.(), ...blob });
  }

  const media = assetKind === 'work-font' ? prepared.validatedFont : prepared.validatedAudio;
  storeMediaBlob(drafts.store.db, media);
  const { hash, mime } = media;
  const blob = {
    hash,
    mime,
    byteLength: media.bytes.byteLength,
    url: `/api/package-media-blobs/${hash}`,
  };
  if (!contentId) return () => ({ assetKind, ...blob });
  const draft = drafts.content(contentId, explicitRevision);
  if (!isNativeWorkContent(draft.model)) {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      `${assetKind} assets can only be attached to Native Works (native-work-v1).`
    );
  }
  if (assetKind === 'work-font') {
    const font = applyValidatedFontToWorkModel(draft.model, media, args, inferredTitle);
    return () => ({ assetKind, contentId, revision: draft.revision, ...font, ...blob });
  }
  const { trackId, trackKind, boundThemeId } = applyValidatedAudioToWorkModel(
    draft.model,
    media,
    args,
    inferredTitle
  );
  return () => ({
    assetKind,
    contentId,
    revision: draft.revision,
    trackId,
    audioKind: trackKind,
    ...(boundThemeId ? { themeId: boundThemeId } : {}),
    ...blob,
  });
}

export function commitHelperAssetUploads(
  store: Store,
  items: readonly PreparedHelperAssetUpload[]
) {
  const outcome = store.transaction(() => {
    const drafts = new AssetDrafts(store);
    const receipts = items.map((item) => applyPreparedAsset(drafts, item));
    drafts.save();
    const singleContent =
      drafts.contents.size === 1 ? drafts.contents.entries().next().value : undefined;
    const singleTheme = drafts.themes.size === 1 ? drafts.themes.entries().next().value : undefined;
    return {
      count: receipts.length,
      ...(singleContent
        ? { contentId: singleContent[0], revision: singleContent[1].revision }
        : {}),
      ...(singleTheme ? { themeId: singleTheme[0], revision: singleTheme[1].revision } : {}),
      items: receipts.map((receipt) => receipt()),
    };
  });
  for (const item of items) item.consumeStagedUpload?.();
  return outcome;
}
