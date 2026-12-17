import { isDeepStrictEqual } from 'node:util';
import type { ChatVariableCommand, ChatVariableView, WriteVariablesInput } from '#contracts';
import {
  CHAT_VARIABLE_LIMITS,
  validateChatVariableState,
  validateChatVariableValues,
  type ChatVariableState,
} from '../../core/chat-variables.js';
import { AppError, assertRevision } from '../app-errors.js';
import { canonicalPayloadHash, jsonPayloadHash } from '../json-hash.js';
import { HttpError } from '../request-validation.js';
import { readRunState } from '../execution/run-projections.js';
import type { Store } from '../store.js';
import { captureSceneCheckpointInTransaction, ROOT_SCENE_CHECKPOINT_ID } from './scene-tree.js';

export type { ChatVariableCommand };

export function readChatVariables(store: Store, chatId: string): ChatVariableState {
  store.chat(chatId);
  const row = store.db
    .prepare('SELECT revision,values_json FROM chat_variable_states WHERE chat_id=?')
    .get(chatId);
  return row
    ? validateChatVariableState({
        revision: row.revision,
        values: JSON.parse(String(row.values_json)),
      })
    : { revision: 0, values: {} };
}

export function chatVariablesPending(store: Store, chatId: string): boolean {
  return !!store.db
    .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
    .get(chatId);
}

function writeChatVariableStateRow(
  store: Store,
  chatId: string,
  revision: number,
  values: Record<string, string>,
  syncHeadCheckpoint = true
): ChatVariableState {
  const result = { revision, values: validateChatVariableValues(values) };
  store.db
    .prepare(
      'INSERT INTO chat_variable_states(chat_id,revision,values_json) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,values_json=excluded.values_json'
    )
    .run(chatId, result.revision, JSON.stringify(result.values));
  if (syncHeadCheckpoint) {
    const headRow = store.db
      .prepare('SELECT head_revision AS headRevision FROM chats WHERE id=?')
      .get(chatId) as { headRevision: string | null } | undefined;
    captureSceneCheckpointInTransaction(
      store,
      chatId,
      headRow?.headRevision ?? ROOT_SCENE_CHECKPOINT_ID
    );
  }
  store.event(chatId, 'chat.variables.changed', chatId);
  return result;
}

function validateMergedVariables(values: Record<string, string>): Record<string, string> {
  try {
    return validateChatVariableValues(values);
  } catch {
    const error = new AppError(400, 'INVALID_REQUEST');
    error.message = `INVALID_REQUEST: At most ${CHAT_VARIABLE_LIMITS.maxEntries} variables, ${CHAT_VARIABLE_LIMITS.maxValueChars} characters per value and ${CHAT_VARIABLE_LIMITS.maxTotalChars} in total.`;
    throw error;
  }
}

export function updateChatVariables(
  store: Store,
  input: WriteVariablesInput,
  viewFor: (chatId: string, saved?: ChatVariableState) => ChatVariableView
): { view: ChatVariableView; changed: boolean; replayed: boolean } {
  const { chatId, ...command } = input;
  const payloadHash = canonicalPayloadHash(command);
  return store.transaction(() => {
    const prior = store.db
      .prepare(
        'SELECT payload_hash,revision FROM chat_variable_journal WHERE chat_id=? AND request_key=?'
      )
      .get(chatId, input.idempotencyKey);
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new HttpError(409, 'CHAT_VARIABLE_IDEMPOTENCY_CONFLICT');
      return { view: viewFor(chatId), changed: false, replayed: true };
    }
    const chat = store.writableChat(chatId);
    if (chatVariablesPending(store, chatId)) throw new HttpError(409, 'CHAT_VARIABLE_CHAT_BUSY');
    const current = readChatVariables(store, chatId);
    assertRevision(current.revision, input.expectedRevision);
    const source = chat.headRevision ? store.source(chat.headRevision) : null;
    if (source && source.chatId !== chatId) throw new HttpError(400, 'CHAT_VARIABLE_SOURCE_OWNER');
    if ((source?.hash ?? null) !== input.expectedSourceHash)
      throw new AppError(409, 'REVISION_CONFLICT');
    let saved: ChatVariableState;
    if ('values' in input) {
      saved = writeChatVariableStateRow(
        store,
        chatId,
        current.revision + 1,
        validateMergedVariables(input.values)
      );
    } else {
      const next: Record<string, string> = { ...current.values, ...(input.set ?? {}) };
      for (const name of input.unset ?? []) delete next[name];
      const validated = validateMergedVariables(next);
      saved = isDeepStrictEqual(validated, current.values)
        ? current
        : writeChatVariableStateRow(store, chatId, current.revision + 1, validated);
    }
    store.db
      .prepare(
        'INSERT INTO chat_variable_journal(chat_id,request_key,payload_hash,revision,created_at) VALUES(?,?,?,?,?)'
      )
      .run(chatId, input.idempotencyKey, payloadHash, saved.revision, new Date().toISOString());
    return {
      view: viewFor(chatId, saved),
      changed: saved.revision !== current.revision,
      replayed: false,
    };
  });
}

