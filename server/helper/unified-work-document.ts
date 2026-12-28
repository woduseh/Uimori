import { randomUUID } from 'node:crypto';
import {
  contentImages,
  isNativeModuleContent,
  isNativePersonaContent,
  isNativeWorkContent,
  type LibraryContent,
} from '../../core/content-model.js';
import { validateNativeModule } from '../../core/native-module.js';
import { validateNativePersona } from '../../core/native-persona.js';
import {
  collectProjectionImageIds,
  NARRATIVE_MAX_ENTITIES,
  NARRATIVE_MAX_EPISTEMICS,
  NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC,
  NARRATIVE_MAX_RELATIONS,
  NARRATIVE_MAX_VOICE_SEEDS,
  normalizeEntitySlug,
  validateEntityWriteFields,
  validateEpistemicHolderWriteFields,
  validateEpistemicWriteFields,
  validateRelationWriteFields,
  validateVoiceSeedWriteFields,
  type PortableNarrativeGraph,
  type VisibilityRule,
} from '../../core/narrative-entities.js';
import {
  pruneNativeWorkEntityId,
  pruneNativeWorkEpistemicId,
  remapNativeWorkEntityIds,
  validateNativeWork,
} from '../../core/native-work.js';
import type { Content } from '../../core/product.js';
import type {
  ContentEditModel,
  NativeModuleContentEditModel,
  NativePersonaContentEditModel,
  NativeWorkContentEditModel,
  ResourceKind,
  ResourceModel,
} from '../../core/resource-editing.js';
import { ValidationError } from '../../core/validation-error.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import {
  exportPortableNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../library/narrative-graph-store.js';
import { saveResource } from '../library/resource-service.js';
import {
  buildWorkUndoPayload,
  pushResourceUndoSnapshotInTransaction,
} from '../library/work-undo.js';
import { HttpError } from '../request-validation.js';
import type { Store } from '../store.js';

type JsonObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const UNIFIED_GRAPH_ROOT_KEYS = new Set([
  'entities',
  'relations',
  'voiceSeeds',
  'epistemics',
]);

export const WORK_POLICY_NOTICE =
  '작품의 집필 방식과 서술권은 활성 프롬프트를 따라요. 작품 고유 설정은 /work/policy에 지정하세요.';

const NATIVE_WORK_SHORTHAND_ROOTS = new Set([
  'premiseMd',
  'worldMd',
  'policy',
  'defaultPolicy',
  'policyInheritance',
  'openings',
  'defaultOpeningId',
  'documents',
  'controls',
  'presentation',
  'visuals',
  'defaultCastIds',
  'defaultLocationId',
  'protagonistIds',
  'portraitImageId',
  'images',
  'modules',
  'views',
  'fonts',
  'audio',
  'scripts',
  'translationInstructionsMd',
  'extraTranslationTerms',
]);

const NATIVE_PERSONA_SHORTHAND_ROOTS = new Set([
  'profileMd',
  'note',
  'documents',
  'loreActivationMode',
  'portraitImageId',
  'images',
  'appearanceProfiles',
  'translationGuide',
  'modules',
]);

const NATIVE_MODULE_SHORTHAND_ROOTS = new Set([
  'documents',
  'loreActivationMode',
  'portraitImageId',
  'images',
  'appearanceProfiles',
  'translationGuide',
  'modules',
]);

export type UnifiedContentPathFormat =
  | boolean
  | 'native-work-v1'
  | 'native-persona-v1'
  | 'native-module-v1'
  | null
  | undefined;

