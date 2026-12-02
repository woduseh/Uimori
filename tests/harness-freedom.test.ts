import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { splitSource } from '../core/auxiliary.js';
import { codexRefineIllustrationInstructions } from '../core/illustration.js';
import { parseStoryboard } from '../core/illustration-storyboard.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { Content } from '../core/product.js';
import {
  defaultStoryGuideConfig,
  normalizeStoryGuideCards,
  renderCharacterCardsBrief,
} from '../core/story-guide.js';
import type { ProviderRequest } from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { saveIllustrationProfiles } from '../server/helper/helper-illustration-profiles.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import {
  illustrationReferences,
  updateIllustrationReferences,
} from '../server/illustration/illustration-settings.js';
import { Store } from '../server/store.js';
import {
  freezeWorldStateForPrompt,
  readChatWorldState,
  saveChatWorldState,
} from '../server/story/world-state.js';
import { createFixtureChat, fixtureBotInput } from './fixtures/chat.js';

const directories: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-harness-freedom-'));
  directories.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

function seedScene(store: Store, chatId: string, text: string, key = 'seed-scene') {
  const chat = store.chat(chatId);
  const run = store.createRun(
    chatId,
    {
      request: 'Continue',
      expectedRevision: chat.headRevision,
      expectedSettingsRevision: chat.settingsRevision,
      idempotencyKey: key,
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
  return store.completeRun(run.id, text, {
    modelCalls: 1,
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0,
  });
}

async function callMcp(store: Store, name: string, args: Record<string, unknown>) {
  const response = await executeMcpTool(name, args, {
    store,
    signal: new AbortController().signal,
    chatChanged: () => {},
    chatDeleted: () => {},
    sceneChanged: () => {},
  });
  const first = response.content[0];
  const value = first && first.type === 'text' ? JSON.parse(first.text) : null;
  return { isError: Boolean(response.isError), value };
}

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('agent harness freedom and boundary invariants', () => {
  test('saveIllustrationProfiles preserves gender, outfits, activeOutfitId, and referenceCrop on partial edit and supports updating them', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Profile Preservation');
    const asset = store.product.createAsset(chat.id, {
      title: 'Mira portrait',
      mime: 'image/png',
      base64: PNG_BASE64,
      description: '',
      actor: 'Mira',
      outfit: '',
      location: '',
      allowedUse: 'both',
    }) as { id: string };
    const initial = updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        {
          id: 'p-mira',
          name: 'Mira',
          gender: 'girl',
          appearance: 'silver hair, emerald eyes',
          referenceRef: asset.id,
          referenceCrop: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
          outfits: [
            { id: 'casual', label: 'Casual', prompt: 'navy sweater, pleated skirt' },
            { id: 'formal', label: 'Formal', prompt: 'black evening dress' },
          ],
          activeOutfitId: 'casual',
        },
      ],
    });

    const partial = saveIllustrationProfiles(store, chat.id, {
      expectedRevision: initial.revision,
      profiles: [{ profileId: 'p-mira', appearance: 'silver braid, emerald eyes' }],
    });
    expect(partial.changed).toBe(true);

    const afterPartial = illustrationReferences(store, chat.id).characterProfiles[0]!;
    expect(afterPartial).toMatchObject({
      id: 'p-mira',
      name: 'Mira',
      gender: 'girl',
      appearance: 'silver braid, emerald eyes',
      referenceRef: asset.id,
      referenceCrop: { x: 0.1, y: 0.2, w: 0.5, h: 0.5 },
      activeOutfitId: 'casual',
    });
    expect(afterPartial.outfits).toHaveLength(2);

    const updated = saveIllustrationProfiles(store, chat.id, {
      expectedRevision: partial.revision,
      profiles: [
        {
          profileId: 'p-mira',
          gender: 'other',
          activeOutfitId: 'formal',
          outfits: [
            { id: 'casual', label: 'Casual', prompt: 'navy sweater, pleated skirt' },
            { id: 'formal', label: 'Formal', prompt: 'crimson coat, white gloves' },
          ],
        },
      ],
    });
    expect(updated.changed).toBe(true);
    const afterFull = illustrationReferences(store, chat.id).characterProfiles[0]!;
    expect(afterFull.gender).toBe('other');
    expect(afterFull.activeOutfitId).toBe('formal');
    expect(afterFull.outfits?.[1]?.prompt).toBe('crimson coat, white gloves');
  });

  test('world state sync prefers English outfitPrompt for illustration profiles without leaking it into writer prompt', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Outfit Sync');
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        {
          id: 'p-arin',
          name: '아린',
          gender: 'girl',
          appearance: 'short black hair, amber eyes',
        },
      ],
    });

    saveChatWorldState(store, chat.id, {
      expectedRevision: 0,
      time: '비 오는 밤',
      location: '항구 부두',
      summary: '아린이 등대 열쇠를 찾았다.',
      goals: [{ text: '등대 문 열기', done: false }],
      characters: [
        {
          name: '아린',
          role: '주인공',
          location: '항구 부두',
          outfit: '젖은 검은 레인코트와 붉은 스카프',
          outfitPrompt: 'wet black raincoat, red scarf, dark boots',
          relation: '동행',
          affection: '신뢰',
          mood: '긴장',
          note: '',
        },
      ],
    });

    const synced = illustrationReferences(store, chat.id).characterProfiles[0]!;
    expect(synced.activeOutfitId).toBe('world-current');
    expect(synced.outfits?.[0]?.prompt).toBe('wet black raincoat, red scarf, dark boots');

    const stored = readChatWorldState(store, chat.id);
    expect(stored.characters[0]?.outfitPrompt).toBe('wet black raincoat, red scarf, dark boots');

    const frozen = freezeWorldStateForPrompt(store, chat.id);
    expect(frozen?.characters?.[0]?.outfit).toBe('젖은 검은 레인코트와 붉은 스카프');
    expect(frozen?.characters?.[0]).not.toHaveProperty('outfitPrompt');
  });

  test('codexRefineIllustrationInstructions allows verbatim speech bubbles in comic directing mode', () => {
    const standard = codexRefineIllustrationInstructions('standard');
    const comic = codexRefineIllustrationInstructions('comic');
    expect(standard).toContain('speech bubbles out of the image');
    expect(comic).not.toContain('speech bubbles out of the image');
    expect(comic).toContain('speech bubbles quoting exact verbatim dialogue');
  });

  test('parseStoryboard falls back to fixed.focus when selectedMoments omits visualBrief, while auto mode still requires it', () => {
    const text = 'Mira raised the brass lantern against the harbor fog.';
    const blocks = splitSource({
      id: 'src-1',
      chatId: 'c1',
      hash: createHash('sha256').update(text).digest('hex'),
      text,
    });
    const selectedPayload = JSON.stringify({
      heroIndex: 0,
      targets: [
        {
          id: 'm0',
          prompt: {
            prompt: '1girl, Mira raising brass lantern in dense harbor fog',
            negativePrompt: 'blurry',
            caption: 'Mira raises the lantern.',
          },
        },
      ],
    });
    const parsed = parseStoryboard(
      selectedPayload,
      blocks,
      1,
      'comfyui',
      false,
      [],
      [
        {
          startAnchor: blocks[0]!.anchor,
          endAnchor: blocks[0]!.anchor,
          focus: 'Mira raising the brass lantern',
        },
      ]
    );
    expect(parsed.targets[0]?.visualBrief).toBe('Mira raising the brass lantern');

    const autoPayload = JSON.stringify({
      heroIndex: 0,
      targets: [
        {
          startAnchor: blocks[0]!.anchor,
          endAnchor: blocks[0]!.anchor,
          focus: 'Mira raising the brass lantern',
          prompt: {
            prompt: '1girl, Mira raising brass lantern in dense harbor fog',
            negativePrompt: 'blurry',
            caption: 'Mira raises the lantern.',
          },
        },
      ],
    });
    expect(() => parseStoryboard(autoPayload, blocks, 1, 'comfyui', false)).toThrow(
      /ILLUSTRATION_STORYBOARD_INVALID/u
    );
  });

  test('resource_patch allows legitimate nested id fields while blocking prototype keys and storage-protected paths', () => {
    const store = createStore();
    const input = fixtureBotInput('Lore ID Bot', 'Desc');
    input.package.nativeRisu.card.extensions = {};
    input.package.nativeRisu.card.character_book = {
      entries: [
        { id: 1, comment: 'Harbor', keys: ['harbor'], content: 'Foggy pier', enabled: true },
      ],
    };
    const bot = store.product.content(input) as Content;

    const patched = patchHelperResource(store, 'content', bot.id, bot.revision, [
      {
        op: 'set',
        path: '/package/nativeRisu/card/character_book/entries/0/id',
        value: 42,
      },
      {
        op: 'set',
        path: '/package/nativeRisu/card/extensions/customMeta',
        value: { id: 'meta-1', label: 'ok' },
      },
    ]);
    expect(patched.revision).toBe(bot.revision + 1);
    const updated = store.product.available('content', bot.id) as Content;
    expect(
      (updated.package.nativeRisu.card.character_book as { entries: { id: number }[] }).entries[0]
        ?.id
    ).toBe(42);
    expect(
      (updated.package.nativeRisu.card.extensions as { customMeta: { id: string } }).customMeta.id
    ).toBe('meta-1');

    const blockedPaths: Array<{ op: 'set'; path: string; value: unknown }> = [
      { op: 'set', path: '/id', value: 'hacked' },
      { op: 'set', path: '/revision', value: 999 },
      { op: 'set', path: '/package/nativeRisu/sourceHash', value: '0'.repeat(64) },
      { op: 'set', path: '/package/nativeRisu/assets', value: [] },
      { op: 'set', path: '/package/images', value: [] },
      { op: 'set', path: '/package/nativeRisu', value: { card: {} } },
      {
        op: 'set',
        path: '/package/nativeRisu/card/extensions/evil',
        value: JSON.parse('{"__proto__":{"polluted":true}}'),
      },
    ];
    for (const change of blockedPaths) {
      expect(
        () => patchHelperResource(store, 'content', bot.id, updated.revision, [change]),
        change.path
      ).toThrow();
    }
  });

  test('MCP opens safe non-paid writes and enlarged 64K read limits while blocking paid actions and remote font fetches', async () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'MCP Freedom');
    const longText = 'A'.repeat(25_000);
    const scene = seedScene(store, chat.id, longText, 'seed-long-scene');

    // Single read up to 64K chars (previously rejected above 10K)
    const readLong = await callMcp(store, 'story_edit', {
      action: 'read',
      chatId: chat.id,
      sourceId: scene.id,
      target: 'original',
      limit: 25_000,
    });
    expect(readLong.isError).toBe(false);
    expect(readLong.value.text).toHaveLength(25_000);
    expect(readLong.value.nextOffset).toBeNull();

    // chat_manage profile_update accepts authorNote (previously stripped/rejected by strictObject)
    const profileRead = await callMcp(store, 'chat_manage', {
      action: 'profile_read',
      chatId: chat.id,
    });
    const profileUpdated = await callMcp(store, 'chat_manage', {
      action: 'profile_update',
      chatId: chat.id,
      expectedRevision: profileRead.value.profileRevision,
      authorNote: 'Keep the harbor mood quiet.',
    });
    expect(profileUpdated.isError).toBe(false);
    expect(profileUpdated.value.changed).toBe(true);

    // illustration_manage profiles_save & continuity_save work over MCP
    const profSaved = await callMcp(store, 'illustration_manage', {
      action: 'profiles_save',
      chatId: chat.id,
      expectedRevision: 0,
      profiles: [
        {
          name: 'Mira',
          gender: 'girl',
          appearance: 'silver hair, green eyes',
          outfits: [{ id: 'coat', label: 'Coat', prompt: 'black wool coat' }],
          activeOutfitId: 'coat',
        },
      ],
    });
    expect(profSaved.isError).toBe(false);
    expect(profSaved.value.changed).toBe(true);

    const contSaved = await callMcp(store, 'illustration_manage', {
      action: 'continuity_save',
      chatId: chat.id,
      expectedRevision: 0,
      edits: [{ fromSourceId: scene.id, toSourceId: scene.id, text: 'Lantern lit at dusk.' }],
    });
    expect(contSaved.isError).toBe(false);
    expect(contSaved.value.notes).toHaveLength(1);

    // context_notes notes_write works over MCP
    const noteSaved = await callMcp(store, 'context_notes', {
      action: 'notes_write',
      chatId: chat.id,
      body: { expectedRevision: 0, text: 'Remember the brass key.' },
    });
    expect(noteSaved.isError).toBe(false);
    expect(noteSaved.value.revision).toBe(1);

    // settings_manage single update works over MCP, while HTTPS font download and paid actions remain blocked
    const settingsRead = await callMcp(store, 'settings_manage', {
      action: 'read',
      chatId: chat.id,
    });
    const settingUpdated = await callMcp(store, 'settings_manage', {
      action: 'update',
      chatId: chat.id,
      setting: 'chat.storyUi',
      expectedRevision: settingsRead.value.chat.settingsRevision,
      value: true,
    });
    expect(settingUpdated.isError).toBe(false);
    expect(settingUpdated.value.value).toBe(true);

    const blockedFontFetch = await callMcp(store, 'settings_manage', {
      action: 'presentation_save',
      kind: 'font',
      title: 'Remote Font',
      url: 'https://example.test/font.woff2',
    });
    expect(blockedFontFetch).toMatchObject({
      isError: true,
      value: { code: 'MCP_OPERATION_UNAVAILABLE' },
    });

    const blockedPaid = await callMcp(store, 'illustration_manage', {
      action: 'generate',
      chatId: chat.id,
    });
    expect(blockedPaid).toMatchObject({
      isError: true,
      value: { code: 'MCP_OPERATION_UNAVAILABLE' },
    });

    // Zero helper_tasks created by stateless MCP operations
    expect(store.db.prepare('SELECT count(*) AS n FROM helper_tasks').get()!.n).toBe(0);
  });

  test('toolChoice "none" encodes cleanly across all 4 protocols while preserving the tools prefix', () => {
    const baseRequest: ProviderRequest = {
      role: 'helper',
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

    const responses = encodeResponses(baseRequest).body as Record<string, unknown>;
    expect(responses.tool_choice).toBe('none');
    expect(Array.isArray(responses.tools)).toBe(true);

    const chat = encodeChat(baseRequest).body as Record<string, unknown>;
    expect(chat.tool_choice).toBe('none');
    expect(Array.isArray(chat.tools)).toBe(true);

    const anthropic = encodeAnthropic({
      ...baseRequest,
      modelId: 'claude-sonnet-4-6',
      generation: { maxOutputTokens: 2048, temperature: null, thinkingMode: 'adaptive' },
    }).body as Record<string, unknown>;
    expect(anthropic.tool_choice).toEqual({ type: 'none' });
    expect(Array.isArray(anthropic.tools)).toBe(true);

    const vertex = encodeVertex({ ...baseRequest, modelId: 'gemini-2.5-pro' }, 'vertex-gemini-v1')
      .body as { toolConfig?: { functionCallingConfig?: { mode?: string } }; tools?: unknown[] };
    expect(vertex.toolConfig?.functionCallingConfig?.mode).toBe('NONE');
    expect(Array.isArray(vertex.tools)).toBe(true);
  });

  test('renderCharacterCardsBrief uses clean language-neutral structural labels', () => {
    const cards = normalizeStoryGuideCards([
      {
        name: 'Elena',
        aliases: ['Captain'],
        speechRegister: 'Crisp clipped English sentences',
        catchphrases: ['Stay sharp.'],
        relationships: 'Commands the harbor watch',
        coreTraits: 'Methodical under pressure',
      },
    ]);
    const brief = renderCharacterCardsBrief(cards, {
      ...defaultStoryGuideConfig(),
      work: 'Harbor Chronicles',
      position: 'Act 2',
    });
    expect(brief).toContain('Work: Harbor Chronicles');
    expect(brief).toContain('Position / spoiler boundary: Act 2');
    expect(brief).toContain('[Cached Character Voice Cards]');
    expect(brief).toContain('- Speech register: Crisp clipped English sentences');
    expect(brief).not.toMatch(/캐시된 캐릭터|말투·어조/u);
  });
});
