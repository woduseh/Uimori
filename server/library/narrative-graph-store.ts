import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { EntityProjectionPatch } from '#contracts/operations';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../../core/content-model.js';
import { pruneNativeWorkEntityId } from '../../core/native-work.js';
import {
  NARRATIVE_MAX_ENTITIES,
  NARRATIVE_MAX_RELATIONS,
  NARRATIVE_MAX_VOICE_SEEDS,
  validateEntityWriteFields,
  validateRelationWriteFields,
  validateVoiceSeedWriteFields,
  type EntityProjectionConfig,
  type NarrativeEntityKind,
  type RelationDirection,
  type RelationVisibility,
  type VisibilityRule,
  type VoiceProfile,
  type VoiceSeedChannel,
} from '../../core/narrative-entities.js';
import { AppError } from '../app-errors.js';
import { independentTextMedia } from '../chat/chat-media.js';
import type { Store } from '../store.js';
import {
  type Row,
  captureGraphMutationUndo,
  commitGraphMutationRevisionInTransaction,
  runValidated,
  promoteMediaText,
  parseJsonObject,
  mapEntityRow,
  mapRelationRow,
  mapVoiceSeedRow,
  assertEntityExists,
  assertEpistemicExists,
  assertProjectionImagesExist,
  queueRemovedImageHashes,
  isUniqueConstraintError,
  readNarrativeGraph,
  pruneTurnFramesForContentInTransaction,
} from './narrative-graph-data.js';

export {
  hasNarrativeGraph,
  pruneEntityProjectionImagesInTransaction,
  readNarrativeGraph,
  readNarrativeGraphDigest,
  exportPortableNarrativeGraph,
  cloneNarrativeGraphInTransaction,
  importNarrativeGraphInTransaction,
  removedGraphReferences,
  replaceNarrativeGraphInTransaction,
} from './narrative-graph-data.js';
export {
  readEpistemic,
  type CreateEpistemicInput,
  createEpistemic,
  type UpdateEpistemicInput,
  updateEpistemic,
  deleteEpistemic,
  type UpsertEpistemicHolderInput,
  upsertEpistemicHolder,
  deleteEpistemicHolder,
} from './narrative-graph-epistemics.js';

const VOICE_PROFILE_KEYS = [
  'baselineMd',
  'interiorityMd',
  'addressFormsMd',
  'avoidanceMd',
] as const;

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
      if (
        section === 'illustration' &&
        Object.hasOwn(nextSection, 'referenceImageId') &&
        !Object.hasOwn(nextSection, 'referenceCrop') &&
        isPlainRecord(prevSection) &&
        prevSection.referenceImageId !== subMerged.referenceImageId
      ) {
        delete subMerged.referenceCrop;
      }
      if (Object.keys(subMerged).length) merged[section] = subMerged;
      else delete merged[section];
    } else {
      merged[section] = nextSection;
    }
  }
  return merged;
}

function promoteVoiceProfileMedia(store: Store, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  for (const key of VOICE_PROFILE_KEYS) {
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
  expectedRevision?: number;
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
    const owner = store.product.available('content', contentId, input.expectedRevision);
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
};

export function updateEntity(
  store: Store,
  contentId: string,
  entityId: string,
  patch: UpdateEntityInput
) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId, patch.expectedRevision);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_entities WHERE content_id=? AND id=?')
      .get(contentId, entityId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_ENTITY_NOT_FOUND');
    const existing = mapEntityRow(existingRow);

    const next = runValidated(() =>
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
    const now = new Date().toISOString();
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

export function deleteEntity(
  store: Store,
  contentId: string,
  entityId: string,
  expectedRevision?: number
) {
  return store.transaction(() => {
    const owner = store.product.available('content', contentId, expectedRevision);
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

    pruneTurnFramesForContentInTransaction(
      store,
      contentId,
      { entityIds: new Set([entityId]) },
      now
    );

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
  expectedRevision?: number;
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
    store.product.assertAvailable('content', contentId, input.expectedRevision);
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

export type UpdateRelationInput = Partial<CreateRelationInput>;

export function updateRelation(
  store: Store,
  contentId: string,
  relationId: string,
  patch: UpdateRelationInput
) {
  return store.transaction(() => {
    store.product.available('content', contentId, patch.expectedRevision);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_relations WHERE content_id=? AND id=?')
      .get(contentId, relationId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_RELATION_NOT_FOUND');
    const existing = mapRelationRow(existingRow);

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
    assertEntityExists(store.db, contentId, next.fromEntityId);
    assertEntityExists(store.db, contentId, next.toEntityId);
    if (next.epistemicId !== null) {
      assertEpistemicExists(store.db, contentId, next.epistemicId);
    }

    const beforeUndo = captureGraphMutationUndo(store, contentId);
    const now = new Date().toISOString();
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

export function deleteRelation(
  store: Store,
  contentId: string,
  relationId: string,
  expectedRevision?: number
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId, expectedRevision);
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
  expectedRevision?: number;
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
    store.product.assertAvailable('content', contentId, input.expectedRevision);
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
    store.product.assertAvailable('content', contentId, patch.expectedRevision);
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

export function deleteVoiceSeed(
  store: Store,
  contentId: string,
  seedId: string,
  expectedRevision?: number
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId, expectedRevision);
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
