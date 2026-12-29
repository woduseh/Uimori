import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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
  PORTABLE_NARRATIVE_FIELDS,
  normalizeEntitySlug,
  validateEntityWriteFields,
  validateEpistemicHolderWriteFields,
  validateEpistemicWriteFields,
  validateNarrativeId,
  validateRelationWriteFields,
  validateVoiceSeedWriteFields,
  type PortableNarrativeGraph,
} from '../../core/narrative-entities.js';
import {
  remapNativeWorkEntityIds,
  validateNativeWork,
  type NativeWork,
} from '../../core/native-work.js';
import {
  pruneNativeWorkGraphReferences,
  pruneVisibilityReferences,
} from '../../core/native-work-references.js';
import type { ContentEditModel, ResourceKind, ResourceModel } from '../../core/resource-editing.js';
import { AppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import {
  hasNarrativeGraph,
  readNarrativeGraph,
  replaceNarrativeGraphInTransaction,
} from '../library/narrative-graph-store.js';
import { saveResource } from '../library/resource-service.js';
import {
  buildWorkUndoPayload,
  pushResourceUndoSnapshotInTransaction,
} from '../library/work-undo.js';
import { fields, HttpError, record } from '../request-validation.js';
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

// Keep ordinary prose edits off the graph read path.
export function pathTouchesWorkReferences(path: string): boolean {
  return /^\/work\/(?:defaultCastIds|defaultLocationId|protagonistIds|policy|defaultPolicy|policyInheritance|openings|documents|visuals)(?:\/|$)/u.test(
    path
  );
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

// Read only the graph sections present in `input`. Malformed non-array sections
// throw immediately instead of becoming empty replacements.
export function readPartialGraphSections(
  input: JsonObject,
  fallback: Partial<PortableNarrativeGraph> = {}
): Partial<PortableNarrativeGraph> {
  const result: Partial<PortableNarrativeGraph> = { ...fallback };
  for (const section of UNIFIED_GRAPH_ROOT_KEYS as Iterable<keyof PortableNarrativeGraph>) {
    const value = input[section];
    if (value === undefined) continue;
    if (!Array.isArray(value)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    result[section] = value;
  }
  return result;
}

// Missing sections can inherit a model overlay. A malformed section must never
// become an empty replacement, which would also revoke next-turn authorizations.
export function readGraphSections(
  input: JsonObject,
  fallback = emptyPortableGraph()
): PortableNarrativeGraph {
  return {
    ...fallback,
    ...readPartialGraphSections(input),
  };
}

export function stripGraphOverlay(model: ResourceModel): {
  cleanModel: ContentEditModel;
  overlayGraph: PortableNarrativeGraph;
} {
  const clone = structuredClone(model) as JsonObject;
  const overlayGraph = readGraphSections(clone);
  for (const section of UNIFIED_GRAPH_ROOT_KEYS) delete clone[section];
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

type Identified = { id: string; slug: string };

function graphRow(raw: unknown, section: keyof typeof PORTABLE_NARRATIVE_FIELDS): JsonObject {
  const row = record(raw);
  // Callers can send back stored rows from graph_read. Only the portable
  // fields below are writable, never the owning content or update timestamp.
  fields(row, [
    ...PORTABLE_NARRATIVE_FIELDS[section],
    'contentId',
    'updatedAt',
    ...(section === 'holders' ? ['epistemicId'] : []),
  ]);
  return row;
}

function graphId(row: JsonObject, previous?: string): string {
  return validateNarrativeId(row.id === undefined ? (previous ?? randomUUID()) : row.id);
}

function optionalList(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  return value;
}

function graphSlug(rec: JsonObject, label: 'name' | 'title'): string {
  if (rec.slug !== undefined) {
    if (typeof rec.slug !== 'string') throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    if (rec.slug.trim()) return rec.slug.trim();
  }
  const value = rec[label];
  return normalizeEntitySlug(
    typeof value === 'string' ? value : '',
    label === 'name' ? 'entity' : 'secret'
  );
}

function idsBySlug(rows: readonly Identified[] = []) {
  return new Map(rows.map(({ id, slug }) => [slug, id]));
}

// Derive removals from the final graph, including replacements of entire arrays.
// An existing ID must win over a different row's identical slug, even on deletion.
function graphReferences(rows: readonly Identified[], previous: readonly Identified[] = []) {
  const ids = new Set(rows.map((row) => row.id));
  const byKey = idsBySlug(rows);
  const removed = new Set<string>();
  for (const { id, slug } of previous) {
    if (!ids.has(id)) removed.add(id);
    if (!byKey.has(slug)) byKey.set(slug, id);
    byKey.set(id, id);
  }
  for (const id of ids) byKey.set(id, id);
  const resolve = (ref: unknown) => {
    if (typeof ref !== 'string') throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    return byKey.get(ref.trim()) ?? ref.trim();
  };
  return { byKey, ids, removed, resolve };
}

function resolveWorkReferences(
  work: NativeWork,
  entities: ReturnType<typeof graphReferences>,
  epistemics: ReturnType<typeof graphReferences>
) {
  try {
    return remapNativeWorkEntityIds(work, entities.byKey, epistemics.byKey);
  } catch (error) {
    // Slugs can be longer than portable IDs, so remapping precedes validation.
    // For malformed collections, return the ordinary work validation diagnostic.
    validateNativeWork(work);
    throw error;
  }
}

export function resolveStoredWorkReferences(
  store: Store,
  contentId: string,
  work: NativeWork,
  previous?: PortableNarrativeGraph
) {
  if (!previous && !hasNarrativeGraph(store.db, contentId)) return work;
  const graph = previous ?? readNarrativeGraph(store.db, contentId);
  return resolveWorkReferences(
    work,
    graphReferences(graph.entities),
    graphReferences(graph.epistemics)
  );
}

export function validateAndNormalizeUnifiedWorkOverlay(
  store: Store,
  owner: LibraryContent | null,
  cleanModel: ContentEditModel,
  rawGraph: PortableNarrativeGraph,
  previous: PortableNarrativeGraph | null,
  promoteMedia: boolean
): {
  validatedModel: ContentEditModel;
  validatedGraph: PortableNarrativeGraph;
} {
  const nextModel = structuredClone(cleanModel);
  const media = (value: unknown = '') =>
    promoteMedia && typeof value === 'string' ? independentTextMedia(store, value) : value;

  if (
    rawGraph.entities.length > NARRATIVE_MAX_ENTITIES ||
    rawGraph.relations.length > NARRATIVE_MAX_RELATIONS ||
    rawGraph.voiceSeeds.length > NARRATIVE_MAX_VOICE_SEEDS ||
    rawGraph.epistemics.length > NARRATIVE_MAX_EPISTEMICS
  ) {
    throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }

  // Check projections against the candidate images, including newly added assets.
  const candidate = owner ? ({ ...owner, ...nextModel } as LibraryContent) : nextModel;
  const rawImages: unknown = contentImages(candidate);
  const validImageIds = new Set(
    Array.isArray(rawImages) ? rawImages.filter(isPlainObject).map((item) => item.id) : []
  );
  const previousEntities = idsBySlug(previous?.entities);
  const entitySlugs = new Set<string>();
  const entityIds = new Set<string>();
  const normalizedEntities = rawGraph.entities.map((raw) => {
    const rec = graphRow(raw, 'entities');
    const slug = graphSlug(rec, 'name');
    const id = graphId(rec, previousEntities.get(slug));
    if (entityIds.has(id) || entitySlugs.has(slug))
      throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
    entityIds.add(id);
    entitySlugs.add(slug);
    const vp: JsonObject = rec.voiceProfile === undefined ? {} : { ...record(rec.voiceProfile) };
    for (const k of ['baselineMd', 'interiorityMd', 'addressFormsMd', 'avoidanceMd']) {
      if (typeof vp[k] === 'string') vp[k] = media(vp[k]);
    }
    const proj: JsonObject =
      rec.projection === undefined ? {} : structuredClone(record(rec.projection));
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
        proj.illustration.outfits = proj.illustration.outfits.map((o: unknown) =>
          isPlainObject(o) ? { ...o, promptMd: media(o.promptMd) } : o
        );
      }
    }
    const { kind = 'character', aliases = [], sortOrder = 0, archived = false } = rec;
    const validated = validateEntityWriteFields({
      slug,
      kind,
      name: rec.name,
      aliases,
      summaryMd: media(rec.summaryMd),
      sceneBriefMd: media(rec.sceneBriefMd),
      canonDetailMd: media(rec.canonDetailMd),
      voiceProfile: vp,
      projection: proj,
      sortOrder,
      archived,
    });
    for (const imgId of collectProjectionImageIds(validated.projection)) {
      if (!validImageIds.has(imgId)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    }
    return { id, ...validated };
  });

  const entities = graphReferences(normalizedEntities, previous?.entities);
  const previousSecrets = idsBySlug(previous?.epistemics);
  const epistemicSlugs = new Set<string>();
  const epistemicIds = new Set<string>();
  const normalizedEpistemics = rawGraph.epistemics.map((raw) => {
    const rec = graphRow(raw, 'epistemics');
    const slug = graphSlug(rec, 'title');
    const id = graphId(rec, previousSecrets.get(slug));
    if (epistemicIds.has(id) || epistemicSlugs.has(slug))
      throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
    epistemicIds.add(id);
    epistemicSlugs.add(slug);
    const subject =
      rec.subjectEntityId == null || rec.subjectEntityId === ''
        ? null
        : entities.resolve(rec.subjectEntityId);
    const subjectEntityId = subject !== null && entities.removed.has(subject) ? null : subject;
    if (subjectEntityId !== null && !entities.ids.has(subjectEntityId)) {
      throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    }
    const { disclosurePolicy = 'dramatic_irony', defaultRevealed = false } = rec;
    const validated = validateEpistemicWriteFields({
      slug,
      subjectEntityId,
      title: rec.title,
      truthMd: media(rec.truthMd),
      revealConditionMd: media(rec.revealConditionMd),
      disclosurePolicy,
      defaultRevealed,
    });
    const rawHolders = optionalList(rec.holders);
    if (rawHolders.length > NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC)
      throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    const seenHolders = new Set<string>();
    const holders = rawHolders.flatMap((hRaw) => {
      const h = graphRow(hRaw, 'holders');
      const holderEntityId = entities.resolve(h.holderEntityId);
      if (seenHolders.has(holderEntityId)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
      seenHolders.add(holderEntityId);
      const holder = validateEpistemicHolderWriteFields({
        state: h.state,
        perceivedMd: media(h.perceivedMd),
        observableBehaviorMd: media(h.observableBehaviorMd),
        coverStoryMd: media(h.coverStoryMd),
        permittedCluesMd: media(h.permittedCluesMd),
      });
      if (entities.removed.has(holderEntityId)) return [];
      if (!entities.ids.has(holderEntityId)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
      return [{ holderEntityId, ...holder }];
    });
    return { id, ...validated, holders };
  });

  const secrets = graphReferences(normalizedEpistemics, previous?.epistemics);
  const relationIds = new Set<string>();
  const normalizedRelations = rawGraph.relations.flatMap((raw) => {
    const rec = graphRow(raw, 'relations');
    const id = graphId(rec);
    if (relationIds.has(id)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    relationIds.add(id);
    const fromEntityId = entities.resolve(rec.fromEntityId);
    const toEntityId = entities.resolve(rec.toEntityId);
    const secret =
      rec.epistemicId == null || rec.epistemicId === '' ? null : secrets.resolve(rec.epistemicId);
    const { direction = 'directed', visibility = 'public' } = rec;
    const validated = validateRelationWriteFields({
      fromEntityId,
      toEntityId,
      relationKind: rec.relationKind,
      direction,
      summaryMd: media(rec.summaryMd),
      voiceHintMd: media(rec.voiceHintMd),
      visibility,
      epistemicId: secret,
    });
    if (entities.removed.has(fromEntityId) || entities.removed.has(toEntityId)) return [];
    if (secret !== null && secrets.removed.has(secret)) {
      validated.epistemicId = null;
      if (rec.visibility !== 'public') validated.visibility = 'secret';
    }
    if (!entities.ids.has(validated.fromEntityId) || !entities.ids.has(validated.toEntityId)) {
      throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    }
    if (validated.epistemicId !== null && !secrets.ids.has(validated.epistemicId)) {
      throw new AppError(400, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    }
    return [{ id, ...validated }];
  });

  const seedIds = new Set<string>();
  const normalizedSeeds = rawGraph.voiceSeeds.flatMap((raw) => {
    const rec = graphRow(raw, 'voiceSeeds');
    const id = graphId(rec);
    if (seedIds.has(id)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    seedIds.add(id);
    const entityId = entities.resolve(rec.entityId);
    const partnerIds = optionalList(rec.partnerIds).map(entities.resolve);
    let visibility: unknown = rec.visibility === undefined ? { kind: 'public' } : rec.visibility;
    if (isPlainObject(visibility)) {
      if (visibility.kind === 'known-by' && Array.isArray(visibility.entityIds)) {
        visibility = { ...visibility, entityIds: visibility.entityIds.map(entities.resolve) };
      } else if (visibility.kind === 'requires-secret' && typeof visibility.secretId === 'string') {
        visibility = { ...visibility, secretId: secrets.resolve(visibility.secretId) };
      }
    }
    const {
      title = '',
      channel = 'dialogue',
      situationTags = [],
      intentTags = [],
      priority = 0,
    } = rec;
    const validated = validateVoiceSeedWriteFields({
      entityId,
      title,
      channel,
      partnerIds,
      situationTags,
      intentTags,
      visibility,
      textMd: media(rec.textMd),
      priority,
    });
    if (entities.removed.has(entityId)) return [];
    if (!entities.ids.has(validated.entityId))
      throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    validated.partnerIds = validated.partnerIds.filter((pid) => !entities.removed.has(pid));
    for (const pid of validated.partnerIds) {
      if (!entities.ids.has(pid)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
    }
    validated.visibility = pruneVisibilityReferences(
      validated.visibility,
      entities.removed,
      secrets.removed
    );
    if (validated.visibility.kind === 'known-by') {
      for (const eid of validated.visibility.entityIds) {
        if (!entities.ids.has(eid)) throw new AppError(400, 'NARRATIVE_ENTITY_NOT_FOUND');
      }
    } else if (validated.visibility.kind === 'requires-secret') {
      if (!secrets.ids.has(validated.visibility.secretId))
        throw new AppError(400, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    }
    return [{ id, ...validated }];
  });

  if (isNativeWorkContent(nextModel)) {
    const work = validateNativeWork(resolveWorkReferences(nextModel.work, entities, secrets));
    nextModel.work =
      entities.removed.size || secrets.removed.size
        ? pruneNativeWorkGraphReferences(work, entities.removed, secrets.removed).work
        : work;
  } else if (isNativePersonaContent(nextModel)) {
    nextModel.persona = validateNativePersona(nextModel.persona);
  } else if (isNativeModuleContent(nextModel)) {
    nextModel.module = validateNativeModule(nextModel.module);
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
  previousGraph: PortableNarrativeGraph | null,
  overlayGraph: PortableNarrativeGraph,
  dryRun: boolean
): { revision: number; dryRun?: true; valid?: true } {
  const validate = () =>
    validateAndNormalizeUnifiedWorkOverlay(
      store,
      current,
      cleanModel,
      overlayGraph,
      previousGraph,
      !dryRun
    );
  if (dryRun) {
    const { validatedModel } = validate();
    store.product.validateContentDryRun(
      { ...validatedModel, expectedRevision: current.revision },
      id
    );
    return { revision: current.revision, dryRun: true, valid: true };
  }

  return store.transaction(() => {
    const { validatedModel, validatedGraph } = validate();

    replaceNarrativeGraphInTransaction(store, id, validatedGraph, { priorGraph: previousGraph });
    const nextGraphOrNull =
      validatedGraph.entities.length > 0 ||
      validatedGraph.relations.length > 0 ||
      validatedGraph.voiceSeeds.length > 0 ||
      validatedGraph.epistemics.length > 0
        ? validatedGraph
        : null;

    if (!isDeepStrictEqual(validatedModel, originalModel)) {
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
