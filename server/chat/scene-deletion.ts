import { createHash } from 'node:crypto';
import { removeDeletedContinuityScenes } from '../illustration/illustration-continuity.js';
import {
  type DeleteScenesInput,
  readerEndpoints,
  type SceneDeletionImpact,
  type SceneDeletionResult,
} from '#contracts';
import { readerOperations } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import { parseInput, registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import type { RunSnapshot } from '../../core/types.js';
import type {
  ChatNarrativeDefaults,
  SceneVisibilityOverride,
} from '../../core/narrative-ledger.js';
import type { MessageChanges } from '../../core/message-changes.js';
import { assertChatIdleForDeletion } from './chat-deletion.js';
import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { settleSnapshot } from '../execution/execution-snapshot.js';
import { pruneUnreferencedIllustrationResearch } from '../execution/execution-retention.js';
import { detachAttemptUsage } from '../providers/usage-accounting.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { readChatVariables } from './chat-variables.js';
import {
  captureSceneCheckpointInTransaction,
  reanchorSceneNotesInTransaction,
  restoreSceneCheckpointInTransaction,
  scrubDeletedScenesFromCheckpointsInTransaction,
} from './scene-tree.js';
import { disposeNativeRisuChatSessions } from '../risu/risu-native-lua-session.js';
import { AppError, asAppError } from '../app-errors.js';

function target(store: Store, chatId: string, sourceId: string, mode: 'read' | 'write') {
  const chat = mode === 'read' ? store.chat(chatId) : store.writableChat(chatId),
    history = store.history(chat.headRevision);
  const index = history.findIndex((source) => source.revision === sourceId);
  let sourceParentRevision: string | null = null;
  let meta: ReturnType<Store['sourceMetadata']> | undefined;
  if (index < 0) {
    try {
      meta = store.sourceMetadata(sourceId);
    } catch {
      meta = undefined;
    }
    if (!meta || meta.chatId !== chatId) {
      throw mode === 'read'
        ? new AppError(404, 'READING_SCENE_NOT_FOUND')
        : new AppError(409, 'REVISION_CONFLICT');
    }
    sourceParentRevision = store.sourceOriginal(sourceId).parentRevision;
  } else {
    meta = store.sourceMetadata(sourceId);
    if (meta.chatId !== chatId) {
      throw mode === 'read'
        ? new AppError(404, 'READING_SCENE_NOT_FOUND')
        : new AppError(409, 'REVISION_CONFLICT');
    }
  }
  return {
    chat,
    history,
    index,
    targetSourceId: sourceId,
    sourceParentRevision,
    sourceHash: meta.hash,
  };
}
function historyHash(history: ReturnType<Store['history']>) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        history.map((source) => [
          source.revision,
          source.contentHash ?? createHash('sha256').update(source.text).digest('hex'),
          source.sceneContext?.revision ?? 0,
        ])
      )
    )
    .digest('hex');
}
function collectSubtreeSourceIds(
  store: Store,
  chatId: string,
  rootId: string,
  preloadedRows?: { id: string; parentRevision: string | null }[]
): string[] {
  const rows =
    preloadedRows ??
    (store.db
      .prepare('SELECT id, parent_revision AS parentRevision FROM sources WHERE chat_id=?')
      .all(chatId) as { id: string; parentRevision: string | null }[]);
  const childrenByParent = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.parentRevision) continue;
    const list = childrenByParent.get(row.parentRevision) ?? [];
    list.push(row.id);
    childrenByParent.set(row.parentRevision, list);
  }
  const ordered: string[] = [];
  const queue = [rootId];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    ordered.push(current);
    for (const child of childrenByParent.get(current) ?? []) {
      queue.push(child);
    }
  }
  return ordered;
}
export function sceneDeletionImpact(
  store: Store,
  chatId: string,
  sourceId: string
): SceneDeletionImpact {
  const { chat, history } = target(store, chatId, sourceId, 'read');
  assertChatIdleForDeletion(store, chatId);
  const notes = store.story.notes.entries({ chatId, history });
  const following = new Set(collectSubtreeSourceIds(store, chatId, sourceId));
  const onlyLedger = Number(
    (
      store.db
        .prepare(
          'SELECT COUNT(*) AS n FROM narrative_ledger_events WHERE chat_id=? AND source_id=?'
        )
        .get(chatId, sourceId) as { n: number }
    ).n
  );
  const followingLedger = Number(
    (
      store.db
        .prepare(
          'SELECT COUNT(*) AS n FROM narrative_ledger_events WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))'
        )
        .get(chatId, JSON.stringify([...following])) as { n: number }
    ).n
  );
  const directChildCount =
    onlyLedger > 0 || followingLedger > 0
      ? Number(
          (
            store.db
              .prepare('SELECT COUNT(*) AS n FROM sources WHERE chat_id=? AND parent_revision=?')
              .get(chatId, sourceId) as { n: number }
          ).n
        )
      : 0;
  return {
    sourceId,
    onlyCount: 1,
    followingCount: following.size,
    orphanNoteCount: {
      only: notes.filter((note) => note.atRevision === sourceId).length,
      following: notes.filter((note) => note.atRevision && following.has(note.atRevision)).length,
    },
    ...(onlyLedger > 0 || followingLedger > 0
      ? {
          affectedLedgerEventCount: {
            only: onlyLedger,
            following: followingLedger,
            reanchoredChildCount: directChildCount,
          },
        }
      : {}),
    request: {
      expectedHeadRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      expectedSourceHash: store.sourceMetadata(sourceId).hash,
      expectedHistoryHash: historyHash(history),
      expectedVariablesRevision: readChatVariables(store, chatId).revision,
    },
  };
}
function refersToDeleted(value: unknown, ids: Set<string>): boolean {
  if (typeof value === 'string')
    return (
      ids.has(value) ||
      [...ids].some(
        (id) =>
          value === `source:${id}` || value === `request:${id}` || value.startsWith(`native:${id}:`)
      )
    );
  if (Array.isArray(value)) return value.some((item) => refersToDeleted(item, ids));
  return (
    !!value &&
    typeof value === 'object' &&
    Object.values(value).some((item) => refersToDeleted(item, ids))
  );
}
function cleanChanges(
  changes: MessageChanges | undefined,
  ids: Set<string>
): MessageChanges | undefined {
  if (!changes) return undefined;
  return {
    removed: changes.removed.filter((id) => !refersToDeleted(id, ids)),
    updated: changes.updated.filter(
      (change) =>
        !refersToDeleted(change.message.id, ids) && !ids.has(change.message.sourceRevision ?? '')
    ),
    ...(changes.order ? { order: changes.order.filter((id) => !refersToDeleted(id, ids)) } : {}),
  };
}

