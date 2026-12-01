import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { Store } from '../server/store.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';
import { createChat } from '../server/chat/chat-creation.js';
import { ChatOverridesStore } from '../server/chat/chat-overrides.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import { deleteScenes, sceneDeletionImpact } from '../server/chat/scene-deletion.js';
import { canChangePackageStart, createPackageStart } from '../server/library/package-start.js';
import { readResource, saveResource, undoResource } from '../server/library/resource-service.js';
import { editableResource } from '../core/resource-editing.js';
import { promptWorkspace, updatePromptWorkspace } from '../server/library/prompt-workspace.js';
import { contextDependencyKey } from '../server/story/context-dependency.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { chatOverrideHash } from '../core/chat-overrides.js';
import type { Content } from '../core/product.js';
import type { RunSnapshot } from '../core/types.js';
import { nativeContent } from './fixtures/native-content.js';

const owned: { store?: Store; dir: string }[] = [];
function database() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave-a-'));
  const store = new Store(join(dir, 'test.sqlite'));
  owned.push({ store, dir });
  return store;
}

afterEach(() => {
  for (const { store, dir } of owned.splice(0)) {
    store?.close();
    const rel = relative(resolve(tmpdir()), resolve(dir));
    if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('uimori-wave-a-'))
      throw new Error('Unsafe cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
});

function appendScene(store: Store, chatId: string, request: string, text: string) {
  const chat = store.chat(chatId);
  const run = store.createRun(
    chatId,
    {
      request,
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: randomUUID(),
    },
    (c) => ({
      chatId,
      parentRevision: c.headRevision,
      settingsRevision: c.settingsRevision,
      settings: c.settings,
      request,
      history: store.history(c.headRevision),
      resources: [],
    })
  ).run;
  store.startRun(run.id);
  return store.source(
    store.completeRun(run.id, text, {
      modelCalls: 0,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    }).id
  );
}

describe('Wave A data safety and resilience', () => {
  test('author notes survive scene text edits and re-anchor when their scene is deleted', async () => {
    const store = database();
    const chat = createFixtureChat(store, 'notes-resilience');
    const s1 = appendScene(store, chat.id, 'First', 'Scene one text.');
    const s2 = appendScene(store, chat.id, 'Second', 'Scene two text.');
    store.story.notes.write(chat.id, {
      text: 'Remember the silver key.',
      author: 'user',
      expectedRevision: 0,
      expectedHeadRevision: s2.id,
      idempotencyKey: randomUUID(),
    });

    store.editSource(s2.id, { expectedRevision: 0, text: 'Scene two text (typo fixed).' });
    const afterEdit = store.story.notes.entries(store.story.notes.scope(chat.id, s2.id));
    expect(afterEdit.map((note) => note.text)).toEqual(['Remember the silver key.']);

    const impact = sceneDeletionImpact(store, chat.id, s2.id);
    await deleteScenes(store, chat.id, s2.id, {
      scope: 'only',
      ...impact.request,
      idempotencyKey: randomUUID(),
    });
    const afterDelete = store.story.notes.entries(store.story.notes.scope(chat.id, s1.id));
    expect(afterDelete.map((note) => note.text)).toEqual(['Remember the silver key.']);
    expect(afterDelete[0]?.atRevision).toBe(s1.id);
  });

  test('chat lore overrides remain active when the anchored scene text is edited', () => {
    const store = database();
    const botInput = fixtureBotInput('Lore Bot', 'Mira story');
    botInput.package = nativeContent(
      {
        name: 'Lore Bot',
        description: 'Mira story',
        character_book: {
          entries: [
            {
              keys: ['harbor'],
              content: 'Old harbor lore.',
              enabled: true,
              insertion_order: 100,
              name: 'Harbor',
              id: 1,
            },
          ],
        },
      },
      { id: 'lore-bot' }
    );
    const bot = store.product.content(botInput);
    const created = createChat(store, { title: 'lore-resilience', botId: bot.id });
    const s1 = appendScene(store, created.chat.id, 'Start', 'Mira arrived at the harbor.');
    const overrides = new ChatOverridesStore(store);
    const initial = overrides.get(created.chat.id);
    const attachment = initial.attachments[0]!;
    const lore = attachment.lore[0]!;

    overrides.patch(
      created.chat.id,
      {
        selector: {
          ...attachment.scope,
          loreId: lore.id,
          field: 'text',
        },
        value: 'Updated harbor lore for this chat.',
        expectedRevision: initial.revision,
        expectedHeadRevision: initial.headRevision,
        expectedProfileRevision: initial.profileRevision,
        expectedPackageRevision: attachment.packageRevision,
        expectedFieldHash: chatOverrideHash(lore.text),
        operationId: randomUUID(),
      },
      'req-1'
    );

    store.editSource(s1.id, { expectedRevision: 0, text: 'Mira arrived at the quiet harbor.' });
    const afterEdit = overrides.get(created.chat.id);
    expect(afterEdit.conflicts).toEqual([]);
    expect(afterEdit.overrides).toHaveLength(1);
    expect(afterEdit.overrides[0]?.value).toBe('Updated harbor lore for this chat.');
  });

  test('multi-step resource_undo steps back through consecutive saves without losing earlier revisions', () => {
    const store = database();
    const created = store.product.content(fixtureBotInput('V1', 'desc-1'));
    const readModel = () => {
      const current = readResource(store, 'content', created.id) as Content;
      return {
        revision: current.revision,
        title: current.title,
        body: current,
      };
    };

    for (const [title, desc] of [
      ['V2', 'desc-2'],
      ['V3', 'desc-3'],
      ['V4', 'desc-4'],
    ] as const) {
      const cur = readModel();
      const next = structuredClone(editableResource('content', cur.body)) as Content;
      next.title = title;
      next.package.title = title;
      next.package.nativeRisu.card.name = title;
      next.package.nativeRisu.card.description = desc;
      saveResource(store, {
        kind: 'content',
        id: created.id,
        expectedRevision: cur.revision,
        model: next,
      });
    }

    expect(readModel().title).toBe('V4');
    undoResource(store, 'content', created.id, readModel().revision);
    expect(readModel().title).toBe('V3');
    undoResource(store, 'content', created.id, readModel().revision);
    expect(readModel().title).toBe('V2');
    undoResource(store, 'content', created.id, readModel().revision);
    expect(readModel().title).toBe('V1');
  });

  test('clearing package start to empty still allows choosing an authored greeting again', () => {
    const store = database();
    const botInput = fixtureBotInput('Multi Start Bot', 'Mira');
    botInput.package = nativeContent(
      {
        name: 'Multi Start Bot',
        description: 'Mira',
        first_mes: 'Greeting one.',
        alternate_greetings: ['Greeting two.'],
      },
      { id: 'multi-start-bot' }
    );
    const bot = store.product.content(botInput);
    const created = createChat(store, { title: 'start-test', botId: bot.id });
    const initialChat = store.chat(created.chat.id);
    expect(canChangePackageStart(store, initialChat.id)).toBe(true);
    const firstStartId = bot.package.starts![0]!.id;
    createPackageStart(store, initialChat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: firstStartId,
      expectedSettingsRevision: initialChat.settingsRevision,
      expectedProfileRevision: store.product.profile(initialChat.id).revision,
      idempotencyKey: randomUUID(),
    });
    const chat = store.chat(created.chat.id);
    const profile = store.product.profile(chat.id);
    const head = store.source(chat.headRevision!);
    expect(canChangePackageStart(store, chat.id)).toBe(true);

    createPackageStart(store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: null,
      expectedRevision: head.id,
      expectedSourceHash: head.hash,
      expectedSettingsRevision: chat.settingsRevision,
      expectedProfileRevision: profile.revision,
      idempotencyKey: randomUUID(),
    });
    expect(store.chat(chat.id).headRevision).toBeNull();
    expect(canChangePackageStart(store, chat.id)).toBe(true);

    const refreshedChat = store.chat(chat.id);
    const secondStartId = bot.package.starts![1]!.id;
    const restored = createPackageStart(store, chat.id, {
      packageId: bot.id,
      packageRevision: bot.revision,
      startId: secondStartId,
      expectedSettingsRevision: refreshedChat.settingsRevision,
      expectedProfileRevision: store.product.profile(chat.id).revision,
      idempotencyKey: randomUUID(),
    });
    expect(restored.run?.status).toBe('completed');
    expect(store.source(store.chat(chat.id).headRevision!).text).toBe('Greeting two.');
  });

  test('chat options preserve valid fixed values when a preset adds a new control', () => {
    const store = database();
    const ws = promptWorkspace(store);
    const baseProgram = createDefaultRisuPrompt('Base', 'main');
    baseProgram.nativeRisuPreset.preset.customPromptTemplateToggle = 'tone=말투=select=차분,활발';
    updatePromptWorkspace(store, {
      expectedRevision: ws.revision,
      main: { title: 'Base', program: baseProgram, values: { tone: '0' } },
    });

    const chat = createFixtureChat(store, 'options-resilience');
    const options = new ChatOptionsStore(store);
    const before = options.get(chat.id);
    options.fixed(
      chat.id,
      {
        expectedRevision: before.revision,
        binding: before.binding,
        values: { tone: '1' },
        operationId: randomUUID(),
      },
      'req-fix'
    );

    const updatedProgram = structuredClone(baseProgram);
    updatedProgram.nativeRisuPreset.preset.customPromptTemplateToggle =
      'tone=말투=select=차분,활발\npacing=전개 속도=select=보통,빠름';
    updatePromptWorkspace(store, {
      expectedRevision: promptWorkspace(store).revision,
      main: { title: 'Base', program: updatedProgram, values: { tone: '0', pacing: '0' } },
    });

    const after = options.get(chat.id);
    expect(after.fixedValues).toEqual({ tone: '1' });
    expect(after.conflicts).toEqual([]);
  });

  test('contextDependencyKey does not invalidate summaries on prompt toggle or author note edits', () => {
    const base: RunSnapshot = {
      chatId: 'c1',
      parentRevision: 's1',
      settingsRevision: 1,
      settings: {} as RunSnapshot['settings'],
      request: 'next',
      history: [{ revision: 's1', text: 'hello', contentHash: 'h1' }],
      resources: [],
      story: { canonHash: 'canon-1', notes: [] },
    };
    const mutated: RunSnapshot = {
      ...base,
      resources: [
        {
          id: 'l1',
          chatId: 'c1',
          revision: 1,
          kind: 'lore',
          title: 'New Lore',
          description: '',
          text: 'Added lore',
        },
      ],
      story: { canonHash: 'canon-2', notes: [] },
    };
    expect(contextDependencyKey(base)).toBe(contextDependencyKey(mutated));
  });
});