export function normalizeUnifiedWorkPath(path: string, format: UnifiedContentPathFormat): string {
  if (!format || !path.startsWith('/')) return path;
  const slashIdx = path.indexOf('/', 1);
  const first = slashIdx === -1 ? path.slice(1) : path.slice(1, slashIdx);
  if ((format === true || format === 'native-work-v1') && NATIVE_WORK_SHORTHAND_ROOTS.has(first)) {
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

export function pathTouchesUnifiedGraph(path: string | undefined): boolean {
  if (!path || !path.startsWith('/')) return false;
  const slashIdx = path.indexOf('/', 1);
  const first = slashIdx === -1 ? path.slice(1) : path.slice(1, slashIdx);
  return UNIFIED_GRAPH_ROOT_KEYS.has(first);
}

export function emptyPortableGraph(): PortableNarrativeGraph {
  return { entities: [], relations: [], voiceSeeds: [], epistemics: [] };
}

export function attachGraphOverlay(
  model: ResourceModel,
  graph: PortableNarrativeGraph | undefined
): ResourceModel & PortableNarrativeGraph {
  const g = graph ? structuredClone(graph) : emptyPortableGraph();
  return Object.assign(model, g);
}

export function stripGraphOverlay(model: ResourceModel): {
  cleanModel: ContentEditModel;
  overlayGraph: PortableNarrativeGraph;
} {
  const clone = structuredClone(model) as JsonObject;
  const overlayGraph: PortableNarrativeGraph = {
    entities: (Array.isArray(clone.entities)
      ? clone.entities
      : []) as PortableNarrativeGraph['entities'],
    relations: (Array.isArray(clone.relations)
      ? clone.relations
      : []) as PortableNarrativeGraph['relations'],
    voiceSeeds: (Array.isArray(clone.voiceSeeds)
      ? clone.voiceSeeds
      : []) as PortableNarrativeGraph['voiceSeeds'],
    epistemics: (Array.isArray(clone.epistemics)
      ? clone.epistemics
      : []) as PortableNarrativeGraph['epistemics'],
  };
  delete clone.entities;
  delete clone.relations;
  delete clone.voiceSeeds;
  delete clone.epistemics;
  return {
    cleanModel: clone as ContentEditModel,
    overlayGraph,
  };
}

export type KeyedCollectionSpec = {
  keyField: 'id' | 'slug' | 'tag' | 'name' | 'holderEntityId';
};

export function keyedCollectionSpecForSegments(
  kind: ResourceKind,
  parentSegments: readonly string[]
): KeyedCollectionSpec | null {
  if (kind === 'content') {
    if (parentSegments.length === 1) {
      const root = parentSegments[0];
      if (root === 'entities' || root === 'epistemics') return { keyField: 'slug' };
      if (root === 'relations' || root === 'voiceSeeds') return { keyField: 'id' };
    }
    if (
      parentSegments.length === 3 &&
      parentSegments[0] === 'epistemics' &&
      parentSegments[2] === 'holders'
    ) {
      return { keyField: 'holderEntityId' };
    }
    if (parentSegments.length === 2 && parentSegments[0] === 'work') {
      const sub = parentSegments[1];
      if (
        sub === 'openings' ||
        sub === 'documents' ||
        sub === 'controls' ||
        sub === 'images' ||
        sub === 'fonts' ||
        sub === 'modules'
      ) {
        return { keyField: 'id' };
      }
      if (sub === 'views') {
        return { keyField: 'tag' };
      }
    }
    if (
      parentSegments.length === 2 &&
      (parentSegments[0] === 'persona' || parentSegments[0] === 'module')
    ) {
      const sub = parentSegments[1];
      if (
        sub === 'documents' ||
        sub === 'images' ||
        sub === 'appearanceProfiles' ||
        sub === 'modules'
      ) {
        return { keyField: 'id' };
      }
    }
    if (
      parentSegments.length === 4 &&
      (parentSegments[0] === 'persona' || parentSegments[0] === 'module') &&
      parentSegments[1] === 'appearanceProfiles' &&
      parentSegments[3] === 'outfits'
    ) {
      return { keyField: 'id' };
    }
    if (
      parentSegments.length === 3 &&
      parentSegments[0] === 'work' &&
      parentSegments[1] === 'scripts' &&
      parentSegments[2] === 'modules'
    ) {
      return { keyField: 'id' };
    }
    if (
      parentSegments.length === 3 &&
      parentSegments[0] === 'work' &&
      parentSegments[1] === 'audio' &&
      parentSegments[2] === 'tracks'
    ) {
      return { keyField: 'id' };
    }
    if (
      parentSegments.length === 5 &&
      parentSegments[0] === 'entities' &&
      parentSegments[2] === 'projection' &&
      parentSegments[3] === 'illustration' &&
      parentSegments[4] === 'outfits'
    ) {
      return { keyField: 'id' };
    }
  }
  if (kind === 'theme' && parentSegments.length === 1 && parentSegments[0] === 'assets') {
    return { keyField: 'name' };
  }
  if (
    kind === 'prompt-preset' &&
    parentSegments.length === 2 &&
    parentSegments[0] === 'program' &&
    parentSegments[1] === 'controls'
  ) {
    return { keyField: 'id' };
  }
  return null;
}

export const isArrayIndex = (part: string) => /^(0|[1-9]\d*)$/u.test(part);

// A name on a graph entity or appearance profile is display text. Only undeclared
// collections (including legacy Risu JSON) retain the generic key aliases.
const genericKeys = ['slug', 'id', 'tag', 'holderEntityId', 'name'] as const;
function collectionKeyFields(spec: KeyedCollectionSpec | null): readonly string[] {
  if (!spec) return genericKeys;
  return spec.keyField === 'slug' ? ['slug', 'id'] : [spec.keyField];
}

export function indexCollectionKeys(
  list: readonly unknown[],
  spec: KeyedCollectionSpec | null
): ReadonlyMap<string, number | null> {
  const fields = collectionKeyFields(spec);
  const byKey = new Map<string, number | null>();
  for (const [i, item] of list.entries()) {
    if (!isPlainObject(item)) continue;
    for (const field of fields) {
      const key = item[field];
      if (typeof key !== 'string' || !key || isArrayIndex(key)) continue;
      const prior = byKey.get(key);
      byKey.set(key, prior === undefined || prior === i ? i : null);
    }
  }
  return byKey;
}

export function resolveArrayIndex(
  list: readonly unknown[],
  key: string,
  spec: KeyedCollectionSpec | null
): number {
  if (isArrayIndex(key)) return Number(key);
  // Single-key edits can touch a large media list repeatedly. Avoid building a
  // full index for each operation while still detecting duplicate matches.
  const fields = collectionKeyFields(spec);
  let index = -1;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isPlainObject(item) || !fields.some((field) => item[field] === key)) continue;
    if (index !== -1) throw new HttpError(400, 'Ambiguous item key; use the indexed path');
    index = i;
  }
  return index;
}