function applyChatVariablesInTransaction(
  store: Store,
  chatId: string,
  command: ChatVariableCommand,
  checkActivity: boolean,
  syncHeadCheckpoint = true
): ChatVariableState {
  if (!store.db.isTransaction) throw new Error('CHAT_VARIABLE_TRANSACTION_REQUIRED');
  const chat = store.writableChat(chatId);
  const payloadHash = jsonPayloadHash(command);
  const receipt = store.db
    .prepare('SELECT payload_hash FROM chat_variable_journal WHERE chat_id=? AND request_key=?')
    .get(chatId, command.idempotencyKey);
  if (receipt) {
    if (receipt.payload_hash !== payloadHash)
      throw new HttpError(409, 'CHAT_VARIABLE_IDEMPOTENCY_CONFLICT');
    return readChatVariables(store, chatId);
  }
  if (checkActivity && chatVariablesPending(store, chatId))
    throw new HttpError(409, 'CHAT_VARIABLE_CHAT_BUSY');
  const current = readChatVariables(store, chatId);
  if (current.revision !== command.expectedRevision) throw new AppError(409, 'REVISION_CONFLICT');
  const source = chat.headRevision ? store.source(chat.headRevision) : null;
  if (source && source.chatId !== chatId) throw new HttpError(400, 'CHAT_VARIABLE_SOURCE_OWNER');
  if ((source?.hash ?? null) !== command.expectedSourceHash)
    throw new AppError(409, 'REVISION_CONFLICT');
  const result = writeChatVariableStateRow(
    store,
    chatId,
    current.revision + 1,
    command.values,
    syncHeadCheckpoint
  );
  store.db
    .prepare(
      'INSERT INTO chat_variable_journal(chat_id,request_key,payload_hash,revision,created_at) VALUES(?,?,?,?,?)'
    )
    .run(chatId, command.idempotencyKey, payloadHash, result.revision, new Date().toISOString());
  return result;
}

export function writeChatVariables(
  store: Store,
  chatId: string,
  command: ChatVariableCommand
): ChatVariableState {
  return store.transaction(() => applyChatVariablesInTransaction(store, chatId, command, true));
}

export function writeChatVariablesInTransaction(
  store: Store,
  chatId: string,
  command: ChatVariableCommand,
  syncHeadCheckpoint = true
): ChatVariableState {
  return applyChatVariablesInTransaction(store, chatId, command, false, syncHeadCheckpoint);
}

export function mergeStoryUiVariablesInTransaction(
  store: Store,
  chatId: string,
  expectedSourceId: string,
  expectedSourceHash: string,
  updates: Record<string, string>,
  checkActivity = true
): { state: ChatVariableState; changed: boolean } {
  if (!store.db.isTransaction) throw new Error('CHAT_VARIABLE_TRANSACTION_REQUIRED');
  const chat = store.writableChat(chatId);
  if (chat.headRevision !== expectedSourceId) throw new AppError(409, 'STORY_UI_STALE_SOURCE');
  const source = store.source(expectedSourceId);
  if (source.chatId !== chatId || source.hash !== expectedSourceHash)
    throw new AppError(409, 'STORY_UI_STALE_SOURCE');
  if (checkActivity && chatVariablesPending(store, chatId))
    throw new HttpError(409, 'CHAT_VARIABLE_CHAT_BUSY');
  const current = readChatVariables(store, chatId);
  const entries = Object.entries(updates);
  if (!entries.length) return { state: current, changed: false };
  const merged = validateMergedVariables({ ...current.values, ...updates });
  if (isDeepStrictEqual(merged, current.values)) return { state: current, changed: false };
  const saved = writeChatVariableStateRow(store, chatId, current.revision + 1, merged);
  return { state: saved, changed: true };
}

export function checkpointChatVariablesInTransaction(
  store: Store,
  sourceId: string,
  chatId: string
): void {
  if (!store.db.isTransaction) throw new Error('CHAT_VARIABLE_TRANSACTION_REQUIRED');
  store.chat(chatId);
  const source = store.sourceOriginal(sourceId);
  if (
    source.chatId !== chatId ||
    (source.runId !== null && readRunState(store, source.runId).chatId !== chatId)
  )
    throw new HttpError(400, 'CHAT_VARIABLE_SOURCE_OWNER');
  if (store.db.prepare('SELECT 1 FROM chat_variable_outputs WHERE source_id=?').get(sourceId))
    return;
  const state = readChatVariables(store, chatId);
  if (state.revision === 0) return;
  store.db
    .prepare('INSERT INTO chat_variable_outputs(source_id,body) VALUES(?,?)')
    .run(sourceId, JSON.stringify(state));
}
