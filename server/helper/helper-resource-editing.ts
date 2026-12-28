import { validateIllustrationAppearanceProfiles } from '../../core/illustration-profiles.js';
import { validateTranslationGuide } from '../../core/translation-guide.js';
import { isDeepStrictEqual } from 'node:util';
import {
  editableResource,
  nativeExtensionPath,
  resourceListKind,
  type PromptEditModel,
  type ResourceKind,
  type ResourceListKind,
  type ResourceModel,
} from '../../core/resource-editing.js';
import {
  isNativeCreativeProgram,
  isNativePromptProgram,
  isNativeTranslationProgram,
  validateMainWritingProgram,
} from '../../core/creative-preset.js';
import {
  promptControls,
  reconcilePromptValues,
  resolveControlValues,
  type PromptControl,
} from '../../core/risu-prompt.js';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from '../../core/content-model.js';
import type { Content } from '../../core/product.js';
import { normalizeLegacyWorkPolicy } from '../../core/native-work-policy-compat.js';
import {
  exportPortableNarrativeGraph,
  hasNarrativeGraph,
  readNarrativeGraph,
} from '../library/narrative-graph-store.js';
import type { LibraryContent } from '../../core/content-model.js';
import type { ContentEditModel } from '../../core/resource-editing.js';
import {
  attachGraphOverlay,
  autoVivifyOptionalIntermediateObjects,
  buildKeyedUpsertObject,
  commitUnifiedWorkPatch,
  ensureKeyedContainerOnModel,
  indexCollectionKeys,
  isArrayIndex,
  isKeyedObjectArray,
  keyedCollectionSpecForSegments,
  type KeyedCollectionSpec,
  normalizeUnifiedWorkPath,
  pathTouchesUnifiedGraph,
  resolveArrayIndex,
  stripGraphOverlay,
  WORK_POLICY_NOTICE,
} from './unified-work-document.js';
import { ValidationError } from '../../core/validation-error.js';
import { decodeJsonPointerSegment, encodeJsonPointerSegment } from '../../core/json-pointer.js';
import { splitsSurrogatePair, textPageEnd } from '../../core/text-pages.js';
import type { AcpEditorPayload } from '../../core/acp.js';
import type { Store } from '../store.js';
import { AppError, asAppError, HelperToolError } from '../app-errors.js';
import { HttpError, number, text } from '../request-validation.js';
import {
  readPreviousResource,
  readResource,
  saveResource,
  validateResourceDryRun,
} from '../library/resource-service.js';
import {
  HelperResourcePatchError,
  type HelperResourcePatchReason,
} from './helper-resource-patch-error.js';
import {
  DEFAULT_READ_FIT,
  DEFAULT_TEXT_PAGE_CHARS,
  fitTextPageEnd,
  type HelperReadFit,
} from './helper-read-fit.js';

const MAX_PATH = 1024;
const MAX_PATH_SEGMENTS = 80;
const MAX_PATH_SEGMENT_LENGTH = 300;
const MAX_TEXT = 200_000;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SERVER_OWNED_ROOT_KEYS = new Set([
  'id',
  'revision',
  'createdAt',
  'updatedAt',
  'hasPackage',
  'coverImage',
]);

function pathStartsWith(segments: readonly string[], prefix: readonly string[]): boolean {
  return (
    prefix.length <= segments.length && prefix.every((part, index) => segments[index] === part)
  );
}

function pathEquals(segments: readonly string[], target: readonly string[]): boolean {
  return segments.length === target.length && pathStartsWith(segments, target);
}

function preservesNonEmptyBinaryAssetCollection(
  existingList: unknown,
  nextList: unknown,
  requireKind = false
): boolean {
  if (!Array.isArray(existingList) || !Array.isArray(nextList)) return false;
  if (existingList.length === 0 || existingList.length !== nextList.length) return false;
  const byId = new Map<string, JsonObject>();
  for (const item of existingList) {
    if (!object(item) || typeof item.id !== 'string' || !item.id) return false;
    byId.set(item.id, item);
  }
  const seen = new Set<string>();
  for (const candidate of nextList) {
    if (!object(candidate) || typeof candidate.id !== 'string' || seen.has(candidate.id)) {
      return false;
    }
    const existing = byId.get(candidate.id);
    if (!existing) return false;
    if (candidate.blobHash !== existing.blobHash || candidate.mime !== existing.mime) {
      return false;
    }
    if (requireKind && candidate.kind !== existing.kind) {
      return false;
    }
    seen.add(candidate.id);
  }
  return seen.size === byId.size;
}

function preservesWorkAudioTracks(existingWorkAudio: unknown, nextWorkAudio: unknown): boolean {
  if (!object(nextWorkAudio)) return false;
  const prevTracks =
    object(existingWorkAudio) && Array.isArray(existingWorkAudio.tracks)
      ? existingWorkAudio.tracks
      : [];
  const nextTracks = nextWorkAudio.tracks === undefined ? [] : nextWorkAudio.tracks;
  if (!Array.isArray(nextTracks)) return false;
  if (prevTracks.length === 0 && nextTracks.length === 0) return true;
  return preservesNonEmptyBinaryAssetCollection(prevTracks, nextTracks, true);
}

function isProtectedWorkBinaryAssetPath(
  model: ResourceModel,
  segments: readonly string[],
  op: Change['op'],
  value?: unknown
): boolean {
  // Binary creation/replacement/deletion and blobHash/mime integrity are managed via
  // resource_save(asset_upload | asset_upload_batch | asset_delete | image_metadata),
  // while reordering (op='move' or identity-preserving whole-array op='set'), /work/audio
  // metadata, and asset metadata subfields remain directly patchable.
  if (pathEquals(segments, ['work', 'audio'])) {
    if (op === 'set') {
      let existingAudio: unknown;
      try {
        existingAudio = locate(model, 'content', ['work', 'audio']).value;
      } catch {
        existingAudio = undefined;
      }
      return !preservesWorkAudioTracks(existingAudio, value);
    }
    return true;
  }
  const isImageCollection =
    pathStartsWith(segments, ['work', 'images']) ||
    pathStartsWith(segments, ['persona', 'images']) ||
    pathStartsWith(segments, ['module', 'images']);
  const isFontCollection = pathStartsWith(segments, ['work', 'fonts']);
  const isAudioTrackCollection = pathStartsWith(segments, ['work', 'audio', 'tracks']);
  if (!isImageCollection && !isFontCollection && !isAudioTrackCollection) return false;

  const collectionDepth = isAudioTrackCollection ? 3 : 2;
  if (
    op === 'move' &&
    (segments.length === collectionDepth || segments.length === collectionDepth + 1)
  ) {
    return false;
  }
  if (segments.length === collectionDepth) {
    if (op === 'set') {
      let existingCollection: unknown;
      try {
        existingCollection = locate(model, 'content', segments).value;
      } catch {
        existingCollection = undefined;
      }
      return !preservesNonEmptyBinaryAssetCollection(
        existingCollection,
        value,
        isAudioTrackCollection
      );
    }
    return true;
  }
  if (segments.length < collectionDepth) return true;
  if (segments.length === collectionDepth + 1) return true;
  const field = segments[collectionDepth + 1];
  if (field === 'id' || field === 'blobHash' || field === 'mime' || field === 'kind') return true;
  if (op === 'remove' && segments.length === collectionDepth + 2 && field === 'title') return true;
  return false;
}