export function isKeyedObjectArray(list: readonly unknown[]): boolean {
  return list.some((item) => isPlainObject(item) && genericKeys.some((field) => field in item));
}

const AUTO_VIVIFY_ARRAY_PATHS: ReadonlyArray<readonly string[]> = [
  ['work', 'documents'],
  ['work', 'controls'],
  ['work', 'openings'],
  ['work', 'images'],
  ['work', 'views'],
  ['work', 'fonts'],
  ['work', 'audio', 'tracks'],
  ['work', 'scripts', 'modules'],
  ['work', 'modules'],
  ['persona', 'documents'],
  ['persona', 'images'],
  ['persona', 'appearanceProfiles'],
  ['persona', 'modules'],
  ['persona', 'translationGuide', 'terms'],
  ['module', 'documents'],
  ['module', 'images'],
  ['module', 'appearanceProfiles'],
  ['module', 'modules'],
  ['module', 'translationGuide', 'terms'],
  ['program', 'controls'],
  ['assets'],
];

const AUTO_VIVIFY_CONTAINER_PATHS: ReadonlyArray<readonly string[]> = [
  ...AUTO_VIVIFY_ARRAY_PATHS,
  ['work', 'presentation'],
  ['work', 'presentation', 'reader'],
  ['work', 'presentation', 'reader', 'prose'],
  ['work', 'presentation', 'reader', 'stage'],
  ['work', 'presentation', 'reader', 'figure'],
  ['work', 'presentation', 'reader', 'colors'],
  ['work', 'presentation', 'reader', 'colors', 'light'],
  ['work', 'presentation', 'reader', 'colors', 'dark'],
  ['work', 'presentation', 'css'],
  ['work', 'visuals'],
  ['work', 'visuals', 'assets'],
  ['work', 'visuals', 'presets'],
  ['work', 'visuals', 'expressionAliases'],
  ['work', 'audio'],
  ['work', 'audio', 'themes'],
  ['work', 'scripts'],
  ['work', 'scripts', 'aux'],
  ['work', 'policy'],
  ['work', 'policy', 'perspective'],
  ['work', 'policy', 'context'],
  ['work', 'policyInheritance'],
  ['persona', 'translationGuide'],
  ['module', 'translationGuide'],
];

export function ensureKeyedContainerOnModel(
  model: JsonObject,
  parentSegments: readonly string[]
): void {
  if (parentSegments.length === 2 && parentSegments[0] === 'work') {
    const work = model.work;
    if (isPlainObject(work)) {
      const sub = parentSegments[1]!;
      if (
        (sub === 'documents' ||
          sub === 'controls' ||
          sub === 'openings' ||
          sub === 'images' ||
          sub === 'views' ||
          sub === 'fonts' ||
          sub === 'modules') &&
        work[sub] === undefined
      ) {
        work[sub] = [];
      }
    }
  } else if (
    parentSegments.length === 2 &&
    (parentSegments[0] === 'persona' || parentSegments[0] === 'module')
  ) {
    const inner = model[parentSegments[0]!];
    if (isPlainObject(inner)) {
      const sub = parentSegments[1]!;
      if (
        (sub === 'documents' ||
          sub === 'images' ||
          sub === 'appearanceProfiles' ||
          sub === 'modules') &&
        inner[sub] === undefined
      ) {
        inner[sub] = [];
      }
    }
  } else if (
    parentSegments.length === 3 &&
    parentSegments[0] === 'work' &&
    parentSegments[1] === 'scripts' &&
    parentSegments[2] === 'modules'
  ) {
    const work = model.work;
    if (isPlainObject(work)) {
      if (!isPlainObject(work.scripts)) work.scripts = { modules: [] };
      else if (work.scripts.modules === undefined) work.scripts.modules = [];
    }
  } else if (
    parentSegments.length === 3 &&
    parentSegments[0] === 'work' &&
    parentSegments[1] === 'audio' &&
    parentSegments[2] === 'tracks'
  ) {
    const work = model.work;
    if (isPlainObject(work)) {
      if (!isPlainObject(work.audio)) work.audio = { tracks: [] };
      else if (work.audio.tracks === undefined) work.audio.tracks = [];
    }
  } else if (parentSegments.length === 1 && parentSegments[0] === 'assets') {
    if (model.assets === undefined) model.assets = [];
  } else if (
    parentSegments.length === 2 &&
    parentSegments[0] === 'program' &&
    parentSegments[1] === 'controls'
  ) {
    const program = model.program;
    if (isPlainObject(program) && program.controls === undefined) {
      program.controls = [];
    }
  } else if (
    parentSegments.length === 3 &&
    parentSegments[0] === 'epistemics' &&
    parentSegments[2] === 'holders'
  ) {
    const eps = model.epistemics;
    if (Array.isArray(eps)) {
      const seg = parentSegments[1]!;
      const idx = resolveArrayIndex(
        eps,
        seg,
        keyedCollectionSpecForSegments('content', ['epistemics'])
      );
      const ep = idx >= 0 ? eps[idx] : undefined;
      if (isPlainObject(ep) && ep.holders === undefined) ep.holders = [];
    }
  }
}

