import type { HelperReadFit } from './helper-read-fit.js';
import {
  appearanceOperations,
  deletionOperations,
  resourceEditorOperations,
} from '#contracts/operations';
import { parseInput } from '../endpoint.js';
import {
  illustrationPresetCatalog,
  deleteIllustrationPreset,
} from '../illustration/illustration-presets.js';
import { emptyIllustrationPreset } from '../../core/illustration-presets.js';
import { themeCatalog, deleteTheme } from '../library/themes.js';
import { BUILTIN_THEMES } from '../../core/builtin-themes.js';
import { THEME_COLOR_KEYS, THEME_SLOTS, themeDefinition } from '../../core/themes.js';
import { storyUiStyles } from '#story-ui/scan';
import type { ResourceKind, ResourceModel } from '../../core/resource-editing.js';
import { editableResource } from '../../core/resource-editing.js';
import {
  type NativeRisuImageUpdate,
  updateNativeRisuImages,
} from '../../core/risu-native-assets.js';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from '../../core/content-model.js';
import type { Content } from '../../core/product.js';
import type { Store } from '../store.js';
import {
  cloneResource,
  readForEdit,
  saveResource,
  undoResource,
} from '../library/resource-service.js';
import {
  createResourceCheckpoint,
  deleteResourceCheckpoint,
  listResourceCheckpoints,
  restoreResourceCheckpoint,
} from '../library/resource-checkpoints.js';
import { deleteLibraryItem } from '../library/library-deletion.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { fields, number, text } from '../request-validation.js';
import {
  commitHelperAssetUpload,
  commitHelperAssetUploadBatch,
  deleteOrPruneHelperAsset,
  extractGraphInputFromSaveArgs,
  normalizeNativeWorkModelForSave,
  prepareHelperAssetUpload,
  prepareHelperAssetUploadBatch,
  saveContentWithUnifiedGraph,
  updateNativeContentImageMetadataInTransaction,
  updateNativeWorkImageMetadataInTransaction,
} from './helper-asset-tools.js';
import { patchHelperResource, readHelperResource } from './helper-resource-editing.js';

export {
  commitHelperAssetUpload,
  commitHelperAssetUploadBatch,
  deleteOrPruneHelperAsset,
  prepareHelperAssetUpload,
  prepareHelperAssetUploadBatch,
};

const RESOURCE_KINDS = [
  'content',
  'prompt-preset',
  'prompt-workspace',
  'theme',
  'illustration-preset',
] as const;

const summary = (result: ReturnType<typeof saveResource>) => ({
  created: result.created,
  revision: result.saved.revision,
  ...('id' in result.saved
    ? { id: result.saved.id, title: result.saved.title }
    : { id: 'current' }),
});

function requireResourceKind(kind: unknown): ResourceKind {
  if (!(RESOURCE_KINDS as readonly string[]).includes(String(kind)))
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'kind must be content, prompt-preset, prompt-workspace, theme or illustration-preset'
    );
  return kind as ResourceKind;
}

export function listContents(store: Store, args: Record<string, unknown> = {}) {
  fields(args, ['query', 'offset', 'limit']);
  const query =
    args.query === undefined ? '' : text(args.query, 'query', 200, true).trim().toLowerCase();
  const offset = args.offset === undefined ? 0 : number(args.offset, 'offset', 0);
  const limit = args.limit === undefined ? 50 : number(args.limit, 'limit', 1, 200);
  const org = store.libraryOrganization.snapshot();
  const folderById = new Map(
    org.items.filter((entry) => entry.kind === 'content').map((entry) => [entry.id, entry.folderId])
  );
  const all = store.product
    .contentMetadata()
    .filter(
      (item) =>
        !query ||
        item.title.toLowerCase().includes(query) ||
        item.kind.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query)
    );
  const page = all.slice(offset, offset + limit).map((item) => ({
    id: item.id,
    revision: item.revision,
    kind: item.kind,
    title: item.title,
    folderId: folderById.get(item.id) ?? null,
  }));
  return {
    items: page,
    total: all.length,
    offset,
    limit,
    nextOffset: offset + page.length < all.length ? offset + page.length : null,
  };
}