function isProtectedPatchPath(
  model: ResourceModel,
  kind: ResourceKind,
  segments: readonly string[],
  op: Change['op'],
  value?: unknown
): boolean {
  if (!segments.length) return true;
  if (SERVER_OWNED_ROOT_KEYS.has(segments[0]!)) return true;
  if (segments.some((part) => PROTOTYPE_KEYS.has(part))) return true;
  if (kind === 'theme' && pathStartsWith(segments, ['assets'])) return true;
  if (kind === 'content') {
    if (isProtectedWorkBinaryAssetPath(model, segments, op, value)) return true;
    if (
      pathEquals(segments, ['format']) ||
      pathEquals(segments, ['work']) ||
      pathEquals(segments, ['persona']) ||
      pathEquals(segments, ['module']) ||
      pathStartsWith(segments, ['package', 'images']) ||
      pathStartsWith(segments, ['package', 'nativeRisu', 'sourceHash']) ||
      pathStartsWith(segments, ['package', 'nativeRisu', 'assets']) ||
      pathStartsWith(segments, ['package', 'nativeRisu', 'card', 'assets']) ||
      pathStartsWith(segments, ['package', 'nativeRisu', 'module', 'assets'])
    ) {
      return true;
    }
    if (
      op === 'set' &&
      (pathEquals(segments, ['package']) ||
        pathEquals(segments, ['package', 'nativeRisu']) ||
        pathEquals(segments, ['package', 'nativeRisu', 'card']) ||
        pathEquals(segments, ['package', 'nativeRisu', 'module']))
    ) {
      return true;
    }
  }
  if (kind === 'prompt-preset') {
    if (pathStartsWith(segments, ['program', 'nativeRisuPreset', 'sourceHash'])) return true;
    if (
      op === 'set' &&
      (pathEquals(segments, ['program']) || pathEquals(segments, ['program', 'nativeRisuPreset']))
    ) {
      return true;
    }
  }
  return false;
}
type JsonObject = Record<string, unknown>;
type Change = {
  path: string;
  target?: string;
  op: 'set' | 'replaceText' | 'insert' | 'remove' | 'move';
  from?: string;
  value?: unknown;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
};

const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const type = (value: unknown): string =>
  value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : typeof value === 'object'
        ? 'object'
        : typeof value;
const encode = encodeJsonPointerSegment;
const joined = (path: string, part: string) => `${path}/${encode(part)}`;
function parts(path: unknown): string[] {
  if (path === '') return [];
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH)
    throw new HttpError(400, 'path must be a JSON Pointer that starts with /');
  const segments = path
    .slice(1)
    .split('/')
    .map((part) => {
      if (/~(?![01])/u.test(part))
        throw new HttpError(400, 'path must be a JSON Pointer that starts with /');
      return decodeJsonPointerSegment(part);
    });
  if (
    segments.length > MAX_PATH_SEGMENTS ||
    segments.some((part) => !part || part.length > MAX_PATH_SEGMENT_LENGTH)
  )
    throw new HttpError(400, 'path has too many or too long segments');
  return segments;
}
function member(
  parent: unknown,
  part: string,
  spec: KeyedCollectionSpec | null
): { exists: boolean; value: unknown } {
  if (Array.isArray(parent)) {
    const index = resolveArrayIndex(parent, part, spec);
    if (index >= 0) return { exists: index < parent.length, value: parent[index] };
    if (spec || parent.length === 0 || isKeyedObjectArray(parent)) {
      return { exists: false, value: undefined };
    }
    throw new HttpError(400, 'An array path segment must be an index');
  }
  if (!object(parent))
    throw new HttpError(400, 'path goes through a value that is not an object or array');
  return { exists: Object.hasOwn(parent, part), value: parent[part] };
}
function locate(
  root: unknown,
  kind: ResourceKind,
  segments: readonly string[]
): { exists: boolean; value: unknown; parent: unknown } {
  let value = root;
  let parent: unknown = null;
  for (let i = 0; i < segments.length; i++) {
    parent = value;
    const spec = Array.isArray(parent)
      ? keyedCollectionSpecForSegments(kind, segments.slice(0, i))
      : null;
    const item = member(value, segments[i]!, spec);
    if (!item.exists && i < segments.length - 1) throw new HttpError(404, 'path does not exist');
    value = item.value;
    if (!item.exists) return { ...item, parent };
  }
  return { exists: true, value, parent };
}
function bounded(result: unknown, fits: HelperReadFit = DEFAULT_READ_FIT): unknown {
  if (!fits(result))
    throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a smaller range');
  return result;
}
function optionalInt(value: unknown, name: string, maximum: number, defaultValue: number): number {
  return value === undefined ? defaultValue : number(value, name, 0, maximum);
}
function descriptor(path: string, value: unknown, exists = true) {
  if (!exists) return { path, exists: false };
  const result: JsonObject = { path, exists: true, type: type(value) };
  if (typeof value === 'string') result.length = value.length;
  if (Array.isArray(value)) result.count = value.length;
  if (object(value)) {
    result.count = Object.keys(value).length;
    const preview = Object.fromEntries(
      [
        'id',
        'slug',
        'tag',
        'holderEntityId',
        'comment',
        'title',
        'name',
        'key',
        'keys',
        'secondkey',
        'secondary_keys',
      ]
        .filter((key) => {
          const item = value[key];
          return (
            (typeof item === 'string' && item.length <= 200) ||
            (Array.isArray(item) &&
              item.length <= 5 &&
              item.every(scalar) &&
              JSON.stringify(item).length <= 200)
          );
        })
        .map((key) => [key, value[key]])
    );
    if (Object.keys(preview).length) result.preview = preview;
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (typeof value === 'string' && JSON.stringify(value).length <= 1_000) ||
    (Array.isArray(value) && value.every(scalar) && JSON.stringify(value).length <= 1_000)
  )
    result.value = value;
  return result;
}
function fieldSummary(value: unknown): JsonObject {
  if (!object(value)) return {};
  return {
    fields: Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        typeof item === 'string'
          ? item.length
          : Array.isArray(item)
            ? `array(${item.length})`
            : object(item)
              ? `object(${Object.keys(item).length})`
              : (item as JsonObject[string]),
      ])
    ),
  };
}
function sourceFor(content: Content) {
  if (!isLegacyRisuContent(content)) return null;
  const native = content.package.nativeRisu;
  if (!native) return null;
  const standaloneModule = !Object.keys(native.card).length && !!native.module;
  const path = standaloneModule ? '/package/nativeRisu/module' : '/package/nativeRisu/card';
  return {
    path,
    translationGuidePath: `${path}/extensions/uimori/translationGuide`,
    appearanceProfilesPath: `${path}/extensions/uimori/illustrationProfiles`,
    lorePath:
      standaloneModule || native.module?.lorebook != null
        ? '/package/nativeRisu/module/lorebook'
        : '/package/nativeRisu/card/character_book/entries',
    regexPath: native.module
      ? '/package/nativeRisu/module/regex'
      : '/package/nativeRisu/card/extensions/risuai/customScripts',
    triggerPath: native.module
      ? '/package/nativeRisu/module/trigger'
      : '/package/nativeRisu/card/extensions/risuai/triggerscript',
  };
}
const PRESET_TEMPLATE_PATH = '/program/nativeRisuPreset/preset/promptTemplate';
const PRESET_NAME_PATH = '/program/nativeRisuPreset/preset/name';
const BODY_FIELDS = ['text', 'innerFormat', 'defaultText'];
function promptBlock(value: unknown, path: string, includeBodies = false): JsonObject | undefined {
  if (!object(value)) return undefined;
  const block: JsonObject = {};
  const previews: JsonObject = {};
  for (const field of ['id', 'name', 'type', 'role', 'role2']) {
    const text = value[field];
    if (typeof text !== 'string') continue;
    if (text.length <= 200) block[field] = text;
    else
      previews[field] = {
        text: text.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, ''),
        length: text.length,
        path: joined(path, field),
      };
  }
  return {
    ...block,
    ...(Object.keys(previews).length ? { previews } : {}),
    textLengths: Object.fromEntries(
      BODY_FIELDS.flatMap((field) =>
        typeof value[field] === 'string' ? [[field, value[field].length]] : []
      )
    ),
    ...(includeBodies
      ? {
          bodies: Object.fromEntries(
            BODY_FIELDS.flatMap((field) =>
              typeof value[field] === 'string' ? [[field, value[field]]] : []
            )
          ),
        }
      : {}),
  };
}
export function readHelperResource(
  store: Store,
  kind: ResourceKind,
  id: string,
  args: JsonObject,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  const paths = args.paths;
  if (args.includeBodies !== undefined && typeof args.includeBodies !== 'boolean')
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'includeBodies must be a boolean');
  if (paths !== undefined) {
    if (args.path !== undefined)
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'Pass path or paths, not both');
    if (
      !Array.isArray(paths) ||
      !paths.length ||
      paths.length > 64 ||
      paths.some((path) => typeof path !== 'string' || path.length > MAX_PATH)
    )
      throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'paths must list 1 to 64 paths');
  }
  const saved = readResource(store, kind, id);
  let model = editableResource(kind, saved);
  const contentFormat =
    kind === 'content' && 'format' in saved && typeof saved.format === 'string'
      ? (saved.format as 'native-work-v1' | 'native-persona-v1' | 'native-module-v1')
      : null;
  if (args.includeBodies) {
    const requestedPath = typeof args.path === 'string' ? args.path : null;
    const normalizedRequested =
      kind === 'content' && requestedPath
        ? normalizeUnifiedWorkPath(requestedPath, contentFormat ?? true)
        : requestedPath;
    const requestedSegments =
      normalizedRequested !== null && normalizedRequested.startsWith('/')
        ? parts(normalizedRequested)
        : null;
    const requestedList = requestedSegments ? resourceListKind(requestedSegments) : null;
    const isKeyedCollection =
      requestedSegments !== null &&
      keyedCollectionSpecForSegments(kind, requestedSegments) !== null;
    const supported =
      paths === undefined &&
      ((kind === 'prompt-preset' && requestedPath === PRESET_TEMPLATE_PATH) ||
        isKeyedCollection ||
        (requestedList !== null && listMatchesResource(kind, requestedList)));
    if (!supported)
      throw new HelperToolError(
        400,
        'INVALID_ARGUMENTS',
        'includeBodies only applies to a single path read of a prompt, lore, terms, regex, trigger, or keyed work/graph list'
      );
  }
  if (args.version !== undefined && args.version !== 'current' && args.version !== 'previous')
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', "version must be 'current' or 'previous'");
  const previous = args.version === 'previous';
  if (previous) {
    const row = readPreviousResource(store, kind, id);
    if (row.savedRevision !== saved.revision)
      throw new HelperToolError(
        409,
        'REVISION_CONFLICT',
        'The resource was saved again after its previous version was recorded'
      );
    model = row.model;
  }
  const activeContentFormat =
    kind === 'content' &&
    'format' in model &&
    typeof (model as { format?: unknown }).format === 'string'
      ? ((model as { format: string }).format as
          | 'native-work-v1'
          | 'native-persona-v1'
          | 'native-module-v1')
      : null;
  const needsGraphOverlay =
    kind === 'content' &&
    !previous &&
    (pathTouchesUnifiedGraph(typeof args.path === 'string' ? args.path : undefined) ||
      (Array.isArray(paths) &&
        paths.some((p) => typeof p === 'string' && pathTouchesUnifiedGraph(p))));
  if (needsGraphOverlay) {
    model = attachGraphOverlay(model, exportPortableNarrativeGraph(store.db, id));
  }
  const normalizeSelection = (sel: JsonObject): JsonObject => {
    if (typeof sel.path !== 'string') return sel;
    return { ...sel, path: normalizeUnifiedWorkPath(sel.path, activeContentFormat) };
  };
  const narrativeGraphSummary =
    kind === 'content' && !previous && hasNarrativeGraph(store.db, id)
      ? (() => {
          const graph = readNarrativeGraph(store.db, id);
          return {
            entityCount: graph.entities.length,
            relationCount: graph.relations.length,
            voiceSeedCount: graph.voiceSeeds.length,
            epistemicCount: graph.epistemics.length,
            entities: graph.entities.slice(0, 20).map(({ id: eid, slug, kind: ekind, name }) => ({
              id: eid,
              slug,
              kind: ekind,
              name,
            })),
            hint: 'Read or patch /entities/<slug>, /relations/<id>, /voiceSeeds/<id>, /epistemics/<slug> directly via resource_read/resource_patch or entity_manage.',
          };
        })()
      : undefined;
  const read = (selection: JsonObject, limit = fits) =>
    readHelperModel(
      kind,
      id,
      previous ? null : saved.revision,
      'title' in model ? String(model.title) : 'current',
      model,
      normalizeSelection(selection),
      undefined,
      limit,
      previous ? saved.revision : undefined,
      narrativeGraphSummary
    );
  if (paths === undefined) return read(args);
  const items: unknown[] = [];
  const pageFits: HelperReadFit = (result) => fits({ items: [result], nextIndex: paths.length });
  for (const path of paths) {
    let item: unknown;
    try {
      item = read({ ...args, path }, pageFits);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      item = { path, error: error.message };
    }
    const candidate = {
      items: [...items, item],
      nextIndex: items.length + 1 < paths.length ? items.length + 1 : null,
    };
    if (!fits(candidate)) {
      if (!items.length)
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a smaller range');
      break;
    }
    items.push(item);
  }
  return bounded({ items, nextIndex: items.length < paths.length ? items.length : null }, fits);
}