export function autoVivifyOptionalIntermediateObjects(
  root: JsonObject,
  segments: readonly string[],
  kind: ResourceKind
): void {
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (Array.isArray(cursor)) {
      const idx = resolveArrayIndex(
        cursor,
        seg,
        keyedCollectionSpecForSegments(kind, segments.slice(0, i))
      );
      if (idx < 0 || idx >= cursor.length) return;
      cursor = cursor[idx];
      continue;
    }
    if (!isPlainObject(cursor)) return;
    if (cursor[seg] === undefined) {
      const prefix = segments.slice(0, i + 1);
      const canVivify =
        AUTO_VIVIFY_CONTAINER_PATHS.some(
          (allowed) => allowed.length === prefix.length && allowed.every((p, k) => p === prefix[k])
        ) ||
        (segments[0] === 'entities' &&
          (seg === 'voiceProfile' ||
            seg === 'projection' ||
            (segments[2] === 'projection' &&
              (seg === 'illustration' || seg === 'translation' || seg === 'storyUi')))) ||
        (segments[0] === 'work' &&
          segments[1] === 'openings' &&
          (seg === 'staging' || seg === 'card')) ||
        (segments[0] === 'work' && segments[1] === 'documents' && seg === 'visibility');
      if (!canVivify) return;
      cursor[seg] = AUTO_VIVIFY_ARRAY_PATHS.some(
        (allowed) => allowed.length === prefix.length && allowed.every((p, k) => p === prefix[k])
      )
        ? []
        : {};
    }
    cursor = cursor[seg];
  }
}

function promoteText(store: Store, value: unknown, fallback = ''): unknown {
  const v = value === undefined ? fallback : value;
  return typeof v === 'string' ? independentTextMedia(store, v) : v;
}