export function listPromptPresets(store: Store, args: Record<string, unknown> = {}) {
  fields(args, ['query', 'offset', 'limit']);
  const query =
    args.query === undefined ? '' : text(args.query, 'query', 200, true).trim().toLowerCase();
  const offset = args.offset === undefined ? 0 : number(args.offset, 'offset', 0);
  const limit = args.limit === undefined ? 50 : number(args.limit, 'limit', 1, 200);
  const org = store.libraryOrganization.snapshot();
  const folderById = new Map(
    org.items
      .filter((entry) => entry.kind === 'prompt-preset')
      .map((entry) => [entry.id, entry.folderId])
  );
  const all = store.product
    .promptMetadata()
    .filter(
      (item) =>
        !query ||
        item.title.toLowerCase().includes(query) ||
        item.role.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query)
    );
  const page = all.slice(offset, offset + limit).map((item) => ({
    id: item.id,
    revision: item.revision,
    role: item.role,
    title: item.title,
    folderId: folderById.get(item.id) ?? null,
  }));
  return {
    items: page,
    total: all.length,
    offset,
    limit,
    nextOffset: offset + page.length < all.length ? offset + page.length : null,
  };
}

export function listIllustrationPresets(store: Store) {
  const catalog = illustrationPresetCatalog(store);
  const { folders, presetFolders, presetPreviews } = catalog.preferences;
  return {
    ...catalog,
    folders,
    presets: catalog.presets.map(({ id, revision, title, description, generator }) => ({
      id,
      revision,
      title,
      description,
      generator,
      folderId: presetFolders[id] ?? null,
      previewImageHash: presetPreviews[id] ?? null,
    })),
  };
}

export function illustrationPresetGuide() {
  return {
    example: emptyIllustrationPreset(),
    contract:
      'Save via resource_save (kind=illustration-preset) with title and generator (codex, comfyui, or novelai), optional description, styleGuidance, directingMode (standard, pov, ensemble, or comic), fixedPositivePrefix/fixedPositiveSuffix/fixedNegative/negativeGuidance/aspectMode/allowedAspects slots, novelai.renderOverrides (V5 model/effort/steps/scale/cfgRescale/sampler/noiseSchedule/qualityToggle/ucPreset/varietyPlus), and comfyui.workflow (API-format JSON supporting {{prompt}}, {{negative}}, {{seed}}, {{seed_2}}, {{width}}, {{height}}, {{ref_character}}, {{ref_style}}, {{ref_outfit}}, and legacy {{risu_prompt}}/{{risu_neg}}/{{prompt_anima}}/{{prompt_ilxl}}/{{negative_ilxl}}/{{tags}}/{{natural}} aliases). Manage representative style preview thumbnails via settings_manage (action=illustration_preset_preview using contentId+imageId/portrait, chatId+imageId, chatId+ref, imageHash, base64, or imageHash=null to clear; optional expectedRevision CAS) and inspect a preset preview via resource_read (kind=image, presetId). Selection priority is chat > bot > global; saving does not select the preset or start image generation.',
  };
}

export function listThemes(store: Store) {
  const catalog = themeCatalog(store);
  return {
    themes: catalog.themes.map(({ id, revision, title, description, storyUi }) => ({
      id,
      revision,
      title,
      description,
      ...(storyUi ? { storyUi: { baseStyle: storyUi.baseStyle } } : {}),
    })),
    palettes: catalog.palettes.map((palette) => ({
      id: palette.id,
      ...('revision' in palette ? { revision: palette.revision } : {}),
      title: palette.title,
      description: palette.description,
    })),
    preferences: catalog.preferences,
  };
}

