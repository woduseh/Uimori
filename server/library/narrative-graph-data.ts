import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { contentImages, type LibraryContent } from '../../core/content-model.js';
import { canonicalJson } from '../../core/creative-preset.js';
import { sha256Hex } from '../../core/sha256.js';
import {
  collectProjectionImageIds,
  pruneProjectionMissingImages,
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
import { pruneTurnDirectionRefs, type TurnDirection } from '../../core/narrative-ledger.js';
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

export type Row = Record<string, unknown>;

export function captureGraphMutationUndo(store: Store, contentId: string): WorkUndoEnvelope {
  const current = store.product.available('content', contentId);
  return buildWorkUndoPayload(
    editableResource('content', current),
    exportPortableNarrativeGraph(store.db, contentId)
  );
}

export function commitGraphMutationRevisionInTransaction(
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

export function runValidated<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValidationError) throw validationAppError(error);
    throw error;
  }
}

export function promoteMediaText(store: Store, value: unknown): unknown {
  return typeof value === 'string' ? independentTextMedia(store, value) : value;
}

export function parseJsonObject<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapEntityRow(row: Row): NarrativeEntity {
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

export function mapRelationRow(row: Row): NarrativeRelation {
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

export function mapVoiceSeedRow(row: Row): NarrativeVoiceSeed {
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

export function mapHolderRow(row: Row): NarrativeEpistemicHolder {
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

export function mapEpistemicRow(row: Row, holders: NarrativeEpistemicHolder[]): NarrativeEpistemic {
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

export function assertEntityExists(db: DatabaseSync, contentId: string, entityId: string): void {
  const row = db
    .prepare('SELECT 1 FROM narrative_entities WHERE content_id=? AND id=?')
    .get(contentId, entityId);
  if (!row) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
}

export function assertEpistemicExists(
  db: DatabaseSync,
  contentId: string,
  epistemicId: string
): void {
  const row = db
    .prepare('SELECT 1 FROM narrative_epistemics WHERE content_id=? AND id=?')
    .get(contentId, epistemicId);
  if (!row) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
}

export function assertProjectionImagesExist(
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

export function queueRemovedImageHashes(store: Store, values: readonly unknown[]): void {
  const candidates = new Set<string>();
  for (const value of values) {
    for (const hash of imageDataHashes(value)) candidates.add(hash);
  }
  if (!candidates.size) return;
  const check = store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?');
  const existing = [...candidates].filter((hash) => !!check.get(hash));
  if (existing.length) scheduleImageCleanup(store, existing);
}

export function isUniqueConstraintError(error: unknown): boolean {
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

export function removedGraphReferences(
  prior: PortableNarrativeGraph,
  target: PortableNarrativeGraph | null | undefined
) {
  function removed(key: 'entities' | 'epistemics') {
    const retained = new Set((target?.[key] ?? []).map((item) => item.id));
    return new Set(prior[key].map((item) => item.id).filter((id) => !retained.has(id)));
  }
  const entityIds = removed('entities');
  const epistemicIds = removed('epistemics');
  return entityIds.size || epistemicIds.size ? { entityIds, epistemicIds } : null;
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
    const removed = removedGraphReferences(priorGraph, targetGraph);
    if (removed)
      pruneTurnFramesForContentInTransaction(store, contentId, removed, new Date().toISOString());
    queueRemovedImageHashes(store, [JSON.stringify(priorGraph)]);
  }
}

export function pruneTurnFramesForContentInTransaction(
  store: Store,
  contentId: string,
  removed: { entityIds?: ReadonlySet<string>; epistemicIds?: ReadonlySet<string> },
  now: string
): void {
  const rows = store.db
    .prepare(
      `SELECT f.chat_id, f.head_source_id, f.direction_json
       FROM chat_turn_frame f
       JOIN chat_organization co ON co.chat_id = f.chat_id
       WHERE co.bot_id = ? AND f.direction_json IS NOT NULL`
    )
    .all(contentId) as {
    chat_id: string;
    head_source_id: string | null;
    direction_json: string;
  }[];
  if (!rows.length) return;
  const updateFrame = store.db.prepare(
    'UPDATE chat_turn_frame SET head_source_id=?, direction_json=?, revision=revision+1, updated_at=? WHERE chat_id=?'
  );
  for (const row of rows) {
    const direction = parseJsonObject<TurnDirection | null>(row.direction_json, null);
    if (!direction?.revealAuthorizations?.length) continue;
    const next = pruneTurnDirectionRefs(
      direction,
      (id) => !removed.entityIds?.has(id),
      (id) => !removed.epistemicIds?.has(id)
    );
    if (isDeepStrictEqual(direction, next)) continue;
    updateFrame.run(
      next ? row.head_source_id : null,
      next ? JSON.stringify(next) : null,
      now,
      row.chat_id
    );
    store.event(row.chat_id, 'narrative.frame.updated', row.chat_id);
  }
}