export function readHelperEditor(
  editor: AcpEditorPayload | undefined,
  args: JsonObject,
  fits: HelperReadFit = DEFAULT_READ_FIT
) {
  if (!editor?.model) return null;
  return readHelperModel(
    editor.kind,
    editor.targetId ?? 'unsaved',
    editor.revision,
    editor.title,
    editor.model as ResourceModel,
    args,
    editor.source === 'saved' ? 'saved-editor-reservation' : 'unsaved-device-editor',
    fits
  );
}

export function readHelperTextPage(
  head: JsonObject,
  value: string,
  args: JsonObject,
  fits: HelperReadFit
) {
  let start = optionalInt(args.textOffset, 'text offset', value.length, 0);
  if (splitsSurrogatePair(value, start)) start--;
  const limit = optionalInt(args.textLimit, 'text limit', MAX_TEXT, DEFAULT_TEXT_PAGE_CHARS);
  if (limit === 0)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'textLimit must be at least 1');
  const page = (end: number) => ({
    ...head,
    length: value.length,
    text: value.slice(start, end),
    textOffset: start,
    nextOffset: end < value.length ? end : null,
  });
  if (start === value.length) return bounded(page(start), fits);
  const best = fitTextPageEnd(value, start, textPageEnd(value, start, limit), (end) =>
    fits(page(end))
  );
  if (best === start)
    throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
  return bounded(page(best), fits);
}