export function themeGuide() {
  return {
    colors: THEME_COLOR_KEYS,
    slots: THEME_SLOTS,
    optionalSlots: ['portrait', 'request-persona'],
    example: themeDefinition(BUILTIN_THEMES[1]),
    storyUi: {
      baseStyles: storyUiStyles,
      example: {
        title: 'Moonlit archive',
        description: 'Lavender paper and dark violet ink for an occult archive.',
        storyUi: {
          baseStyle: 'editorial',
          css: '& { --story-paper: #f1ebf3; --story-surface: #fffbff; --story-ink: #292132; --story-border: #927d9c; --story-accent: #583a6c; } .story-ui-tabs { border-bottom: 1px solid var(--story-border); }',
        },
      },
      workflow:
        'Match the target bot or chat atmosphere, then save via resource_save or resource_patch when edits are requested; keep previews and proposals unsaved, and apply via settings_manage (theme_select or chat.storyUiStyle) only when asked.',
      css: 'Use & for the Story UI panel and --story-{paper,surface,ink,muted,border,accent,accent-ink,accent-text,radius,font,display} for the shared skin (unset muted/accent-text derive automatically; <Canvas> Shadow DOM inherits these tokens automatically). Components expose .story-ui-* classes (.story-ui-frame[data-kind][data-accent], .story-ui-message, .story-ui-bubble, .story-ui-post, .story-ui-notice, .story-ui-badge, .story-ui-stat, .story-ui-gauge, .story-ui-card, .story-ui-button, .story-ui-tabs, .story-ui-field, .story-ui-table, .story-ui-timeline, .story-ui-keyvalue). Keep contrast, focus states, and responsive sizing clear; CSS only (@import, @font-face, @property are ignored).',
      boardCss:
        'Optional storyUi.boardCss styles the Status side-panel body behind pinned blocks (& = body; vars --board-{paper,ink,muted,line,selected,font}; selected chip is .story-board-slots > button[aria-selected="true"]).',
    },
    contract:
      'Save via resource_save (kind=theme) with title, colors.light/dark (hex values for documented keys without --), appCss, messageCss (low-priority inside Risu message ShadowRoot), optional assets (upload image/font blobs first or inline via resource_save action=asset_upload, assetKind=theme-asset, base64=...), and optional templateHtml/templateCss. templateHtml needs one slot each for request, heading, body, actions (optional portrait, request-persona, and data-uimori-body-scroll on body); empty HTML uses the default. CSS/HTML only (no JS or CBS), responsive, preserving reading preferences. Stable data-uimori-part hooks: scene, scene-frame, request, heading, body, actions, composer-input, scene-portraits, portrait-group, bot-portrait, persona-portrait. Saving does not select; use settings_manage only when application is requested. Full guide: docs/THEME-AUTHORING.md.',
  };
}

const ALLOWED_USE_VALUES = new Set(['profile', 'inline', 'both']);

function parseImageMetadataUpdate(raw: Record<string, unknown>): NativeRisuImageUpdate {
  const imageId = text(raw.imageId, 'image ID', 200);
  const title = raw.title === undefined ? undefined : text(raw.title, 'image title', 200);
  const description =
    raw.description === undefined
      ? undefined
      : text(raw.description, 'image description', 2000, true);
  let allowedUse: NativeRisuImageUpdate['allowedUse'];
  if (raw.allowedUse !== undefined) {
    if (typeof raw.allowedUse !== 'string' || !ALLOWED_USE_VALUES.has(raw.allowedUse)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'allowedUse must be profile, inline, or both'
      );
    }
    allowedUse = raw.allowedUse as NativeRisuImageUpdate['allowedUse'];
  }
  const syncNativeName = raw.syncNativeName === undefined ? undefined : Boolean(raw.syncNativeName);
  const cleanUriExt = raw.cleanUriExt === undefined ? undefined : Boolean(raw.cleanUriExt);
  return {
    imageId,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(allowedUse !== undefined ? { allowedUse } : {}),
    ...(syncNativeName !== undefined ? { syncNativeName } : {}),
    ...(cleanUriExt !== undefined ? { cleanUriExt } : {}),
  };
}

export function updateImageMetadata(store: Store, args: Record<string, unknown>) {
  const id = text(args.contentId ?? args.id, 'content ID', 100);
  const explicitRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision');
  return store.transaction(() => {
    const content = readForEdit(store, 'content', id) as Content;
    const expectedRevision = explicitRevision ?? content.revision;
    if (content.revision !== expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
    const rawUpdates = Array.isArray(args.updates) ? args.updates : [args];
    if (!rawUpdates.length || rawUpdates.length > 200) {
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'updates must contain 1 to 200 items');
    }
    const rawObjectUpdates = rawUpdates.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Each image update must be an object');
      }
      return item as Record<string, unknown>;
    });
    if (isNativeWorkContent(content)) {
      return summary(
        updateNativeWorkImageMetadataInTransaction(
          store,
          content,
          expectedRevision,
          rawObjectUpdates
        )
      );
    }
    if (isNativePersonaContent(content) || isNativeModuleContent(content)) {
      return summary(
        updateNativeContentImageMetadataInTransaction(
          store,
          content,
          expectedRevision,
          rawObjectUpdates
        )
      );
    }
    if (!isLegacyRisuContent(content)) {
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'Target content does not support image metadata updates'
      );
    }
    const updates = rawObjectUpdates.map(parseImageMetadataUpdate);
    const result = updateNativeRisuImages(content.package, updates);
    if (!result.ok) {
      throw new HelperToolError(result.status, result.code, result.message);
    }
    return summary(
      saveResource(store, {
        kind: 'content',
        id,
        expectedRevision,
        model: {
          ...editableResource('content', content),
          package: result.value,
        } as ResourceModel,
      })
    );
  });
}

