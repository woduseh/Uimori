import {
  resourceListKind,
  type PromptEditModel,
  type ResourceKind,
  type ResourceListKind,
  type ResourceModel,
} from '../../core/resource-editing.js';
import { isNativePromptProgram } from '../../core/creative-preset.js';
import {
  isLegacyRisuContent,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
} from '../../core/content-model.js';
import type { Content } from '../../core/product.js';
import {
  UNIFIED_GRAPH_ROOT_KEYS,
  isArrayIndex,
  isKeyedObjectArray,
  keyedCollectionSpecForSegments,
  type KeyedCollectionSpec,
  type ResourceDocumentKind,
  resolveArrayIndex,
} from './unified-work-document.js';
import { decodeJsonPointerSegment, encodeJsonPointerSegment } from '../../core/json-pointer.js';
import { HttpError } from '../request-validation.js';

export const MAX_PATH = 1024;
const MAX_PATH_SEGMENTS = 80;
export const MAX_PATH_SEGMENT_LENGTH = 300;
export const MAX_TEXT = 200_000;
export const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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

export function isProtectedPatchPath(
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
      segments.length === 3 &&
      UNIFIED_GRAPH_ROOT_KEYS.has(segments[0]!) &&
      ['id', 'contentId', 'updatedAt'].includes(segments[2]!)
    )
      return true;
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
export type JsonObject = Record<string, unknown>;
export type Change = {
  path: string;
  target?: string;
  op: 'set' | 'replaceText' | 'insert' | 'remove' | 'move';
  from?: string;
  value?: unknown;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
};

export const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const valueType = (value: unknown): string =>
  value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : typeof value === 'object'
        ? 'object'
        : typeof value;
export const joined = (path: string, part: string) => `${path}/${encodeJsonPointerSegment(part)}`;
export function parts(path: unknown): string[] {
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
export function member(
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
export function locate(
  root: unknown,
  kind: ResourceDocumentKind,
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

export function nativeFormat(kind: ResourceDocumentKind, value: unknown) {
  if (kind !== 'content') return null;
  return isNativeWorkContent(value) || isNativePersonaContent(value) || isNativeModuleContent(value)
    ? value.format
    : null;
}

const workFields = [
  'premiseMd',
  'worldMd',
  'policy',
  'openings',
  'defaultOpeningId',
  'documents',
  'controls',
  'views',
  'scripts',
  'presentation',
  'presentation/reader',
  'presentation/css',
  'visuals',
  'fonts',
  'audio',
  'defaultCastIds',
  'defaultLocationId',
  'protagonistIds',
  'images',
  'portraitImageId',
  'modules',
  'translationInstructionsMd',
  'extraTranslationTerms',
];
const personaFields = [
  'profileMd',
  'note',
  'documents',
  'loreActivationMode',
  'appearanceProfiles',
  'translationGuide',
  'images',
  'portraitImageId',
  'modules',
];
const moduleFields = [
  'documents',
  'loreActivationMode',
  'translationGuide',
  'appearanceProfiles',
  'images',
  'portraitImageId',
  'modules',
];

// Keep the advertised paths and abbreviated roots together. Former policy names
// are accepted as aliases, but only the current policy belongs in the overview.
const NATIVE_WORK_SHORTHAND_ROOTS = new Set([
  ...workFields.filter((field) => !field.includes('/')),
  'defaultPolicy',
  'policyInheritance',
]);
const NATIVE_PERSONA_SHORTHAND_ROOTS = new Set(personaFields);
const NATIVE_MODULE_SHORTHAND_ROOTS = new Set(moduleFields);
export const nativeDocumentPaths = {
  'native-work-v1': workFields.map((field) => '/work/' + field),
  'native-persona-v1': personaFields.map((field) => '/persona/' + field),
  'native-module-v1': moduleFields.map((field) => '/module/' + field),
};

export function normalizeUnifiedWorkPath(
  path: string,
  format: ReturnType<typeof nativeFormat>
): string {
  if (!format || !path.startsWith('/')) return path;
  const slashIdx = path.indexOf('/', 1);
  const first = slashIdx === -1 ? path.slice(1) : path.slice(1, slashIdx);
  if (format === 'native-work-v1' && NATIVE_WORK_SHORTHAND_ROOTS.has(first)) {
    return `/work${path}`;
  }
  if (format === 'native-persona-v1' && NATIVE_PERSONA_SHORTHAND_ROOTS.has(first)) {
    return `/persona${path}`;
  }
  if (format === 'native-module-v1' && NATIVE_MODULE_SHORTHAND_ROOTS.has(first)) {
    return `/module${path}`;
  }
  return path;
}

export function sourceFor(content: Content) {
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

export function scalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}
export function safeJsonValue(value: unknown, depth = 0): boolean {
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

type BoundTarget = { list: string[]; item: JsonObject };
export function listMatchesResource(
  kind: ResourceDocumentKind,
  listKind: ResourceListKind | null
): boolean {
  if (!listKind) return false;
  if (kind === 'prompt-preset') return listKind === 'prompt' || listKind === 'preset-regex';
  if (kind === 'content')
    return (
      listKind === 'lore' || listKind === 'terms' || listKind === 'regex' || listKind === 'trigger'
    );
  return false;
}
export function ensureEditableListContainer(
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
export function validateEditableListItem(listKind: ResourceListKind, item: unknown): void {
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
export function bindTarget(
  model: ResourceModel,
  kind: ResourceKind,
  change: Change
): BoundTarget | null {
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
export function targetPath(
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