export function readHelperModel(
  kind: ResourceKind,
  id: string,
  revision: number | null,
  title: string,
  model: ResourceModel,
  args: JsonObject,
  inputOrigin?: string,
  fits: HelperReadFit = DEFAULT_READ_FIT,
  previousCurrentRevision?: number,
  narrativeGraphSummary?: {
    entityCount: number;
    relationCount: number;
    voiceSeedCount: number;
    epistemicCount: number;
    entities: { id: string; slug: string; kind: string; name: string }[];
    hint: string;
  }
) {
  const base = {
    kind,
    id,
    revision,
    ...(inputOrigin ? { inputOrigin } : {}),
    ...(previousCurrentRevision === undefined
      ? {}
      : { version: 'previous', currentRevision: previousCurrentRevision }),
  };
  const path = args.path === undefined ? undefined : text(args.path, 'path', MAX_PATH, true);
  if (path === undefined) {
    const isNativeWork = kind === 'content' && isNativeWorkContent(model as Content);
    const isNativePersona = kind === 'content' && isNativePersonaContent(model as Content);
    const isNativeModule = kind === 'content' && isNativeModuleContent(model as Content);
    const source = kind === 'content' ? sourceFor(model as Content) : null;
    const readyPaths = isNativeWork
      ? [
          '/work/premiseMd',
          '/work/worldMd',
          '/work/policy',
          '/work/openings',
          '/work/defaultOpeningId',
          '/work/documents',
          '/work/controls',
          '/work/views',
          '/work/scripts',
          '/work/presentation',
          '/work/presentation/reader',
          '/work/presentation/css',
          '/work/visuals',
          '/work/fonts',
          '/work/audio',
          '/work/defaultCastIds',
          '/work/defaultLocationId',
          '/work/protagonistIds',
          '/work/images',
          '/work/portraitImageId',
          '/work/modules',
          '/work/translationInstructionsMd',
          '/work/extraTranslationTerms',
          '/entities',
          '/relations',
          '/voiceSeeds',
          '/epistemics',
        ]
      : isNativePersona
        ? [
            '/persona/profileMd',
            '/persona/note',
            '/persona/documents',
            '/persona/loreActivationMode',
            '/persona/appearanceProfiles',
            '/persona/translationGuide',
            '/persona/images',
            '/persona/portraitImageId',
            '/persona/modules',
          ]
        : isNativeModule
          ? [
              '/module/documents',
              '/module/loreActivationMode',
              '/module/translationGuide',
              '/module/appearanceProfiles',
              '/module/images',
              '/module/portraitImageId',
              '/module/modules',
            ]
          : source
            ? [
                source.path,
                source.lorePath,
                source.regexPath,
                source.triggerPath,
                source.translationGuidePath,
                source.appearanceProfilesPath,
                '/package/images',
                '/package/modules',
                ...(hasNarrativeGraphSummary(narrativeGraphSummary)
                  ? ['/entities', '/relations', '/voiceSeeds', '/epistemics']
                  : []),
              ]
            : kind === 'prompt-preset' &&
                isNativeCreativeProgram((model as PromptEditModel).program)
              ? [
                  '/program/defaultPolicy',
                  '/program/constitution',
                  '/program/direction',
                  '/program/controls',
                  '/program/defaultControlValues',
                  '/values',
                ]
              : kind === 'prompt-preset' &&
                  isNativeTranslationProgram((model as PromptEditModel).program)
                ? [
                    '/program/constitution',
                    '/program/direction',
                    '/program/controls',
                    '/program/defaultControlValues',
                    '/values',
                  ]
                : kind === 'prompt-preset'
                  ? [
                      PRESET_TEMPLATE_PATH,
                      PRESET_NAME_PATH,
                      '/program/nativeRisuPreset/preset/customPromptTemplateToggle',
                      '/program/nativeRisuPreset/preset/templateDefaultVariables',
                      '/program/nativeRisuPreset/preset/regex',
                      '/values',
                    ]
                  : Object.keys(model).map((key) => joined('', key));
    const regions = Object.keys(model).map((key) =>
      descriptor(joined('', key), (model as JsonObject)[key])
    );
    if (source && isLegacyRisuContent(model as Content)) {
      const native = (model as import('../../core/content-model.js').LegacyRisuContent).package
        .nativeRisu;
      const document = source.path.endsWith('/module') ? native.module : native.card;
      regions.push({ ...descriptor(source.path, document), ...fieldSummary(document) });
      try {
        const lore = locate(model, kind, parts(source.lorePath));
        if (lore.exists) regions.push(descriptor(source.lorePath, lore.value));
      } catch (error) {
        if (!(error instanceof HttpError && [400, 404].includes(error.statusCode))) throw error;
      }
    }
    const promptProgram = kind === 'prompt-preset' ? (model as PromptEditModel).program : null;
    const nativeName =
      promptProgram && !isNativePromptProgram(promptProgram)
        ? promptProgram.nativeRisuPreset.preset.name
        : undefined;
    return bounded(
      {
        ...base,
        title,
        ...(typeof nativeName !== 'string'
          ? {}
          : nativeName.length <= 200
            ? { nativeName }
            : {
                nativeNamePreview: {
                  text: nativeName.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, ''),
                  length: nativeName.length,
                  path: PRESET_NAME_PATH,
                },
              }),
        ...(source ? { source } : {}),
        ...(narrativeGraphSummary ? { narrativeGraphSummary } : {}),
        regions,
        readyPaths,
      },
      fits
    );
  }
  const segments = parts(path);
  const found = locate(model, kind, segments);
  if (!found.exists) return bounded({ ...base, path, exists: false }, fits);
  const value = found.value;
  const head = { ...base, path, exists: true, type: type(value) };
  if (typeof value === 'string') return readHelperTextPage(head, value, args, fits);
  if (!object(value) && !Array.isArray(value)) return bounded({ ...head, value }, fits);
  const fields = args.fields;
  if (
    fields !== undefined &&
    (!object(value) ||
      !Array.isArray(fields) ||
      fields.length > 100 ||
      fields.some((field) => typeof field !== 'string' || !field || field.length > 300))
  )
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'fields must list up to 100 field names of an object value'
    );
  const keys = Array.isArray(value)
    ? value.map((_item, index) => String(index))
    : fields === undefined
      ? Object.keys(value)
      : (fields as string[]);
  const offset = optionalInt(args.offset, 'offset', keys.length, 0);
  const limit = optionalInt(args.limit, 'limit', 200, 20);
  if (limit === 0) throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'limit must be at least 1');
  const entries: unknown[] = [];
  const isPresetTemplate = kind === 'prompt-preset' && path === PRESET_TEMPLATE_PATH;
  const listKind = Array.isArray(value) ? resourceListKind(segments) : null;
  const keyedListSpec = Array.isArray(value)
    ? keyedCollectionSpecForSegments(kind, segments)
    : null;
  const byKey = Array.isArray(value) ? indexCollectionKeys(value, keyedListSpec) : null;
  const withBodies =
    args.includeBodies === true &&
    (isPresetTemplate ||
      keyedListSpec !== null ||
      (listKind !== null && listMatchesResource(kind, listKind)));
  let index = offset;
  for (; index < Math.min(keys.length, offset + limit); index++) {
    const key = keys[index]!;
    const item = member(value, key, keyedListSpec);
    const entry = item.value;
    const stableItemKey =
      byKey && object(entry)
        ? [
            entry.slug,
            entry.id,
            entry.tag,
            entry.holderEntityId,
            keyedListSpec?.keyField === 'name' ? entry.name : undefined,
          ].find(
            (candidate): candidate is string =>
              typeof candidate === 'string' &&
              candidate.length <= MAX_PATH_SEGMENT_LENGTH &&
              !PROTOTYPE_KEYS.has(candidate) &&
              byKey.get(candidate) === index &&
              joined(path, candidate).length <= MAX_PATH
          )
        : undefined;
    let next: Record<string, unknown> = {
      name: key,
      ...descriptor(joined(path, key), item.value, item.exists),
      ...(stableItemKey ? { idPath: joined(path, stableItemKey) } : {}),
      ...(previousCurrentRevision === undefined &&
      inputOrigin === undefined &&
      Array.isArray(value) &&
      listKind &&
      object(item.value)
        ? { target: joined(path, key) }
        : {}),
      ...(isPresetTemplate && Array.isArray(value)
        ? { block: promptBlock(item.value, joined(path, key), withBodies) }
        : {}),
      ...(!isPresetTemplate && withBodies ? { value: item.value } : {}),
    };
    const candidate = {
      ...head,
      count: keys.length,
      [Array.isArray(value) ? 'items' : 'fields']: [...entries, next],
      nextOffset: index + 1 < keys.length ? index + 1 : null,
    };
    if (!fits(candidate)) {
      if (!withBodies || entries.length) {
        if (entries.length) break;
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
      }
      if (isPresetTemplate) {
        const omittedBodyPaths = Object.fromEntries(
          BODY_FIELDS.flatMap((field) =>
            object(item.value) && typeof item.value[field] === 'string'
              ? [[field, joined(joined(path, key), field)]]
              : []
          )
        );
        next = {
          ...next,
          block: { ...promptBlock(item.value, joined(path, key)), omittedBodyPaths },
        };
      } else {
        const { value: _omitted, ...withoutBody } = next;
        next = { ...withoutBody, omittedBodyPath: joined(path, key) };
      }
      if (!fits({ ...candidate, items: [next] }))
        throw new HelperToolError(413, 'HELPER_READ_TOO_LARGE', 'Read a narrower path');
    }
    entries.push(next);
  }
  return bounded(
    {
      ...head,
      count: keys.length,
      [Array.isArray(value) ? 'items' : 'fields']: entries,
      nextOffset: index < keys.length ? index : null,
    },
    fits
  );
}

function scalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}
function safeJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (scalar(value)) return true;
  if (Array.isArray(value)) return value.every((item) => safeJsonValue(item, depth + 1));
  if (!object(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(
    ([key, item]) => !PROTOTYPE_KEYS.has(key) && safeJsonValue(item, depth + 1)
  );
}
function allowedValue(value: unknown): boolean {
  return safeJsonValue(value);
}
function patchFailure(
  changeIndex: number,
  change: unknown,
  error: unknown,
  reason: HelperResourcePatchReason = 'invalid_change',
  matchCount?: number
): never {
  if (error instanceof HelperResourcePatchError) throw error;
  const input = object(change) ? change : {};
  throw new HelperResourcePatchError(
    error instanceof HttpError ? error.statusCode : 400,
    error instanceof Error ? error.message : 'Invalid change',
    {
      changeIndex,
      path: typeof input.path === 'string' ? input.path.slice(0, MAX_PATH) : null,
      op: typeof input.op === 'string' ? input.op.slice(0, 32) : null,
      reason,
      ...(typeof input.target === 'string' ? { target: input.target.slice(0, MAX_PATH) } : {}),
      ...(matchCount === undefined ? {} : { matchCount }),
    }
  );
}
function validationFailure(error: unknown): never {
  throw new HelperResourcePatchError(
    error instanceof HttpError ? error.statusCode : 400,
    error instanceof Error ? error.message : 'Invalid change',
    { stage: 'validation', changeIndex: null, path: null, op: null, reason: 'invalid_change' }
  );
}
type BoundTarget = { list: string[]; item: JsonObject };
function listMatchesResource(kind: ResourceKind, listKind: ResourceListKind | null): boolean {
  if (!listKind) return false;
  if (kind === 'prompt-preset') return listKind === 'prompt' || listKind === 'preset-regex';
  if (kind === 'content')
    return (
      listKind === 'lore' || listKind === 'terms' || listKind === 'regex' || listKind === 'trigger'
    );
  return false;
}
function ensureEditableListContainer(
  model: ResourceModel,
  listSegments: string[],
  listKind: ResourceListKind
): void {
  if (listKind === 'preset-regex') {
    const program = (model as PromptEditModel).program;
    if (isNativePromptProgram(program)) {
      throw new HttpError(400, 'Native presets do not have Risu regex lists');
    }
    const preset = program.nativeRisuPreset.preset;
    const key = listSegments[3]!;
    if (preset[key] === undefined) preset[key] = [];
    return;
  }
  if (listSegments[0] !== 'package') return;
  if (!isLegacyRisuContent(model as Content))
    throw new HttpError(400, 'This content does not have a native Risu package');
  const native = (model as import('../../core/content-model.js').LegacyRisuContent).package
    .nativeRisu;
  if (listSegments[2] === 'module') {
    const mod = native.module;
    if (!mod) throw new HttpError(400, 'This content does not have a native Risu module');
    if (listKind === 'terms') {
      if (mod.extensions != null && !object(mod.extensions))
        throw new HttpError(400, 'The existing extensions field is not an object');
      const ext = object(mod.extensions) ? mod.extensions : (mod.extensions = {});
      const uimori = object(ext.uimori) ? ext.uimori : ((ext.uimori = {}) as JsonObject);
      const guide = object(uimori.translationGuide)
        ? uimori.translationGuide
        : ((uimori.translationGuide = {}) as JsonObject);
      if (guide.instructions === undefined) guide.instructions = '';
      if (guide.terms === undefined) guide.terms = [];
      return;
    }
    const key = listSegments[3]!;
    if (mod[key] === undefined) mod[key] = [];
    return;
  }
  const card = native.card;
  if (listKind === 'lore') {
    if (card.character_book != null && !object(card.character_book))
      throw new HttpError(400, 'The existing character_book field is not an object');
    const book = object(card.character_book)
      ? card.character_book
      : ((card.character_book = {}) as JsonObject);
    if (book.entries === undefined) book.entries = [];
    return;
  }
  if (card.extensions != null && !object(card.extensions))
    throw new HttpError(400, 'The existing extensions field is not an object');
  const ext = object(card.extensions) ? card.extensions : ((card.extensions = {}) as JsonObject);
  if (listKind === 'terms') {
    if (ext.uimori != null && !object(ext.uimori))
      throw new HttpError(400, 'The existing extensions.uimori field is not an object');
    const uimori = object(ext.uimori) ? ext.uimori : ((ext.uimori = {}) as JsonObject);
    const guide = object(uimori.translationGuide)
      ? uimori.translationGuide
      : ((uimori.translationGuide = {}) as JsonObject);
    if (guide.instructions === undefined) guide.instructions = '';
    if (guide.terms === undefined) guide.terms = [];
    return;
  }
  if (ext.risuai != null && !object(ext.risuai))
    throw new HttpError(400, 'The existing extensions.risuai field is not an object');
  const risuai = object(ext.risuai) ? ext.risuai : ((ext.risuai = {}) as JsonObject);
  const key = listSegments[5]!;
  if (risuai[key] === undefined) risuai[key] = [];
}
function validateEditableListItem(listKind: ResourceListKind, item: unknown): void {
  if (!object(item)) throw new HttpError(400, 'List items must be objects');
  if (listKind === 'lore' && item.mode !== 'folder' && typeof item.content !== 'string')
    throw new HttpError(400, 'A lore item needs string content');
  if (
    (listKind === 'regex' || listKind === 'preset-regex') &&
    (typeof item.in !== 'string' || typeof item.out !== 'string' || typeof item.type !== 'string')
  )
    throw new HttpError(400, 'A regex item needs string in, out and type fields');
  if (listKind === 'trigger' && (!Array.isArray(item.conditions) || !Array.isArray(item.effect)))
    throw new HttpError(400, 'A trigger item needs conditions and effect arrays');
}
function bindTarget(model: ResourceModel, kind: ResourceKind, change: Change): BoundTarget | null {
  if (change.target === undefined) return null;
  if (
    !['set', 'replaceText', 'remove'].includes(change.op) ||
    (change.op === 'remove' && change.path !== '')
  )
    throw new HttpError(400, 'target works only with set, replaceText, or remove with path ""');
  const segments = parts(change.target);
  const list = segments.slice(0, -1);
  const listKind = resourceListKind(list);
  if (!listMatchesResource(kind, listKind) || !isArrayIndex(segments.at(-1)!))
    throw new HttpError(400, 'target must point to an item of an editable list');
  let target: ReturnType<typeof locate>;
  try {
    target = locate(model, kind, segments);
  } catch {
    throw new HttpError(404, 'target item does not exist');
  }
  if (!target.exists || !object(target.value) || !Array.isArray(target.parent))
    throw new HttpError(404, 'target item does not exist');
  return { list, item: target.value };
}
function targetPath(
  model: ResourceModel,
  kind: ResourceKind,
  target: BoundTarget,
  relative: string
): string {
  let list: unknown;
  try {
    list = locate(model, kind, target.list).value;
  } catch {
    throw new HttpError(409, 'An earlier change removed or replaced the target item');
  }
  const index = Array.isArray(list) ? list.indexOf(target.item) : -1;
  if (index < 0) throw new HttpError(409, 'An earlier change removed or replaced the target item');
  return [...target.list, String(index), ...parts(relative)].reduce(joined, '');
}
export type HelperTextNormalization = 'crlf-lf' | 'line-end-whitespace';
export type HelperTextMatch =
  | { ranges: { start: number; end: number }[]; normalization?: HelperTextNormalization }
  | { ranges?: undefined; count: number };
const NORMALIZATIONS: readonly HelperTextNormalization[] = ['crlf-lf', 'line-end-whitespace'];
function exactMatches(value: string, needle: string): number[] {
  const starts: number[] = [];
  for (let index = value.indexOf(needle); index >= 0; index = value.indexOf(needle, index + 1))
    starts.push(index);
  return starts;
}
function normalizedText(value: string, level: HelperTextNormalization) {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < value.length; ) {
    if (level === 'line-end-whitespace' && (value[index] === ' ' || value[index] === '\t')) {
      let end = index;
      while (value[end] === ' ' || value[end] === '\t') end++;
      if (value[end] === '\n' || (value[end] === '\r' && value[end + 1] === '\n')) {
        index = end;
        continue;
      }
    }
    if (value[index] === '\r' && value[index + 1] === '\n') {
      text += '\n';
      starts.push(index);
      ends.push(index + 2);
      index += 2;
      continue;
    }
    text += value[index];
    starts.push(index);
    ends.push(++index);
  }
  return { text, starts, ends };
}
export function matchHelperText(value: string, needle: string, expectedCount = 1): HelperTextMatch {
  const exact = exactMatches(value, needle);
  if (exact.length === expectedCount)
    return { ranges: exact.map((start) => ({ start, end: start + needle.length })) };
  if (exact.length || expectedCount !== 1 || !needle.includes('\n')) return { count: exact.length };
  for (const level of NORMALIZATIONS) {
    const normalized = normalizedText(value, level);
    const target = normalizedText(needle, level).text;
    const found = exactMatches(normalized.text, target);
    if (found.length > 1) return { count: found.length };
    if (found.length === 1)
      return {
        ranges: [
          {
            start: normalized.starts[found[0]!]!,
            end: normalized.ends[found[0]! + target.length - 1]!,
          },
        ],
        normalization: level,
      };
  }
  return { count: 0 };
}
function hasNarrativeGraphSummary(summary: unknown): boolean {
  return Boolean(summary && typeof summary === 'object');
}