export function readSingleResource(
  store: Store,
  args: Record<string, unknown>,
  fits?: HelperReadFit
) {
  const kind = requireResourceKind(args.kind);
  const id = args.id == null ? null : text(args.id, 'resource ID', 100);
  return readHelperResource(store, kind, id ?? 'current', args, fits);
}

export function patchSingleResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  const id = args.id == null ? null : text(args.id, 'resource ID', 100);
  if (!id) throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'id is required');
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'dryRun must be a boolean');
  }
  const expectedRevision =
    args.expectedRevision === undefined ? undefined : number(args.expectedRevision, 'revision');
  return patchHelperResource(store, kind, id, expectedRevision, args.changes, {
    dryRun: args.dryRun === true,
  });
}

function hasStoredContentAssets(item: unknown): {
  images: number;
  fonts: number;
  audioTracks: number;
  risuAssets: number;
} {
  if (!item || typeof item !== 'object')
    return { images: 0, fonts: 0, audioTracks: 0, risuAssets: 0 };
  if (isNativeWorkContent(item)) {
    const work = (item as { work?: unknown }).work;
    if (!work || typeof work !== 'object') {
      return { images: 0, fonts: 0, audioTracks: 0, risuAssets: 0 };
    }
    const w = work as {
      images?: unknown;
      fonts?: unknown;
      audio?: { tracks?: unknown };
    };
    const images = Array.isArray(w.images) ? w.images.length : 0;
    const fonts = Array.isArray(w.fonts) ? w.fonts.length : 0;
    const audioTracks = Array.isArray(w.audio?.tracks) ? w.audio.tracks.length : 0;
    return { images, fonts, audioTracks, risuAssets: 0 };
  }
  if (isNativePersonaContent(item)) {
    const persona = (item as { persona?: { images?: unknown } }).persona;
    const images = Array.isArray(persona?.images) ? persona.images.length : 0;
    return { images, fonts: 0, audioTracks: 0, risuAssets: 0 };
  }
  if (isNativeModuleContent(item)) {
    const mod = (item as { module?: { images?: unknown } }).module;
    const images = Array.isArray(mod?.images) ? mod.images.length : 0;
    return { images, fonts: 0, audioTracks: 0, risuAssets: 0 };
  }
  const pkg = (item as { package?: unknown }).package;
  if (!pkg || typeof pkg !== 'object')
    return { images: 0, fonts: 0, audioTracks: 0, risuAssets: 0 };
  const images = Array.isArray((pkg as { images?: unknown }).images)
    ? (pkg as { images: unknown[] }).images.length
    : 0;
  const nativeRisu = (pkg as { nativeRisu?: unknown }).nativeRisu;
  const risuAssets =
    nativeRisu &&
    typeof nativeRisu === 'object' &&
    Array.isArray((nativeRisu as { assets?: unknown }).assets)
      ? (nativeRisu as { assets: unknown[] }).assets.length
      : 0;
  return { images, fonts: 0, audioTracks: 0, risuAssets };
}

export function saveHelperResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  const { narrativeGraph, ...saveArgs } = args;
  if (narrativeGraph !== undefined && kind !== 'content') {
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'narrativeGraph is only supported when saving kind=content.'
    );
  }
  if (kind === 'content') {
    const normalizedRawModel = normalizeNativeWorkModelForSave(
      saveArgs.model as Record<string, unknown> | undefined
    );
    const { cleanModel, graphInput } = extractGraphInputFromSaveArgs(
      normalizedRawModel ?? {},
      narrativeGraph
    );
    const saveArgsWithCleanModel = {
      ...saveArgs,
      ...(normalizedRawModel !== undefined ? { model: cleanModel } : {}),
    };
    const input = parseInput(resourceEditorOperations.saveResource.input, saveArgsWithCleanModel);
    if (input.id) {
      const existing = store.product.available('content', input.id);
      const before = hasStoredContentAssets(existing);
      const after = hasStoredContentAssets(input.model);
      if (
        (before.images > 0 && after.images === 0) ||
        (before.fonts > 0 && after.fonts === 0) ||
        (before.audioTracks > 0 && after.audioTracks === 0) ||
        (before.risuAssets > 0 && after.risuAssets === 0)
      ) {
        throw new HelperToolError(
          409,
          'RESOURCE_SAVE_WOULD_DROP_ASSETS',
          'Existing work/package has stored images, fonts, audio tracks, or Risu assets that this full save would drop. Use resource_patch to edit fields without losing assets.'
        );
      }
    }
    if (graphInput !== null) {
      const savedWithGraph = saveContentWithUnifiedGraph(store, {
        id: input.id ?? null,
        expectedRevision: input.expectedRevision,
        cleanModel,
        graphInput,
      });
      return {
        ...summary(savedWithGraph),
        narrativeGraph: savedWithGraph.graphCounts,
      };
    }
    return summary(
      saveResource(store, {
        ...input,
        id: input.id ?? null,
        model: input.model as ResourceModel,
      })
    );
  }
  const input = parseInput(resourceEditorOperations.saveResource.input, saveArgs);
  return summary(
    saveResource(store, {
      ...input,
      id: input.id ?? null,
      model: input.model as ResourceModel,
    })
  );
}