export function reanchorRunsAndTurnFrameInTransaction(
  store: Store,
  chatId: string,
  ids: Set<string>,
  excludedRunIds: ReadonlySet<string>,
  options: {
    resolveParent: (id: string | null) => string | null;
    resolvePredecessor: (id: string | null) => string | null;
    remapTurnFrameHeadTo?: string | null;
    rememberImages: (value: unknown) => void;
    attemptIds: Set<string>;
  }
): void {
  const { resolveParent, resolvePredecessor, rememberImages, attemptIds } = options;
  for (const row of store.db
    .prepare('SELECT id,snapshot,status,parent_revision FROM runs WHERE chat_id=?')
    .all(chatId)) {
    const id = String(row.id),
      original = JSON.parse(String(row.snapshot)) as RunSnapshot;
    if (excludedRunIds.has(id)) {
      rememberImages(row.snapshot);
      continue;
    }
    if (!refersToDeleted(original, ids) && !ids.has(String(row.parent_revision))) continue;
    store.db.prepare('DELETE FROM execution_tool_diagnostics WHERE run_id=?').run(id);
    let snapshot =
      original.settled && row.status === 'completed' ? { ...original } : settleSnapshot(original);
    snapshot.parentRevision = resolveParent(snapshot.parentRevision);
    if (snapshot.readScope) {
      const nextWriteParent =
        snapshot.readScope.writeParentRevision && ids.has(snapshot.readScope.writeParentRevision)
          ? resolvePredecessor(snapshot.readScope.writeParentRevision)
          : snapshot.readScope.writeParentRevision;
      const nextReadThrough =
        snapshot.readScope.readThroughRevision && ids.has(snapshot.readScope.readThroughRevision)
          ? resolvePredecessor(snapshot.readScope.readThroughRevision)
          : snapshot.readScope.readThroughRevision;
      snapshot.readScope = {
        mode: snapshot.readScope.mode,
        writeParentRevision: nextWriteParent,
        readThroughRevision: nextReadThrough,
      };
    }
    if (snapshot.narrativeReceipt) {
      const receipt = structuredClone(snapshot.narrativeReceipt);
      if (snapshot.readScope) {
        receipt.readScope = structuredClone(snapshot.readScope);
      } else if (receipt.readScope) {
        const nextWriteParent =
          receipt.readScope.writeParentRevision && ids.has(receipt.readScope.writeParentRevision)
            ? resolvePredecessor(receipt.readScope.writeParentRevision)
            : receipt.readScope.writeParentRevision;
        const nextReadThrough =
          receipt.readScope.readThroughRevision && ids.has(receipt.readScope.readThroughRevision)
            ? resolvePredecessor(receipt.readScope.readThroughRevision)
            : receipt.readScope.readThroughRevision;
        receipt.readScope = {
          mode: receipt.readScope.mode,
          writeParentRevision: nextWriteParent,
          readThroughRevision: nextReadThrough,
        };
      }
      if (receipt.timeAnchor && ids.has(receipt.timeAnchor.sourceId)) {
        const reanchoredId = resolvePredecessor(receipt.timeAnchor.sourceId);
        if (reanchoredId !== null) {
          receipt.timeAnchor = {
            sourceId: reanchoredId,
            sourceHash: store.sourceMetadata(reanchoredId).hash,
          };
        } else {
          delete receipt.timeAnchor;
        }
      }
      if (
        receipt.consumedDirection?.timeAnchor &&
        ids.has(receipt.consumedDirection.timeAnchor.sourceId)
      ) {
        const reanchoredId = resolvePredecessor(receipt.consumedDirection.timeAnchor.sourceId);
        if (reanchoredId !== null) {
          receipt.consumedDirection = {
            ...receipt.consumedDirection,
            timeAnchor: {
              sourceId: reanchoredId,
              sourceHash: store.sourceMetadata(reanchoredId).hash,
            },
          };
        } else {
          const { timeAnchor: _removed, ...restDirection } = receipt.consumedDirection;
          if (Object.keys(restDirection).length > 0) {
            receipt.consumedDirection = restDirection;
          } else {
            delete receipt.consumedDirection;
          }
        }
      }
      snapshot.narrativeReceipt = receipt;
    }
    if (snapshot.replacement && ids.has(snapshot.replacement.sourceRevision))
      delete snapshot.replacement;
    const changes = cleanChanges(original.messageChanges, ids);
    if (changes) snapshot.messageChanges = changes;
    if (row.status !== 'completed') snapshot = { ...snapshot, invalidatedBySceneDeletion: true };
    store.db
      .prepare(
        "UPDATE runs SET parent_revision=?,snapshot=?,partial_text=CASE WHEN status='completed' THEN partial_text ELSE NULL END WHERE id=?"
      )
      .run(resolveParent(row.parent_revision as string | null), JSON.stringify(snapshot), id);
    if (row.status !== 'completed') {
      store.db.prepare('DELETE FROM model_inputs WHERE run_id=?').run(id);
      store.db.prepare('DELETE FROM tool_events WHERE run_id=?').run(id);
      store.db.prepare('UPDATE provider_batches SET result=NULL WHERE run_id=?').run(id);
      for (const attempt of store.db.prepare('SELECT id FROM attempts WHERE run_id=?').all(id))
        attemptIds.add(String(attempt.id));
    }
  }

  const frameRow = store.db
    .prepare(
      'SELECT head_source_id, defaults_json, direction_json FROM chat_turn_frame WHERE chat_id=?'
    )
    .get(chatId) as
    | { head_source_id: string | null; defaults_json: string; direction_json: string | null }
    | undefined;
  if (frameRow) {
    let frameChanged = false;
    let nextHeadSourceId = frameRow.head_source_id;
    let nextDirectionJson = frameRow.direction_json;
    if (nextHeadSourceId !== null && ids.has(nextHeadSourceId)) {
      rememberImages(nextDirectionJson);
      nextHeadSourceId = options.remapTurnFrameHeadTo ?? null;
      nextDirectionJson = null;
      frameChanged = true;
    }
    let nextDefaultsJson = frameRow.defaults_json;
    try {
      const parsedDefaults = JSON.parse(frameRow.defaults_json) as ChatNarrativeDefaults;
      if (parsedDefaults.sceneOverrides && typeof parsedDefaults.sceneOverrides === 'object') {
        const remainingOverrides: Record<string, SceneVisibilityOverride> = {};
        let overridesChanged = false;
        for (const [overrideSourceId, override] of Object.entries(parsedDefaults.sceneOverrides)) {
          if (ids.has(overrideSourceId)) {
            rememberImages(JSON.stringify(override));
            overridesChanged = true;
          } else {
            remainingOverrides[overrideSourceId] = override;
          }
        }
        if (overridesChanged) {
          const updatedDefaults: ChatNarrativeDefaults = { ...parsedDefaults };
          if (Object.keys(remainingOverrides).length > 0) {
            updatedDefaults.sceneOverrides = remainingOverrides;
          } else {
            delete updatedDefaults.sceneOverrides;
          }
          nextDefaultsJson = JSON.stringify(updatedDefaults);
          frameChanged = true;
        }
      }
    } catch {
      // Preserve defaults_json if malformed
    }
    if (frameChanged) {
      store.db
        .prepare(
          'UPDATE chat_turn_frame SET head_source_id=?, defaults_json=?, direction_json=?, revision=revision+1, updated_at=? WHERE chat_id=?'
        )
        .run(
          nextHeadSourceId,
          nextDefaultsJson,
          nextDirectionJson,
          new Date().toISOString(),
          chatId
        );
      store.event(chatId, 'narrative.frame.updated', chatId);
    }
  }
}
function removeScenes(
  store: Store,
  { chat, history, index, targetSourceId, sourceParentRevision }: ReturnType<typeof target>,
  scope: DeleteScenesInput['scope']
): SceneDeletionResult {
  const { id: chatId, headRevision: previousHead, settingsRevision } = chat;
  const onActivePath = index >= 0;
  const sourceId = onActivePath ? history[index]!.revision : targetSourceId;
  const predecessor = onActivePath ? (history[index - 1]?.revision ?? null) : sourceParentRevision;
  const sources = store.db
    .prepare('SELECT id,run_id,parent_revision,text FROM sources WHERE chat_id=?')
    .all(chatId);
  const subtree = collectSubtreeSourceIds(
    store,
    chatId,
    sourceId,
    sources.map((row) => ({
      id: String(row.id),
      parentRevision: row.parent_revision ? String(row.parent_revision) : null,
    }))
  );
  const removed = scope === 'only' ? [sourceId] : subtree;
  const retainedDescendants = new Set(scope === 'only' ? subtree.slice(1) : []);
  const ids = new Set(removed);
  removeDeletedContinuityScenes(store, chatId, ids);
  const parentBySourceId = new Map<string, string | null>(
    sources.map((row) => [String(row.id), row.parent_revision ? String(row.parent_revision) : null])
  );
  const nearestSurvivingPredecessor = (targetId: string | null): string | null => {
    let cursor = targetId;
    const seen = new Set<string>();
    while (cursor && ids.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      cursor = parentBySourceId.get(cursor) ?? null;
    }
    return cursor && !ids.has(cursor) && parentBySourceId.has(cursor) ? cursor : null;
  };
  const survivor = (id: string | null) => (id && ids.has(id) ? predecessor : id);
  const deletedIdsJson = JSON.stringify([...ids]);
  if (
    store.db
      .prepare(
        'SELECT 1 FROM sources WHERE chat_id!=? AND parent_revision IN (SELECT value FROM json_each(?)) LIMIT 1'
      )
      .get(chatId, deletedIdsJson) ||
    store.db
      .prepare(
        'SELECT 1 FROM chats WHERE id!=? AND head_revision IN (SELECT value FROM json_each(?)) LIMIT 1'
      )
      .get(chatId, deletedIdsJson) ||
    store.db
      .prepare(
        'SELECT 1 FROM runs WHERE chat_id!=? AND parent_revision IN (SELECT value FROM json_each(?)) LIMIT 1'
      )
      .get(chatId, deletedIdsJson)
  )
    throw new AppError(409, 'SCENE_DELETE_REFERENCED');
  const runIds = new Set(
    sources
      .filter((row) => ids.has(String(row.id)) && row.run_id != null)
      .map((row) => String(row.run_id))
  );
  for (const source of sources) {
    if (!retainedDescendants.has(String(source.id))) continue;
    if (source.run_id != null) {
      store.db.prepare('DELETE FROM execution_tool_diagnostics WHERE run_id=?').run(source.run_id);
    }
    store.db
      .prepare(`DELETE FROM execution_tool_diagnostics WHERE job_id IN
        (SELECT id FROM jobs WHERE source_revision=?)`)
      .run(source.id);
    store.db
      .prepare(`DELETE FROM execution_tool_diagnostics WHERE illustration_job_id IN
        (SELECT id FROM illustration_jobs WHERE source_revision=?)`)
      .run(source.id);
  }
  const images = new Set<string>();
  const rememberImages = (value: unknown) => {
    for (const hash of imageDataHashes(value)) images.add(hash);
  };
  for (const row of sources) {
    if (ids.has(String(row.id))) rememberImages(row.text);
    else if (row.parent_revision && ids.has(String(row.parent_revision)))
      store.db.prepare('UPDATE sources SET parent_revision=? WHERE id=?').run(predecessor, row.id);
  }
  const attemptIds = new Set<string>();
  reanchorRunsAndTurnFrameInTransaction(store, chatId, ids, runIds, {
    resolveParent: survivor,
    resolvePredecessor: nearestSurvivingPredecessor,
    rememberImages,
    attemptIds,
  });
  const headRevision = survivor(previousHead);
  store.db
    .prepare('UPDATE chats SET head_revision=?,settings_revision=settings_revision+1 WHERE id=?')
    .run(headRevision, chatId);
  const removedOnPath = onActivePath
    ? new Set(history.filter(({ revision }) => ids.has(revision)).map(({ revision }) => revision))
    : ids;
  reanchorSceneNotesInTransaction(store, chatId, removedOnPath, predecessor, retainedDescendants, {
    liveNotesMode: onActivePath ? 'reanchor' : 'remove',
  });
  const deletedLedgerRows = store.db
    .prepare(
      'SELECT payload FROM narrative_ledger_events WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))'
    )
    .all(chatId, deletedIdsJson) as { payload: string }[];
  for (const ledgerRow of deletedLedgerRows) rememberImages(ledgerRow.payload);
  if (scope === 'only') {
    const directChildren = sources
      .filter((row) => String(row.parent_revision ?? '') === sourceId)
      .map((row) => String(row.id));
    store.narrativeLedger.reanchorLedgerEventsOnOnlyDeleteInTransaction(
      chatId,
      sourceId,
      directChildren
    );
  }
  if (deletedLedgerRows.length > 0) {
    store.event(chatId, 'narrative.ledger.updated', sourceId);
  }
  if (onActivePath) {
    store.db
      .prepare(
        'DELETE FROM chat_lore_state WHERE chat_id=? AND source_id IN (SELECT value FROM json_each(?))'
      )
      .run(chatId, deletedIdsJson);
  }
  const deletedSourceEdits = store.db
    .prepare('SELECT text FROM source_edits WHERE source_id IN (SELECT value FROM json_each(?))')
    .all(deletedIdsJson);
  for (const row of deletedSourceEdits) rememberImages(row.text);
  const deletedJobs = store.db
    .prepare('SELECT id,input FROM jobs WHERE source_revision IN (SELECT value FROM json_each(?))')
    .all(deletedIdsJson) as { id: string; input: string | null }[];
  const deletedJobIds = deletedJobs.map((job) => String(job.id));
  for (const job of deletedJobs) rememberImages(job.input);
  if (deletedJobIds.length > 0) {
    const deletedJobIdsJson = JSON.stringify(deletedJobIds);
    for (const row of store.db
      .prepare('SELECT result FROM job_results WHERE job_id IN (SELECT value FROM json_each(?))')
      .all(deletedJobIdsJson))
      rememberImages(row.result);
    for (const attempt of store.db
      .prepare(
        'SELECT id FROM attempts WHERE job_id IS NOT NULL AND job_id IN (SELECT value FROM json_each(?))'
      )
      .all(deletedJobIdsJson))
      attemptIds.add(String(attempt.id));
    store.db
      .prepare('DELETE FROM provider_batches WHERE job_id IN (SELECT value FROM json_each(?))')
      .run(deletedJobIdsJson);
    store.db
      .prepare('DELETE FROM job_results WHERE job_id IN (SELECT value FROM json_each(?))')
      .run(deletedJobIdsJson);
  }
  const deletedIllustrationJobs = store.db
    .prepare(
      'SELECT id,input,diagnostic FROM illustration_jobs WHERE source_revision IN (SELECT value FROM json_each(?))'
    )
    .all(deletedIdsJson) as { id: string; input: string; diagnostic: string | null }[];
  const deletedIllustrationJobIds = deletedIllustrationJobs.map((job) => String(job.id));
  const candidateIllustrationAttemptIds = new Set<string>();
  for (const job of deletedIllustrationJobs) {
    rememberImages(job.input);
    const diagnostic = job.diagnostic ? JSON.parse(String(job.diagnostic)) : {};
    for (const attempt of diagnostic.attempts ?? []) {
      if (typeof attempt === 'string') candidateIllustrationAttemptIds.add(attempt);
    }
  }
  if (candidateIllustrationAttemptIds.size > 0) {
    for (const attempt of store.db
      .prepare(
        "SELECT id FROM attempts WHERE id IN (SELECT value FROM json_each(?)) AND chat_id=? AND role='illustration'"
      )
      .all(JSON.stringify([...candidateIllustrationAttemptIds]), chatId))
      attemptIds.add(String(attempt.id));
  }
  if (deletedIllustrationJobIds.length > 0) {
    const deletedIllustrationJobIdsJson = JSON.stringify(deletedIllustrationJobIds);
    for (const image of store.db
      .prepare(
        'SELECT hash FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?))'
      )
      .all(deletedIllustrationJobIdsJson))
      images.add(String(image.hash));
    store.db
      .prepare('DELETE FROM illustration_images WHERE job_id IN (SELECT value FROM json_each(?))')
      .run(deletedIllustrationJobIdsJson);
    store.db
      .prepare('DELETE FROM illustration_jobs WHERE id IN (SELECT value FROM json_each(?))')
      .run(deletedIllustrationJobIdsJson);
  }
  if (deletedSourceEdits.length > 0) {
    store.db
      .prepare('DELETE FROM source_edits WHERE source_id IN (SELECT value FROM json_each(?))')
      .run(deletedIdsJson);
  }
  const deletedRunIds = [...runIds];
  const deletedRunIdsJson = deletedRunIds.length > 0 ? JSON.stringify(deletedRunIds) : null;
  if (deletedRunIdsJson) {
    for (const attempt of store.db
      .prepare('SELECT id FROM attempts WHERE run_id IN (SELECT value FROM json_each(?))')
      .all(deletedRunIdsJson))
      attemptIds.add(String(attempt.id));
    for (const table of ['provider_batches', 'model_inputs', 'tool_events'])
      store.db
        .prepare(`DELETE FROM ${table} WHERE run_id IN (SELECT value FROM json_each(?))`)
        .run(deletedRunIdsJson);
  }
  detachAttemptUsage(store.db, [...attemptIds]);
  store.db
    .prepare('DELETE FROM push_outbox WHERE source_id IN (SELECT value FROM json_each(?))')
    .run(deletedIdsJson);
  if (deletedJobIds.length > 0) {
    store.db
      .prepare('DELETE FROM jobs WHERE source_revision IN (SELECT value FROM json_each(?))')
      .run(deletedIdsJson);
  }
  store.db
    .prepare(
      'DELETE FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id IN (SELECT value FROM json_each(?))'
    )
    .run(chatId, deletedIdsJson);
  pruneUnreferencedIllustrationResearch(store.db);
  store.db
    .prepare('UPDATE sources SET parent_revision=NULL WHERE id IN (SELECT value FROM json_each(?))')
    .run(deletedIdsJson);
  store.db
    .prepare('DELETE FROM sources WHERE id IN (SELECT value FROM json_each(?))')
    .run(deletedIdsJson);
  if (deletedRunIdsJson) {
    store.db
      .prepare('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))')
      .run(deletedRunIdsJson);
  }
  scrubDeletedScenesFromCheckpointsInTransaction(store, chatId, ids, retainedDescendants);
  if (headRevision !== previousHead) {
    restoreSceneCheckpointInTransaction(store, chatId, headRevision, {
      preserveAuthorNotes: true,
    });
    if (headRevision) {
      captureSceneCheckpointInTransaction(store, chatId, headRevision);
    }
  } else if (headRevision) {
    captureSceneCheckpointInTransaction(store, chatId, headRevision);
  }
  store.event(chatId, 'source.deleted', sourceId);
  store.event(chatId, 'context.updated', chatId);
  scheduleImageCleanup(store, images);
  return {
    deleted: true,
    chatId,
    sourceIds: [...ids],
    headRevision,
    settingsRevision: settingsRevision + 1,
  };
}
export function deleteScenesSync(
  store: Store,
  chatId: string,
  sourceId: string,
  rawInput: Omit<DeleteScenesInput, 'chatId' | 'sourceId'>,
  afterDelete?: (chatId: string) => void
): SceneDeletionResult {
  try {
    const input = parseInput(readerOperations.deleteScenes.input, {
      chatId,
      sourceId,
      ...rawInput,
    });
    const receiptKey = `transcript:scene-delete:${input.chatId}:${input.idempotencyKey}`;
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          chatId: input.chatId,
          sourceId: input.sourceId,
          scope: input.scope,
          expectedHead: input.expectedHeadRevision,
          expectedSettings: input.expectedSettingsRevision,
          expectedHash: input.expectedSourceHash,
          expectedHistoryHash: input.expectedHistoryHash,
          expectedVariablesRevision: input.expectedVariablesRevision,
        })
      )
      .digest('hex');
    const committed = store.transaction(() => {
      const prior = readImportReceipt<SceneDeletionResult>(store, receiptKey, digest);
      if (prior) return { replayed: true as const, result: prior };
      const selection = target(store, input.chatId, input.sourceId, 'write');
      const { chat, history, sourceHash: currentSourceHash } = selection;
      const currentHistoryHash = historyHash(history);
      const currentVariablesRevision = readChatVariables(store, input.chatId).revision;
      if (
        chat.headRevision !== input.expectedHeadRevision ||
        chat.settingsRevision !== input.expectedSettingsRevision ||
        currentSourceHash !== input.expectedSourceHash ||
        currentHistoryHash !== input.expectedHistoryHash ||
        currentVariablesRevision !== input.expectedVariablesRevision
      )
        throw new AppError(409, 'REVISION_CONFLICT');
      assertChatIdleForDeletion(store, input.chatId);
      const result = removeScenes(store, selection, input.scope);
      saveImportReceipt(store, receiptKey, digest, result);
      return { replayed: false as const, result };
    });
    if (!committed.replayed) {
      disposeNativeRisuChatSessions(input.chatId);
      afterDelete?.(input.chatId);
    }
    return committed.result;
  } catch (error) {
    throw asAppError(error);
  }
}

export async function deleteScenes(
  store: Store,
  chatId: string,
  sourceId: string,
  rawInput: Omit<DeleteScenesInput, 'chatId' | 'sourceId'>,
  afterDelete?: (chatId: string) => void
): Promise<SceneDeletionResult> {
  return deleteScenesSync(store, chatId, sourceId, rawInput, afterDelete);
}
export function sceneDeletionRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  registerEndpoint(
    app,
    readerEndpoints.readSceneDeletionImpact,
    readerOperations.readSceneDeletionImpact,
    ({ chatId, sourceId }) => sceneDeletionImpact(store, chatId, sourceId)
  );
  registerEndpoint(
    app,
    readerEndpoints.deleteScenes,
    readerOperations.deleteScenes,
    ({ chatId, sourceId, ...input }) => deleteScenes(store, chatId, sourceId, input, publish)
  );
}
