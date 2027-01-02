import { describe, expect, test } from 'vitest';
import {
  profileAuxiliaryModel,
  profileAuxiliaryModelUnavailable,
  workspaceModelRef,
} from '../core/product.js';
import { resolveMainWebSearchTarget } from '../core/web-search.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { ChatTitleService } from '../server/chat/chat-title.js';
import { applyHelperSettingsUpdate } from '../server/helper/helper-settings-tools.js';
import {
  migrateLegacyAuxiliaryModelsOnce,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import { nativeScriptModel } from '../server/risu/risu-native-host.js';
import type { RunSnapshot } from '../core/types.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

function createModel(store: ReturnType<typeof createTestStore>, title: string, modelId: string) {
  const connection = store.product.connection({
    title: `${title} Provider`,
    protocol: 'fixture-sse-v1',
    endpoint: 'http://127.0.0.1:1',
    enabled: true,
  });
  return store.product.model({
    title,
    connectionId: connection.id,
    modelId,
    maxOutputTokens: 1024,
    temperature: 0.7,
    enabled: true,
  });
}

function writeLegacyWorkspace(
  store: ReturnType<typeof createTestStore>,
  legacy: Record<string, unknown>
) {
  const row = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as
    | { body?: string }
    | undefined;
  const current = row?.body
    ? (JSON.parse(row.body) as Record<string, unknown>)
    : (promptWorkspace(store) as unknown as Record<string, unknown>);
  delete current.auxiliaryModel;
  delete current.titleModel;
  delete current.contextModel;
  delete current.scriptModel;
  store.db
    .prepare(
      'INSERT INTO prompt_workspace(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body'
    )
    .run(JSON.stringify({ ...current, ...legacy }));
  store.db.prepare("DELETE FROM app_metadata WHERE key='migration:unify-auxiliary-model:v1'").run();
}

describe('auxiliary model unification and autoTitle', () => {
  test('migrates scriptModel > contextModel > titleModel into auxiliaryModel and cleans legacy keys', () => {
    const store = createTestStore();
    const titleM = createModel(store, 'Title', 'title-m');
    const contextM = createModel(store, 'Context', 'context-m');
    const scriptM = createModel(store, 'Script', 'script-m');

    writeLegacyWorkspace(store, {
      titleModel: { id: titleM.id },
      contextModel: { id: contextM.id },
      scriptModel: { id: scriptM.id },
    });

    migrateLegacyAuxiliaryModelsOnce(store);

    const ws = modelWorkspace(store);
    expect(ws.auxiliaryModel).toEqual({ id: scriptM.id });
    expect(ws).not.toHaveProperty('titleModel');
    expect(ws).not.toHaveProperty('contextModel');
    expect(ws).not.toHaveProperty('scriptModel');
    expect(chatGenerationDefaults(store.db).autoTitle).toBe(true);

    // Re-running migration is an idempotent no-op
    migrateLegacyAuxiliaryModelsOnce(store);
    expect(modelWorkspace(store).auxiliaryModel).toEqual({ id: scriptM.id });
  });

  test('preserves autoTitle=false when legacy workspace had titleModel=null with context/scriptModel set', () => {
    const store = createTestStore();
    const contextM = createModel(store, 'Context', 'context-m');

    writeLegacyWorkspace(store, {
      titleModel: null,
      contextModel: { id: contextM.id },
      scriptModel: null,
    });
    store.db.prepare("DELETE FROM app_metadata WHERE key='chat-generation-defaults'").run();

    migrateLegacyAuxiliaryModelsOnce(store);

    expect(modelWorkspace(store).auxiliaryModel).toEqual({ id: contextM.id });
    expect(chatGenerationDefaults(store.db).autoTitle).toBe(false);
  });

  test('does not overwrite an explicitly configured autoTitle during migration', () => {
    const store = createTestStore();
    const contextM = createModel(store, 'Context', 'context-m');
    const defaults = chatGenerationDefaults(store.db);
    saveChatGenerationDefaults(store, {
      ...defaults,
      autoTitle: true,
    });

    writeLegacyWorkspace(store, {
      titleModel: null,
      contextModel: { id: contextM.id },
      scriptModel: null,
    });

    migrateLegacyAuxiliaryModelsOnce(store);

    expect(modelWorkspace(store).auxiliaryModel).toEqual({ id: contextM.id });
    expect(chatGenerationDefaults(store.db).autoTitle).toBe(true);
  });

  test('updateModelWorkspace accepts legacy titleModel/contextModel/scriptModel inputs as compat aliases', () => {
    const store = createTestStore();
    const aux = createModel(store, 'Aux', 'aux-m');
    const current = modelWorkspace(store);

    const updated = updateModelWorkspace(store, {
      expectedRevision: current.revision,
      routes: current.routes,
      contextModel: { id: aux.id },
      translationPolicy: current.translationPolicy,
    });

    expect(updated.auxiliaryModel).toEqual({ id: aux.id });
    expect(workspaceModelRef(promptWorkspace(store), 'auxiliary')).toEqual({ id: aux.id });
    expect(workspaceModelRef(promptWorkspace(store), 'title')).toEqual({ id: aux.id });
    expect(workspaceModelRef(promptWorkspace(store), 'context')).toEqual({ id: aux.id });
    expect(workspaceModelRef(promptWorkspace(store), 'script')).toEqual({ id: aux.id });
  });

  test('ChatTitleService skips enrollment when autoTitle is disabled even if auxiliaryModel is configured', () => {
    const store = createTestStore();
    const aux = createModel(store, 'Aux', 'aux-m');
    const current = modelWorkspace(store);
    updateModelWorkspace(store, {
      expectedRevision: current.revision,
      routes: current.routes,
      auxiliaryModel: { id: aux.id },
      translationPolicy: current.translationPolicy,
    });

    const service = new ChatTitleService(store, {
      signal: new AbortController().signal,
      track() {},
      publish() {},
      resolveCredential: async () => undefined,
      executeCodex: async () => {
        throw new Error('unexpected codex call');
      },
    });

    const defaults = chatGenerationDefaults(store.db);
    saveChatGenerationDefaults(store, { ...defaults, autoTitle: false });

    const chatDisabled = createFixtureChat(store, '자동 제목 꺼짐');
    service.enroll(chatDisabled.id);
    const eligibleOff = store.db
      .prepare("SELECT 1 FROM events WHERE chat_id=? AND kind='chat.title.eligible'")
      .get(chatDisabled.id);
    expect(eligibleOff).toBeUndefined();

    saveChatGenerationDefaults(store, {
      ...chatGenerationDefaults(store.db),
      autoTitle: true,
    });
    const chatEnabled = createFixtureChat(store, '자동 제목 켜짐');
    service.enroll(chatEnabled.id);
    const eligibleOn = store.db
      .prepare("SELECT 1 FROM events WHERE chat_id=? AND kind='chat.title.eligible'")
      .get(chatEnabled.id);
    expect(eligibleOn).toBeDefined();
  });

  test('profileAuxiliaryModel and resolveMainWebSearchTarget handle both new auxiliaryModel and legacy snapshots', () => {
    const mainSnap = {
      id: 'm-main',
      revision: 1,
      title: 'Main',
      connectionId: 'c-main',
      modelId: 'm-main',
      maxOutputTokens: 1024,
      temperature: null,
      connection: {
        id: 'c-main',
        revision: 1,
        title: 'NoSearch',
        protocol: 'openai-chat-v1' as const,
        endpoint: 'https://example.invalid',
        enabled: true,
        catalog: [],
        catalogError: null,
      },
    };
    const auxSnap = {
      id: 'm-aux',
      revision: 1,
      title: 'Aux',
      connectionId: 'c-aux',
      modelId: 'gemini-3-flash',
      maxOutputTokens: 1024,
      temperature: null,
      connection: {
        id: 'c-aux',
        revision: 1,
        title: 'Gemini',
        protocol: 'google-gemini-v1' as const,
        endpoint: 'https://generativelanguage.googleapis.com',
        enabled: true,
        catalog: [],
        catalogError: null,
      },
    };

    expect(profileAuxiliaryModel({ auxiliaryModel: auxSnap })).toBe(auxSnap);
    expect(profileAuxiliaryModel({ scriptModel: auxSnap })).toBe(auxSnap);
    expect(profileAuxiliaryModel({ contextModel: auxSnap })).toBe(auxSnap);
    expect(profileAuxiliaryModelUnavailable({ auxiliaryModelUnavailable: true })).toBe(true);
    expect(profileAuxiliaryModelUnavailable({ contextModelUnavailable: true })).toBe(true);

    expect(
      resolveMainWebSearchTarget({
        models: { main: mainSnap },
        auxiliaryModel: auxSnap,
      })
    ).toBe(auxSnap);
    expect(
      resolveMainWebSearchTarget({
        models: { main: mainSnap },
        contextModel: auxSnap,
      })
    ).toBe(auxSnap);
  });

  test('legacy snapshots keep contextModel and scriptModel roles and unavailability flags isolated', () => {
    const makeModelSnap = (id: string) => ({
      id,
      revision: 1,
      title: id,
      connectionId: `c-${id}`,
      modelId: id,
      maxOutputTokens: 1024,
      temperature: null,
      connection: {
        id: `c-${id}`,
        revision: 1,
        title: id,
        protocol: 'openai-chat-v1' as const,
        endpoint: 'https://example.invalid',
        enabled: true,
        catalog: [],
        catalogError: null,
      },
    });
    const mainSnap = makeModelSnap('main');
    const scriptSnap = makeModelSnap('script');
    const contextSnap = makeModelSnap('context');

    // Both legacy models set: context callers get contextModel, script callers get scriptModel
    const bothProfile = {
      models: { main: mainSnap },
      scriptModel: scriptSnap,
      contextModel: contextSnap,
    };
    expect(profileAuxiliaryModel(bothProfile, 'context')).toBe(contextSnap);
    expect(profileAuxiliaryModel(bothProfile, 'script')).toBe(scriptSnap);
    expect(
      nativeScriptModel({ profile: bothProfile } as unknown as RunSnapshot, 'axLLM', 'memory')
    ).toBe(contextSnap);
    expect(
      nativeScriptModel({ profile: bothProfile } as unknown as RunSnapshot, 'axLLM', 'otherAx')
    ).toBe(scriptSnap);

    // scriptModel set + contextModelUnavailable: otherAx still works, memory is blocked
    const contextMissingProfile = {
      models: { main: mainSnap },
      scriptModel: scriptSnap,
      contextModelUnavailable: true as const,
    };
    expect(profileAuxiliaryModelUnavailable(contextMissingProfile, 'script')).toBe(false);
    expect(profileAuxiliaryModelUnavailable(contextMissingProfile, 'context')).toBe(true);
    expect(
      nativeScriptModel(
        { profile: contextMissingProfile } as unknown as RunSnapshot,
        'axLLM',
        'otherAx'
      )
    ).toBe(scriptSnap);
    expect(
      nativeScriptModel(
        { profile: contextMissingProfile } as unknown as RunSnapshot,
        'axLLM',
        'memory'
      )
    ).toBeUndefined();

    // contextModel set + scriptModelUnavailable: memory still works, otherAx is blocked
    const scriptMissingProfile = {
      models: { main: mainSnap },
      contextModel: contextSnap,
      scriptModelUnavailable: true as const,
    };
    expect(profileAuxiliaryModelUnavailable(scriptMissingProfile, 'context')).toBe(false);
    expect(profileAuxiliaryModelUnavailable(scriptMissingProfile, 'script')).toBe(true);
    expect(
      nativeScriptModel(
        { profile: scriptMissingProfile } as unknown as RunSnapshot,
        'axLLM',
        'memory'
      )
    ).toBe(contextSnap);
    expect(
      nativeScriptModel(
        { profile: scriptMissingProfile } as unknown as RunSnapshot,
        'axLLM',
        'otherAx'
      )
    ).toBeUndefined();
  });

  test('MCP batch settings update coalesces conflicting legacy auxiliary aliases by priority', () => {
    const store = createTestStore();
    const ctxModel = createModel(store, 'Context', 'ctx-1');
    const rev = promptWorkspace(store).revision;

    applyHelperSettingsUpdate(store, {
      updates: [
        { setting: 'global.contextModel', expectedRevision: rev, value: ctxModel.id },
        { setting: 'global.titleModel', expectedRevision: rev, value: null },
      ],
    });

    expect(modelWorkspace(store).auxiliaryModel).toEqual({ id: ctxModel.id });
  });
});