export function validateAndNormalizeUnifiedWorkOverlay(
  store: Store,
  owner: LibraryContent | null,
  cleanModel: ContentEditModel,
  rawGraph: PortableNarrativeGraph,
  removedEntityIds: ReadonlySet<string>,
  removedEpistemicIds: ReadonlySet<string>,
  promoteMedia: boolean
): {
  validatedModel: ContentEditModel;
  validatedGraph: PortableNarrativeGraph;
} {
  let nextModel = structuredClone(cleanModel);
  const media = (val: unknown, fallback = '') =>
    promoteMedia ? promoteText(store, val, fallback) : val === undefined ? fallback : val;

  if (rawGraph.entities.length > NARRATIVE_MAX_ENTITIES) {
    throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }
  if (rawGraph.relations.length > NARRATIVE_MAX_RELATIONS) {
    throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }
  if (rawGraph.voiceSeeds.length > NARRATIVE_MAX_VOICE_SEEDS) {
    throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }
  if (rawGraph.epistemics.length > NARRATIVE_MAX_EPISTEMICS) {
    throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }

  // 1. Validate entities & build slug/id resolution map
  // Build post-patch image ID set once across all content formats (work, persona, module, legacy),
  // guarding against malformed pre-validation image lists so step 6 reports structured validation errors.
  const candidate = owner ? ({ ...owner, ...nextModel } as LibraryContent) : nextModel;
  const rawCandidateImages: unknown = contentImages(candidate);
  const validImageIds = new Set(
    Array.isArray(rawCandidateImages)
      ? rawCandidateImages
          .filter(
            (img): img is { id: string } =>
              Boolean(img) &&
              typeof img === 'object' &&
              typeof (img as { id?: unknown }).id === 'string'
          )
          .map((img) => img.id)
      : []
  );
  const entitySlugs = new Set<string>();
  const entityIds = new Set<string>();
  const slugToEntityId = new Map<string, string>();
  const normalizedEntities: PortableNarrativeGraph['entities'] = (
    rawGraph.entities as unknown[]
  ).map((raw: unknown) => {
    const rec: JsonObject = isPlainObject(raw) ? raw : {};
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : randomUUID();
    if (entityIds.has(id)) throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
    entityIds.add(id);
    const nameStr = typeof rec.name === 'string' ? rec.name : '';
    const rawSlug =
      typeof rec.slug === 'string' && rec.slug.trim()
        ? rec.slug.trim()
        : normalizeEntitySlug(nameStr || id, 'entity');
    const vp = isPlainObject(rec.voiceProfile) ? { ...rec.voiceProfile } : {};
    for (const k of ['baselineMd', 'interiorityMd', 'addressFormsMd', 'avoidanceMd']) {
      if (typeof vp[k] === 'string') vp[k] = media(vp[k]);
    }
    const proj = isPlainObject(rec.projection) ? structuredClone(rec.projection) : {};
    if (isPlainObject(proj.translation)) {
      if (typeof proj.translation.note === 'string')
        proj.translation.note = media(proj.translation.note);
      if (typeof proj.translation.registerMd === 'string')
        proj.translation.registerMd = media(proj.translation.registerMd);
    }
    if (isPlainObject(proj.illustration)) {
      if (typeof proj.illustration.appearanceMd === 'string')
        proj.illustration.appearanceMd = media(proj.illustration.appearanceMd);
      if (Array.isArray(proj.illustration.outfits)) {
        proj.illustration.outfits = (proj.illustration.outfits as unknown[]).map((o: unknown) =>
          isPlainObject(o) ? { ...o, promptMd: media(o.promptMd) } : o
        );
      }
    }
    let validated: ReturnType<typeof validateEntityWriteFields>;
    try {
      validated = validateEntityWriteFields({
        slug: rawSlug,
        kind: rec.kind ?? 'character',
        name: rec.name,
        aliases: rec.aliases ?? [],
        summaryMd: media(rec.summaryMd, ''),
        sceneBriefMd: media(rec.sceneBriefMd, ''),
        canonDetailMd: media(rec.canonDetailMd, ''),
        voiceProfile: vp,
        projection: proj,
        sortOrder: rec.sortOrder ?? 0,
        archived: rec.archived ?? false,
      });
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }
    if (entitySlugs.has(validated.slug)) {
      throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
    }
    entitySlugs.add(validated.slug);
    slugToEntityId.set(validated.slug, id);

    // Check referenced package images against the post-patch model images
    for (const imgId of collectProjectionImageIds(validated.projection)) {
      if (!validImageIds.has(imgId)) {
        throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
      }
    }
    return { id, ...validated };
  });

  // Existing graph references store IDs. A later slug must never redirect those
  // references to a different row when the graph is saved again.
  for (const id of entityIds) slugToEntityId.set(id, id);
  for (const id of removedEntityIds) slugToEntityId.set(id, id);
  const resolveEntityRef = (ref: unknown): string => {
    if (typeof ref !== 'string' || !ref.trim()) return String(ref ?? '');
    return slugToEntityId.get(ref.trim()) ?? ref.trim();
  };

  // 2. Apply fail-closed pruning for explicitly removed entities before validating epistemics/relations/seeds
  let workingEpistemics = structuredClone(rawGraph.epistemics) as unknown[];
  let workingRelations = structuredClone(rawGraph.relations) as unknown[];
  let workingSeeds = structuredClone(rawGraph.voiceSeeds) as unknown[];

  for (const removedEid of removedEntityIds) {
    if (entityIds.has(removedEid)) continue;
    workingRelations = workingRelations.filter((r) => {
      if (!isPlainObject(r)) return true;
      return (
        resolveEntityRef(r.fromEntityId) !== removedEid &&
        resolveEntityRef(r.toEntityId) !== removedEid
      );
    });
    workingSeeds = workingSeeds
      .filter((s) => !isPlainObject(s) || resolveEntityRef(s.entityId) !== removedEid)
      .map((s) => {
        if (!isPlainObject(s)) return s;
        const nextS = { ...s };
        if (Array.isArray(nextS.partnerIds)) {
          nextS.partnerIds = nextS.partnerIds
            .map(resolveEntityRef)
            .filter((pid) => pid !== removedEid);
        }
        if (isPlainObject(nextS.visibility) && nextS.visibility.kind === 'known-by') {
          const rem = (Array.isArray(nextS.visibility.entityIds) ? nextS.visibility.entityIds : [])
            .map(resolveEntityRef)
            .filter((pid) => pid !== removedEid);
          nextS.visibility =
            rem.length > 0 ? { kind: 'known-by', entityIds: rem } : { kind: 'author-only' };
        }
        return nextS;
      });
    workingEpistemics = workingEpistemics.map((ep) => {
      if (!isPlainObject(ep)) return ep;
      const nextEp = { ...ep };
      if (nextEp.subjectEntityId && resolveEntityRef(nextEp.subjectEntityId) === removedEid) {
        nextEp.subjectEntityId = null;
      }
      if (Array.isArray(nextEp.holders)) {
        nextEp.holders = nextEp.holders.filter(
          (h) => !isPlainObject(h) || resolveEntityRef(h.holderEntityId) !== removedEid
        );
      }
      return nextEp;
    });
    if (isNativeWorkContent(nextModel as Content)) {
      const nm = nextModel as NativeWorkContentEditModel;
      nm.work = pruneNativeWorkEntityId(nm.work, removedEid).work;
    }
  }

  // 3. Validate epistemics & holders
  const epistemicSlugs = new Set<string>();
  const epistemicIds = new Set<string>();
  const slugToEpistemicId = new Map<string, string>();
  const normalizedEpistemics: PortableNarrativeGraph['epistemics'] = workingEpistemics.map(
    (raw: unknown) => {
      const rec: JsonObject = isPlainObject(raw) ? raw : {};
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : randomUUID();
      if (epistemicIds.has(id)) throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
      epistemicIds.add(id);
      const titleStr = typeof rec.title === 'string' ? rec.title : '';
      const rawSlug =
        typeof rec.slug === 'string' && rec.slug.trim()
          ? rec.slug.trim()
          : normalizeEntitySlug(titleStr || id, 'secret');
      const subjectEntityId =
        rec.subjectEntityId === null ||
        rec.subjectEntityId === undefined ||
        rec.subjectEntityId === ''
          ? null
          : resolveEntityRef(rec.subjectEntityId);
      if (subjectEntityId !== null && !entityIds.has(subjectEntityId)) {
        throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
      }
      let validated: ReturnType<typeof validateEpistemicWriteFields>;
      try {
        validated = validateEpistemicWriteFields({
          slug: rawSlug,
          subjectEntityId,
          title: rec.title,
          truthMd: media(rec.truthMd),
          revealConditionMd: media(rec.revealConditionMd, ''),
          disclosurePolicy: rec.disclosurePolicy ?? 'dramatic_irony',
          defaultRevealed: rec.defaultRevealed ?? false,
        });
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      if (epistemicSlugs.has(validated.slug)) {
        throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
      }
      epistemicSlugs.add(validated.slug);
      slugToEpistemicId.set(validated.slug, id);

      const rawHolders: unknown[] = Array.isArray(rec.holders) ? rec.holders : [];
      if (rawHolders.length > NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC) {
        throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
      }
      const seenHolders = new Set<string>();
      const holders = rawHolders.map((hRaw: unknown) => {
        const hRec: JsonObject = isPlainObject(hRaw) ? hRaw : {};
        const holderEntityId = resolveEntityRef(hRec.holderEntityId);
        if (!entityIds.has(holderEntityId)) {
          throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
        }
        if (seenHolders.has(holderEntityId)) {
          throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
        }
        seenHolders.add(holderEntityId);
        try {
          const vh = validateEpistemicHolderWriteFields({
            state: hRec.state,
            perceivedMd: media(hRec.perceivedMd, ''),
            observableBehaviorMd: media(hRec.observableBehaviorMd, ''),
            coverStoryMd: media(hRec.coverStoryMd, ''),
            permittedCluesMd: media(hRec.permittedCluesMd, ''),
          });
          return { holderEntityId, ...vh };
        } catch (error) {
          if (error instanceof ValidationError) throw validationAppError(error);
          throw error;
        }
      });

      return { id, ...validated, holders };
    }
  );

  for (const id of epistemicIds) slugToEpistemicId.set(id, id);
  for (const id of removedEpistemicIds) slugToEpistemicId.set(id, id);
  const resolveEpistemicRef = (ref: unknown): string => {
    if (typeof ref !== 'string' || !ref.trim()) return String(ref ?? '');
    return slugToEpistemicId.get(ref.trim()) ?? ref.trim();
  };

  for (const removedEpId of removedEpistemicIds) {
    if (epistemicIds.has(removedEpId)) continue;
    workingRelations = workingRelations.map((r) => {
      if (!isPlainObject(r)) return r;
      if (r.epistemicId && resolveEpistemicRef(r.epistemicId) === removedEpId) {
        return {
          ...r,
          epistemicId: null,
          visibility: r.visibility === 'public' ? 'public' : 'secret',
        };
      }
      return r;
    });
    workingSeeds = workingSeeds.map((s) => {
      if (!isPlainObject(s)) return s;
      if (
        isPlainObject(s.visibility) &&
        s.visibility.kind === 'requires-secret' &&
        resolveEpistemicRef(s.visibility.secretId) === removedEpId
      ) {
        return { ...s, visibility: { kind: 'author-only' } };
      }
      return s;
    });
    if (isNativeWorkContent(nextModel as Content)) {
      const nm = nextModel as NativeWorkContentEditModel;
      nm.work = pruneNativeWorkEpistemicId(nm.work, removedEpId).work;
    }
  }

  // 4. Validate relations
  const relationIds = new Set<string>();
  const normalizedRelations: PortableNarrativeGraph['relations'] = workingRelations.map(
    (raw: unknown) => {
      const rec: JsonObject = isPlainObject(raw) ? raw : {};
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : randomUUID();
      if (relationIds.has(id)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
      relationIds.add(id);
      const fromEntityId = resolveEntityRef(rec.fromEntityId);
      const toEntityId = resolveEntityRef(rec.toEntityId);
      const epistemicId =
        rec.epistemicId === null || rec.epistemicId === undefined || rec.epistemicId === ''
          ? null
          : resolveEpistemicRef(rec.epistemicId);
      let validated: ReturnType<typeof validateRelationWriteFields>;
      try {
        validated = validateRelationWriteFields({
          fromEntityId,
          toEntityId,
          relationKind: rec.relationKind,
          direction: rec.direction ?? 'directed',
          summaryMd: media(rec.summaryMd, ''),
          voiceHintMd: media(rec.voiceHintMd, ''),
          visibility: rec.visibility ?? 'public',
          epistemicId,
        });
      } catch (error) {
        if (error instanceof ValidationError) throw validationAppError(error);
        throw error;
      }
      if (!entityIds.has(validated.fromEntityId) || !entityIds.has(validated.toEntityId)) {
        throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
      }
      if (validated.epistemicId !== null && !epistemicIds.has(validated.epistemicId)) {
        throw new AppError(400, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
      }
      return { id, ...validated };
    }
  );

  // 5. Validate voiceSeeds
  const seedIds = new Set<string>();
  const normalizedSeeds: PortableNarrativeGraph['voiceSeeds'] = workingSeeds.map((raw: unknown) => {
    const rec: JsonObject = isPlainObject(raw) ? raw : {};
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : randomUUID();
    if (seedIds.has(id)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    seedIds.add(id);
    const entityId = resolveEntityRef(rec.entityId);
    const partnerIds = Array.isArray(rec.partnerIds) ? rec.partnerIds.map(resolveEntityRef) : [];
    let visibility: unknown = rec.visibility ?? { kind: 'public' };
    if (isPlainObject(visibility)) {
      if (visibility.kind === 'known-by' && Array.isArray(visibility.entityIds)) {
        visibility = {
          ...visibility,
          entityIds: visibility.entityIds.map(resolveEntityRef),
        };
      } else if (visibility.kind === 'requires-secret' && typeof visibility.secretId === 'string') {
        visibility = {
          ...visibility,
          secretId: resolveEpistemicRef(visibility.secretId),
        };
      }
    }
    let validated: ReturnType<typeof validateVoiceSeedWriteFields>;
    try {
      validated = validateVoiceSeedWriteFields({
        entityId,
        title: rec.title ?? '',
        channel: rec.channel ?? 'dialogue',
        partnerIds,
        situationTags: rec.situationTags ?? [],
        intentTags: rec.intentTags ?? [],
        visibility: visibility as VisibilityRule,
        textMd: media(rec.textMd),
        priority: rec.priority ?? 0,
      });
    } catch (error) {
      if (error instanceof ValidationError) throw validationAppError(error);
      throw error;
    }
    if (!entityIds.has(validated.entityId)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    for (const pid of validated.partnerIds) {
      if (!entityIds.has(pid)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    }
    if (validated.visibility.kind === 'known-by') {
      for (const eid of validated.visibility.entityIds) {
        if (!entityIds.has(eid)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
      }
    } else if (validated.visibility.kind === 'requires-secret') {
      if (!epistemicIds.has(validated.visibility.secretId)) {
        throw new AppError(400, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
      }
    }
    return { id, ...validated };
  });

  // 6. Remap any entity/epistemic slugs used inside NativeWork references to canonical entity/epistemic IDs, and validate NativeWork!
  if (isNativeWorkContent(nextModel as Content)) {
    const nm = nextModel as NativeWorkContentEditModel;
    const remappedWork = remapNativeWorkEntityIds(nm.work, slugToEntityId, slugToEpistemicId);
    nm.work = validateNativeWork(remappedWork);
    nextModel = nm;
  } else if (isNativePersonaContent(nextModel as Content)) {
    const np = nextModel as NativePersonaContentEditModel;
    np.persona = validateNativePersona(np.persona);
    nextModel = np;
  } else if (isNativeModuleContent(nextModel as Content)) {
    const nmod = nextModel as NativeModuleContentEditModel;
    nmod.module = validateNativeModule(nmod.module);
    nextModel = nmod;
  }

  return {
    validatedModel: nextModel,
    validatedGraph: {
      entities: normalizedEntities,
      relations: normalizedRelations,
      voiceSeeds: normalizedSeeds,
      epistemics: normalizedEpistemics,
    },
  };
}

export function commitUnifiedWorkPatch(
  store: Store,
  id: string,
  current: LibraryContent,
  originalModel: ContentEditModel,
  cleanModel: ContentEditModel,
  overlayGraph: PortableNarrativeGraph,
  graphTouched: boolean,
  bodyTouched: boolean,
  removedEntityIds: ReadonlySet<string>,
  removedEpistemicIds: ReadonlySet<string>,
  dryRun: boolean
): { revision: number; dryRun?: true; valid?: true } {
  if (dryRun) {
    if (graphTouched) {
      const { validatedModel } = validateAndNormalizeUnifiedWorkOverlay(
        store,
        current,
        cleanModel,
        overlayGraph,
        removedEntityIds,
        removedEpistemicIds,
        false
      );
      store.product.validateContentDryRun(
        { ...validatedModel, expectedRevision: current.revision },
        id
      );
    } else {
      store.product.validateContentDryRun(
        { ...cleanModel, expectedRevision: current.revision },
        id
      );
    }
    return { revision: current.revision, dryRun: true, valid: true };
  }

  return store.transaction(() => {
    const previousGraph = exportPortableNarrativeGraph(store.db, id) ?? null;
    if (!graphTouched) {
      const saved = saveResource(
        store,
        { kind: 'content', id, expectedRevision: current.revision, model: cleanModel },
        { previousGraphOverride: previousGraph }
      ).saved;
      return { revision: saved.revision };
    }

    const { validatedModel, validatedGraph } = validateAndNormalizeUnifiedWorkOverlay(
      store,
      current,
      cleanModel,
      overlayGraph,
      removedEntityIds,
      removedEpistemicIds,
      true
    );

    replaceNarrativeGraphInTransaction(store, id, validatedGraph, { priorGraph: previousGraph });
    const nextGraphOrNull =
      validatedGraph.entities.length > 0 ||
      validatedGraph.relations.length > 0 ||
      validatedGraph.voiceSeeds.length > 0 ||
      validatedGraph.epistemics.length > 0
        ? validatedGraph
        : null;

    const bodyActuallyChanged =
      bodyTouched || JSON.stringify(validatedModel) !== JSON.stringify(originalModel);
    if (bodyActuallyChanged) {
      const saved = saveResource(
        store,
        {
          kind: 'content',
          id,
          expectedRevision: current.revision,
          model: validatedModel,
        },
        { previousGraphOverride: previousGraph, currentGraphOverride: nextGraphOrNull }
      ).saved;
      return { revision: saved.revision };
    }

    const nextRevision = store.product.bumpContentRevisionInTransaction(id);
    const undoPayload = buildWorkUndoPayload(originalModel, previousGraph);
    const latestContent = store.product.available('content', id);
    pushResourceUndoSnapshotInTransaction(store, 'content', id, nextRevision, undoPayload, [
      latestContent,
      validatedGraph,
    ]);
    return { revision: nextRevision };
  });
}

export function buildKeyedUpsertObject(
  spec: KeyedCollectionSpec,
  segmentKey: string,
  rawValue: JsonObject,
  existingItem?: JsonObject
): JsonObject {
  const next = structuredClone(rawValue);
  if (spec.keyField === 'holderEntityId') {
    if (next.holderEntityId === undefined) {
      next.holderEntityId =
        typeof existingItem?.holderEntityId === 'string' && existingItem.holderEntityId.length > 0
          ? existingItem.holderEntityId
          : segmentKey;
    }
  } else if (spec.keyField === 'tag') {
    if (next.tag === undefined) {
      next.tag =
        typeof existingItem?.tag === 'string' && existingItem.tag.length > 0
          ? existingItem.tag
          : segmentKey;
    }
    if (existingItem && typeof existingItem.tag === 'string' && next.tag !== existingItem.tag) {
      throw new HttpError(400, 'Item tag does not match existing view tag');
    }
    if (next.tag !== segmentKey && next.tag !== existingItem?.tag) {
      throw new HttpError(400, 'Item tag does not match target path segment');
    }
    return next;
  } else if (spec.keyField === 'name') {
    if (next.name === undefined) {
      next.name =
        typeof existingItem?.name === 'string' && existingItem.name.length > 0
          ? existingItem.name
          : segmentKey;
    }
    if (existingItem && typeof existingItem.name === 'string' && next.name !== existingItem.name) {
      throw new HttpError(400, 'Item name does not match existing asset name');
    }
    if (next.name !== segmentKey && next.name !== existingItem?.name) {
      throw new HttpError(400, 'Item name does not match target path segment');
    }
    return next;
  } else if (spec.keyField === 'slug') {
    if (
      next.id === undefined &&
      typeof existingItem?.id === 'string' &&
      existingItem.id.length > 0
    ) {
      next.id = existingItem.id;
    }
    if (next.slug === undefined) {
      next.slug =
        typeof existingItem?.slug === 'string' && existingItem.slug.length > 0
          ? existingItem.slug
          : segmentKey;
    }
  } else if (next.id === undefined) {
    next.id =
      typeof existingItem?.id === 'string' && existingItem.id.length > 0
        ? existingItem.id
        : segmentKey;
  }
  if (
    existingItem &&
    typeof existingItem.id === 'string' &&
    existingItem.id.length > 0 &&
    next.id !== undefined &&
    next.id !== existingItem.id
  ) {
    throw new HttpError(400, 'Item identifier does not match existing item id');
  }
  if (
    next.id !== undefined &&
    next.id !== segmentKey &&
    next.id !== existingItem?.id &&
    next.slug !== segmentKey &&
    next.holderEntityId !== segmentKey
  ) {
    throw new HttpError(400, 'Item identifier does not match target path segment');
  }
  return next;
}