export function cloneHelperResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  return store.transaction(() => {
    const withRev =
      args.expectedSourceRevision === undefined && typeof args.sourceId === 'string'
        ? {
            ...args,
            expectedSourceRevision: readForEdit(store, kind, text(args.sourceId, 'source ID', 100))
              .revision,
          }
        : args;
    const result = cloneResource(
      store,
      parseInput(resourceEditorOperations.cloneResource.input, withRev)
    );
    return { ...summary(result), source: result.source };
  });
}

export function undoHelperResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  return store.transaction(() => {
    const targetId = kind === 'prompt-workspace' && args.id === undefined ? 'current' : args.id;
    const withRev =
      args.expectedRevision === undefined && typeof targetId === 'string'
        ? {
            ...args,
            id: targetId,
            expectedRevision: readForEdit(store, kind, text(targetId, 'resource ID', 100)).revision,
          }
        : targetId !== args.id
          ? { ...args, id: targetId }
          : args;
    const input = parseInput(resourceEditorOperations.undoResource.input, withRev);
    return summary(undoResource(store, input.kind, input.id, input.expectedRevision));
  });
}

export function checkpointHelperResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  const sub =
    args.checkpointAction === undefined
      ? 'list'
      : text(args.checkpointAction, 'checkpointAction', 20);
  const targetId =
    kind === 'prompt-workspace'
      ? 'current'
      : text(args.id ?? args.contentId ?? args.themeId, 'resource ID', 100);
  const expectedRevision =
    args.expectedRevision === undefined
      ? undefined
      : number(args.expectedRevision, 'expectedRevision', 0);

  if (sub === 'list') {
    return listResourceCheckpoints(store, kind, targetId);
  }
  if (sub === 'create') {
    const label = args.label === undefined ? undefined : text(args.label, 'label', 120, true);
    return createResourceCheckpoint(store, kind, targetId, { label, expectedRevision });
  }
  if (sub === 'restore') {
    const checkpointId = text(args.checkpointId, 'checkpointId', 80);
    const result = restoreResourceCheckpoint(store, kind, targetId, checkpointId, expectedRevision);
    return {
      ...summary(result),
      restoredCheckpoint: result.restoredCheckpoint,
    };
  }
  if (sub === 'delete') {
    const checkpointId = text(args.checkpointId, 'checkpointId', 80);
    return deleteResourceCheckpoint(store, kind, targetId, checkpointId);
  }
  throw new HelperToolError(
    400,
    'INVALID_ARGUMENTS',
    'checkpointAction must be create, list, restore, or delete'
  );
}

export function deleteHelperResource(store: Store, args: Record<string, unknown>) {
  const kind = requireResourceKind(args.kind);
  if (kind === 'prompt-workspace')
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'Unsupported resource operation for this kind'
    );
  const { kind: _kind, ...target } = args;
  if (kind === 'theme') {
    const { id } = parseInput(appearanceOperations.deleteTheme.input, target);
    return deleteTheme(store, id);
  }
  return store.transaction(() => {
    const withRev =
      target.expectedRevision === undefined && typeof target.id === 'string'
        ? {
            ...target,
            expectedRevision: readForEdit(store, kind, text(target.id, 'resource ID', 100))
              .revision,
          }
        : target;
    const { id, expectedRevision } = parseInput(
      deletionOperations.deleteLibraryItem.input,
      withRev
    );
    if (kind === 'illustration-preset')
      return deleteIllustrationPreset(store, id, expectedRevision);
    return deleteLibraryItem(store, kind, id, { expectedRevision });
  });
}
