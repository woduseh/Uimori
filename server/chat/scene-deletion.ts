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
import { CONTEXT_JOB_SCENE_DELETED } from '../../core/context-plan.js';
import type { MessageChanges } from '../../core/message-changes.js';
import { assertChatIdleForDeletion } from './chat-deletion.js';
import { readImportReceipt, saveImportReceipt } from '../library/import-operations.js';
import { settleSnapshot } from '../execution/execution-snapshot.js';
import { pruneUnreferencedIllustrationResearch } from '../execution/execution-retention.js';
import { detachAttemptUsage } from '../providers/usage-accounting.js';
import { imageDataHashes, scheduleImageCleanup } from '../db/unused-data.js';
import { readChatVariables } from './chat-variables.js';
import { restoreSceneCheckpointInTransaction } from './scene-tree.js';
import { disposeNativeRisuChatSessions } from '../risu/risu-native-lua-session.js';
import {
  forgetHelperConfirmationTargets,
  redactHelperArgumentPreviews,
} from '../helper/helper-argument-retention.js';
import { AppError, asAppError } from '../app-errors.js';

type SceneRemoval = {
  readonly chatId: string;
  readonly sourceId: string;
  readonly removed: readonly string[];
  readonly headRevision: string | null;
  readonly settingsRevision: number;
};

