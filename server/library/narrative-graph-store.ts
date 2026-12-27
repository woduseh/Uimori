import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { EntityProjectionPatch } from '#contracts/operations';
import {
  contentImages,
  isNativeWorkContent,
  NATIVE_WORK_FORMAT,
  type LibraryContent,
} from '../../core/content-model.js';
import { canonicalJson } from '../../core/creative-preset.js';
import { pruneNativeWorkEntityId, pruneNativeWorkEpistemicId } from '../../core/native-work.js';
import { sha256Hex } from '../../core/sha256.js';
import {
  collectProjectionImageIds,
  NARRATIVE_MAX_ENTITIES,
  NARRATIVE_MAX_EPISTEMICS,
  NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC,
  NARRATIVE_MAX_RELATIONS,
  NARRATIVE_MAX_VOICE_SEEDS,
  pruneProjectionMissingImages,
  validateEntityWriteFields,
  validateEpistemicHolderWriteFields,
  validateEpistemicWriteFields,
  validateRelationWriteFields,
  validateVoiceSeedWriteFields,
  type DisclosurePolicy,
  type EntityProjectionConfig,
  type EpistemicHolderState,
  type NarrativeEntity,
  type NarrativeEntityKind,
  type NarrativeEpistemic,
  type NarrativeEpistemicHolder,
  type NarrativeGraph,
  type NarrativeRelation,
  type NarrativeVoiceSeed,
  type PortableNarrativeGraph,
  type RelationDirection,
  type RelationVisibility,
  type VisibilityRule,
  type VoiceProfile,
  type VoiceSeedChannel,
} from '../../core/narrative-entities.js';
import {
  hasNonEmptyTurnDirection,
  type ChatNarrativeDefaults,
  type TurnDirection,
} from '../../core/narrative-ledger.js';
import { editableResource } from '../../core/resource-editing.js';
import { ValidationError } from '../../core/validation-error.js';
import { AppError, validationAppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import type { Store } from '../store.js';
import {
  buildWorkUndoPayload,
  pushResourceUndoSnapshotInTransaction,
  type WorkUndoEnvelope,
} from './work-undo.js';

type Row = Record<string, unknown>;

const VOICE_PROFILE_KEYS = [
  'baselineMd',
  'interiorityMd',
  'addressFormsMd',
  'avoidanceMd',
] as const;

function nextMonotonicIsoTimestamp(previousUpdatedAt: string | null | undefined): string {
  const nowMs = Date.now();
  const prevMs = previousUpdatedAt ? Date.parse(previousUpdatedAt) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

function detectFieldConflicts<T extends Record<string, unknown>>(
  existing: T,
  next: T,
  patchedKeys: readonly (keyof T & string)[],
  concurrent: boolean,
  baseFields: Partial<T> | undefined
): string[] {
  if (!concurrent) return [];
  const conflicts: string[] = [];
  for (const key of patchedKeys) {
    if (isDeepStrictEqual(next[key], existing[key])) continue;
    if (baseFields && Object.hasOwn(baseFields, key) && baseFields[key] !== undefined) {
      if (!isDeepStrictEqual(existing[key], baseFields[key])) {
        conflicts.push(key);
      }
    } else {
      conflicts.push(key);
    }
  }
  return conflicts;
}

function mergeVoiceProfilePatch(
  existing: VoiceProfile,
  incoming: VoiceProfile,
  base: VoiceProfile | undefined,
  concurrent: boolean
): { merged: VoiceProfile; conflicted: boolean } {
  if (!concurrent) return { merged: incoming, conflicted: false };
  if (!base) {
    return {
      merged: incoming,
      conflicted: !isDeepStrictEqual(existing, incoming),
    };
  }
  const merged: VoiceProfile = {};
  let conflicted = false;
  for (const key of VOICE_PROFILE_KEYS) {
    const baseVal = base[key] ?? '';
    const serverVal = existing[key] ?? '';
    const clientVal = incoming[key] ?? '';
    if (clientVal === baseVal) {
      if (serverVal) merged[key] = serverVal;
    } else if (serverVal === baseVal || serverVal === clientVal) {
      if (clientVal) merged[key] = clientVal;
    } else {
      conflicted = true;
      if (clientVal) merged[key] = clientVal;
    }
  }
  return { merged, conflicted };
}

const PROJECTION_SECTION_KEYS = ['illustration', 'translation', 'storyUi'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function mergePartialVoiceProfileInput(existing: VoiceProfile, incoming: unknown): unknown {
  if (!isPlainRecord(incoming)) return incoming;
  for (const key of Object.keys(incoming)) {
    if (!(VOICE_PROFILE_KEYS as readonly string[]).includes(key)) return incoming;
  }
  const merged: Record<string, unknown> = { ...existing };
  for (const key of VOICE_PROFILE_KEYS) {
    if (!Object.hasOwn(incoming, key)) continue;
    const val = incoming[key];
    if (val === null || val === undefined || val === '') {
      delete merged[key];
    } else {
      merged[key] = val;
    }
  }
  return merged;
}

function mergePartialProjectionInput(existing: EntityProjectionConfig, incoming: unknown): unknown {
  if (!isPlainRecord(incoming)) return incoming;
  for (const key of Object.keys(incoming)) {
    if (!(PROJECTION_SECTION_KEYS as readonly string[]).includes(key)) return incoming;
  }
  const merged = structuredClone(existing) as Record<string, unknown>;
  for (const section of PROJECTION_SECTION_KEYS) {
    if (!Object.hasOwn(incoming, section)) continue;
    const nextSection = incoming[section];
    if (nextSection === null || nextSection === undefined) {
      delete merged[section];
      continue;
    }
    const prevSection = merged[section];
    if (isPlainRecord(nextSection)) {
      const subMerged: Record<string, unknown> = isPlainRecord(prevSection)
        ? { ...prevSection }
        : {};
      for (const [subKey, subVal] of Object.entries(nextSection)) {
        if (subVal === null || subVal === undefined) delete subMerged[subKey];
        else subMerged[subKey] = subVal;
      }
      if (Object.keys(subMerged).length) merged[section] = subMerged;
      else delete merged[section];
    } else {
      merged[section] = nextSection;
    }
  }
  return merged;
}

function captureGraphMutationUndo(store: Store, contentId: string): WorkUndoEnvelope {
  const current = store.product.available('content', contentId);
  return buildWorkUndoPayload(
    editableResource('content', current),
    exportPortableNarrativeGraph(store.db, contentId)
  );
}

function commitGraphMutationRevisionInTransaction(
  store: Store,
  contentId: string,
  beforeUndo: WorkUndoEnvelope,
  savedContentRevision?: number
): number {
  const contentRevision =
    savedContentRevision ?? store.product.bumpContentRevisionInTransaction(contentId);
  const current = store.product.available('content', contentId);
  const currentGraph = exportPortableNarrativeGraph(store.db, contentId) ?? null;
  pushResourceUndoSnapshotInTransaction(store, 'content', contentId, contentRevision, beforeUndo, [
    current,
    currentGraph,
  ]);
  return contentRevision;
}

function runValidated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

function promoteMediaText(store: Store, value: unknown): unknown {
  return typeof value === 'string' ? independentTextMedia(store, value) : value;
}

function promoteVoiceProfileMedia(store: Store, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  for (const key of ['baselineMd', 'interiorityMd', 'addressFormsMd', 'avoidanceMd']) {
    if (typeof out[key] === 'string') out[key] = independentTextMedia(store, out[key] as string);
  }
  return out;
}

function promoteProjectionMedia(store: Store, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if (raw.translation && typeof raw.translation === 'object' && !Array.isArray(raw.translation)) {
    const tr = { ...(raw.translation as Record<string, unknown>) };
    if (typeof tr.note === 'string') tr.note = independentTextMedia(store, tr.note);
    if (typeof tr.registerMd === 'string')
      tr.registerMd = independentTextMedia(store, tr.registerMd);
    out.translation = tr;
  }
  if (
    raw.illustration &&
    typeof raw.illustration === 'object' &&
    !Array.isArray(raw.illustration)
  ) {
    const ill = { ...(raw.illustration as Record<string, unknown>) };
    if (typeof ill.appearanceMd === 'string')
      ill.appearanceMd = independentTextMedia(store, ill.appearanceMd);
    if (Array.isArray(ill.outfits)) {
      ill.outfits = ill.outfits.map((outfit) =>
        outfit && typeof outfit === 'object' && !Array.isArray(outfit)
          ? {
              ...(outfit as Record<string, unknown>),
              promptMd: promoteMediaText(store, (outfit as Record<string, unknown>).promptMd),
            }
          : outfit
      );
    }
    out.illustration = ill;
  }
  return out;
}

function parseJsonObject<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapEntityRow(row: Row): NarrativeEntity {
  return {
    contentId: String(row.content_id),
    id: String(row.id),
    slug: String(row.slug),
    kind: String(row.kind) as NarrativeEntityKind,
    name: String(row.name),
    aliases: parseJsonObject<string[]>(row.aliases_json, []),
    summaryMd: String(row.summary_md),
    sceneBriefMd: String(row.scene_brief_md),
    canonDetailMd: String(row.canon_detail_md),
    voiceProfile: parseJsonObject<VoiceProfile>(row.voice_profile_json, {}),
    projection: parseJsonObject<EntityProjectionConfig>(row.projection_json, {}),
    sortOrder: Number(row.sort_order),
    archived: Number(row.archived) === 1,
    updatedAt: String(row.updated_at),
  };
}

function mapRelationRow(row: Row): NarrativeRelation {
  return {
    contentId: String(row.content_id),
    id: String(row.id),
    fromEntityId: String(row.from_entity_id),
    toEntityId: String(row.to_entity_id),
    relationKind: String(row.relation_kind),
    direction: String(row.direction) as RelationDirection,
    summaryMd: String(row.summary_md),
    voiceHintMd: String(row.voice_hint_md),
    visibility: String(row.visibility) as RelationVisibility,
    epistemicId:
      row.epistemic_id === null || row.epistemic_id === undefined ? null : String(row.epistemic_id),
    updatedAt: String(row.updated_at),
  };
}

function mapVoiceSeedRow(row: Row): NarrativeVoiceSeed {
  return {
    contentId: String(row.content_id),
    id: String(row.id),
    entityId: String(row.entity_id),
    title: String(row.title),
    channel: String(row.channel) as VoiceSeedChannel,
    partnerIds: parseJsonObject<string[]>(row.partner_ids_json, []),
    situationTags: parseJsonObject<string[]>(row.situation_tags_json, []),
    intentTags: parseJsonObject<string[]>(row.intent_tags_json, []),
    visibility: parseJsonObject<VisibilityRule>(row.visibility_json, { kind: 'public' }),
    textMd: String(row.text_md),
    priority: Number(row.priority),
    updatedAt: String(row.updated_at),
  };
}

function mapHolderRow(row: Row): NarrativeEpistemicHolder {
  return {
    contentId: String(row.content_id),
    epistemicId: String(row.epistemic_id),
    holderEntityId: String(row.holder_entity_id),
    state: String(row.state) as EpistemicHolderState,
    perceivedMd: String(row.perceived_md),
    observableBehaviorMd: String(row.observable_behavior_md),
    coverStoryMd: String(row.cover_story_md),
    permittedCluesMd: String(row.permitted_clues_md),
    updatedAt: String(row.updated_at),
  };
}

function mapEpistemicRow(row: Row, holders: NarrativeEpistemicHolder[]): NarrativeEpistemic {
  return {
    contentId: String(row.content_id),
    id: String(row.id),
    slug: String(row.slug),
    subjectEntityId:
      row.subject_entity_id === null || row.subject_entity_id === undefined
        ? null
        : String(row.subject_entity_id),
    title: String(row.title),
    truthMd: String(row.truth_md),
    revealConditionMd: String(row.reveal_condition_md),
    disclosurePolicy: String(row.disclosure_policy) as DisclosurePolicy,
    defaultRevealed: Number(row.default_revealed) === 1,
    updatedAt: String(row.updated_at),
    holders,
  };
}

function assertEntityExists(db: DatabaseSync, contentId: string, entityId: string): void {
  const row = db
    .prepare('SELECT 1 FROM narrative_entities WHERE content_id=? AND id=?')
    .get(contentId, entityId);
  if (!row) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
}

function assertEpistemicExists(db: DatabaseSync, contentId: string, epistemicId: string): void {
  const row = db
    .prepare('SELECT 1 FROM narrative_epistemics WHERE content_id=? AND id=?')
    .get(contentId, epistemicId);
  if (!row) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
}

function assertProjectionImagesExist(
  ownerContent: LibraryContent,
  projection: EntityProjectionConfig
): void {
  const needed = collectProjectionImageIds(projection);
  if (!needed.length) return;
  const available = new Set(contentImages(ownerContent).map((image) => image.id));
  for (const imageId of needed) {
    if (!available.has(imageId)) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
  }
}

function queueRemovedImageHashes(store: Store, values: readonly unknown[]): void {
  const candidates = new Set<string>();
  for (const value of values) {
    for (const hash of imageDataHashes(value)) candidates.add(hash);
  }
  if (!candidates.size) return;
  const check = store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
  const existing = [...candidates].filter((hash) => !!check.get(hash));
  if (existing.length) scheduleImageCleanup(store, existing);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('UNIQUE constraint failed') ||
      (error as { errstr?: string }).errstr?.includes('UNIQUE') === true)
  );
}

type NarrativeGraphDbCache = {
  epoch: number;
  graphs: Map<string, NarrativeGraph>;
  has: Map<string, boolean>;
  digests: Map<string, string>;
};

const NARRATIVE_GRAPH_CACHE_LIMIT = 64;
const narrativeGraphCacheByDb = new WeakMap<DatabaseSync, NarrativeGraphDbCache>();

function narrativeGraphCache(db: DatabaseSync): NarrativeGraphDbCache | null {
  if (db.isTransaction) return null;
  let epoch = -1;
  try {
    const row = db.prepare('SELECT v FROM temp._narrative_graph_epoch LIMIT 1').get() as
      | { v: number }
      | undefined;
    epoch = row ? Number(row.v) : -1;
  } catch {
    return null;
  }
  if (epoch < 0) return null;
  let entry = narrativeGraphCacheByDb.get(db);
  if (!entry || entry.epoch !== epoch) {
    entry = { epoch, graphs: new Map(), has: new Map(), digests: new Map() };
    narrativeGraphCacheByDb.set(db, entry);
  }
  return entry;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function hasNarrativeGraph(db: DatabaseSync, contentId: string): boolean {
  const cache = narrativeGraphCache(db);
  if (cache) {
    const cachedGraph = cache.graphs.get(contentId);
    if (cachedGraph) {
      return cachedGraph.entities.length > 0 || cachedGraph.epistemics.length > 0;
    }
    const cachedHas = cache.has.get(contentId);
    if (cachedHas !== undefined) return cachedHas;
  }
  const row = db
    .prepare(
      'SELECT 1 FROM narrative_entities WHERE content_id=? UNION ALL SELECT 1 FROM narrative_epistemics WHERE content_id=? LIMIT 1'
    )
    .get(contentId, contentId);
  const result = Boolean(row);
  if (cache) lruSet(cache.has, contentId, result, NARRATIVE_GRAPH_CACHE_LIMIT * 2);
  return result;
}

export function pruneEntityProjectionImagesInTransaction(
  db: DatabaseSync,
  contentId: string,
  validImageIds: ReadonlySet<string>
): number {
  if (!db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  const rows = db
    .prepare('SELECT id, projection_json FROM narrative_entities WHERE content_id=?')
    .all(contentId) as Row[];
  if (!rows.length) return 0;
  const now = new Date().toISOString();
  const update = db.prepare(
    'UPDATE narrative_entities SET projection_json=?, updated_at=? WHERE content_id=? AND id=?'
  );
  let updated = 0;
  for (const row of rows) {
    const projection = parseJsonObject<EntityProjectionConfig>(row.projection_json, {});
    const pruned = pruneProjectionMissingImages(projection, validImageIds);
    if (pruned.changed) {
      update.run(JSON.stringify(pruned.projection), now, contentId, String(row.id));
      updated++;
    }
  }
  return updated;
}

export function readNarrativeGraph(db: DatabaseSync, contentId: string): NarrativeGraph {
  const cache = narrativeGraphCache(db);
  if (cache) {
    const hit = cache.graphs.get(contentId);
    if (hit) {
      cache.graphs.delete(contentId);
      cache.graphs.set(contentId, hit);
      return hit;
    }
  }
  const entities = (
    db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? ORDER BY sort_order, id')
      .all(contentId) as Row[]
  ).map(mapEntityRow);
  const relations = (
    db
      .prepare('SELECT * FROM narrative_relations WHERE content_id=? ORDER BY id')
      .all(contentId) as Row[]
  ).map(mapRelationRow);
  const voiceSeeds = (
    db
      .prepare(
        'SELECT * FROM narrative_voice_seeds WHERE content_id=? ORDER BY entity_id, priority DESC, id'
      )
      .all(contentId) as Row[]
  ).map(mapVoiceSeedRow);
  const holders = (
    db
      .prepare(
        'SELECT * FROM narrative_epistemic_holders WHERE content_id=? ORDER BY epistemic_id, holder_entity_id'
      )
      .all(contentId) as Row[]
  ).map(mapHolderRow);
  const holdersByEpistemic = new Map<string, NarrativeEpistemicHolder[]>();
  for (const holder of holders) {
    const list = holdersByEpistemic.get(holder.epistemicId);
    if (list) list.push(holder);
    else holdersByEpistemic.set(holder.epistemicId, [holder]);
  }
  const epistemics = (
    db
      .prepare('SELECT * FROM narrative_epistemics WHERE content_id=? ORDER BY id')
      .all(contentId) as Row[]
  ).map((row) => mapEpistemicRow(row, holdersByEpistemic.get(String(row.id)) ?? []));
  const graph: NarrativeGraph = { contentId, entities, relations, voiceSeeds, epistemics };
  if (cache) {
    lruSet(cache.graphs, contentId, graph, NARRATIVE_GRAPH_CACHE_LIMIT);
    lruSet(
      cache.has,
      contentId,
      entities.length > 0 || epistemics.length > 0,
      NARRATIVE_GRAPH_CACHE_LIMIT * 2
    );
  }
  return graph;
}

export function readNarrativeGraphDigest(
  db: DatabaseSync,
  contentId: string,
  graph?: NarrativeGraph
): string {
  const cache = narrativeGraphCache(db);
  if (cache) {
    const hit = cache.digests.get(contentId);
    if (hit !== undefined) return hit;
  }
  const resolved = graph ?? readNarrativeGraph(db, contentId);
  const digest = sha256Hex(canonicalJson(resolved));
  if (cache) lruSet(cache.digests, contentId, digest, NARRATIVE_GRAPH_CACHE_LIMIT);
  return digest;
}

export function exportPortableNarrativeGraph(
  db: DatabaseSync,
  contentId: string
): PortableNarrativeGraph | undefined {
  if (!hasNarrativeGraph(db, contentId)) return undefined;
  const graph = readNarrativeGraph(db, contentId);
  return {
    entities: graph.entities.map(({ contentId: _c, updatedAt: _u, ...entity }) => entity),
    relations: graph.relations.map(({ contentId: _c, updatedAt: _u, ...relation }) => relation),
    voiceSeeds: graph.voiceSeeds.map(({ contentId: _c, updatedAt: _u, ...seed }) => seed),
    epistemics: graph.epistemics.map(({ contentId: _c, updatedAt: _u, holders, ...epistemic }) => ({
      ...epistemic,
      holders: holders.map(({ contentId: _hc, epistemicId: _he, updatedAt: _hu, ...h }) => h),
    })),
  };
}

export function cloneNarrativeGraphInTransaction(
  db: DatabaseSync,
  sourceContentId: string,
  targetContentId: string
): void {
  if (!db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  if (!hasNarrativeGraph(db, sourceContentId)) return;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO narrative_entities(
      content_kind,content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
      canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at
    )
    SELECT 'content',?,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
      canon_detail_md,voice_profile_json,projection_json,sort_order,archived,?
    FROM narrative_entities WHERE content_id=?`
  ).run(targetContentId, now, sourceContentId);
  db.prepare(
    `INSERT INTO narrative_epistemics(
      content_kind,content_id,id,slug,subject_entity_id,title,truth_md,
      reveal_condition_md,disclosure_policy,default_revealed,updated_at
    )
    SELECT 'content',?,id,slug,subject_entity_id,title,truth_md,
      reveal_condition_md,disclosure_policy,default_revealed,?
    FROM narrative_epistemics WHERE content_id=?`
  ).run(targetContentId, now, sourceContentId);
  db.prepare(
    `INSERT INTO narrative_relations(
      content_id,id,from_entity_id,to_entity_id,relation_kind,direction,
      summary_md,voice_hint_md,visibility,epistemic_id,updated_at
    )
    SELECT ?,id,from_entity_id,to_entity_id,relation_kind,direction,
      summary_md,voice_hint_md,visibility,epistemic_id,?
    FROM narrative_relations WHERE content_id=?`
  ).run(targetContentId, now, sourceContentId);
  db.prepare(
    `INSERT INTO narrative_voice_seeds(
      content_id,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
      intent_tags_json,visibility_json,text_md,priority,updated_at
    )
    SELECT ?,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
      intent_tags_json,visibility_json,text_md,priority,?
    FROM narrative_voice_seeds WHERE content_id=?`
  ).run(targetContentId, now, sourceContentId);
  db.prepare(
    `INSERT INTO narrative_epistemic_holders(
      content_id,epistemic_id,holder_entity_id,state,perceived_md,
      observable_behavior_md,cover_story_md,permitted_clues_md,updated_at
    )
    SELECT ?,epistemic_id,holder_entity_id,state,perceived_md,
      observable_behavior_md,cover_story_md,permitted_clues_md,?
    FROM narrative_epistemic_holders WHERE content_id=?`
  ).run(targetContentId, now, sourceContentId);
}

export function importNarrativeGraphInTransaction(
  db: DatabaseSync,
  targetContentId: string,
  graph: PortableNarrativeGraph
): void {
  if (!db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  const now = new Date().toISOString();
  const insertEntity = db.prepare(
    `INSERT INTO narrative_entities(
      content_kind,content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
      canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at
    ) VALUES('content',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const entity of graph.entities) {
    insertEntity.run(
      targetContentId,
      entity.id,
      entity.slug,
      entity.kind,
      entity.name,
      JSON.stringify(entity.aliases),
      entity.summaryMd,
      entity.sceneBriefMd,
      entity.canonDetailMd,
      JSON.stringify(entity.voiceProfile),
      JSON.stringify(entity.projection),
      entity.sortOrder,
      entity.archived ? 1 : 0,
      now
    );
  }
  const insertEpistemic = db.prepare(
    `INSERT INTO narrative_epistemics(
      content_kind,content_id,id,slug,subject_entity_id,title,truth_md,
      reveal_condition_md,disclosure_policy,default_revealed,updated_at
    ) VALUES('content',?,?,?,?,?,?,?,?,?,?)`
  );
  const insertHolder = db.prepare(
    `INSERT INTO narrative_epistemic_holders(
      content_id,epistemic_id,holder_entity_id,state,perceived_md,
      observable_behavior_md,cover_story_md,permitted_clues_md,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?)`
  );
  for (const epistemic of graph.epistemics) {
    insertEpistemic.run(
      targetContentId,
      epistemic.id,
      epistemic.slug,
      epistemic.subjectEntityId,
      epistemic.title,
      epistemic.truthMd,
      epistemic.revealConditionMd,
      epistemic.disclosurePolicy,
      epistemic.defaultRevealed ? 1 : 0,
      now
    );
    for (const holder of epistemic.holders) {
      insertHolder.run(
        targetContentId,
        epistemic.id,
        holder.holderEntityId,
        holder.state,
        holder.perceivedMd,
        holder.observableBehaviorMd,
        holder.coverStoryMd,
        holder.permittedCluesMd,
        now
      );
    }
  }
  const insertRelation = db.prepare(
    `INSERT INTO narrative_relations(
      content_id,id,from_entity_id,to_entity_id,relation_kind,direction,
      summary_md,voice_hint_md,visibility,epistemic_id,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const relation of graph.relations) {
    insertRelation.run(
      targetContentId,
      relation.id,
      relation.fromEntityId,
      relation.toEntityId,
      relation.relationKind,
      relation.direction,
      relation.summaryMd,
      relation.voiceHintMd,
      relation.visibility,
      relation.epistemicId,
      now
    );
  }
  const insertSeed = db.prepare(
    `INSERT INTO narrative_voice_seeds(
      content_id,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
      intent_tags_json,visibility_json,text_md,priority,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const seed of graph.voiceSeeds) {
    insertSeed.run(
      targetContentId,
      seed.id,
      seed.entityId,
      seed.title,
      seed.channel,
      JSON.stringify(seed.partnerIds),
      JSON.stringify(seed.situationTags),
      JSON.stringify(seed.intentTags),
      JSON.stringify(seed.visibility),
      seed.textMd,
      seed.priority,
      now
    );
  }
}

export function replaceNarrativeGraphInTransaction(
  store: Store,
  contentId: string,
  targetGraph: PortableNarrativeGraph | null | undefined,
  options?: { priorGraph?: PortableNarrativeGraph | null }
): void {
  if (!store.db.isTransaction) throw new Error('TRANSACTION_REQUIRED');
  const priorGraph =
    options && 'priorGraph' in options
      ? options.priorGraph
      : exportPortableNarrativeGraph(store.db, contentId);
  store.db.prepare('DELETE FROM narrative_epistemic_holders WHERE content_id=?').run(contentId);
  store.db.prepare('DELETE FROM narrative_relations WHERE content_id=?').run(contentId);
  store.db.prepare('DELETE FROM narrative_voice_seeds WHERE content_id=?').run(contentId);
  store.db.prepare('DELETE FROM narrative_epistemics WHERE content_id=?').run(contentId);
  store.db.prepare('DELETE FROM narrative_entities WHERE content_id=?').run(contentId);
  if (
    targetGraph &&
    (targetGraph.entities.length > 0 ||
      targetGraph.relations.length > 0 ||
      targetGraph.voiceSeeds.length > 0 ||
      targetGraph.epistemics.length > 0)
  ) {
    importNarrativeGraphInTransaction(store.db, contentId, targetGraph);
  }
  if (priorGraph) {
    const nextEntityIds = new Set((targetGraph?.entities ?? []).map((e) => e.id));
    const nextEpistemicIds = new Set((targetGraph?.epistemics ?? []).map((e) => e.id));
    const removedEntityIds = new Set<string>();
    for (const prevEntity of priorGraph.entities) {
      if (!nextEntityIds.has(prevEntity.id)) removedEntityIds.add(prevEntity.id);
    }
    const removedEpistemicIds = new Set<string>();
    for (const prevEpistemic of priorGraph.epistemics) {
      if (!nextEpistemicIds.has(prevEpistemic.id)) removedEpistemicIds.add(prevEpistemic.id);
    }
    if (removedEntityIds.size > 0 || removedEpistemicIds.size > 0) {
      const now = new Date().toISOString();
      pruneTurnFramesForContentInTransaction(
        store,
        contentId,
        { entityIds: removedEntityIds, epistemicIds: removedEpistemicIds },
        now
      );
    }
    queueRemovedImageHashes(store, [JSON.stringify(priorGraph)]);
  }
}

export function readContentNarrativeGraph(store: Store, contentId: string) {
  const contentRevision = store.product.assertAvailable('content', contentId);
  return {
    ...readNarrativeGraph(store.db, contentId),
    contentRevision,
  };
}

export function readEntity(store: Store, contentId: string, entityId: string) {
  const contentRevision = store.product.assertAvailable('content', contentId);
  const row = store.db
    .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
    .get(contentId, entityId) as Row | undefined;
  if (!row) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
  return { contentRevision, entity: mapEntityRow(row) };
}

export type CreateEntityInput = {
  slug: string;
  kind: NarrativeEntityKind;
  name: string;
  aliases?: string[];
  summaryMd?: string;
  sceneBriefMd?: string;
  canonDetailMd?: string;
  voiceProfile?: VoiceProfile;
  projection?: EntityProjectionConfig;
  sortOrder?: number;
  archived?: boolean;
};

export function createEntity(store: Store, contentId: string, input: CreateEntityInput) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId);
    const count = Number(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_entities WHERE content_id=?')
        .get(contentId)!.n
    );
    if (count >= NARRATIVE_MAX_ENTITIES) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    const validated = runValidated(() =>
      validateEntityWriteFields({
        slug: input.slug,
        kind: input.kind,
        name: input.name,
        aliases: input.aliases ?? [],
        summaryMd: promoteMediaText(store, input.summaryMd ?? ''),
        sceneBriefMd: promoteMediaText(store, input.sceneBriefMd ?? ''),
        canonDetailMd: promoteMediaText(store, input.canonDetailMd ?? ''),
        voiceProfile: promoteVoiceProfileMedia(store, input.voiceProfile ?? {}),
        projection: promoteProjectionMedia(store, input.projection ?? {}),
        sortOrder: input.sortOrder ?? 0,
        archived: input.archived ?? false,
      })
    );
    assertProjectionImagesExist(owner, validated.projection);
    if (
      store.db
        .prepare('SELECT 1 FROM narrative_entities WHERE content_id=? AND slug=?')
        .get(contentId, validated.slug)
    ) {
      throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
    }
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      store.db
        .prepare(
          `INSERT INTO narrative_entities(
            content_kind,content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,
            canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at
          ) VALUES('content',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          contentId,
          id,
          validated.slug,
          validated.kind,
          validated.name,
          JSON.stringify(validated.aliases),
          validated.summaryMd,
          validated.sceneBriefMd,
          validated.canonDetailMd,
          JSON.stringify(validated.voiceProfile),
          JSON.stringify(validated.projection),
          validated.sortOrder,
          validated.archived ? 1 : 0,
          now
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
      throw error;
    }
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    const row = store.db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, id) as Row;
    return { contentRevision, entity: mapEntityRow(row) };
  });
}

export type UpdateEntityInput = Partial<Omit<CreateEntityInput, 'projection'>> & {
  projection?: EntityProjectionPatch;
  expectedUpdatedAt?: string;
  baseFields?: Partial<CreateEntityInput>;
};

const ENTITY_PATCH_FIELDS = [
  'slug',
  'kind',
  'name',
  'aliases',
  'summaryMd',
  'sceneBriefMd',
  'canonDetailMd',
  'projection',
  'sortOrder',
  'archived',
] as const;

export function updateEntity(
  store: Store,
  contentId: string,
  entityId: string,
  patch: UpdateEntityInput
) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, entityId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
    const existing = mapEntityRow(existingRow);

    const concurrent =
      patch.expectedUpdatedAt !== undefined && existing.updatedAt !== patch.expectedUpdatedAt;

    const rawNext = runValidated(() =>
      validateEntityWriteFields({
        slug: patch.slug !== undefined ? patch.slug : existing.slug,
        kind: patch.kind !== undefined ? patch.kind : existing.kind,
        name: patch.name !== undefined ? patch.name : existing.name,
        aliases: patch.aliases !== undefined ? patch.aliases : existing.aliases,
        summaryMd: promoteMediaText(
          store,
          patch.summaryMd !== undefined ? patch.summaryMd : existing.summaryMd
        ),
        sceneBriefMd: promoteMediaText(
          store,
          patch.sceneBriefMd !== undefined ? patch.sceneBriefMd : existing.sceneBriefMd
        ),
        canonDetailMd: promoteMediaText(
          store,
          patch.canonDetailMd !== undefined ? patch.canonDetailMd : existing.canonDetailMd
        ),
        voiceProfile: promoteVoiceProfileMedia(
          store,
          patch.voiceProfile !== undefined
            ? mergePartialVoiceProfileInput(existing.voiceProfile, patch.voiceProfile)
            : existing.voiceProfile
        ),
        projection: promoteProjectionMedia(
          store,
          patch.projection !== undefined
            ? mergePartialProjectionInput(existing.projection, patch.projection)
            : existing.projection
        ),
        sortOrder: patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder,
        archived: patch.archived !== undefined ? patch.archived : existing.archived,
      })
    );

    const voiceMerge =
      patch.voiceProfile !== undefined
        ? mergeVoiceProfilePatch(
            existing.voiceProfile,
            rawNext.voiceProfile,
            patch.baseFields?.voiceProfile,
            concurrent
          )
        : { merged: existing.voiceProfile, conflicted: false };

    const next = { ...rawNext, voiceProfile: voiceMerge.merged };
    const patchedKeys = ENTITY_PATCH_FIELDS.filter((key) => patch[key] !== undefined);
    const conflictingFields = detectFieldConflicts(
      existing,
      next,
      patchedKeys,
      concurrent,
      patch.baseFields
    );
    if (voiceMerge.conflicted) {
      conflictingFields.push('voiceProfile');
    }
    if (conflictingFields.length > 0) {
      throw new AppError(409, 'NARRATIVE_GRAPH_CONFLICT', {
        kind: 'entity',
        conflictingFields,
        latest: existing as unknown as Record<string, unknown>,
        contentRevision: owner.revision,
        ...(patch.voiceProfile !== undefined
          ? { mergedFields: { voiceProfile: voiceMerge.merged } }
          : {}),
      });
    }

    assertProjectionImagesExist(owner, next.projection);
    if (
      next.slug !== existing.slug &&
      store.db
        .prepare('SELECT 1 FROM narrative_entities WHERE content_id=? AND slug=? AND id<>?')
        .get(contentId, next.slug, entityId)
    ) {
      throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
    }
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = nextMonotonicIsoTimestamp(existing.updatedAt);
    try {
      store.db
        .prepare(
          `UPDATE narrative_entities SET
            slug=?,kind=?,name=?,aliases_json=?,summary_md=?,scene_brief_md=?,canon_detail_md=?,
            voice_profile_json=?,projection_json=?,sort_order=?,archived=?,updated_at=?
          WHERE content_id=? AND id=?`
        )
        .run(
          next.slug,
          next.kind,
          next.name,
          JSON.stringify(next.aliases),
          next.summaryMd,
          next.sceneBriefMd,
          next.canonDetailMd,
          JSON.stringify(next.voiceProfile),
          JSON.stringify(next.projection),
          next.sortOrder,
          next.archived ? 1 : 0,
          now,
          contentId,
          entityId
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new AppError(409, 'NARRATIVE_ENTITY_SLUG_CONFLICT');
      throw error;
    }
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [
      existingRow.summary_md,
      existingRow.scene_brief_md,
      existingRow.canon_detail_md,
      existingRow.voice_profile_json,
      existingRow.projection_json,
    ]);
    const row = store.db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, entityId) as Row;
    return { contentRevision, entity: mapEntityRow(row) };
  });
}

function pruneTurnFramesForContentInTransaction(
  store: Store,
  contentId: string,
  removed: {
    entityId?: string;
    epistemicId?: string;
    entityIds?: ReadonlySet<string>;
    epistemicIds?: ReadonlySet<string>;
  },
  now: string
): void {
  const removedEntityIds =
    removed.entityIds ?? (removed.entityId ? new Set([removed.entityId]) : new Set<string>());
  const removedEpistemicIds =
    removed.epistemicIds ??
    (removed.epistemicId ? new Set([removed.epistemicId]) : new Set<string>());
  if (removedEntityIds.size === 0 && removedEpistemicIds.size === 0) return;
  const rows = store.db
    .prepare(
      `SELECT f.chat_id, f.head_source_id, f.defaults_json, f.direction_json
       FROM chat_turn_frame f
       JOIN chat_organization co ON co.chat_id = f.chat_id
       WHERE co.bot_id = ?`
    )
    .all(contentId) as {
    chat_id: string;
    head_source_id: string | null;
    defaults_json: string;
    direction_json: string | null;
  }[];
  if (!rows.length) return;
  const updateFrame = store.db.prepare(
    'UPDATE chat_turn_frame SET head_source_id=?, defaults_json=?, direction_json=?, revision=revision+1, updated_at=? WHERE chat_id=?'
  );
  for (const row of rows) {
    let changed = false;
    const defaults = parseJsonObject<ChatNarrativeDefaults>(row.defaults_json, {});
    let nextDefaults: ChatNarrativeDefaults = defaults;
    if (
      removedEntityIds.size > 0 &&
      defaults.defaultPerspective?.focalEntityId &&
      removedEntityIds.has(defaults.defaultPerspective.focalEntityId)
    ) {
      const { focalEntityId: _removedFocal, ...restPerspective } = defaults.defaultPerspective;
      const { defaultPerspective: _oldPerspective, ...restDefaults } = defaults;
      nextDefaults =
        Object.keys(restPerspective).length > 0
          ? { ...restDefaults, defaultPerspective: restPerspective }
          : restDefaults;
      changed = true;
    }

    let nextHeadSourceId = row.head_source_id;
    let nextDirection: TurnDirection | null = row.direction_json
      ? parseJsonObject<TurnDirection | null>(row.direction_json, null)
      : null;

    if (nextDirection) {
      let dirChanged = false;
      const updated: TurnDirection = { ...nextDirection };
      if (removedEntityIds.size > 0) {
        if (updated.includeIds?.some((id) => removedEntityIds.has(id))) {
          const filtered = updated.includeIds.filter((id) => !removedEntityIds.has(id));
          if (filtered.length > 0) updated.includeIds = filtered;
          else delete updated.includeIds;
          dirChanged = true;
        }
        if (updated.excludeIds?.some((id) => removedEntityIds.has(id))) {
          const filtered = updated.excludeIds.filter((id) => !removedEntityIds.has(id));
          if (filtered.length > 0) updated.excludeIds = filtered;
          else delete updated.excludeIds;
          dirChanged = true;
        }
        if (updated.locationId && removedEntityIds.has(updated.locationId)) {
          delete updated.locationId;
          dirChanged = true;
        }
        if (
          updated.perspective?.focalEntityId &&
          removedEntityIds.has(updated.perspective.focalEntityId)
        ) {
          const { focalEntityId: _removedFocal, ...restPerspective } = updated.perspective;
          if (Object.keys(restPerspective).length > 0) updated.perspective = restPerspective;
          else delete updated.perspective;
          dirChanged = true;
        }
        if (updated.revealAuthorizations?.length) {
          let authChanged = false;
          const nextAuths = [];
          for (const auth of updated.revealAuthorizations) {
            if (auth.intendedRecipients?.some((id) => removedEntityIds.has(id))) {
              authChanged = true;
              const remaining = auth.intendedRecipients.filter((id) => !removedEntityIds.has(id));
              // Drop reveal authorization if its sole intended recipient was deleted so reveal scope never widens.
              if (remaining.length > 0) {
                nextAuths.push({ ...auth, intendedRecipients: remaining });
              }
            } else {
              nextAuths.push(auth);
            }
          }
          if (authChanged) {
            if (nextAuths.length > 0) updated.revealAuthorizations = nextAuths;
            else delete updated.revealAuthorizations;
            dirChanged = true;
          }
        }
      }
      if (removedEpistemicIds.size > 0 && updated.revealAuthorizations?.length) {
        const filtered = updated.revealAuthorizations.filter(
          (auth) => !removedEpistemicIds.has(auth.secretId)
        );
        if (filtered.length !== updated.revealAuthorizations.length) {
          if (filtered.length > 0) updated.revealAuthorizations = filtered;
          else delete updated.revealAuthorizations;
          dirChanged = true;
        }
      }
      if (dirChanged) {
        changed = true;
        if (hasNonEmptyTurnDirection(updated)) {
          nextDirection = updated;
        } else {
          nextDirection = null;
          nextHeadSourceId = null;
        }
      }
    }

    if (changed) {
      updateFrame.run(
        nextHeadSourceId,
        JSON.stringify(nextDefaults),
        nextDirection ? JSON.stringify(nextDirection) : null,
        now,
        row.chat_id
      );
      store.event(row.chat_id, 'narrative.frame.updated', row.chat_id);
    }
  }
}

export function deleteEntity(store: Store, contentId: string, entityId: string) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, entityId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
    const beforeUndo = captureGraphMutationUndo(store, contentId);

    const removedValues: unknown[] = [
      existingRow.summary_md,
      existingRow.scene_brief_md,
      existingRow.canon_detail_md,
      existingRow.voice_profile_json,
      existingRow.projection_json,
    ];
    for (const rel of store.db
      .prepare(
        'SELECT summary_md,voice_hint_md FROM narrative_relations WHERE content_id=? AND (from_entity_id=? OR to_entity_id=?)'
      )
      .all(contentId, entityId, entityId) as Row[]) {
      removedValues.push(rel.summary_md, rel.voice_hint_md);
    }
    for (const seed of store.db
      .prepare('SELECT text_md FROM narrative_voice_seeds WHERE content_id=? AND entity_id=?')
      .all(contentId, entityId) as Row[]) {
      removedValues.push(seed.text_md);
    }
    for (const holder of store.db
      .prepare(
        'SELECT perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=? AND holder_entity_id=?'
      )
      .all(contentId, entityId) as Row[]) {
      removedValues.push(
        holder.perceived_md,
        holder.observable_behavior_md,
        holder.cover_story_md,
        holder.permitted_clues_md
      );
    }

    const now = new Date().toISOString();
    store.db
      .prepare(
        'UPDATE narrative_epistemics SET subject_entity_id=NULL, updated_at=? WHERE content_id=? AND subject_entity_id=?'
      )
      .run(now, contentId, entityId);

    const updateSeed = store.db.prepare(
      'UPDATE narrative_voice_seeds SET partner_ids_json=?, visibility_json=?, updated_at=? WHERE content_id=? AND id=?'
    );
    for (const row of store.db
      .prepare(
        'SELECT id,partner_ids_json,visibility_json FROM narrative_voice_seeds WHERE content_id=? AND entity_id<>?'
      )
      .all(contentId, entityId) as Row[]) {
      const partnerIds = parseJsonObject<string[]>(row.partner_ids_json, []);
      const filteredPartners = partnerIds.filter((id) => id !== entityId);
      let visibility = parseJsonObject<VisibilityRule>(row.visibility_json, { kind: 'public' });
      let changed = filteredPartners.length !== partnerIds.length;
      if (visibility.kind === 'known-by' && visibility.entityIds.includes(entityId)) {
        const remaining = visibility.entityIds.filter((id) => id !== entityId);
        visibility =
          remaining.length > 0
            ? { kind: 'known-by', entityIds: remaining }
            : { kind: 'author-only' };
        changed = true;
      }
      if (changed) {
        updateSeed.run(
          JSON.stringify(filteredPartners),
          JSON.stringify(visibility),
          now,
          contentId,
          String(row.id)
        );
      }
    }

    store.db
      .prepare('DELETE FROM narrative_entities WHERE content_id=? AND id=?')
      .run(contentId, entityId);

    pruneTurnFramesForContentInTransaction(store, contentId, { entityId }, now);

    let contentRevision: number;
    if (isNativeWorkContent(owner)) {
      const pruned = pruneNativeWorkEntityId(owner.work, entityId);
      if (pruned.changed) {
        const saved = store.product.content(
          {
            format: NATIVE_WORK_FORMAT,
            kind: 'bot',
            title: owner.title,
            description: owner.description,
            work: pruned.work,
            expectedRevision: owner.revision,
          },
          contentId,
          true
        );
        contentRevision = commitGraphMutationRevisionInTransaction(
          store,
          contentId,
          beforeUndo,
          saved.revision
        );
      } else {
        contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
      }
    } else {
      contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    }

    queueRemovedImageHashes(store, removedValues);
    return { contentRevision, deleted: true as const, id: entityId };
  });
}

export type CreateRelationInput = {
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  direction?: RelationDirection;
  summaryMd?: string;
  voiceHintMd?: string;
  visibility?: RelationVisibility;
  epistemicId?: string | null;
};

export function createRelation(store: Store, contentId: string, input: CreateRelationInput) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const count = Number(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_relations WHERE content_id=?')
        .get(contentId)!.n
    );
    if (count >= NARRATIVE_MAX_RELATIONS) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    const validated = runValidated(() =>
      validateRelationWriteFields({
        fromEntityId: input.fromEntityId,
        toEntityId: input.toEntityId,
        relationKind: input.relationKind,
        direction: input.direction ?? 'directed',
        summaryMd: promoteMediaText(store, input.summaryMd ?? ''),
        voiceHintMd: promoteMediaText(store, input.voiceHintMd ?? ''),
        visibility: input.visibility ?? 'public',
        epistemicId: input.epistemicId ?? null,
      })
    );
    assertEntityExists(store.db, contentId, validated.fromEntityId);
    assertEntityExists(store.db, contentId, validated.toEntityId);
    if (validated.epistemicId !== null) {
      assertEpistemicExists(store.db, contentId, validated.epistemicId);
    }
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO narrative_relations(
          content_id,id,from_entity_id,to_entity_id,relation_kind,direction,
          summary_md,voice_hint_md,visibility,epistemic_id,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        contentId,
        id,
        validated.fromEntityId,
        validated.toEntityId,
        validated.relationKind,
        validated.direction,
        validated.summaryMd,
        validated.voiceHintMd,
        validated.visibility,
        validated.epistemicId,
        now
      );
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    const row = store.db
      .prepare('SELECT * FROM narrative_relations WHERE content_id=? AND id=?')
      .get(contentId, id) as Row;
    return { contentRevision, relation: mapRelationRow(row) };
  });
}

export type UpdateRelationInput = Partial<CreateRelationInput> & {
  expectedUpdatedAt?: string;
  baseFields?: Partial<CreateRelationInput>;
};

const RELATION_PATCH_FIELDS = [
  'fromEntityId',
  'toEntityId',
  'relationKind',
  'direction',
  'summaryMd',
  'voiceHintMd',
  'visibility',
  'epistemicId',
] as const;

export function updateRelation(
  store: Store,
  contentId: string,
  relationId: string,
  patch: UpdateRelationInput
) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_relations WHERE content_id=? AND id=?')
      .get(contentId, relationId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_RELATION_NOT_FOUND');
    const existing = mapRelationRow(existingRow);

    const concurrent =
      patch.expectedUpdatedAt !== undefined && existing.updatedAt !== patch.expectedUpdatedAt;

    const next = runValidated(() =>
      validateRelationWriteFields({
        fromEntityId: patch.fromEntityId !== undefined ? patch.fromEntityId : existing.fromEntityId,
        toEntityId: patch.toEntityId !== undefined ? patch.toEntityId : existing.toEntityId,
        relationKind: patch.relationKind !== undefined ? patch.relationKind : existing.relationKind,
        direction: patch.direction !== undefined ? patch.direction : existing.direction,
        summaryMd: promoteMediaText(
          store,
          patch.summaryMd !== undefined ? patch.summaryMd : existing.summaryMd
        ),
        voiceHintMd: promoteMediaText(
          store,
          patch.voiceHintMd !== undefined ? patch.voiceHintMd : existing.voiceHintMd
        ),
        visibility: patch.visibility !== undefined ? patch.visibility : existing.visibility,
        epistemicId: patch.epistemicId !== undefined ? patch.epistemicId : existing.epistemicId,
      })
    );
    const patchedKeys = RELATION_PATCH_FIELDS.filter((key) => patch[key] !== undefined);
    const conflictingFields = detectFieldConflicts(
      existing,
      next,
      patchedKeys,
      concurrent,
      patch.baseFields
    );
    if (conflictingFields.length > 0) {
      throw new AppError(409, 'NARRATIVE_GRAPH_CONFLICT', {
        kind: 'relation',
        conflictingFields,
        latest: existing as unknown as Record<string, unknown>,
        contentRevision: owner.revision,
      });
    }
    assertEntityExists(store.db, contentId, next.fromEntityId);
    assertEntityExists(store.db, contentId, next.toEntityId);
    if (next.epistemicId !== null) {
      assertEpistemicExists(store.db, contentId, next.epistemicId);
    }

    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = nextMonotonicIsoTimestamp(existing.updatedAt);
    store.db
      .prepare(
        `UPDATE narrative_relations SET
          from_entity_id=?,to_entity_id=?,relation_kind=?,direction=?,
          summary_md=?,voice_hint_md=?,visibility=?,epistemic_id=?,updated_at=?
        WHERE content_id=? AND id=?`
      )
      .run(
        next.fromEntityId,
        next.toEntityId,
        next.relationKind,
        next.direction,
        next.summaryMd,
        next.voiceHintMd,
        next.visibility,
        next.epistemicId,
        now,
        contentId,
        relationId
      );
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [existingRow.summary_md, existingRow.voice_hint_md]);
    const row = store.db
      .prepare('SELECT * FROM narrative_relations WHERE content_id=? AND id=?')
      .get(contentId, relationId) as Row;
    return { contentRevision, relation: mapRelationRow(row) };
  });
}

export function deleteRelation(store: Store, contentId: string, relationId: string) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const existingRow = store.db
      .prepare(
        'SELECT summary_md,voice_hint_md FROM narrative_relations WHERE content_id=? AND id=?'
      )
      .get(contentId, relationId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_RELATION_NOT_FOUND');
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    store.db
      .prepare('DELETE FROM narrative_relations WHERE content_id=? AND id=?')
      .run(contentId, relationId);
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [existingRow.summary_md, existingRow.voice_hint_md]);
    return { contentRevision, deleted: true as const, id: relationId };
  });
}

export type CreateVoiceSeedInput = {
  entityId: string;
  title?: string;
  channel?: VoiceSeedChannel;
  partnerIds?: string[];
  situationTags?: string[];
  intentTags?: string[];
  visibility?: VisibilityRule;
  textMd: string;
  priority?: number;
};

function assertVoiceSeedRefs(
  db: DatabaseSync,
  contentId: string,
  entityId: string,
  partnerIds: readonly string[],
  visibility: VisibilityRule
): void {
  assertEntityExists(db, contentId, entityId);
  for (const partnerId of partnerIds) assertEntityExists(db, contentId, partnerId);
  if (visibility.kind === 'known-by') {
    for (const eid of visibility.entityIds) assertEntityExists(db, contentId, eid);
  } else if (visibility.kind === 'requires-secret') {
    assertEpistemicExists(db, contentId, visibility.secretId);
  }
}

export function createVoiceSeed(store: Store, contentId: string, input: CreateVoiceSeedInput) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const count = Number(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_voice_seeds WHERE content_id=?')
        .get(contentId)!.n
    );
    if (count >= NARRATIVE_MAX_VOICE_SEEDS) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    const validated = runValidated(() =>
      validateVoiceSeedWriteFields({
        entityId: input.entityId,
        title: input.title ?? '',
        channel: input.channel ?? 'dialogue',
        partnerIds: input.partnerIds ?? [],
        situationTags: input.situationTags ?? [],
        intentTags: input.intentTags ?? [],
        visibility: input.visibility ?? { kind: 'public' },
        textMd: promoteMediaText(store, input.textMd),
        priority: input.priority ?? 0,
      })
    );
    assertVoiceSeedRefs(
      store.db,
      contentId,
      validated.entityId,
      validated.partnerIds,
      validated.visibility
    );
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO narrative_voice_seeds(
          content_id,id,entity_id,title,channel,partner_ids_json,situation_tags_json,
          intent_tags_json,visibility_json,text_md,priority,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        contentId,
        id,
        validated.entityId,
        validated.title,
        validated.channel,
        JSON.stringify(validated.partnerIds),
        JSON.stringify(validated.situationTags),
        JSON.stringify(validated.intentTags),
        JSON.stringify(validated.visibility),
        validated.textMd,
        validated.priority,
        now
      );
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    const row = store.db
      .prepare('SELECT * FROM narrative_voice_seeds WHERE content_id=? AND id=?')
      .get(contentId, id) as Row;
    return { contentRevision, voiceSeed: mapVoiceSeedRow(row) };
  });
}

export type UpdateVoiceSeedInput = Partial<CreateVoiceSeedInput>;

export function updateVoiceSeed(
  store: Store,
  contentId: string,
  seedId: string,
  patch: UpdateVoiceSeedInput
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_voice_seeds WHERE content_id=? AND id=?')
      .get(contentId, seedId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_VOICE_SEED_NOT_FOUND');
    const existing = mapVoiceSeedRow(existingRow);

    const validated = runValidated(() =>
      validateVoiceSeedWriteFields({
        entityId: patch.entityId !== undefined ? patch.entityId : existing.entityId,
        title: patch.title !== undefined ? patch.title : existing.title,
        channel: patch.channel !== undefined ? patch.channel : existing.channel,
        partnerIds: patch.partnerIds !== undefined ? patch.partnerIds : existing.partnerIds,
        situationTags:
          patch.situationTags !== undefined ? patch.situationTags : existing.situationTags,
        intentTags: patch.intentTags !== undefined ? patch.intentTags : existing.intentTags,
        visibility: patch.visibility !== undefined ? patch.visibility : existing.visibility,
        textMd: promoteMediaText(
          store,
          patch.textMd !== undefined ? patch.textMd : existing.textMd
        ),
        priority: patch.priority !== undefined ? patch.priority : existing.priority,
      })
    );
    assertVoiceSeedRefs(
      store.db,
      contentId,
      validated.entityId,
      validated.partnerIds,
      validated.visibility
    );
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = new Date().toISOString();
    store.db
      .prepare(
        `UPDATE narrative_voice_seeds SET
          entity_id=?,title=?,channel=?,partner_ids_json=?,situation_tags_json=?,
          intent_tags_json=?,visibility_json=?,text_md=?,priority=?,updated_at=?
        WHERE content_id=? AND id=?`
      )
      .run(
        validated.entityId,
        validated.title,
        validated.channel,
        JSON.stringify(validated.partnerIds),
        JSON.stringify(validated.situationTags),
        JSON.stringify(validated.intentTags),
        JSON.stringify(validated.visibility),
        validated.textMd,
        validated.priority,
        now,
        contentId,
        seedId
      );
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [existingRow.text_md]);
    const row = store.db
      .prepare('SELECT * FROM narrative_voice_seeds WHERE content_id=? AND id=?')
      .get(contentId, seedId) as Row;
    return { contentRevision, voiceSeed: mapVoiceSeedRow(row) };
  });
}

export function deleteVoiceSeed(store: Store, contentId: string, seedId: string) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const existingRow = store.db
      .prepare('SELECT text_md FROM narrative_voice_seeds WHERE content_id=? AND id=?')
      .get(contentId, seedId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_VOICE_SEED_NOT_FOUND');
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    store.db
      .prepare('DELETE FROM narrative_voice_seeds WHERE content_id=? AND id=?')
      .run(contentId, seedId);
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [existingRow.text_md]);
    return { contentRevision, deleted: true as const, id: seedId };
  });
}

function readEpistemicWithHolders(
  db: DatabaseSync,
  contentId: string,
  epistemicId: string
): NarrativeEpistemic | null {
  const row = db
    .prepare('SELECT * FROM narrative_epistemics WHERE content_id=? AND id=?')
    .get(contentId, epistemicId) as Row | undefined;
  if (!row) return null;
  const holders = (
    db
      .prepare(
        'SELECT * FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? ORDER BY holder_entity_id'
      )
      .all(contentId, epistemicId) as Row[]
  ).map(mapHolderRow);
  return mapEpistemicRow(row, holders);
}

export function readEpistemic(store: Store, contentId: string, epistemicId: string) {
  const contentRevision = store.product.assertAvailable('content', contentId);
  const epistemic = readEpistemicWithHolders(store.db, contentId, epistemicId);
  if (!epistemic) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
  return { contentRevision, epistemic };
}

export type CreateEpistemicInput = {
  slug: string;
  subjectEntityId?: string | null;
  title: string;
  truthMd: string;
  revealConditionMd?: string;
  disclosurePolicy?: DisclosurePolicy;
  defaultRevealed?: boolean;
};

export function createEpistemic(store: Store, contentId: string, input: CreateEpistemicInput) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const count = Number(
      store.db
        .prepare('SELECT COUNT(*) AS n FROM narrative_epistemics WHERE content_id=?')
        .get(contentId)!.n
    );
    if (count >= NARRATIVE_MAX_EPISTEMICS) throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    const validated = runValidated(() =>
      validateEpistemicWriteFields({
        slug: input.slug,
        subjectEntityId: input.subjectEntityId ?? null,
        title: input.title,
        truthMd: promoteMediaText(store, input.truthMd),
        revealConditionMd: promoteMediaText(store, input.revealConditionMd ?? ''),
        disclosurePolicy: input.disclosurePolicy ?? 'dramatic_irony',
        defaultRevealed: input.defaultRevealed ?? false,
      })
    );
    if (validated.subjectEntityId !== null) {
      assertEntityExists(store.db, contentId, validated.subjectEntityId);
    }
    if (
      store.db
        .prepare('SELECT 1 FROM narrative_epistemics WHERE content_id=? AND slug=?')
        .get(contentId, validated.slug)
    ) {
      throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
    }
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      store.db
        .prepare(
          `INSERT INTO narrative_epistemics(
            content_kind,content_id,id,slug,subject_entity_id,title,truth_md,
            reveal_condition_md,disclosure_policy,default_revealed,updated_at
          ) VALUES('content',?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          contentId,
          id,
          validated.slug,
          validated.subjectEntityId,
          validated.title,
          validated.truthMd,
          validated.revealConditionMd,
          validated.disclosurePolicy,
          validated.defaultRevealed ? 1 : 0,
          now
        );
    } catch (error) {
      if (isUniqueConstraintError(error))
        throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
      throw error;
    }
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    const epistemic = readEpistemicWithHolders(store.db, contentId, id)!;
    return { contentRevision, epistemic };
  });
}

export type UpdateEpistemicInput = Partial<CreateEpistemicInput> & {
  expectedUpdatedAt?: string;
  baseFields?: Partial<CreateEpistemicInput>;
};

const EPISTEMIC_PATCH_FIELDS = [
  'slug',
  'subjectEntityId',
  'title',
  'truthMd',
  'revealConditionMd',
  'disclosurePolicy',
  'defaultRevealed',
] as const;

export function updateEpistemic(
  store: Store,
  contentId: string,
  epistemicId: string,
  patch: UpdateEpistemicInput
) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_epistemics WHERE content_id=? AND id=?')
      .get(contentId, epistemicId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    const existing = mapEpistemicRow(existingRow, []);

    const concurrent =
      patch.expectedUpdatedAt !== undefined && existing.updatedAt !== patch.expectedUpdatedAt;

    const next = runValidated(() =>
      validateEpistemicWriteFields({
        slug: patch.slug !== undefined ? patch.slug : existing.slug,
        subjectEntityId:
          patch.subjectEntityId !== undefined ? patch.subjectEntityId : existing.subjectEntityId,
        title: patch.title !== undefined ? patch.title : existing.title,
        truthMd: promoteMediaText(
          store,
          patch.truthMd !== undefined ? patch.truthMd : existing.truthMd
        ),
        revealConditionMd: promoteMediaText(
          store,
          patch.revealConditionMd !== undefined
            ? patch.revealConditionMd
            : existing.revealConditionMd
        ),
        disclosurePolicy:
          patch.disclosurePolicy !== undefined ? patch.disclosurePolicy : existing.disclosurePolicy,
        defaultRevealed:
          patch.defaultRevealed !== undefined ? patch.defaultRevealed : existing.defaultRevealed,
      })
    );
    const patchedKeys = EPISTEMIC_PATCH_FIELDS.filter((key) => patch[key] !== undefined);
    const conflictingFields = detectFieldConflicts(
      existing,
      next,
      patchedKeys,
      concurrent,
      patch.baseFields
    );
    if (conflictingFields.length > 0) {
      const latestEpistemic = readEpistemicWithHolders(store.db, contentId, epistemicId)!;
      throw new AppError(409, 'NARRATIVE_GRAPH_CONFLICT', {
        kind: 'epistemic',
        conflictingFields,
        latest: latestEpistemic as unknown as Record<string, unknown>,
        contentRevision: owner.revision,
      });
    }
    if (next.subjectEntityId !== null) {
      assertEntityExists(store.db, contentId, next.subjectEntityId);
    }
    if (
      next.slug !== existing.slug &&
      store.db
        .prepare('SELECT 1 FROM narrative_epistemics WHERE content_id=? AND slug=? AND id<>?')
        .get(contentId, next.slug, epistemicId)
    ) {
      throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
    }
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = nextMonotonicIsoTimestamp(existing.updatedAt);
    try {
      store.db
        .prepare(
          `UPDATE narrative_epistemics SET
            slug=?,subject_entity_id=?,title=?,truth_md=?,
            reveal_condition_md=?,disclosure_policy=?,default_revealed=?,updated_at=?
          WHERE content_id=? AND id=?`
        )
        .run(
          next.slug,
          next.subjectEntityId,
          next.title,
          next.truthMd,
          next.revealConditionMd,
          next.disclosurePolicy,
          next.defaultRevealed ? 1 : 0,
          now,
          contentId,
          epistemicId
        );
    } catch (error) {
      if (isUniqueConstraintError(error))
        throw new AppError(409, 'NARRATIVE_EPISTEMIC_SLUG_CONFLICT');
      throw error;
    }
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [existingRow.truth_md, existingRow.reveal_condition_md]);
    const epistemic = readEpistemicWithHolders(store.db, contentId, epistemicId)!;
    return { contentRevision, epistemic };
  });
}

