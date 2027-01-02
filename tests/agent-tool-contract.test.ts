import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { ProviderRequest } from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import type { ModelPreset, PromptPreset } from '../core/product.js';
import { splitSource } from '../core/source-blocks.js';
import { DEFAULT_ILLUSTRATION_PRESET_ID } from '../core/illustration-presets.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { validateModelPricing } from '../core/model-pricing.js';
import * as textTokens from '../core/text-tokens.js';
import { editableResource } from '../core/resource-editing.js';
import { createAcpToolServices } from '../server/acp/internal-mcp.js';
import { evaluateAcpPermission } from '../server/acp/permission-gate.js';
import { previewChatBulkReplace } from '../server/chat/bulk-replace.js';
import { createChat } from '../server/chat/chat-creation.js';
import { readHelperOptions } from '../server/chat/chat-options.js';
import type { TaskQueuePort } from '../server/execution/task-runtime.js';
import {
  evalFlag,
  parseToolArgs,
  type AnyAgentToolDef,
} from '../server/helper/agent-action-types.js';
import { updateAgentPermissions } from '../server/helper/agent-permissions.js';
import {
  AGENT_TOOL_REGISTRY,
  AGENT_TOOL_SPECS,
  findAgentTool,
  findAgentToolSpec,
  isAgentToolDelete,
} from '../server/helper/agent-tools.js';
import { savePromptCombinationDirect } from '../server/helper/helper-prompt-combination-tools.js';
import { smallerHelperRead } from '../server/helper/helper-read-shrinking.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { sha256Hex } from '../core/sha256.js';
import { executeAcpMcpTool, executeMcpTool } from '../server/helper/mcp-tools.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  upsertEpistemicHolder,
} from '../server/library/narrative-graph-store.js';
import { applyWorkspacePromptPreset, promptWorkspace } from '../server/library/prompt-workspace.js';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';

type Fixture = {
  store: Store;
  chatId: string;
  botId: string;
  runId: string;
  sceneId: string;
  sceneHash: string;
  connectionId: string;
  modelId: string;
  presetId: string;
  entityAId: string;
  entityBId: string;
  relationId: string;
  voiceSeedId: string;
  epistemicId: string;
};

type Args = Record<string, unknown>;

type Example = {
  args: (fx: Fixture) => Args;
  expect?: string;
};

type Outcome = { code: string | null; retryMode?: string; error?: unknown; value?: unknown };

type FixtureIds = Omit<Fixture, 'store'>;

const stores: Store[] = [];
let templateDir = '';
let templateDbPath = '';
let templateIds!: FixtureIds;
let sharedReadFx!: Fixture;
let fixtureSeq = 0;

const MUTATING_EXAMPLE_ARGS = new Set([
  'resource_save.undo',
  'resource_save.delete',
  'chat_manage.delete',
  'story_edit.merge',
  'context_notes.summary_edit',
  'context_notes.work_controls_update',
  'settings_manage.combination_update',
  'settings_manage.combination_apply',
  'settings_manage.combination_delete',
  'settings_manage.model_pricing_backfill',
]);

beforeAll(() => {
  templateDir = mkdtempSync(join(tmpdir(), 'uimori-tool-contract-tpl-'));
  templateDbPath = join(templateDir, 'template.sqlite');
  const store = new Store(templateDbPath);
  const bot = store.product.content(fixtureBotInput('Contract Bot', 'Mira keeps the lighthouse.'));
  const entityA = createEntity(store, bot.id, {
    slug: 'mira',
    kind: 'character',
    name: 'Mira',
    summaryMd: 'Lighthouse keeper',
  }).entity;
  const entityB = createEntity(store, bot.id, {
    slug: 'jonah',
    kind: 'character',
    name: 'Jonah',
    summaryMd: 'Harbor watchman',
  }).entity;
  const relation = createRelation(store, bot.id, {
    fromEntityId: entityA.id,
    toEntityId: entityB.id,
    relationKind: 'ally',
    direction: 'mutual',
    summaryMd: 'Shares night watch',
  }).relation;
  const voiceSeed = createVoiceSeed(store, bot.id, {
    entityId: entityA.id,
    title: 'Calm greeting',
    channel: 'dialogue',
    textMd: '“등대 불빛이 아직 꺼지지 않았어요.”',
  }).voiceSeed;
  const epistemic = createEpistemic(store, bot.id, {
    slug: 'hidden-ledger',
    subjectEntityId: entityA.id,
    title: 'Hidden ledger',
    truthMd: 'Mira hid the harbor manifest inside the lantern housing.',
    disclosurePolicy: 'strict',
  }).epistemic;
  upsertEpistemicHolder(store, bot.id, epistemic.id, entityB.id, {
    state: 'unaware',
    perceivedMd: 'Jonah assumes the manifest was lost at sea.',
  });
  updateAgentPermissions(store, { helperConfirmPaidGeneration: true });
  const chat = createFixtureChat(store, 'Contract Harbor', { botId: bot.id });
  const { runId, source } = seedScene(
    store,
    chat.id,
    'Mira opened the lighthouse door at dawn. Mira waited.'
  );
  const connection = store.product.connection({
    title: 'Contract Vertex',
    protocol: 'vertex-gemini-v1',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/contract/locations/global/publishers/google/models',
    credentialRef: 'CONTRACT_KEY_REF',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Contract writer',
    connectionId: connection.id,
    modelId: 'gemini-4-carbon',
    maxOutputTokens: 1024,
    temperature: null,
  }) as ModelPreset;
  const program = createDefaultRisuPrompt('Contract system prompt.');
  program.nativeRisuPreset.preset.customPromptTemplateToggle = 'tone=Tone=select=plain,vivid';
  const preset = store.product.promptPreset({
    title: 'Contract preset',
    role: 'main',
    program,
    values: { tone: '0' },
  }) as PromptPreset;
  applyWorkspacePromptPreset(store, {
    role: 'main',
    presetId: preset.id,
    expectedRevision: promptWorkspace(store).revision,
  });
  updateAgentPermissions(store, { mcpAllowDelete: true, mcpAllowPaidGeneration: true });
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
  templateIds = {
    chatId: chat.id,
    botId: bot.id,
    runId,
    sceneId: source.id,
    sceneHash: source.hash,
    connectionId: connection.id,
    modelId: model.id,
    presetId: preset.id,
    entityAId: entityA.id,
    entityBId: entityB.id,
    relationId: relation.id,
    voiceSeedId: voiceSeed.id,
    epistemicId: epistemic.id,
  };
  const readPath = join(templateDir, 'read.sqlite');
  copyFileSync(templateDbPath, readPath);
  const readStore = new Store(readPath);
  readStore.db.exec('PRAGMA query_only = ON');
  sharedReadFx = { store: readStore, ...templateIds };
});

