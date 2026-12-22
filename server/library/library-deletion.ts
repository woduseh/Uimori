import { removeIllustrationPresetScope } from '../illustration/illustration-presets.js';
import { removeThemeScope } from './themes.js';
import { scheduleImageCleanup } from '../db/unused-data.js';
import { type DeleteLibraryItem, deletionEndpoints, type Endpoint } from '#contracts';
import { deletionOperations } from '#contracts/operations';
import { AppError } from '../app-errors.js';
import { registerEndpoint } from '../endpoint.js';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../store.js';
import { promptWorkspace, savePromptWorkspace } from './prompt-workspace.js';
import { recordPromptWorkspaceUpdate } from './prompt-workspace-events.js';
import { clearChatRefusalFallbackIfHidden } from '../chat/chat-generation-defaults.js';
import { clearTranslationRefusalFallbackIfHidden } from '../execution/auto-translation-defaults.js';

export type LibraryKind =
  | 'content'
  | 'prompt-preset'
  | 'prompt-combination'
  | 'connection'
  | 'model';
export function deleteLibraryItem(
  store: Store,
  kind: LibraryKind,
  id: string,
  { expectedRevision }: Pick<DeleteLibraryItem, 'expectedRevision'>
) {
  return store.transaction(() => {
    store.product.editable(kind, id, expectedRevision);
    if (kind === 'prompt-preset') {
      const workspace = promptWorkspace(store);
      if (workspace.main.presetId === id || workspace.translation.presetId === id)
        throw new AppError(409, 'LIBRARY_PROMPT_IN_USE');
    }
    if (kind === 'connection') {
      store.db
        .prepare(`UPDATE provider_settings SET revision=revision+1,
        body=json_set(body,'$.enabled',json('false'),'$.revision',revision+1)
        WHERE kind='connection' AND id=?`)
        .run(id);
      store.db
        .prepare(`INSERT OR IGNORE INTO library_hidden(kind,id)
        SELECT 'model',id FROM provider_settings WHERE kind='model' AND json_extract(body,'$.connectionId')=?`)
        .run(id);
    }
    store.db.prepare('INSERT INTO library_hidden(kind,id) VALUES(?,?)').run(kind, id);
    if (kind === 'model' || kind === 'connection') {
      // Intentionally keep helper/context/script/judgment selections pointing at the hidden target
      // so those roles fail explicitly instead of silently redirecting paid calls.
      const workspace = promptWorkspace(store);
      let changed = false;
      if (workspace.titleModel && store.product.isHidden('model', workspace.titleModel.id)) {
        workspace.titleModel = null;
        changed = true;
      }
      for (const role of ['main', 'translation'] as const) {
        const selected = workspace.modelRoutes[role];
        if (selected && store.product.isHidden('model', selected.id)) {
          workspace.modelRoutes[role] = null;
          changed = true;
        }
      }
      if (changed) {
        workspace.revision++;
        savePromptWorkspace(store, workspace);
        recordPromptWorkspaceUpdate(store.db);
      }
      clearChatRefusalFallbackIfHidden(store);
      clearTranslationRefusalFallbackIfHidden(store);
    }
    if (kind === 'content') {
      removeIllustrationPresetScope(store, 'bot', id);
      removeThemeScope(store, 'bot', id);
      store.db.prepare('DELETE FROM bot_defaults WHERE bot_id=?').run(id);
    }
    store.libraryOrganization.remove(kind, id);
    scheduleImageCleanup(store);
    if (kind === 'content') {
      store.invalidated('resources:content');
      store.invalidated('resources:archive');
    } else if (kind === 'prompt-preset') {
      store.invalidated('resources:prompt-preset');
    } else if (kind === 'prompt-combination') {
      store.invalidated('resources:prompt-combination');
    }
    if (kind === 'model' || kind === 'connection') store.invalidated('models');
    return { deleted: true as const, id };
  });
}

export function libraryDeletionRoutes(app: FastifyInstance, store: Store) {
  const routes: [LibraryKind, Endpoint<typeof deletionOperations.deleteLibraryItem>][] = [
    ['content', deletionEndpoints.deleteContent],
    ['prompt-preset', deletionEndpoints.deletePromptPreset],
    ['prompt-combination', deletionEndpoints.deletePromptCombination],
    ['connection', deletionEndpoints.deleteConnection],
    ['model', deletionEndpoints.deleteModelPreset],
  ];
  for (const [kind, endpoint] of routes)
    registerEndpoint(app, endpoint, deletionOperations.deleteLibraryItem, (input) =>
      deleteLibraryItem(store, kind, input.id, input)
    );
}
