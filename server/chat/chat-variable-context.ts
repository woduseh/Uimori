import { validateChatVariableState, type ChatVariableState } from '../../core/chat-variables.js';
import type { ProfileSnapshot } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  resolveTemplateVariableContext,
  templateVariableOrigins,
  templateVariableToggleDeclarations,
} from '../../core/template-variables.js';
import { chatVariablesPending, readChatVariables } from './chat-variables.js';
import { readSceneCheckpoint, ROOT_SCENE_CHECKPOINT_ID } from './scene-tree.js';
import type { Store } from '../store.js';

export function chatVariableProfile(
  store: Store,
  chatId: string,
  profile = store.product.snapshot(chatId, 'main', store.chat(chatId).headRevision)
): ProfileSnapshot {
  const state = readChatVariables(store, chatId);
  const result = { ...profile };
  if (state.revision > 0) result.variableState = state;
  else delete result.variableState;
  return result;
}

export function resolveRunVariableProfile(
  store: Store,
  snapshot: Pick<
    RunSnapshot,
    'chatId' | 'parentRevision' | 'replacement' | 'packageStart' | 'readScope'
  >,
  profile: ProfileSnapshot
): ProfileSnapshot {
  const resolved = chatVariableProfile(store, snapshot.chatId, profile);
  const isFlashback = snapshot.readScope?.mode === 'flashback';
  if ((snapshot.replacement || isFlashback) && snapshot.packageStart?.mode !== 'authored') {
    const live = readChatVariables(store, snapshot.chatId);
    const targetRevision = isFlashback
      ? (snapshot.readScope?.readThroughRevision ?? null)
      : snapshot.parentRevision;
    const parentKey = targetRevision ?? ROOT_SCENE_CHECKPOINT_ID;
    const sceneCheckpoint = readSceneCheckpoint(store, snapshot.chatId, parentKey);
    let values: Record<string, string>;
    if (sceneCheckpoint?.variableState !== undefined) {
      values = sceneCheckpoint.variableState
        ? validateChatVariableState(sceneCheckpoint.variableState).values
        : {};
    } else {
      const checkpoint = targetRevision
        ? store.db
            .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
            .get(targetRevision)
        : undefined;
      values = checkpoint
        ? validateChatVariableState(JSON.parse(String(checkpoint.body))).values
        : {};
    }
    resolved.variableState = {
      revision: live.revision,
      values,
    };
  }
  return resolved;
}

export function chatVariableView(store: Store, chatId: string, saved?: ChatVariableState) {
  const chat = store.chat(chatId);
  const state = saved ?? readChatVariables(store, chatId);
  const profile = chatVariableProfile(store, chatId);
  const defaults = resolveTemplateVariableContext(
    profile ? { ...profile, variableState: undefined } : undefined
  );
  const resolved = resolveTemplateVariableContext(
    profile ? { ...profile, ...(state.revision > 0 ? { variableState: state } : {}) } : undefined
  );
  const toggleDeclarations = templateVariableToggleDeclarations(profile);
  return {
    ...state,
    defaults: defaults.variables ?? {},
    resolved: resolved.variables ?? {},
    origins: templateVariableOrigins(profile),
    ...(Object.keys(toggleDeclarations).length > 0 ? { toggleDeclarations } : {}),
    sourceHash: chat.headRevision ? store.source(chat.headRevision).hash : null,
    pending: chatVariablesPending(store, chatId),
    ...(resolved.variableDefaultsError || defaults.variableDefaultsError
      ? {
          variableDefaultsError: resolved.variableDefaultsError ?? defaults.variableDefaultsError,
        }
      : {}),
  };
}