export function deleteEpistemic(store: Store, contentId: string, epistemicId: string) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    const existingRow = store.db
      .prepare(
        'SELECT truth_md,reveal_condition_md FROM narrative_epistemics WHERE content_id=? AND id=?'
      )
      .get(contentId, epistemicId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    const beforeUndo = captureGraphMutationUndo(store, contentId);

    const removedValues: unknown[] = [existingRow.truth_md, existingRow.reveal_condition_md];
    for (const holder of store.db
      .prepare(
        'SELECT perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=?'
      )
      .all(contentId, epistemicId) as Row[]) {
      removedValues.push(
        holder.perceived_md,
        holder.observable_behavior_md,
        holder.cover_story_md,
        holder.permitted_clues_md
      );
    }

    const now = new Date().toISOString();
    store.db
      .prepare(
        `UPDATE narrative_relations
        SET epistemic_id = NULL,
            visibility = CASE WHEN visibility = 'public' THEN 'public' ELSE 'secret' END,
            updated_at = ?
        WHERE content_id = ? AND epistemic_id = ?`
      )
      .run(now, contentId, epistemicId);

    const downgradeSeed = store.db.prepare(
      `UPDATE narrative_voice_seeds SET visibility_json='{"kind":"author-only"}', updated_at=? WHERE content_id=? AND id=?`
    );
    for (const row of store.db
      .prepare('SELECT id,visibility_json FROM narrative_voice_seeds WHERE content_id=?')
      .all(contentId) as Row[]) {
      const visibility = parseJsonObject<VisibilityRule>(row.visibility_json, { kind: 'public' });
      if (visibility.kind === 'requires-secret' && visibility.secretId === epistemicId) {
        downgradeSeed.run(now, contentId, String(row.id));
      }
    }

    store.db
      .prepare('DELETE FROM narrative_epistemics WHERE content_id=? AND id=?')
      .run(contentId, epistemicId);
    pruneTurnFramesForContentInTransaction(store, contentId, { epistemicId }, now);
    const owner = store.product.available('content', contentId);
    let contentRevision: number;
    if (isNativeWorkContent(owner)) {
      const pruned = pruneNativeWorkEpistemicId(owner.work, epistemicId);
      if (pruned.changed) {
        const saved = store.product.content(
          {
            format: NATIVE_WORK_FORMAT,
            kind: 'bot',
            title: owner.title,
            description: owner.description,
            work: pruned.work,
            expectedRevision: owner.revision,
          },
          contentId,
          true
        );
        contentRevision = commitGraphMutationRevisionInTransaction(
          store,
          contentId,
          beforeUndo,
          saved.revision
        );
      } else {
        contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
      }
    } else {
      contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    }
    queueRemovedImageHashes(store, removedValues);
    return { contentRevision, deleted: true as const, id: epistemicId };
  });
}