function target(store: Store, chatId: string, sourceId: string, mode: 'read' | 'write') {
  const chat = mode === 'read' ? store.chat(chatId) : store.writableChat(chatId),
    history = store.history(chat.headRevision);
  const index = history.findIndex((source) => source.revision === sourceId);
  if (index < 0 || store.sourceMetadata(sourceId).chatId !== chatId)
    throw mode === 'read'
      ? new AppError(404, 'LIBRARY_ITEM_DELETED')
      : new AppError(409, 'REVISION_CONFLICT');
  return { chat, history, index };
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
function collectSubtreeSourceIds(store: Store, chatId: string, rootId: string): string[] {
  const rows = store.db
    .prepare('SELECT id, parent_revision AS parentRevision FROM sources WHERE chat_id=?')
    .all(chatId) as { id: string; parentRevision: string | null }[];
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
  return {
    sourceId,
    onlyCount: 1,
    followingCount: following.size,
    orphanNoteCount: {
      only: notes.filter((note) => note.atRevision === sourceId).length,
      following: notes.filter((note) => note.atRevision && following.has(note.atRevision)).length,
    },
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
function removeScenes(
  store: Store,
  { chatId, sourceId, removed, headRevision: previousHead, settingsRevision }: SceneRemoval
): SceneDeletionResult {
  const ids = new Set(removed);
  removeDeletedContinuityScenes(store, chatId, ids);
  const sources = store.db
    .prepare('SELECT id,run_id,parent_revision,text FROM sources WHERE chat_id=?')
    .all(chatId);
  const parents = new Map(
    sources.map((row) => [String(row.id), row.parent_revision as string | null])
  );
  const survivor = (id: string | null): string | null => {
    while (id && ids.has(id)) id = parents.get(id) ?? null;
    return id;
  };
  for (const id of ids) {
    if (
      store.db
        .prepare('SELECT 1 FROM sources WHERE chat_id!=? AND parent_revision=?')
        .get(chatId, id) ||
      store.db.prepare('SELECT 1 FROM chats WHERE id!=? AND head_revision=?').get(chatId, id) ||
      store.db.prepare('SELECT 1 FROM runs WHERE chat_id!=? AND parent_revision=?').get(chatId, id)
    )
      throw new AppError(409, 'SCENE_DELETE_REFERENCED');
  }
  const runIds = new Set(
    sources.filter((row) => ids.has(String(row.id))).map((row) => String(row.run_id))
  );
  const dependsOnDeleted = (revision: string | null) => {
    while (revision) {
      if (ids.has(revision)) return true;
      revision = parents.get(revision) ?? null;
    }
    return false;
  };
  for (const source of sources) {
    if (ids.has(String(source.id)) || !dependsOnDeleted(source.parent_revision as string | null))
      continue;
    store.db.prepare('DELETE FROM execution_tool_diagnostics WHERE run_id=?').run(source.run_id);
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
      store.db
        .prepare('UPDATE sources SET parent_revision=? WHERE id=?')
        .run(survivor(String(row.parent_revision)), row.id);
  }
  const attemptIds = new Set<string>();
  for (const row of store.db
    .prepare('SELECT id,snapshot,status,parent_revision FROM runs WHERE chat_id=?')
    .all(chatId)) {
    const id = String(row.id),
      original = JSON.parse(String(row.snapshot)) as RunSnapshot;
    if (runIds.has(id)) {
      rememberImages(row.snapshot);
      continue;
    }
    if (!refersToDeleted(original, ids) && !ids.has(String(row.parent_revision))) continue;
    store.db.prepare('DELETE FROM execution_tool_diagnostics WHERE run_id=?').run(id);
    let snapshot =
      original.settled && row.status === 'completed' ? { ...original } : settleSnapshot(original);
    snapshot.parentRevision = survivor(snapshot.parentRevision);
    if (snapshot.replacement && ids.has(snapshot.replacement.sourceRevision))
      delete snapshot.replacement;
    const changes = cleanChanges(original.messageChanges, ids);
    if (changes) snapshot.messageChanges = changes;
    if (row.status !== 'completed') snapshot = { ...snapshot, invalidatedBySceneDeletion: true };
    store.db
      .prepare(
        "UPDATE runs SET parent_revision=?,snapshot=?,partial_text=CASE WHEN status='completed' THEN partial_text ELSE NULL END WHERE id=?"
      )
      .run(survivor(row.parent_revision as string | null), JSON.stringify(snapshot), id);
    if (row.status !== 'completed') {
      store.db.prepare('DELETE FROM model_inputs WHERE run_id=?').run(id);
      store.db.prepare('DELETE FROM tool_events WHERE run_id=?').run(id);
      store.db.prepare('UPDATE anthropic_batches SET result=NULL WHERE run_id=?').run(id);
      for (const attempt of store.db.prepare('SELECT id FROM attempts WHERE run_id=?').all(id))
        attemptIds.add(String(attempt.id));
    }
  }
  redactHelperArgumentPreviews(store.db, chatId, ids, '[arguments removed after scene deletion]');
  forgetHelperConfirmationTargets(
    store.db,
    [...ids].map((id) => ({ kind: 'scene', id }))
  );
  for (const task of store.db
    .prepare(
      'SELECT t.id,t.snapshot FROM helper_tasks t JOIN helper_conversations c ON c.id=t.conversation_id WHERE c.chat_id=?'
    )
    .all(chatId)) {
    const snapshot = JSON.parse(String(task.snapshot));
    if (!refersToDeleted(snapshot, ids)) continue;
    for (const key of ['writing', 'selection', 'editor', 'outline', 'contextModel', 'references'])
      delete snapshot[key];
    snapshot.history = [];
    snapshot.invalidatedBySceneDeletion = true;
    store.db
      .prepare('UPDATE helper_tasks SET snapshot=? WHERE id=?')
      .run(JSON.stringify(snapshot), task.id);
  }
  const headRevision = survivor(previousHead);
  store.db
    .prepare('UPDATE chats SET head_revision=?,settings_revision=settings_revision+1 WHERE id=?')
    .run(headRevision, chatId);
  const reanchorHash = (revision: string | null) => (revision ? store.source(revision).hash : null);
  for (const row of store.db
    .prepare('SELECT id,entry FROM author_notes WHERE chat_id=?')
    .all(chatId)) {
    const note = JSON.parse(String(row.entry)) as {
      atRevision?: string | null;
      atHash?: string | null;
    };
    if (!note.atRevision || !ids.has(note.atRevision)) continue;
    const nextRevision = survivor(note.atRevision);
    note.atRevision = nextRevision;
    note.atHash = reanchorHash(nextRevision);
    store.db
      .prepare('UPDATE author_notes SET entry=? WHERE id=?')
      .run(JSON.stringify(note), row.id);
  }
  for (const row of store.db
    .prepare('SELECT id,body FROM chat_lore_overrides WHERE chat_id=?')
    .all(chatId)) {
    const entry = JSON.parse(String(row.body)) as {
      atSource?: string | null;
      atHash?: string | null;
    };
    if (!entry.atSource || !ids.has(entry.atSource)) continue;
    const nextSource = survivor(entry.atSource);
    entry.atSource = nextSource;
    entry.atHash = reanchorHash(nextSource);
    store.db
      .prepare('UPDATE chat_lore_overrides SET body=? WHERE id=?')
      .run(JSON.stringify(entry), row.id);
  }
  store.db.prepare('UPDATE context_heads SET revision=revision+1 WHERE chat_id=?').run(chatId);
  store.db.prepare('DELETE FROM chat_lore_state WHERE chat_id=?').run(chatId);
  store.db
    .prepare(
      "UPDATE context_jobs SET snapshot=NULL,error=CASE WHEN status='completed' THEN error ELSE ? END WHERE chat_id=?"
    )
    .run(CONTEXT_JOB_SCENE_DELETED, chatId);
  for (const id of ids) {
    for (const row of store.db.prepare('SELECT text FROM source_edits WHERE source_id=?').all(id))
      rememberImages(row.text);
    const jobs = store.db.prepare('SELECT id,input FROM jobs WHERE source_revision=?').all(id);
    for (const job of jobs) {
      rememberImages(job.input);
      for (const row of store.db
        .prepare('SELECT result FROM job_results WHERE job_id=?')
        .all(job.id))
        rememberImages(row.result);
      for (const attempt of store.db.prepare('SELECT id FROM attempts WHERE job_id=?').all(job.id))
        attemptIds.add(String(attempt.id));
      store.db.prepare('DELETE FROM job_results WHERE job_id=?').run(job.id);
    }
    for (const job of store.db
      .prepare('SELECT id,input,diagnostic FROM illustration_jobs WHERE source_revision=?')
      .all(id)) {
      rememberImages(job.input);
      const diagnostic = job.diagnostic ? JSON.parse(String(job.diagnostic)) : {};
      for (const attempt of diagnostic.attempts ?? [])
        if (
          typeof attempt === 'string' &&
          store.db
            .prepare("SELECT 1 FROM attempts WHERE id=? AND chat_id=? AND role='illustration'")
            .get(attempt, chatId)
        )
          attemptIds.add(attempt);
      for (const image of store.db
        .prepare('SELECT hash FROM illustration_images WHERE job_id=?')
        .all(job.id))
        images.add(String(image.hash));
      store.db.prepare('DELETE FROM illustration_images WHERE job_id=?').run(job.id);
      store.db.prepare('DELETE FROM illustration_jobs WHERE id=?').run(job.id);
    }
    store.db
      .prepare(
        'UPDATE outline_nodes SET command_id=NULL,revision=revision+1 WHERE command_id IN (SELECT id FROM scene_commands WHERE source_revision=?)'
      )
      .run(id);
    store.db.prepare('DELETE FROM scene_commands WHERE source_revision=?').run(id);
    store.db.prepare('DELETE FROM source_edits WHERE source_id=?').run(id);
    store.db.prepare('DELETE FROM chat_variable_outputs WHERE source_id=?').run(id);
  }
  for (const id of runIds) {
    store.db
      .prepare(
        'UPDATE outline_nodes SET command_id=NULL,revision=revision+1 WHERE command_id IN (SELECT id FROM scene_commands WHERE run_id=?)'
      )
      .run(id);
    store.db.prepare('DELETE FROM scene_commands WHERE run_id=?').run(id);
    for (const attempt of store.db.prepare('SELECT id FROM attempts WHERE run_id=?').all(id))
      attemptIds.add(String(attempt.id));
    for (const table of ['anthropic_batches', 'model_inputs', 'tool_events'])
      store.db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(id);
  }
  detachAttemptUsage(store.db, [...attemptIds]);
  for (const id of ids) {
    store.db.prepare('DELETE FROM push_outbox WHERE source_id=?').run(id);
    store.db.prepare('DELETE FROM jobs WHERE source_revision=?').run(id);
    store.db
      .prepare('DELETE FROM app_metadata WHERE key=? OR key LIKE ?')
      .run(`scene-checkpoint:${chatId}:${id}`, `translation-progress:${chatId}:${id}:%`);
  }
  pruneUnreferencedIllustrationResearch(store.db);
  for (const id of [...removed].reverse())
    store.db.prepare('DELETE FROM sources WHERE id=?').run(id);
  for (const id of runIds) store.db.prepare('DELETE FROM runs WHERE id=?').run(id);
  if (headRevision !== previousHead) {
    restoreSceneCheckpointInTransaction(store, chatId, headRevision);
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
export async function deleteScenes(
  store: Store,
  chatId: string,
  sourceId: string,
  rawInput: Omit<DeleteScenesInput, 'chatId' | 'sourceId'>,
  afterDelete?: (chatId: string) => void
): Promise<SceneDeletionResult> {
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
      const { chat, history } = target(store, input.chatId, input.sourceId, 'write');
      const currentSourceHash = store.sourceMetadata(input.sourceId).hash;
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
      const fromSource = collectSubtreeSourceIds(store, input.chatId, input.sourceId);
      const result = removeScenes(store, {
        chatId: input.chatId,
        sourceId: input.sourceId,
        removed: input.scope === 'only' ? [input.sourceId] : fromSource,
        headRevision: chat.headRevision,
        settingsRevision: chat.settingsRevision,
      });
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