afterAll(() => {
  if (sharedReadFx) {
    sharedReadFx.store.db.exec('PRAGMA query_only = OFF');
    sharedReadFx.store.close();
  }
  if (templateDir) rmSync(templateDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('NETWORK_CALL_IN_CONTRACT_TEST');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function seedScene(store: Store, chatId: string, text: string) {
  const chat = store.chat(chatId);
  const run = store.createRun(
    chatId,
    {
      request: 'Continue',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: 'contract-scene',
    },
    (current) => ({
      chatId,
      parentRevision: current.headRevision,
      settingsRevision: current.settingsRevision,
      settings: current.settings,
      request: 'Continue',
      history: store.history(current.headRevision),
      resources: [],
    })
  ).run;
  store.startRun(run.id);
  const source = store.completeRun(run.id, text, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
  return { runId: run.id, source };
}

function createFixture(): Fixture {
  const dbPath = join(templateDir, `fx-${++fixtureSeq}.sqlite`);
  copyFileSync(templateDbPath, dbPath);
  const store = new Store(dbPath);
  stores.push(store);
  return { store, ...templateIds };
}

function fixtureForInspect(label: string): Fixture {
  return MUTATING_EXAMPLE_ARGS.has(label) ? createFixture() : sharedReadFx;
}

function fixtureForRun(label: string, toolName: string, action: string): Fixture {
  const tool = findAgentTool(toolName)!;
  if (
    !MUTATING_EXAMPLE_ARGS.has(label) &&
    effectsOf(tool, action).readOnly === true &&
    runsOverMcp(tool, action)
  )
    return sharedReadFx;
  return createFixture();
}

const revisionOf = (fx: Fixture, kind: 'content' | 'model' | 'prompt-preset', id: string) =>
  fx.store.product.stored(kind, id).revision;

function editTarget(fx: Fixture) {
  const source = fx.store.source(fx.sceneId);
  return {
    chatId: fx.chatId,
    sourceId: source.id,
    target: 'original' as const,
    expectedRevision: source.editRevision ?? 0,
    expectedSourceHash: source.hash,
    expectedTextHash: sha256Hex(source.text),
  };
}

const MANUAL_PRICING = {
  mode: 'manual',
  rates: { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 4 },
};

function firstAnchor(fx: Fixture) {
  return splitSource(fx.store.source(fx.sceneId))[0]!.anchor;
}

function savedCombination(fx: Fixture) {
  return savePromptCombinationDirect(fx.store, {
    role: 'main',
    title: 'Saved options',
    workspaceRevision: promptWorkspace(fx.store).revision,
  }).saved;
}

const SINGLE = '*';

const EXAMPLES: Record<string, Record<string, Example>> = {
  db_query: {
    [SINGLE]: { args: () => ({ sql: 'SELECT id FROM agent_chats', limit: 5 }) },
  },
  resource_read: {
    [SINGLE]: { args: (fx) => ({ kind: 'content', id: fx.botId }) },
  },
  resource_patch: {
    [SINGLE]: {
      args: (fx) => ({
        kind: 'content',
        id: fx.botId,
        expectedRevision: revisionOf(fx, 'content', fx.botId),
        changes: [{ op: 'set', path: '/description', value: 'Edited by contract test' }],
      }),
    },
  },
  resource_save: {
    save: {
      args: (fx) => ({
        action: 'save',
        kind: 'content',
        id: fx.botId,
        expectedRevision: revisionOf(fx, 'content', fx.botId),
        model: editableResource('content', fx.store.product.stored('content', fx.botId)),
      }),
    },
    clone: {
      args: (fx) => ({
        action: 'clone',
        kind: 'content',
        sourceId: fx.botId,
        expectedSourceRevision: revisionOf(fx, 'content', fx.botId),
        title: 'Contract Bot copy',
      }),
    },
    undo: {
      args: (fx) => {
        const saved = patchHelperResource(
          fx.store,
          'content',
          fx.botId,
          revisionOf(fx, 'content', fx.botId),
          [{ op: 'set', path: '/description', value: 'Before undo' }]
        ) as { revision: number };
        return { action: 'undo', kind: 'content', id: fx.botId, expectedRevision: saved.revision };
      },
    },
    checkpoint: {
      args: (fx) => ({
        action: 'checkpoint',
        checkpointAction: 'list',
        kind: 'content',
        id: fx.botId,
      }),
    },
    delete: {
      args: (fx) => {
        const doomed = fx.store.product.content(fixtureBotInput('Disposable'));
        return {
          action: 'delete',
          kind: 'content',
          id: doomed.id,
          expectedRevision: doomed.revision,
        };
      },
    },
    organize: { args: () => ({ action: 'organize' }) },
    image_metadata: {
      args: (fx) => ({
        action: 'image_metadata',
        contentId: fx.botId,
        imageId: 'missing-image',
        expectedRevision: revisionOf(fx, 'content', fx.botId),
        description: 'A lighthouse at dawn',
      }),
      expect: 'IMAGE_NOT_FOUND_IN_CONTENT',
    },
    asset_upload_batch: {
      args: (fx) => ({
        action: 'asset_upload_batch',
        contentId: fx.botId,
        items: [
          {
            assetKind: 'work-image',
            assetId: 'contract_batch_icon',
            base64:
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          },
        ],
      }),
    },
    asset_delete: {
      args: (fx) => ({
        action: 'asset_delete',
        assetKind: 'work-image',
        contentId: fx.botId,
        assetId: 'missing-image',
      }),
      expect: 'IMAGE_NOT_FOUND_IN_CONTENT',
    },
  },
  entity_manage: {
    graph_read: { args: (fx) => ({ action: 'graph_read', contentId: fx.botId }) },
    entity_read: {
      args: (fx) => ({ action: 'entity_read', contentId: fx.botId, entityId: fx.entityAId }),
    },
    epistemic_read: {
      args: (fx) => ({
        action: 'epistemic_read',
        contentId: fx.botId,
        epistemicId: fx.epistemicId,
      }),
    },
    entity_upsert: {
      args: (fx) => ({
        action: 'entity_upsert',
        contentId: fx.botId,
        slug: 'harbor-bell',
        kind: 'item',
        name: 'Harbor Bell',
        summaryMd: 'An old brass fog bell.',
      }),
    },
    entity_delete: {
      args: (fx) => ({ action: 'entity_delete', contentId: fx.botId, entityId: fx.entityBId }),
    },
    relation_upsert: {
      args: (fx) => ({
        action: 'relation_upsert',
        contentId: fx.botId,
        fromEntityId: fx.entityAId,
        toEntityId: fx.entityBId,
        relationKind: 'confidant',
        direction: 'directed',
        summaryMd: 'Checks the beacon together.',
      }),
    },
    relation_delete: {
      args: (fx) => ({
        action: 'relation_delete',
        contentId: fx.botId,
        relationId: fx.relationId,
      }),
    },
    voice_seed_upsert: {
      args: (fx) => ({
        action: 'voice_seed_upsert',
        contentId: fx.botId,
        entityId: fx.entityAId,
        title: 'Storm warning',
        channel: 'dialogue',
        textMd: '“바다 안개가 짙어지고 있어요. 서둘러 들어오세요.”',
      }),
    },
    voice_seed_delete: {
      args: (fx) => ({
        action: 'voice_seed_delete',
        contentId: fx.botId,
        seedId: fx.voiceSeedId,
      }),
    },
    epistemic_upsert: {
      args: (fx) => ({
        action: 'epistemic_upsert',
        contentId: fx.botId,
        slug: 'storm-signal',
        title: 'Storm signal',
        truthMd: 'The lighthouse bell rings twice for smugglers.',
        disclosurePolicy: 'strict',
      }),
    },
    epistemic_delete: {
      args: (fx) => ({
        action: 'epistemic_delete',
        contentId: fx.botId,
        epistemicId: fx.epistemicId,
      }),
    },
    holder_upsert: {
      args: (fx) => ({
        action: 'holder_upsert',
        contentId: fx.botId,
        epistemicId: fx.epistemicId,
        holderEntityId: fx.entityAId,
        state: 'knows',
        coverStoryMd: 'Claims the logbook washed away.',
      }),
    },
    holder_delete: {
      args: (fx) => ({
        action: 'holder_delete',
        contentId: fx.botId,
        epistemicId: fx.epistemicId,
        holderEntityId: fx.entityBId,
      }),
    },
  },
  code_check: {
    diagnose: { args: (fx) => ({ action: 'diagnose', kind: 'content', id: fx.botId }) },
    preview: {
      args: (fx) => ({ action: 'preview', kind: 'content', id: fx.botId, text: '{{user}} waits.' }),
    },
  },
  chat_manage: {
    list: { args: () => ({ action: 'list', limit: 10 }) },
    read: { args: (fx) => ({ action: 'read', chatId: fx.chatId }) },
    create: { args: (fx) => ({ action: 'create', botId: fx.botId, title: 'Created by helper' }) },
    rename: {
      args: (fx) => ({
        action: 'rename',
        chatId: fx.chatId,
        title: 'Renamed harbor',
        expectedRevision: fx.store.chat(fx.chatId).titleRevision ?? 0,
      }),
    },
    fork: { args: (fx) => ({ action: 'fork', chatId: fx.chatId, sourceId: fx.sceneId }) },
    delete: {
      args: (fx) => ({ action: 'delete', chatId: createFixtureChat(fx.store, 'Doomed').id }),
    },
    bookmark: {
      args: (fx) => ({
        action: 'bookmark',
        chatId: fx.chatId,
        bookmarkAction: 'create',
        sourceId: fx.sceneId,
        title: 'Dawn',
      }),
    },
    organize: { args: (fx) => ({ action: 'organize', botId: fx.botId }) },
    profile_read: { args: (fx) => ({ action: 'profile_read', chatId: fx.chatId }) },
    profile_update: {
      args: (fx) => ({
        action: 'profile_update',
        chatId: fx.chatId,
        expectedRevision: fx.store.profiles.get(fx.chatId).revision,
        authorNote: 'Keep the fog.',
      }),
    },
    preview: { args: (fx) => ({ action: 'preview', chatId: fx.chatId }) },
  },
  story_edit: {
    read: {
      args: (fx) => ({
        action: 'read',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
        target: 'original',
      }),
    },
    search: {
      args: (fx) => ({
        action: 'search',
        chatId: fx.chatId,
        target: 'original',
        patterns: ['Mira'],
      }),
    },
    versions: { args: (fx) => ({ action: 'versions', chatId: fx.chatId, sourceId: fx.sceneId }) },
    lore: { args: (fx) => ({ action: 'lore', chatId: fx.chatId }) },
    append: {
      args: (fx) => ({
        action: 'append',
        chatId: fx.chatId,
        text: 'Manual scene appended without a model run.',
        requestText: 'Handwritten continuation',
      }),
    },
    append_many: {
      args: (fx) => ({
        action: 'append_many',
        chatId: fx.chatId,
        scenes: [
          { text: 'First batch scene.', title: 'Part I' },
          { text: 'Second batch scene.', title: 'Part II' },
        ],
      }),
    },
    patch: {
      args: (fx) => ({
        action: 'patch',
        ...editTarget(fx),
        changes: [{ oldText: 'dawn', newText: 'dusk' }],
      }),
    },
    patch_many: {
      args: (fx) => {
        const { chatId, ...target } = editTarget(fx);
        return {
          action: 'patch_many',
          chatId,
          items: [{ ...target, changes: [{ oldText: 'dawn', newText: 'dusk' }] }],
        };
      },
    },
    restore: {
      args: (fx) => ({
        action: 'restore',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
        expectedRevision: 0,
        expectedSourceHash: fx.sceneHash,
        versionRevision: 0,
      }),
    },
    title: {
      args: (fx) => ({ action: 'title', chatId: fx.chatId, sourceId: fx.sceneId, title: 'Dawn' }),
    },
    context_toggle: {
      args: (fx) => ({
        action: 'context_toggle',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
        expectedRevision: 0,
        sceneEnabled: false,
      }),
    },
    bulk_replace_preview: {
      args: (fx) => ({
        action: 'bulk_replace_preview',
        chatId: fx.chatId,
        find: 'Mira',
        replace: 'Sera',
      }),
    },
    bulk_replace_apply: {
      args: (fx) => {
        const preview = previewChatBulkReplace(fx.store, fx.chatId, {
          find: 'Mira',
          replace: 'Sera',
          kind: 'original',
        });
        return {
          action: 'bulk_replace_apply',
          chatId: fx.chatId,
          find: 'Mira',
          replace: 'Sera',
          targets: preview.items.map((item) => ({
            sourceId: item.sourceId,
            kind: item.kind,
            expectedRevision: item.expectedRevision,
            expectedSourceHash: item.expectedSourceHash,
          })),
        };
      },
    },
    branch_tree: {
      args: (fx) => ({
        action: 'branch_tree',
        chatId: fx.chatId,
      }),
    },
    branch_switch: {
      args: (fx) => ({
        action: 'branch_switch',
        chatId: fx.chatId,
        targetSourceId: fx.sceneId,
      }),
    },
    rewind: {
      args: (fx) => ({
        action: 'rewind',
        chatId: fx.chatId,
        toSourceId: null,
      }),
    },
    insert_between: {
      args: (fx) => ({
        action: 'insert_between',
        chatId: fx.chatId,
        beforeSourceId: fx.sceneId,
        text: 'Prologue scene inserted before the lighthouse opening.',
      }),
    },
    split: {
      args: (fx) => ({
        action: 'split',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
        parts: [{ text: 'Mira opened the lighthouse door at dawn.' }, { text: 'Mira waited.' }],
      }),
    },
    merge: {
      args: (fx) => {
        const next = fx.store.transaction(() =>
          fx.store.sources.createStandaloneInTransaction(fx.chatId, {
            text: 'Jonah climbed the stairs.',
            parentRevision: fx.sceneId,
          })
        );
        return {
          action: 'merge',
          chatId: fx.chatId,
          sourceIds: [fx.sceneId, next.id],
        };
      },
    },
    takes: {
      args: (fx) => ({
        action: 'takes',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
      }),
    },
    take_adopt: {
      args: (fx) => ({
        action: 'take_adopt',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
      }),
    },
    delete: {
      args: (fx) => ({
        action: 'delete',
        chatId: fx.chatId,
        sourceId: fx.sceneId,
        scope: 'only',
      }),
    },
  },
  context_notes: {
    read: { args: (fx) => ({ action: 'read', chatId: fx.chatId }) },
    notes_write: {
      args: (fx) => ({
        action: 'notes_write',
        chatId: fx.chatId,
        expectedRevision: 0,
        text: 'The key is under the stairs.',
      }),
    },
    variables_read: { args: (fx) => ({ action: 'variables_read', chatId: fx.chatId }) },
    variables_update: {
      args: (fx) => ({
        action: 'variables_update',
        chatId: fx.chatId,
        expectedRevision: 0,
        set: { mood: 'calm' },
      }),
    },
    ledger_read: {
      args: (fx) => ({ action: 'ledger_read', chatId: fx.chatId }),
    },
    ledger_write: {
      args: (fx) => ({
        action: 'ledger_write',
        chatId: fx.chatId,
        kind: 'fact',
        op: 'assert',
        payload: {
          kind: 'fact',
          factType: 'event',
          textMd: 'The lighthouse door was opened at dawn.',
        },
      }),
    },
    writeback_undo: {
      args: (fx) => ({
        action: 'writeback_undo',
        chatId: fx.chatId,
      }),
    },
    frame_update: {
      args: (fx) => ({
        action: 'frame_update',
        chatId: fx.chatId,
        defaults: { sceneOverrides: { [fx.sceneId]: { kind: 'omitted' } } },
      }),
    },
    work_controls_read: {
      args: (fx) => ({
        action: 'work_controls_read',
        chatId: fx.chatId,
      }),
    },
    work_controls_update: {
      args: (fx) => {
        const work = createEmptyNativeWork();
        work.controls = [{ id: 'pace', label: 'Pace', type: 'text', default: 'normal' }];
        const nativeBot = fx.store.product.content({
          format: NATIVE_WORK_FORMAT,
          kind: 'bot',
          title: 'Controlled Work',
          description: '',
          work,
        });
        const workChat = createChat(fx.store, {
          title: 'Controlled Chat',
          botId: nativeBot.id,
        }).chat;
        return {
          action: 'work_controls_update',
          chatId: workChat.id,
          values: { pace: 'fast' },
        };
      },
    },
    work_state_read: {
      args: (fx) => ({
        action: 'work_state_read',
        chatId: fx.chatId,
      }),
    },
    work_state_apply: {
      args: (fx) => ({
        action: 'work_state_apply',
        chatId: fx.chatId,
        operations: [{ type: 'setState', key: 'lamp', value: 'lit' }],
      }),
    },
    narrative_eyes: {
      args: (fx) => ({
        action: 'narrative_eyes',
        chatId: fx.chatId,
        entityId: fx.entityAId,
      }),
    },
  },
  illustration_manage: {
    cuts_list: { args: (fx) => ({ action: 'cuts_list', chatId: fx.chatId }) },
    cut_read: {
      args: (fx) => ({
        action: 'cut_read',
        chatId: fx.chatId,
        imageId: 'missing',
        includeImage: false,
      }),
      expect: 'ILLUSTRATION_IMAGE_NOT_FOUND',
    },
    scene_read: {
      args: (fx) => ({ action: 'scene_read', chatId: fx.chatId, sourceId: fx.sceneId }),
    },
    profiles_read: { args: (fx) => ({ action: 'profiles_read', chatId: fx.chatId }) },
    profiles_save: {
      args: (fx) => ({
        action: 'profiles_save',
        chatId: fx.chatId,
        expectedRevision: 0,
        profiles: [{ name: 'Mira', appearance: 'silver hair, green eyes' }],
      }),
    },
    references_save: {
      args: (fx) => ({
        action: 'references_save',
        chatId: fx.chatId,
        expectedRevision: 0,
        assignments: [{ imageId: 'missing', role: 'character' }],
      }),
      expect: 'ILLUSTRATION_IMAGE_NOT_FOUND',
    },
    images_list: { args: (fx) => ({ action: 'images_list', chatId: fx.chatId }) },
    image_read: {
      args: (fx) => ({ action: 'image_read', chatId: fx.chatId, ref: 'missing' }),
      expect: 'ILLUSTRATION_REFERENCE_NOT_FOUND',
    },
    cuts_place: {
      args: (fx) => ({
        action: 'cuts_place',
        chatId: fx.chatId,
        placements: [
          {
            jobId: 'missing',
            expectedSourceHash: fx.sceneHash,
            expectedPresentationRevision: 0,
            startAnchor: firstAnchor(fx),
            endAnchor: firstAnchor(fx),
          },
        ],
      }),
      expect: 'ILLUSTRATION_NOT_FOUND',
    },
    cut_delete: {
      args: (fx) => ({
        action: 'cut_delete',
        chatId: fx.chatId,
        expectedLatestJobId: 'missing',
        expectedSourceHash: fx.sceneHash,
        expectedPresentationRevision: 0,
      }),
      expect: 'ILLUSTRATION_NOT_FOUND',
    },
    generate: {
      args: (fx) => ({
        action: 'generate',
        chatId: fx.chatId,
        moments: [
          {
            sourceId: fx.sceneId,
            expectedSourceHash: fx.sceneHash,
            startAnchor: firstAnchor(fx),
            endAnchor: firstAnchor(fx),
            focus: 'Mira at the door',
          },
        ],
      }),
      expect: 'ILLUSTRATION_MODEL_REQUIRED',
    },
    cut_redraw: {
      args: (fx) => ({
        action: 'cut_redraw',
        chatId: fx.chatId,
        imageId: 'missing',
        expectedSourceHash: fx.sceneHash,
        expectedPresentationRevision: 0,
      }),
      expect: 'ILLUSTRATION_IMAGE_NOT_FOUND',
    },
    cut_revise: {
      args: (fx) => ({
        action: 'cut_revise',
        chatId: fx.chatId,
        targetId: 'missing',
        expectedLatestJobId: 'missing',
        expectedSourceHash: fx.sceneHash,
        expectedPresentationRevision: 0,
      }),
      expect: 'ILLUSTRATION_NOT_FOUND',
    },
  },
  image_studio: {
    stage: {
      args: (fx) => ({
        action: 'stage',
        sourceKind: 'package-image',
        contentId: fx.botId,
        imageId: 'missing',
      }),
      expect: 'ACP_IMAGE_AIRLOCK_UNAVAILABLE',
    },
    preview: {
      args: () => ({
        action: 'preview',
        path: '/tmp/preview.png',
      }),
      expect: 'ACP_IMAGE_AIRLOCK_UNAVAILABLE',
    },
    save: {
      args: (fx) => ({
        action: 'save',
        targetKind: 'folder-cover',
        path: '/tmp/cover.png',
        folderId: fx.botId,
        expectedRevision: 1,
      }),
      expect: 'ACP_IMAGE_AIRLOCK_UNAVAILABLE',
    },
  },
  script_run: {
    [SINGLE]: {
      args: () => ({
        code: 'console.log("ok");',
      }),
      expect: 'ACP_SCRIPT_RUNNER_UNAVAILABLE',
    },
  },
  settings_manage: {
    read: { args: () => ({ action: 'read' }) },
    update: {
      args: (fx) => ({
        action: 'update',
        chatId: fx.chatId,
        setting: 'chat.maxCalls',
        expectedRevision: fx.store.chat(fx.chatId).settingsRevision,
        value: 3,
      }),
    },
    options_read: { args: (fx) => ({ action: 'options_read', chatId: fx.chatId }) },
    options_update: {
      args: (fx) => {
        const state = readHelperOptions(fx.store, fx.chatId, {}) as {
          revision: number;
          binding: Args;
        };
        return {
          action: 'options_update',
          chatId: fx.chatId,
          expectedRevision: state.revision,
          binding: state.binding,
          values: { tone: '1' },
        };
      },
    },
    options_fix: {
      args: (fx) => {
        const state = readHelperOptions(fx.store, fx.chatId, {}) as {
          revision: number;
          binding: Args;
        };
        return {
          action: 'options_fix',
          chatId: fx.chatId,
          expectedRevision: state.revision,
          binding: state.binding,
          values: {},
        };
      },
    },
    combinations_list: { args: () => ({ action: 'combinations_list' }) },
    combination_save: {
      args: (fx) => ({
        action: 'combination_save',
        role: 'main',
        title: 'Mine',
        workspaceRevision: promptWorkspace(fx.store).revision,
      }),
    },
    combination_update: {
      args: (fx) => {
        const saved = savedCombination(fx);
        return {
          action: 'combination_update',
          id: saved.id,
          expectedRevision: saved.revision,
          sourceRevision:
            saved.owner.kind === 'preset'
              ? revisionOf(fx, 'prompt-preset', saved.owner.id)
              : promptWorkspace(fx.store).revision,
          title: 'Renamed options',
          values: saved.values,
        };
      },
    },
    combination_apply: {
      args: (fx) => ({
        action: 'combination_apply',
        role: 'main',
        id: savedCombination(fx).id,
        workspaceRevision: promptWorkspace(fx.store).revision,
      }),
    },
    combination_delete: {
      args: (fx) => {
        const saved = savedCombination(fx);
        return { action: 'combination_delete', id: saved.id, expectedRevision: saved.revision };
      },
    },
    models_list: { args: () => ({ action: 'models_list' }) },
    model_register: {
      args: (fx) => ({
        action: 'model_register',
        connectionId: fx.connectionId,
        providerModelId: 'gemini-4-flint',
        title: 'Registered model',
      }),
    },
    model_parameters_read: {
      args: (fx) => ({ action: 'model_parameters_read', modelId: fx.modelId }),
    },
    model_parameters_update: {
      args: (fx) => ({
        action: 'model_parameters_update',
        modelId: fx.modelId,
        expectedRevision: revisionOf(fx, 'model', fx.modelId),
        changes: { maxOutputTokens: 2048 },
      }),
    },
    model_pricing_read: { args: (fx) => ({ action: 'model_pricing_read', modelId: fx.modelId }) },
    model_pricing_update: {
      args: (fx) => ({
        action: 'model_pricing_update',
        modelId: fx.modelId,
        expectedRevision: revisionOf(fx, 'model', fx.modelId),
        pricing: MANUAL_PRICING,
      }),
    },
    model_pricing_backfill: {
      args: (fx) => {
        const model = fx.store.product.stored('model', fx.modelId) as ModelPreset;
        fx.store.product.save(
          'model',
          { ...model, pricing: validateModelPricing(MANUAL_PRICING) },
          fx.modelId,
          model.revision
        );
        return { action: 'model_pricing_backfill', modelId: fx.modelId };
      },
    },
    model_delete: {
      args: (fx) => ({
        action: 'model_delete',
        modelId: fx.modelId,
        expectedRevision: revisionOf(fx, 'model', fx.modelId),
      }),
    },
    presentation_list: { args: () => ({ action: 'presentation_list', kind: 'font' }) },
    presentation_save: {
      args: () => ({ action: 'presentation_save', kind: 'font', appFontId: null }),
    },
    presentation_delete: {
      args: () => ({ action: 'presentation_delete', kind: 'palette', id: 'missing' }),
      expect: 'LIBRARY_ITEM_DELETED',
    },
    theme_select: {
      args: () => ({ action: 'theme_select', scope: 'global', dimension: 'theme', themeId: null }),
    },
    illustration_preset_select: {
      args: () => ({
        action: 'illustration_preset_select',
        scope: 'global',
        expectedRevision: 0,
        presetId: null,
      }),
    },
    illustration_preset_preview: {
      args: () => ({
        action: 'illustration_preset_preview',
        presetId: DEFAULT_ILLUSTRATION_PRESET_ID,
        expectedRevision: 0,
        imageHash: null,
      }),
    },
    usage_read: {
      args: () => ({
        action: 'usage_read',
        from: '2026-01-01',
        to: '2026-12-31',
        groupBy: 'days',
      }),
    },
  },
  guide_read: {
    [SINGLE]: { args: () => ({ query: 'cbs' }) },
  },
  task_control: {
    list: { args: () => ({ action: 'list' }) },
    inspect: { args: (fx) => ({ action: 'inspect', kind: 'run', id: fx.runId }) },
    preview: {
      args: (fx) => ({ action: 'preview', chatId: fx.chatId, request: '다음 장면 확인' }),
    },
    cancel: {
      args: (fx) => ({ action: 'cancel', kind: 'run', id: fx.runId }),
      expect: 'TASK_NOT_CANCELLABLE',
    },
    retry: { args: (fx) => ({ action: 'retry', kind: 'run', id: fx.runId }) },
    scene_request: {
      args: (fx) => {
        const chat = fx.store.chat(fx.chatId);
        return {
          action: 'scene_request',
          chatId: fx.chatId,
          request: 'Continue the scene.',
          expectedHeadRevision: chat.headRevision,
          expectedSettingsRevision: chat.settingsRevision,
        };
      },
    },
    scene_translate: {
      args: (fx) => ({ action: 'scene_translate', chatId: fx.chatId, sourceId: fx.sceneId }),
    },
  },
};

function actionsOf(tool: AnyAgentToolDef): string[] {
  return tool.kind === 'single' ? [SINGLE] : [...tool.actionNames];
}

function effectsOf(tool: AnyAgentToolDef, action: string) {
  return tool.kind === 'single' ? tool.effects : tool.actions[action]!.effects;
}

const CASES = AGENT_TOOL_REGISTRY.flatMap((tool) =>
  actionsOf(tool).map((action) => [`${tool.name}.${action}`, tool.name, action] as const)
);

function runsOverMcp(tool: AnyAgentToolDef, action: string) {
  return tool.mcpExposed && effectsOf(tool, action).mcp !== false;
}

function createContractToolServices(fx: Fixture) {
  const queue = new Proxy({} as TaskQueuePort, { get: () => () => {} });
  return createAcpToolServices({
    store: fx.store,
    queue,
    token: 'contract-test-token',
    testMode: true,
    titles: { enroll: () => {} },
    publish: () => {},
    onChatDeleted: () => {},
    requireModel: () => {},
    requireRequestModel: () => {},
    requireJobModel: () => {},
    getTurnContext: () => ({ activeChatId: fx.chatId }),
  });
}

async function runOverMcp(
  fx: Fixture,
  name: string,
  args: Args,
  mcpAllowDelete = true
): Promise<Outcome> {
  if (!mcpAllowDelete)
    updateAgentPermissions(fx.store, { mcpAllowDelete: false, mcpAllowPaidGeneration: true });
  else if (fx !== sharedReadFx)
    updateAgentPermissions(fx.store, { mcpAllowDelete: true, mcpAllowPaidGeneration: true });
  const services = createContractToolServices(fx);
  const response = await executeMcpTool(name, args, {
    store: fx.store,
    signal: new AbortController().signal,
    chatChanged: () => {},
    chatDeleted: () => {},
    sceneChanged: () => {},
    services,
    testMode: true,
  });
  const first = response.content[0];
  const value = first && first.type === 'text' ? JSON.parse(first.text) : null;
  if (response.isError)
    return { code: value.code, retryMode: value.retryMode, error: value.error, value };
  return { code: null, value };
}

async function runInApp(fx: Fixture, name: string, args: Args): Promise<Outcome> {
  const services = createContractToolServices(fx);
  const response = await executeAcpMcpTool(name, args, {
    store: fx.store,
    signal: new AbortController().signal,
    chatChanged: () => {},
    chatDeleted: () => {},
    sceneChanged: () => {},
    services,
    getTurnContext: () => ({ activeChatId: fx.chatId }),
    testMode: true,
  });
  const first = response.content[0];
  const value = first && first.type === 'text' ? JSON.parse(first.text) : null;
  if (response.isError)
    return { code: value.code, retryMode: value.retryMode, error: value.error, value };
  return { code: null, value };
}

async function run(fx: Fixture, name: string, action: string, args: Args): Promise<Outcome> {
  return runsOverMcp(findAgentTool(name)!, action)
    ? runOverMcp(fx, name, args)
    : runInApp(fx, name, args);
}

function rejectsArguments(outcome: Outcome) {
  return outcome.code !== null && outcome.retryMode === 'correct_arguments';
}

describe('every tool action has a minimal valid example call', () => {
  test('examples cover exactly the registered actions', () => {
    const registered = CASES.map(([label]) => label).sort();
    const examples = Object.entries(EXAMPLES)
      .flatMap(([tool, actions]) => Object.keys(actions).map((action) => `${tool}.${action}`))
      .sort();
    expect(examples).toEqual(registered);
  });

  test.each(CASES)('%s passes its tool schema', (label, tool, action) => {
    const example = EXAMPLES[tool]?.[action];
    expect(example, `missing example for ${tool}.${action}`).toBeDefined();
    const fx = fixtureForInspect(label);
    expect(() => parseToolArgs(findAgentTool(tool)!.schema, example!.args(fx))).not.toThrow();
  });

  test.each(CASES)('%s is accepted by its handler', async (label, tool, action) => {
    const example = EXAMPLES[tool]?.[action];
    expect(example, `missing example for ${tool}.${action}`).toBeDefined();
    const fx = fixtureForRun(label, tool, action);
    const outcome = await run(fx, tool, action, example!.args(fx));
    expect(rejectsArguments(outcome), JSON.stringify(outcome)).toBe(false);
    expect(outcome.code, JSON.stringify(outcome)).toBe(example!.expect ?? null);
  });
});

test.each([
  ['work_state_read', 'sourceId'],
  ['work_state_apply', 'sourceId'],
  ['work_controls_read', 'atSourceId'],
  ['narrative_eyes', 'anchorSourceId'],
])(
  'context_notes %s resolves one branch and rejects conflicting aliases',
  async (action, field) => {
    const fx = createFixture();
    const a = fx.sceneId;
    const b = completedSource(fx.store, fx.chatId).id;
    // Neither anchor should pass by silently falling back to the current head.
    completedSource(fx.store, fx.chatId);
    const args = EXAMPLES.context_notes![action]!.args(fx);
    const call = (anchor: Args) => runOverMcp(fx, 'context_notes', { ...args, ...anchor });

    for (const anchor of [
      { sourceId: a, atSourceId: b },
      { sourceId: b, atSourceId: null },
      { sourceId: null, atSourceId: a },
    ]) {
      expect(await call(anchor)).toMatchObject({
        code: 'INVALID_ARGUMENTS',
        retryMode: 'correct_arguments',
      });
    }
    if (action === 'work_state_apply') {
      for (const sourceId of [a, b, null]) {
        expect(
          await runOverMcp(fx, 'context_notes', {
            action: 'work_state_read',
            chatId: fx.chatId,
            sourceId,
          })
        ).toMatchObject({ code: null, value: { workStateRevision: 0 } });
      }
    }
    expect(await call({ sourceId: a })).toMatchObject({ code: null, value: { [field]: a } });
    expect(await call({ atSourceId: b })).toMatchObject({ code: null, value: { [field]: b } });
    expect(await call({ sourceId: b, atSourceId: b })).toMatchObject({
      code: null,
      value: { [field]: b },
    });
    expect(await call({ atSourceId: null })).toMatchObject({
      code: null,
      value: { [field]: null },
    });
  }
);

test('context_notes ledger_read keeps its scene filter distinct from the replay anchor', async () => {
  const fx = createFixture();
  expect(
    await runOverMcp(fx, 'context_notes', {
      action: 'ledger_read',
      chatId: fx.chatId,
      sourceId: fx.sceneId,
      atSourceId: null,
    })
  ).toMatchObject({ code: null, value: { sourceId: fx.sceneId, events: [] } });
});

test('chat-wide author guidance and branch user notes have distinct tools and storage', async () => {
  const fx = createFixture();
  const { chatId, store } = fx;
  expect(findAgentToolSpec('context_notes')?.definition.description).toContain('user notes');
  expect(findAgentToolSpec('chat_manage')?.definition.description).toContain('authorNote');
  const authorNote = 'Write in the past tense.';
  const text = 'The lighthouse is abandoned.';
  expect(
    (await runOverMcp(fx, 'chat_manage', { action: 'profile_update', chatId, authorNote })).code
  ).toBeNull();
  expect(
    (await runInApp(fx, 'context_notes', { action: 'notes_write', chatId, text })).code
  ).toBeNull();
  expect(store.profiles.get(chatId).authorNote).toBe(authorNote);
  expect(store.userNotes.detail(chatId).notes).toMatchObject([{ kind: 'author-note', text }]);
});

describe('confirmation gates agree with declared effects', () => {
  test.each(CASES)(
    '%s deletes and paid actions match ACP permission-gate risk',
    (label, tool, action) => {
      const fx = fixtureForInspect(label);
      const args = EXAMPLES[tool]![action]!.args(fx);
      const decision = evaluateAcpPermission(fx.store, {
        toolCall: { name: `mcp_uimori_${tool}`, rawInput: args },
      });
      const isDelete = isAgentToolDelete(findAgentToolSpec(tool)!, args);
      expect(decision.outcome === 'ask' && decision.risk === 'delete').toBe(isDelete);
      if (!isDelete && evalFlag(effectsOf(findAgentTool(tool)!, action).paid, args)) {
        expect(decision.outcome).toBe('ask');
        if (decision.outcome === 'ask') expect(decision.risk).toBe('paid');
      }
    }
  );

  test('a bookmark delete runs without confirmation on both paths', async () => {
    const fx = createFixture();
    const addBookmark = async () => {
      const created = await runOverMcp(fx, 'chat_manage', EXAMPLES.chat_manage!.bookmark!.args(fx));
      expect(created.code, JSON.stringify(created)).toBeNull();
      return fx.store.db
        .prepare('SELECT id FROM bookmarks WHERE chat_id=? ORDER BY rowid DESC LIMIT 1')
        .get(fx.chatId) as { id: string };
    };
    const first = await addBookmark();
    const firstDelete = {
      action: 'bookmark',
      chatId: fx.chatId,
      bookmarkAction: 'delete',
      bookmarkId: first.id,
    };
    expect(
      evaluateAcpPermission(fx.store, {
        toolCall: { name: 'mcp_uimori_chat_manage', rawInput: firstDelete },
      }).outcome
    ).toBe('allow');
    expect(isAgentToolDelete(findAgentToolSpec('chat_manage')!, firstDelete)).toBe(false);
    expect((await runOverMcp(fx, 'chat_manage', firstDelete, false)).code).toBeNull();
    expect(fx.store.db.prepare('SELECT 1 FROM bookmarks WHERE id=?').get(first.id)).toBeUndefined();

    const second = await addBookmark();
    const secondDelete = {
      action: 'bookmark',
      chatId: fx.chatId,
      bookmarkAction: 'delete',
      bookmarkId: second.id,
    };
    expect((await runInApp(fx, 'chat_manage', secondDelete)).code).toBeNull();
    expect(
      fx.store.db.prepare('SELECT 1 FROM bookmarks WHERE id=?').get(second.id)
    ).toBeUndefined();
  });
});

type Hint = { name: string; arguments: Args };

function hintsIn(value: unknown, found: Hint[] = []): Hint[] {
  if (Array.isArray(value)) for (const item of value) hintsIn(item, found);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.endsWith('Read') && item && typeof item === 'object' && 'name' in item)
        found.push(item as Hint);
      hintsIn(item, found);
    }
  }
  return found;
}

async function expectHintRuns(fx: Fixture, hint: Hint) {
  const tool = findAgentTool(hint.name);
  expect(tool, `unknown tool in hint ${JSON.stringify(hint)}`).toBeDefined();
  expect(() => parseToolArgs(tool!.schema, hint.arguments)).not.toThrow();
  const action = tool!.kind === 'single' ? SINGLE : String(hint.arguments.action);
  const runFx = fx === sharedReadFx && !runsOverMcp(tool!, action) ? createFixture() : fx;
  const outcome = await run(runFx, hint.name, action, hint.arguments);
  expect(outcome.code, JSON.stringify({ hint, outcome })).toBeNull();
}

describe('recovery hints name callable tools with valid arguments', () => {
  test('a detailed read error offers a smaller MCP request only while the limit can shrink', async () => {
    const fx = createFixture();
    const args = { action: 'graph_read', contentId: fx.botId, limit: 4 };
    const tokens = vi.spyOn(textTokens, 'countTextTokens').mockReturnValue(200_000);
    const result = await runOverMcp(fx, 'entity_manage', args);
    expect(result.value).toMatchObject({
      code: 'HELPER_READ_TOO_LARGE',
      error: expect.stringContaining('Single graph item'),
      nextRead: { name: 'entity_manage', arguments: { ...args, limit: 2 } },
    });
    const minimal = await runOverMcp(fx, 'entity_manage', { ...args, limit: 1 });
    expect(minimal.code).toBe('HELPER_READ_TOO_LARGE');
    expect(minimal.value).not.toHaveProperty('nextRead');
    tokens.mockRestore();
    await expectHintRuns(fx, hintsIn(result.value)[0]!);
  });

  test('shrink hints never enlarge a small field or repeat a minimal batch', () => {
    const item = { kind: 'content', id: 'a', limit: 1, textLimit: 8 };
    expect(smallerHelperRead('resource_read', { items: [item] }, undefined)).toBeUndefined();
    const batch = { items: [item, { ...item, limit: 2 }] };
    expect(smallerHelperRead('resource_read', batch, undefined)?.arguments.items).toEqual([
      item,
      item,
    ]);
    expect(
      smallerHelperRead('resource_read', { ...item, textLimit: 1 }, undefined)
    ).toBeUndefined();
    expect(
      smallerHelperRead('db_query', { limit: 4, maxCellChars: 100 }, undefined)?.arguments
    ).toEqual({
      limit: 2,
      maxCellChars: 100,
    });
    expect(smallerHelperRead('db_query', { limit: 1 }, undefined)?.arguments).toEqual({
      limit: 1,
      maxCellChars: 500,
    });
    expect(
      smallerHelperRead('db_query', { limit: 1, maxCellChars: 500 }, undefined)
    ).toBeUndefined();
  });

  const possibleReads = CASES.filter(([, tool, action]) => {
    const readOnly = effectsOf(findAgentTool(tool)!, action).readOnly;
    return readOnly === true || typeof readOnly === 'function';
  });

  test.each(possibleReads)('%s shrinks to a runnable smaller read', async (label, tool, action) => {
    const fx = fixtureForInspect(label);
    const args = EXAMPLES[tool]![action]!.args(fx);
    if (!evalFlag(effectsOf(findAgentTool(tool)!, action).readOnly, args)) return;
    const hint = smallerHelperRead(tool, args, fx.chatId);
    if (hint) await expectHintRuns(fx, hint);
  });

  async function emitted(fx: Fixture, name: string, args: Args) {
    const outcome = await run(fx, name, String(args.action), args);
    expect(outcome.code, JSON.stringify(outcome)).toBeNull();
    return hintsIn(outcome.value);
  }

  test('paged reads emit nextRead calls that run', async () => {
    const fx = createFixture();
    const hints = await emitted(fx, 'story_edit', {
      action: 'read',
      chatId: fx.chatId,
      sourceId: fx.sceneId,
      target: 'original',
      limit: 10,
    });
    expect(new Set(hints.map((hint) => hint.name))).toEqual(new Set(['story_edit']));
    for (const hint of hints) await expectHintRuns(fx, hint);
  });
});

describe('agent tool wire encoding across all 4 HTTP provider protocols', () => {
  test('every registered agent tool schema and toolChoice "none" encode cleanly across all 4 protocols', () => {
    const tools = AGENT_TOOL_SPECS.map((spec) => spec.definition);
    const base: ProviderRequest = {
      role: 'main',
      modelId: 'gpt-5.4',
      stable: { contract: 'Help the user.', tools },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: 'Check tools.', controls: {} },
    };
    expect(() => encodeResponses(base)).not.toThrow();
    expect(() => encodeChat(base)).not.toThrow();
    expect(() => encodeAnthropic({ ...base, modelId: 'claude-sonnet-4-6' })).not.toThrow();
    expect(() =>
      encodeVertex({ ...base, modelId: 'gemini-2.5-pro' }, 'vertex-gemini-v1', {
        executionMode: 'realtime',
      })
    ).not.toThrow();

    const noneRequest: ProviderRequest = {
      role: 'main',
      modelId: 'gpt-5.4',
      toolChoice: 'none',
      stable: {
        contract: 'Wrap up the answer.',
        tools: [
          {
            name: 'knowledge.read',
            description: 'Read reference entry',
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          },
        ],
      },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: 'Final answer please.', controls: {} },
    };

    const responses = encodeResponses(noneRequest).body as Record<string, unknown>;
    expect(responses.tool_choice).toBe('none');
    expect(Array.isArray(responses.tools)).toBe(true);

    const chat = encodeChat(noneRequest).body as Record<string, unknown>;
    expect(chat.tool_choice).toBe('none');
    expect(Array.isArray(chat.tools)).toBe(true);

    const anthropic = encodeAnthropic({
      ...noneRequest,
      modelId: 'claude-sonnet-4-6',
      generation: { maxOutputTokens: 2048, temperature: null, thinkingMode: 'adaptive' },
    }).body as Record<string, unknown>;
    expect(anthropic.tool_choice).toEqual({ type: 'none' });
    expect(Array.isArray(anthropic.tools)).toBe(true);

    const vertex = encodeVertex({ ...noneRequest, modelId: 'gemini-2.5-pro' }, 'vertex-gemini-v1', {
      executionMode: 'realtime',
    }).body as { generation_config?: { tool_choice?: unknown }; tools?: unknown[] };
    expect(vertex.generation_config?.tool_choice).toBe('none');
    expect(Array.isArray(vertex.tools)).toBe(true);
  });
});
