import { validateChatVariableState, type ChatVariableState } from '../../core/chat-variables.js';
import type { ProfileSnapshot } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  resolveTemplateVariableContext,
  templateVariableOrigins,
  templateVariableToggleDeclarations,
} from '../../core/template-variables.js';
import { chatVariablesPending, readChatVariables } from './chat-variables.js';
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
  snapshot: Pick<RunSnapshot, 'chatId' | 'parentRevision' | 'replacement' | 'packageStart'>,
  profile: ProfileSnapshot
): ProfileSnapshot {
  const resolved = chatVariableProfile(store, snapshot.chatId, profile);
  if (snapshot.replacement && snapshot.packageStart?.mode !== 'authored') {
    const live = readChatVariables(store, snapshot.chatId);
    const checkpoint = snapshot.parentRevision
      ? store.db
          .prepare('SELECT body FROM chat_variable_outputs WHERE source_id=?')
          .get(snapshot.parentRevision)
      : undefined;
    resolved.variableState = {
      revision: live.revision,
      values: checkpoint
        ? validateChatVariableState(JSON.parse(String(checkpoint.body))).values
        : {},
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
