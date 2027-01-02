import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isNativeWorkContent, NATIVE_WORK_FORMAT } from '../../core/content-model.js';
import { pruneNativeWorkEpistemicId } from '../../core/native-work.js';
import {
  NARRATIVE_MAX_EPISTEMICS,
  NARRATIVE_MAX_HOLDERS_PER_EPISTEMIC,
  validateEpistemicHolderWriteFields,
  validateEpistemicWriteFields,
  type DisclosurePolicy,
  type EpistemicHolderState,
  type NarrativeEpistemic,
  type VisibilityRule,
} from '../../core/narrative-entities.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import {
  type Row,
  captureGraphMutationUndo,
  commitGraphMutationRevisionInTransaction,
  runValidated,
  promoteMediaText,
  parseJsonObject,
  mapHolderRow,
  mapEpistemicRow,
  assertEntityExists,
  assertEpistemicExists,
  queueRemovedImageHashes,
  isUniqueConstraintError,
  pruneTurnFramesForContentInTransaction,
} from './narrative-graph-data.js';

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
  expectedRevision?: number;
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
    store.product.assertAvailable('content', contentId, input.expectedRevision);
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

export type UpdateEpistemicInput = Partial<CreateEpistemicInput>;

export function updateEpistemic(
  store: Store,
  contentId: string,
  epistemicId: string,
  patch: UpdateEpistemicInput
) {
  return store.transaction(() => {
    store.product.available('content', contentId, patch.expectedRevision);
    const existingRow = store.db
      .prepare('SELECT * FROM narrative_epistemics WHERE content_id=? AND id=?')
      .get(contentId, epistemicId) as Row | undefined;
    if (!existingRow) throw new AppError(404, 'NARRATIVE_EPISTEMIC_NOT_FOUND');
    const existing = mapEpistemicRow(existingRow, []);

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
    const now = new Date().toISOString();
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

export function deleteEpistemic(
  store: Store,
  contentId: string,
  epistemicId: string,
  expectedRevision?: number
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId, expectedRevision);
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
    pruneTurnFramesForContentInTransaction(
      store,
      contentId,
      { epistemicIds: new Set([epistemicId]) },
      now
    );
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
  expectedRevision?: number;
  state?: EpistemicHolderState;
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
    store.product.assertAvailable('content', contentId, input.expectedRevision);
    assertEpistemicExists(store.db, contentId, epistemicId);
    assertEntityExists(store.db, contentId, holderEntityId);

    const existing = store.db
      .prepare(
        'SELECT state,perceived_md,observable_behavior_md,cover_story_md,permitted_clues_md FROM narrative_epistemic_holders WHERE content_id=? AND epistemic_id=? AND holder_entity_id=?'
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
        state: input.state ?? existing?.state,
        perceivedMd: promoteMediaText(
          store,
          input.perceivedMd ?? String(existing?.perceived_md ?? '')
        ),
        observableBehaviorMd: promoteMediaText(
          store,
          input.observableBehaviorMd ?? String(existing?.observable_behavior_md ?? '')
        ),
        coverStoryMd: promoteMediaText(
          store,
          input.coverStoryMd ?? String(existing?.cover_story_md ?? '')
        ),
        permittedCluesMd: promoteMediaText(
          store,
          input.permittedCluesMd ?? String(existing?.permitted_clues_md ?? '')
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
  holderEntityId: string,
  expectedRevision?: number
) {
  return store.transaction(() => {
    store.product.assertAvailable('content', contentId, expectedRevision);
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