export type UpsertEpistemicHolderInput = {
  state: EpistemicHolderState;
  perceivedMd?: string;
  observableBehaviorMd?: string;
  coverStoryMd?: string;
  permittedCluesMd?: string;
};

export function upsertEpistemicHolder(
  store: Store,
  contentId: string,
  epistemicId: string,
  holderEntityId: string,
  input: UpsertEpistemicHolderInput
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    assertEpistemicExists(store.db, contentId, epistemicId);
    assertEntityExists(store.db, contentId, holderEntityId);

    const existing = store.db
      .prepare(
        'SELECT perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? AND holder_entity_id=?'
      )
      .get(contentId, epistemicId, holderEntityId) as Row | undefined;

    if (!existing) {
      const count = Number(
        store.db
          .prepare(
            'SELECT COUNT(*) AS n FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=?'
          )
          .get(contentId, epistemicId)!.n
      );
      if (count >= NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC)
        throw new AppError(400, 'NARRATIVE_GRAPH_INVALID');
    }

    const validated = runValidated(() =>
      validateEpistemicHolderWriteFields({
        state: input.state,
        perceivedMd: promoteMediaText(
          store,
          input.perceivedMd !== undefined
            ? input.perceivedMd
            : existing
              ? String(existing.perceived_md ?? '')
              : ''
        ),
        observableBehaviorMd: promoteMediaText(
          store,
          input.observableBehaviorMd !== undefined
            ? input.observableBehaviorMd
            : existing
              ? String(existing.observable_behavior_md ?? '')
              : ''
        ),
        coverStoryMd: promoteMediaText(
          store,
          input.coverStoryMd !== undefined
            ? input.coverStoryMd
            : existing
              ? String(existing.cover_story_md ?? '')
              : ''
        ),
        permittedCluesMd: promoteMediaText(
          store,
          input.permittedCluesMd !== undefined
            ? input.permittedCluesMd
            : existing
              ? String(existing.permitted_clues_md ?? '')
              : ''
        ),
      })
    );

    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO narrative_epistemic_holders(
          content_id,epistemic_id,holder_entity_id,state,perceived_md,
          observable_behavior_md,cover_story_md,permitted_clues_md,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(content_id,epistemic_id,holder_entity_id) DO UPDATE SET
          state=excluded.state,
          perceived_md=excluded.perceived_md,
          observable_behavior_md=excluded.observable_behavior_md,
          cover_story_md=excluded.cover_story_md,
          permitted_clues_md=excluded.permitted_clues_md,
          updated_at=excluded.updated_at`
      )
      .run(
        contentId,
        epistemicId,
        holderEntityId,
        validated.state,
        validated.perceivedMd,
        validated.observableBehaviorMd,
        validated.coverStoryMd,
        validated.permittedCluesMd,
        now
      );

    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    if (existing) {
      queueRemovedImageHashes(store, [
        existing.perceived_md,
        existing.observable_behavior_md,
        existing.cover_story_md,
        existing.permitted_clues_md,
      ]);
    }
    const row = store.db
      .prepare(
        'SELECT * FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? AND holder_entity_id=?'
      )
      .get(contentId, epistemicId, holderEntityId) as Row;
    return { contentRevision, holder: mapHolderRow(row) };
  });
}

export function deleteEpistemicHolder(
  store: Store,
  contentId: string,
  epistemicId: string,
  holderEntityId: string
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId);
    assertEpistemicExists(store.db, contentId, epistemicId);
    assertEntityExists(store.db, contentId, holderEntityId);
    const existing = store.db
      .prepare(
        'SELECT perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? AND holder_entity_id=?'
      )
      .get(contentId, epistemicId, holderEntityId) as Row | undefined;
    if (!existing) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    const beforeUndo = captureGraphMutationUndo(store, contentId);
    store.db
      .prepare(
        'DELETE FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? AND holder_entity_id=?'
      )
      .run(contentId, epistemicId, holderEntityId);
    const contentRevision = commitGraphMutationRevisionInTransaction(store, contentId, beforeUndo);
    queueRemovedImageHashes(store, [
      existing.perceived_md,
      existing.observable_behavior_md,
      existing.cover_story_md,
      existing.permitted_clues_md,
    ]);
    return { contentRevision, deleted: true as const };
  });
}