export function patchHelperResource(
  store: Store,
  kind: ResourceKind,
  id: string,
  revision: number | undefined,
  rawChanges: unknown,
  options: { dryRun?: boolean } = {}
) {
  if (
    kind !== 'content' &&
    kind !== 'prompt-preset' &&
    kind !== 'theme' &&
    kind !== 'illustration-preset'
  )
    throw new HelperToolError(
      400,
      'INVALID_ARGUMENTS',
      'kind must be content, prompt-preset, theme or illustration-preset'
    );
  if (!Array.isArray(rawChanges) || !rawChanges.length)
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'changes must be a non-empty list');
  const current = readResource(store, kind, id);
  if (revision !== undefined && current.revision !== revision)
    throw new HelperToolError(
      409,
      'REVISION_CONFLICT',
      `expected revision ${revision}, current revision ${current.revision}`
    );
  const effectiveRevision = current.revision;
  const original = editableResource(kind, current);
  const model = structuredClone(original) as ResourceModel;
  const isNativeWork = kind === 'content' && isNativeWorkContent(model);
  const isNativePersona = kind === 'content' && isNativePersonaContent(current as Content);
  const isNativeModule = kind === 'content' && isNativeModuleContent(current as Content);
  const contentFormat = isNativeWork
    ? ('native-work-v1' as const)
    : isNativePersona
      ? ('native-persona-v1' as const)
      : isNativeModule
        ? ('native-module-v1' as const)
        : null;
  if (kind === 'content' && !contentFormat && !sourceFor(current as Content))
    throw new HelperToolError(400, 'INVALID_ARGUMENTS', 'This resource has no native source');
  const rawInputChanges = rawChanges as Change[];
  const changes: Change[] = rawInputChanges.map((change) =>
    object(change) && typeof change.path === 'string' && kind === 'content'
      ? {
          ...change,
          path: normalizeUnifiedWorkPath(change.path, contentFormat),
          ...(typeof change.from === 'string'
            ? { from: normalizeUnifiedWorkPath(change.from, contentFormat) }
            : {}),
        }
      : change
  );
  const graphTouched =
    kind === 'content' &&
    changes.some(
      (change) =>
        object(change) &&
        (pathTouchesUnifiedGraph(change.path) || pathTouchesUnifiedGraph(change.from))
    );
  const initialGraph = graphTouched ? exportPortableNarrativeGraph(store.db, id) : undefined;
  if (graphTouched) {
    attachGraphOverlay(model, initialGraph);
  }
  const removedEntityIds = new Set<string>();
  const removedEpistemicIds = new Set<string>();
  const targets = changes.map((change, changeIndex) => {
    if (
      !object(change) ||
      typeof change.path !== 'string' ||
      !['set', 'replaceText', 'insert', 'remove', 'move'].includes(change.op)
    )
      patchFailure(
        changeIndex,
        change,
        new HttpError(
          400,
          'Each change needs a path and an op: set, replaceText, insert, remove or move'
        )
      );
    try {
      parts(change.path);
    } catch (error) {
      patchFailure(changeIndex, change, error);
    }
    try {
      return bindTarget(model, kind, change);
    } catch (error) {
      return patchFailure(
        changeIndex,
        change,
        error,
        error instanceof HttpError && error.statusCode === 404 ? 'target_missing' : 'invalid_target'
      );
    }
  });
  const changedPaths: string[] = [];
  const receipt: { id: string; warnings?: string[] } = { id };
  const matches: { changeIndex: number; path: string; normalization: HelperTextNormalization }[] =
    [];
  const explicitValues = new Map<string, number>();
  for (const [changeIndex, input] of changes.entries()) {
    let path = input.path;
    const bound = targets[changeIndex];
    if (bound) {
      try {
        path = targetPath(model, kind, bound, input.path);
      } catch (error) {
        patchFailure(changeIndex, input, error, 'target_removed');
      }
    }
    const change = { ...input, path };
    try {
      const segments = parts(change.path);
      if (kind === 'prompt-preset' && segments[0] === 'values' && segments[1])
        explicitValues.set(segments[1], changeIndex);
      if (isProtectedPatchPath(model, kind, segments, change.op, change.value))
        throw new HttpError(400, 'This path is protected and cannot be patched');
      if (
        isNativeWork &&
        segments[0] === 'work' &&
        (segments[1] === 'defaultPolicy' || segments[1] === 'policyInheritance')
      ) {
        receipt.warnings = [WORK_POLICY_NOTICE];
        if (segments[1] === 'defaultPolicy') {
          // A leaf edit is explicit. Reconstructing a complete old policy here
          // would also erase unrelated overrides that equal the old defaults.
          if (change.op === 'set' && allowedValue(change.value)) {
            if (segments[2] === 'mode' || segments[2] === 'authorship') continue;
            if (segments.length === 2) {
              // Include earlier edits in this batch when preserving unchanged pins.
              const normalized = normalizeLegacyWorkPolicy(
                { defaultPolicy: change.value },
                model.work?.policy
              );
              change.value = (normalized as JsonObject).policy ?? {};
            }
          }
          segments[1] = 'policy';
          change.path = segments.reduce(joined, '');
        }
      }
      if (
        kind === 'content' &&
        segments[0] === 'package' &&
        !isLegacyRisuContent(current as Content)
      )
        throw new HttpError(400, 'This content does not have a native Risu package');
      if (
        kind === 'content' &&
        segments[0] === 'package' &&
        segments[1] === 'nativeRisu' &&
        segments[2] === 'module' &&
        (!isLegacyRisuContent(current as Content) ||
          !(current as import('../../core/content-model.js').LegacyRisuContent).package.nativeRisu
            .module)
      )
        throw new HttpError(400, 'Only an existing module can be patched');
      if (change.op === 'insert' || change.op === 'remove' || change.op === 'move') {
        const lastSegment = segments.at(-1)!;
        const parentSegments = segments.slice(0, -1);
        if (isProtectedPatchPath(model, kind, parentSegments, change.op, change.value))
          throw new HttpError(400, 'This path is protected and cannot be patched');
        const list = resourceListKind(parentSegments);
        const structuredList = list && listMatchesResource(kind, list) ? list : null;
        const keyedSpec = keyedCollectionSpecForSegments(kind, parentSegments);
        if (change.op === 'insert' && structuredList)
          ensureEditableListContainer(model, parentSegments, structuredList);
        if (change.op === 'insert' && keyedSpec && object(model))
          ensureKeyedContainerOnModel(model as JsonObject, parentSegments);
        const parent = locate(model, kind, parentSegments);
        if (!parent.exists || !Array.isArray(parent.value))
          throw new HttpError(400, 'The list does not exist');
        const isNumericLast = isArrayIndex(lastSegment);
        const canResolveByKey = keyedSpec !== null || isKeyedObjectArray(parent.value);
        const index = isNumericLast
          ? Number(lastSegment)
          : change.op === 'insert' && lastSegment === '-'
            ? parent.value.length
            : (change.op === 'remove' || change.op === 'move') && canResolveByKey
              ? resolveArrayIndex(parent.value, lastSegment, keyedSpec)
              : -1;
        if (index < 0) {
          if (!isNumericLast && !(change.op === 'insert' && lastSegment === '-')) {
            if ((change.op === 'remove' || change.op === 'move') && canResolveByKey) {
              throw new HttpError(404, 'Target item does not exist');
            }
            throw new HttpError(400, 'A list change needs an item index');
          }
        }
        if (change.op === 'move') {
          const from = parts(change.from);
          const fromLast = from.at(-1) ?? '';
          const isNumericFrom = isArrayIndex(fromLast);
          if (
            from.length !== segments.length ||
            from.slice(0, -1).some((part, offset) => part !== parentSegments[offset]) ||
            (!isNumericFrom && !canResolveByKey)
          )
            throw new HttpError(400, 'move needs a from index in the same list');
          const sourceIndex = resolveArrayIndex(parent.value, fromLast, keyedSpec);
          if (sourceIndex < 0) throw new HttpError(404, 'Source item does not exist');
          // https://www.rfc-editor.org/rfc/rfc6902.html#section-4.4 (2026-11-20): "move" is
          // functionally identical to "remove" at "from" followed immediately by "add" at "path".
          if (sourceIndex >= parent.value.length || index >= parent.value.length)
            throw new HttpError(400, 'List index is out of range');
          if (sourceIndex === index) continue;
          const [moved] = parent.value.splice(sourceIndex, 1);
          parent.value.splice(index, 0, moved);
          changedPaths.push(change.from!, change.path);
          continue;
        }
        if (
          index > parent.value.length ||
          (change.op === 'remove' && index === parent.value.length)
        )
          throw new HttpError(400, 'List index is out of range');
        if (change.op === 'insert') {
          if (structuredList) {
            if (!object(change.value) || !safeJsonValue(change.value))
              throw new HttpError(400, 'insert needs a valid JSON object value');
            validateEditableListItem(structuredList, change.value);
          } else if (!Object.hasOwn(change, 'value') || !safeJsonValue(change.value)) {
            throw new HttpError(400, 'insert needs a valid JSON value');
          }
          parent.value.splice(index, 0, structuredClone(change.value));
        } else {
          const [removedItem] = parent.value.splice(index, 1);
          if (
            kind === 'content' &&
            parentSegments.length === 1 &&
            object(removedItem) &&
            typeof removedItem.id === 'string'
          ) {
            if (parentSegments[0] === 'entities') removedEntityIds.add(removedItem.id);
            else if (parentSegments[0] === 'epistemics') removedEpistemicIds.add(removedItem.id);
          }
        }
        changedPaths.push(change.path);
        continue;
      }
      const wholeList = change.op === 'set' ? resourceListKind(segments) : null;
      if (wholeList && listMatchesResource(kind, wholeList)) {
        if (!Array.isArray(change.value) || !safeJsonValue(change.value))
          throw new HttpError(400, 'Replacing an editable list needs an array of object items');
        for (const entry of change.value) validateEditableListItem(wholeList, entry);
        ensureEditableListContainer(model, segments, wholeList);
        const listTarget = locate(model, kind, segments);
        if (!isDeepStrictEqual(listTarget.value, change.value)) {
          (listTarget.parent as JsonObject)[segments.at(-1)!] = structuredClone(change.value);
          changedPaths.push(change.path);
        }
        continue;
      }
      if (
        kind === 'content' &&
        change.op === 'set' &&
        (nativeExtensionPath(segments, 'translationGuide') ||
          nativeExtensionPath(segments, 'illustrationProfiles'))
      ) {
        const field = segments[5]!;
        if (field === 'illustrationProfiles') validateIllustrationAppearanceProfiles(change.value);
        else validateTranslationGuide(change.value);
        if (!isLegacyRisuContent(model as Content))
          throw new HttpError(400, 'Target native Risu document does not exist');
        const legacyModel = model as import('../../core/content-model.js').LegacyRisuContent;
        const document =
          segments[2] === 'card'
            ? legacyModel.package.nativeRisu.card
            : legacyModel.package.nativeRisu.module;
        if (!document) throw new HttpError(400, 'Target native Risu document does not exist');
        if (document.extensions != null && !object(document.extensions))
          throw new HttpError(400, 'The existing extensions field is not an object');
        const extensions = object(document.extensions) ? document.extensions : {};
        if (extensions.uimori != null && !object(extensions.uimori))
          throw new HttpError(400, 'The existing extensions.uimori field is not an object');
        const uimori = object(extensions.uimori) ? extensions.uimori : {};
        if (isDeepStrictEqual(uimori[field], change.value)) continue;
        document.extensions = {
          ...extensions,
          uimori: { ...uimori, [field]: structuredClone(change.value) },
        };
        changedPaths.push(change.path);
        continue;
      }
      if (change.op === 'set' && object(model)) {
        autoVivifyOptionalIntermediateObjects(model as JsonObject, segments, kind);
      }
      const target = locate(model, kind, segments);
      if (kind === 'theme' && change.path === '/storyUi' && change.op === 'set') {
        if (!object(change.value)) throw new HttpError(400, 'storyUi must be an object');
        if (!isDeepStrictEqual(target.value, change.value)) {
          (target.parent as JsonObject).storyUi = structuredClone(change.value);
          changedPaths.push(change.path);
        }
        continue;
      }
      if (Array.isArray(target.parent)) {
        const parentSegments = segments.slice(0, -1);
        const lastSegment = segments.at(-1)!;
        const keyedSpec = keyedCollectionSpecForSegments(kind, parentSegments);
        const isNumericLast = isArrayIndex(lastSegment);
        if (!target.exists) {
          if (!isNumericLast && keyedSpec && change.op === 'set' && object(change.value)) {
            if (!allowedValue(change.value))
              throw new HttpError(400, 'set requires a valid JSON value without protected keys');
            target.parent.push(buildKeyedUpsertObject(keyedSpec, lastSegment, change.value));
            changedPaths.push(change.path);
            continue;
          }
          throw new HttpError(400, 'set cannot create a new array item; use insert');
        }
        if (change.op === 'set') {
          if (!Object.hasOwn(change, 'value') || !allowedValue(change.value))
            throw new HttpError(400, 'set requires a valid JSON value without protected keys');
          const arrayIdx = resolveArrayIndex(target.parent, lastSegment, keyedSpec);
          const nextItem =
            !isNumericLast && keyedSpec && object(change.value)
              ? buildKeyedUpsertObject(
                  keyedSpec,
                  lastSegment,
                  change.value,
                  object(target.value) ? (target.value as JsonObject) : undefined
                )
              : structuredClone(change.value);
          if (!isDeepStrictEqual(target.value, nextItem)) {
            target.parent[arrayIdx] = nextItem;
            changedPaths.push(change.path);
          }
          continue;
        }
      }
      if (change.op === 'set') {
        if (!Object.hasOwn(change, 'value') || !allowedValue(change.value))
          throw new HttpError(400, 'set requires a valid JSON value without protected keys');
        if (!isDeepStrictEqual(target.value, change.value)) {
          (target.parent as JsonObject)[segments.at(-1)!] = structuredClone(change.value);
          changedPaths.push(change.path);
        }
      } else {
        if (
          !target.exists ||
          typeof target.value !== 'string' ||
          typeof change.oldText !== 'string' ||
          !change.oldText ||
          typeof change.newText !== 'string'
        )
          throw new HttpError(
            400,
            'replaceText needs a string field, a non-empty oldText and a newText'
          );
        if (change.replaceAll === true) {
          const starts = exactMatches(target.value, change.oldText);
          if (!starts.length)
            patchFailure(
              changeIndex,
              input,
              new HttpError(409, 'oldText was not found'),
              'text_not_found',
              0
            );
          const next = target.value.split(change.oldText).join(change.newText);
          if (next !== target.value) {
            (target.parent as JsonObject)[segments.at(-1)!] = next;
            changedPaths.push(change.path);
          }
        } else {
          const match = matchHelperText(target.value, change.oldText);
          if (!match.ranges)
            patchFailure(
              changeIndex,
              input,
              new HttpError(409, 'oldText must appear exactly once'),
              match.count === 0 ? 'text_not_found' : 'text_ambiguous',
              match.count
            );
          const [{ start, end }] = match.ranges as [{ start: number; end: number }];
          if (match.normalization)
            matches.push({ changeIndex, path: change.path, normalization: match.normalization });
          const next = target.value.slice(0, start) + change.newText + target.value.slice(end);
          if (next !== target.value) {
            (target.parent as JsonObject)[segments.at(-1)!] = next;
            changedPaths.push(change.path);
          }
        }
      }
    } catch (error) {
      patchFailure(changeIndex, input, error);
    }
  }
  if (isNativeWork) {
    try {
      // Apply inheritance to the completed batch, independent of patch order.
      model.work = normalizeLegacyWorkPolicy(model.work) as typeof model.work;
      if (object(model.work.policy) && !Object.keys(model.work.policy).length)
        delete model.work.policy;
    } catch (error) {
      validationFailure(error);
    }
  }
  const resetKeys: string[] = [];
  let reconciledValues: { removedKeys: string[]; resetKeys: string[] } | undefined;
  if (kind === 'prompt-preset') {
    const preset = model as PromptEditModel;
    const oldPreset = original as PromptEditModel;
    const values = preset.values ?? {};
    const programChanged = changes.some((change) =>
      (change.target ?? change.path).startsWith('/program/')
    );
    let controls: PromptControl[] | undefined;
    if (programChanged) {
      try {
        validateMainWritingProgram(preset.program, preset.role, { editable: true });
        controls = promptControls(preset.program);
        resolveControlValues(controls);
      } catch (error) {
        validationFailure(error);
      }
    }
    for (const [key, changeIndex] of explicitValues) {
      try {
        resolveControlValues((controls ??= promptControls(preset.program)), {
          [key]: values[key]!,
        });
      } catch (error) {
        patchFailure(changeIndex, changes[changeIndex], error, 'invalid_value');
      }
    }
    const nextToggle = isNativePromptProgram(preset.program)
      ? preset.program.controls
      : preset.program.nativeRisuPreset.preset.customPromptTemplateToggle;
    const oldToggle = isNativePromptProgram(oldPreset.program)
      ? oldPreset.program.controls
      : oldPreset.program.nativeRisuPreset.preset.customPromptTemplateToggle;
    if (!isDeepStrictEqual(nextToggle, oldToggle)) {
      const inherited = Object.fromEntries(
        Object.entries(values).filter(([key]) => !explicitValues.has(key))
      );
      const reconciled = reconcilePromptValues(
        (controls ??= promptControls(preset.program)),
        inherited
      );
      resetKeys.push(...reconciled.resetKeys);
      const removedKeys = reconciled.resetKeys.filter(
        (key) => !Object.hasOwn(reconciled.values, key)
      );
      const resetValueKeys = reconciled.resetKeys.filter((key) =>
        Object.hasOwn(reconciled.values, key)
      );
      for (const key of explicitValues.keys()) reconciled.values[key] = values[key]!;
      if (!isDeepStrictEqual(preset.values, reconciled.values)) changedPaths.push('/values');
      preset.values = reconciled.values;
      if (removedKeys.length || resetValueKeys.length)
        reconciledValues = { removedKeys, resetKeys: resetValueKeys };
    }
  }
  if (kind === 'content' && (graphTouched || options.dryRun === true)) {
    const { cleanModel, overlayGraph } = graphTouched
      ? stripGraphOverlay(model)
      : {
          cleanModel: model as ContentEditModel,
          overlayGraph: { entities: [], relations: [], voiceSeeds: [], epistemics: [] },
        };
    const bodyChanged = !isDeepStrictEqual(original, cleanModel);
    const graphChanged =
      graphTouched &&
      !isDeepStrictEqual(
        initialGraph ?? { entities: [], relations: [], voiceSeeds: [], epistemics: [] },
        overlayGraph
      );
    if (!changedPaths.length || (!bodyChanged && !graphChanged)) {
      return {
        ...receipt,
        revision: effectiveRevision,
        ...(options.dryRun ? { dryRun: true, valid: true } : {}),
        changedPaths: [],
        ...(matches.length ? { matches } : {}),
      };
    }
    try {
      const committed = commitUnifiedWorkPatch(
        store,
        id,
        current as LibraryContent,
        original as ContentEditModel,
        cleanModel,
        overlayGraph,
        graphChanged,
        bodyChanged,
        removedEntityIds,
        removedEpistemicIds,
        options.dryRun === true
      );
      return {
        ...receipt,
        revision: committed.revision,
        ...(committed.dryRun ? { dryRun: true, valid: true } : {}),
        changedPaths: [...new Set(changedPaths)],
        ...(matches.length ? { matches } : {}),
      };
    } catch (error) {
      if (
        (error instanceof HttpError && error.statusCode === 400) ||
        error instanceof ValidationError ||
        (error instanceof AppError && error.statusCode === 400)
      )
        validationFailure(asAppError(error));
      throw error;
    }
  }

  if (!changedPaths.length || isDeepStrictEqual(original, model))
    return {
      ...receipt,
      revision: effectiveRevision,
      ...(options.dryRun ? { dryRun: true, valid: true } : {}),
      changedPaths: [],
      ...(matches.length ? { matches } : {}),
    };
  if (options.dryRun === true) {
    try {
      validateResourceDryRun(store, { kind, id, expectedRevision: effectiveRevision, model });
    } catch (error) {
      if (
        (error instanceof HttpError && error.statusCode === 400) ||
        error instanceof ValidationError ||
        (error instanceof AppError && error.statusCode === 400)
      )
        validationFailure(asAppError(error));
      throw error;
    }
    return {
      ...receipt,
      revision: effectiveRevision,
      dryRun: true,
      valid: true,
      changedPaths: [...new Set(changedPaths)],
      ...(matches.length ? { matches } : {}),
      ...(resetKeys.length ? { resetKeys } : {}),
      ...(reconciledValues ? { reconciledValues } : {}),
    };
  }
  let saved: ReturnType<typeof saveResource>['saved'];
  try {
    saved = saveResource(store, { kind, id, expectedRevision: effectiveRevision, model }).saved;
  } catch (error) {
    if (
      (error instanceof HttpError && error.statusCode === 400) ||
      error instanceof ValidationError
    )
      validationFailure(asAppError(error));
    throw error;
  }
  return {
    ...receipt,
    revision: saved.revision,
    changedPaths: [...new Set(changedPaths)],
    ...(matches.length ? { matches } : {}),
    ...(resetKeys.length ? { resetKeys } : {}),
    ...(reconciledValues ? { reconciledValues } : {}),
  };
}
