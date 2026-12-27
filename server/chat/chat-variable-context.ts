import type { ChatVariableState } from '../../core/chat-variables.js';
import type { ProfileSnapshot } from '../../core/product.js';
import type { RunSnapshot } from '../../core/types.js';
import {
  resolveTemplateVariableContext,
  templateVariableOrigins,
  templateVariableToggleDeclarations,
} from '../../core/template-variables.js';
import { chatVariablesPending, readChatVariables } from './chat-variables.js';
import { readVariableCheckpointState } from './scene-tree.js';
import { resolveFlashbackReadScope } from '../execution/flashback-scope.js';
import type { Store } from '../store.js';

export function chatVariableProfile(
  store: Store,
  chatId: string,
  profile = store.profiles.snapshot(chatId, 'main', store.chat(chatId).headRevision)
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
    'chatId' | 'parentRevision' | 'replacement' | 'packageStart' | 'readScope' | 'capturedSources'
  >,
  profile: ProfileSnapshot
): ProfileSnapshot {
  const resolved = chatVariableProfile(store, snapshot.chatId, profile);
  const isFlashback = snapshot.readScope?.mode === 'flashback';
  if ((snapshot.replacement || isFlashback) && snapshot.packageStart?.mode !== 'authored') {
    const targetRevision = isFlashback
      ? resolveFlashbackReadScope(store, snapshot.chatId, snapshot.readScope!, {
          capturedSources: snapshot.capturedSources,
        }).readThroughRevision
      : snapshot.parentRevision;
    resolved.variableState = readVariableCheckpointState(store, snapshot.chatId, targetRevision);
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
