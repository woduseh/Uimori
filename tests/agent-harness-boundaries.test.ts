import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { splitSource } from '../core/auxiliary.js';
import {
  codexRefineIllustrationInstructions,
  novelAIIllustrationPromptRequest,
  parseNovelAIPromptFields,
} from '../core/illustration.js';
import { validateIllustrationAppearanceProfiles } from '../core/illustration-profiles.js';
import { parseStoryboard } from '../core/illustration-storyboard.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { Connection, Content, ModelPreset, ModelSnapshot } from '../core/product.js';
import {
  defaultStoryGuideConfig,
  normalizeStoryGuideCards,
  renderCharacterCardsBrief,
} from '../core/story-guide.js';
import { countTextTokens, textHeadTailTokenExcerpt } from '../core/text-tokens.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { previewChatBulkReplace } from '../server/chat/bulk-replace.js';
import {
  chatGenerationDefaults,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { titleSourceExcerpt } from '../server/chat/chat-title.js';
import { titleRequest } from '../server/chat/title-request.js';
import { judgeMainRefusal, mainJudgmentInput } from '../server/execution/main-judgment.js';
import { judgeTranslationRefusal } from '../server/execution/translation-judgment.js';
import { AGENT_TOOL_SPECS, helperToolDefinitions } from '../server/helper/agent-tools.js';
import { helperConfirmationGate } from '../server/helper/helper-confirmations.js';
import { HelperWorkspace } from '../server/helper/helper-workspace.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { saveIllustrationProfiles } from '../server/helper/helper-illustration-profiles.js';
import { patchHelperResource } from '../server/helper/helper-resource-editing.js';
import { sanitizeExtractedIllustrationProfiles } from '../server/illustration/illustration-profile-extractor.js';
import {
  illustrationReferences,
  updateIllustrationReferences,
} from '../server/illustration/illustration-settings.js';
import { Store } from '../server/store.js';
import { applyStoryGuide, storyGuideReservedTokens } from '../server/story/story-guide-runtime.js';
import {
  freezeWorldStateForPrompt,
  parseRefreshedWorldState,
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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-harness-boundaries-'));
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

  test('saveChatWorldState clears stale outfitPrompt when user edits outfit manually, while preserving it on non-outfit edits', () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Manual Outfit Edit');
    updateIllustrationReferences(store, chat.id, {
      expectedRevision: 0,
      references: [],
      chatCharacterProfiles: [
        { id: 'p-arin', name: '아린', gender: 'girl', appearance: 'black hair' },
      ],
    });

    const first = saveChatWorldState(store, chat.id, {
      expectedRevision: 0,
      time: '밤',
      location: '부두',
      summary: '비 오는 밤',
      goals: [],
      characters: [
        {
          id: 'char-arin',
          name: '아린',
          role: '주인공',
          location: '부두',
          outfit: '검은 레인코트',
          outfitPrompt: 'black raincoat',
          relation: '',
          affection: '',
          mood: '긴장',
          note: '',
        },
      ],
    });
    expect(illustrationReferences(store, chat.id).characterProfiles[0]?.outfits?.[0]?.prompt).toBe(
      'black raincoat'
    );

    // Editing mood without touching outfit preserves outfitPrompt
    const moodOnly = saveChatWorldState(store, chat.id, {
      expectedRevision: first.revision,
      time: first.time,
      location: first.location,
      summary: first.summary,
      goals: first.goals,
      characters: first.characters.map((c) => ({ ...c, mood: '안도' })),
    });
    expect(moodOnly.characters[0]?.outfitPrompt).toBe('black raincoat');

    // Editing outfit in UI while carrying untouched stale outfitPrompt clears the stale prompt and syncs the new outfit
    const outfitChanged = saveChatWorldState(store, chat.id, {
      expectedRevision: moodOnly.revision,
      time: moodOnly.time,
      location: moodOnly.location,
      summary: moodOnly.summary,
      goals: moodOnly.goals,
      characters: moodOnly.characters.map((c) => ({ ...c, outfit: '흰 원피스' })),
    });
    expect(outfitChanged.characters[0]?.outfitPrompt).toBeUndefined();
    expect(illustrationReferences(store, chat.id).characterProfiles[0]?.outfits?.[0]?.prompt).toBe(
      '흰 원피스'
    );
  });

  test('omitted read limits deliver full 25K scene and 20K resource field in one page, resource_save clone works, notes_write accepts top-level fields, and profiles_save auto-generates outfit IDs', async () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Ergonomics');
    const scene = seedScene(store, chat.id, '가나다라마바사아자차'.repeat(2_500), 'seed-25k');
    const bot = store.product.content(fixtureBotInput('Long Bot', 'B'.repeat(20_000))) as Content;

    // Omitted limit reads full 25K scene in 1 call (instead of legacy 3K-token paging)
    const sceneRead = await callMcp(store, 'story_edit', {
      action: 'read',
      chatId: chat.id,
      sourceId: scene.id,
      target: 'original',
    });
    expect(sceneRead.isError).toBe(false);
    expect(sceneRead.value.text).toHaveLength(25_000);
    expect(sceneRead.value.nextOffset).toBeNull();

    // Omitted textLimit reads full 20K description in 1 call (instead of legacy 2K-token paging)
    const resRead = await callMcp(store, 'resource_read', {
      kind: 'content',
      id: bot.id,
      path: '/package/nativeRisu/card/description',
    });
    expect(resRead.isError).toBe(false);
    expect(resRead.value.text).toHaveLength(20_000);
    expect(resRead.value.nextOffset).toBeNull();

    // resource_save clone works cleanly via strict schema
    const cloned = await callMcp(store, 'resource_save', {
      action: 'clone',
      kind: 'content',
      sourceId: bot.id,
      expectedSourceRevision: bot.revision,
      title: 'Cloned Long Bot',
    });
    expect(cloned.isError).toBe(false);
    expect(cloned.value.title).toBe('Cloned Long Bot');

    // context_notes notes_write accepts top-level fields without body wrapper
    const topLevelNote = await callMcp(store, 'context_notes', {
      action: 'notes_write',
      chatId: chat.id,
      expectedRevision: 0,
      text: 'Top-level note works cleanly.',
    });
    expect(topLevelNote.isError).toBe(false);
    expect(topLevelNote.value.revision).toBe(1);

    // profiles_save auto-generates outfit slot id when omitted
    const autoOutfit = await callMcp(store, 'illustration_manage', {
      action: 'profiles_save',
      chatId: chat.id,
      expectedRevision: 0,
      profiles: [
        {
          name: 'Sora',
          appearance: 'short blue hair',
          outfits: [{ label: 'Raincoat', prompt: 'yellow raincoat' }],
        },
      ],
    });
    expect(autoOutfit.isError).toBe(false);
    const savedProfile = illustrationReferences(store, chat.id).characterProfiles[0]!;
    expect(savedProfile.outfits?.[0]?.id).toMatch(/^outfit-/u);
    expect(savedProfile.outfits?.[0]?.prompt).toBe('yellow raincoat');
  });

  test('every registered agent tool schema encodes cleanly across all 4 HTTP provider protocols', () => {
    const tools = AGENT_TOOL_SPECS.map((spec) => spec.definition);
    const base: ProviderRequest = {
      role: 'helper',
      modelId: 'gpt-5.4',
      stable: { contract: 'Help the user.', tools },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: 'Check tools.', controls: {} },
    };
    expect(() => encodeResponses(base)).not.toThrow();
    expect(() => encodeChat(base)).not.toThrow();
    expect(() => encodeAnthropic({ ...base, modelId: 'claude-sonnet-4-6' })).not.toThrow();
    expect(() =>
      encodeVertex({ ...base, modelId: 'gemini-2.5-pro' }, 'vertex-gemini-v1')
    ).not.toThrow();
  });

  test('Wave 1: strict nested schemas reject silent-loss keys, partial world_write preserves omitted fields, and expanded batch/read/patch capabilities work', async () => {
    const store = createStore();
    const chat = createFixtureChat(store, 'Wave 1 Contracts');
    const scene1 = seedScene(store, chat.id, '첫 번째 장면 본문입니다.', 'w1-s1');
    const scene2 = seedScene(store, chat.id, '두 번째 장면 본문입니다.', 'w1-s2');

    // 1. guide_cards_write rejects unknown key `voice` and allows speechRegister > 2000 chars
    const badCard = await callMcp(store, 'context_notes', {
      action: 'guide_cards_write',
      chatId: chat.id,
      cards: [{ name: 'Mira', voice: 'quiet' }],
    });
    expect(badCard.isError).toBe(true);
    expect(badCard.value.error).toContain('INVALID_ARGUMENTS');
    expect(badCard.value.error).toContain('voice');

    const longSpeech = '차분하고 단정한 존댓말. '.repeat(250);
    const goodCard = await callMcp(store, 'context_notes', {
      action: 'guide_cards_write',
      chatId: chat.id,
      cards: [{ name: 'Mira', speechRegister: longSpeech }],
    });
    expect(goodCard.isError).toBe(false);
    expect(goodCard.value.cards[0].speechRegister.length).toBeGreaterThan(2_000);

    // 2. context_notes world_write preserves omitted fields while explicit empty clears, and direct saveChatWorldState keeps full replacement
    const initialWorld = saveChatWorldState(store, chat.id, {
      expectedRevision: 0,
      time: '새벽',
      location: '항구 창고',
      summary: '폭풍 전야',
      goals: [{ text: '단서 확보', done: false }],
      characters: [{ name: '아린', mood: '긴장' }],
    });
    const timeOnly = await callMcp(store, 'context_notes', {
      action: 'world_write',
      chatId: chat.id,
      expectedRevision: initialWorld.revision,
      time: '정오',
    });
    expect(timeOnly.isError).toBe(false);
    expect(timeOnly.value.time).toBe('정오');
    expect(timeOnly.value.location).toBe('항구 창고');
    expect(timeOnly.value.summary).toBe('폭풍 전야');
    expect(timeOnly.value.goals).toHaveLength(1);
    expect(timeOnly.value.characters).toHaveLength(1);

    const clearGoals = await callMcp(store, 'context_notes', {
      action: 'world_write',
      chatId: chat.id,
      expectedRevision: timeOnly.value.revision,
      goals: [],
      summary: '',
    });
    expect(clearGoals.isError).toBe(false);
    expect(clearGoals.value.goals).toEqual([]);
    expect(clearGoals.value.summary).toBe('');
    expect(clearGoals.value.location).toBe('항구 창고');

    const fullReplace = saveChatWorldState(store, chat.id, {
      expectedRevision: clearGoals.value.revision,
      time: '밤',
    });
    expect(fullReplace.location).toBe('');
    expect(fullReplace.characters).toEqual([]);

    // 3. story_edit read supports batch sourceIds
    const batchRead = await callMcp(store, 'story_edit', {
      action: 'read',
      chatId: chat.id,
      sourceIds: [scene1.id, scene2.id],
    });
    expect(batchRead.isError).toBe(false);
    expect(batchRead.value.items).toHaveLength(2);
    expect(batchRead.value.items[0].text).toContain('첫 번째 장면');
    expect(batchRead.value.items[1].text).toContain('두 번째 장면');

    // 4. outline_manage read supports includeIntent on overview and subtree
    const createdOutline = await callMcp(store, 'outline_manage', {
      action: 'write',
      chatId: chat.id,
      operations: [
        {
          op: 'create',
          ref: 'arc1',
          level: 'arc',
          title: '1부 항구',
          intent: '주인공이 폭풍 속에서 단서를 얻는 전개',
        },
        {
          op: 'create',
          parentRef: 'arc1',
          level: 'episode',
          title: '1화 도착',
          intent: '부두에서 첫 조우를 그린다',
        },
      ],
    });
    expect(createdOutline.isError).toBe(false);
    const overviewWithIntent = await callMcp(store, 'outline_manage', {
      action: 'read',
      chatId: chat.id,
      mode: 'overview',
      includeIntent: true,
    });
    expect(overviewWithIntent.isError).toBe(false);
    expect(overviewWithIntent.value.nodes[0].intent).toBe('주인공이 폭풍 속에서 단서를 얻는 전개');
    expect(overviewWithIntent.value.nodes[1].intent).toBe('부두에서 첫 조우를 그린다');

    // 5. resource_read includeBodies works on lorebook entries and resource_patch supports generic arrays + illustration-preset
    const botInput = fixtureBotInput('Lore & Array Bot', 'Base description');
    const card = botInput.package.nativeRisu.card as Record<string, unknown>;
    card.alternate_greetings = ['Greeting A', 'Greeting B'];
    card.character_book = {
      name: 'Lore',
      entries: [
        {
          id: 1,
          keys: ['harbor'],
          content: 'Harbor lore body text.',
          enabled: true,
          insertion_order: 10,
          name: 'Harbor',
        },
      ],
    };
    const bot = store.product.content(botInput) as Content;

    const loreRead = await callMcp(store, 'resource_read', {
      kind: 'content',
      id: bot.id,
      path: '/package/nativeRisu/card/character_book/entries',
      includeBodies: true,
    });
    expect(loreRead.isError).toBe(false);
    expect(loreRead.value.items[0].value.content).toBe('Harbor lore body text.');

    const arrayPatched = await callMcp(store, 'resource_patch', {
      kind: 'content',
      id: bot.id,
      expectedRevision: bot.revision,
      changes: [
        {
          op: 'insert',
          path: '/package/nativeRisu/card/alternate_greetings/2',
          value: 'Greeting C',
        },
        {
          op: 'move',
          path: '/package/nativeRisu/card/alternate_greetings/0',
          from: '/package/nativeRisu/card/alternate_greetings/2',
        },
        {
          op: 'remove',
          path: '/package/nativeRisu/card/alternate_greetings/1',
        },
      ],
    });
    expect(arrayPatched.isError).toBe(false);
    const readBack = await callMcp(store, 'resource_read', {
      kind: 'content',
      id: bot.id,
      path: '/package/nativeRisu/card/alternate_greetings',
    });
    expect(readBack.value.items.map((item: { value: string }) => item.value)).toEqual([
      'Greeting C',
      'Greeting B',
    ]);

    const presetList = await callMcp(store, 'resource_read', {
      kind: 'illustration-preset',
      action: 'list',
    });
    expect(presetList.isError).toBe(false);
    const clonedPreset = await callMcp(store, 'resource_save', {
      action: 'clone',
      kind: 'illustration-preset',
      sourceId: presetList.value.presets[0].id,
      expectedSourceRevision: presetList.value.presets[0].revision,
      title: 'Cloned Preset',
    });
    expect(clonedPreset.isError).toBe(false);
    const patchedPreset = await callMcp(store, 'resource_patch', {
      kind: 'illustration-preset',
      id: clonedPreset.value.id,
      expectedRevision: clonedPreset.value.revision,
      changes: [{ op: 'set', path: '/styleGuidance', value: 'Crisp ink lines' }],
    });
    expect(patchedPreset.isError).toBe(false);
    expect(patchedPreset.value.revision).toBe(clonedPreset.value.revision + 1);

    // 6. zodToToolSchema exposes operational maximum/maxItems and schema/handler limit parity holds
    const byName = new Map(AGENT_TOOL_SPECS.map((s) => [s.name, s.definition.inputSchema]));
    const dbSchema = byName.get('db_query') as {
      properties: Record<string, { maximum?: number }>;
    };
    const storySchema = byName.get('story_edit') as {
      properties: Record<string, { maximum?: number; maxItems?: number }>;
    };
    expect(dbSchema.properties.limit?.maximum).toBe(500);
    expect(dbSchema.properties.maxCellChars?.maximum).toBe(200_000);
    expect(storySchema.properties.sourceIds?.maxItems).toBe(64);
    expect(storySchema.properties.limit?.maximum).toBe(200_000);

    const searchMax = await callMcp(store, 'story_edit', {
      action: 'search',
      chatId: chat.id,
      patterns: ['장면'],
      limit: 100,
    });
    expect(searchMax.isError).toBe(false);
    const listMax = await callMcp(store, 'chat_manage', { action: 'list', limit: 100 });
    expect(listMax.isError).toBe(false);
    const diagMax = await callMcp(store, 'code_check', {
      action: 'diagnose',
      kind: 'content',
      id: bot.id,
      limit: 500,
    });
    expect(diagMax.isError).toBe(false);
    const dbMax = await callMcp(store, 'db_query', {
      sql: 'SELECT id FROM agent_chats',
      limit: 500,
    });
    expect(dbMax.isError).toBe(false);
    const guideMax = await callMcp(store, 'guide_read', {
      name: 'CBS-REFERENCE',
      limit: 100_000,
    });
    expect(guideMax.isError).toBe(false);
  });

  test('Wave 2: MCP opens non-paid chat_manage.create and task_control.cancel, cut_delete targets resolve cleanly, and 1-step bulk_replace_apply + compact preview work', async () => {
    const store = createStore();
    const botInput = fixtureBotInput('MCP Start Bot', 'Opening bot description');
    (botInput.package.nativeRisu.card as Record<string, unknown>).first_mes =
      '항구의 종소리가 울렸다.';
    const bot = store.product.content(botInput) as Content;

    // 1. chat_manage.create over MCP succeeds for authored opening with 0 paid calls and rejects non-authored starts
    const createdAuthored = await callMcp(store, 'chat_manage', {
      action: 'create',
      botId: bot.id,
      startId: 'start-0',
    });
    expect(createdAuthored.isError, JSON.stringify(createdAuthored.value)).toBe(false);
    expect(createdAuthored.value.openingRun?.status).toBe('completed');
    const createdChatId = String(createdAuthored.value.chatId);
    expect(
      store.db
        .prepare("SELECT count(*) AS n FROM runs WHERE chat_id=? AND status!='completed'")
        .get(createdChatId)!.n
    ).toBe(0);
    expect(store.db.prepare('SELECT count(*) AS n FROM attempts').get()!.n).toBe(0);

    const chatsBefore = store.db.prepare('SELECT count(*) AS n FROM chats').get()!.n;
    const origAvailable = store.product.available.bind(store.product);
    const availableSpy = vi.spyOn(store.product, 'available').mockImplementation(((
      kind: 'content',
      id: string
    ) => {
      const value = origAvailable(kind, id);
      if (kind === 'content' && id === bot.id) {
        const cloned = structuredClone(value) as Content;
        cloned.package.starts = [
          ...(cloned.package.starts ?? []),
          { id: 'start-generated', title: '생성 도입', mode: 'generated' as 'authored', text: '' },
        ];
        return cloned;
      }
      return value;
    }) as typeof store.product.available);
    try {
      const blockedGenerated = await callMcp(store, 'chat_manage', {
        action: 'create',
        botId: bot.id,
        startId: 'start-generated',
      });
      expect(blockedGenerated.isError).toBe(true);
      expect(blockedGenerated.value.code).toBe('MCP_OPERATION_UNAVAILABLE');
      expect(store.db.prepare('SELECT count(*) AS n FROM chats').get()!.n).toBe(chatsBefore);
    } finally {
      availableSpy.mockRestore();
    }

    // 2. task_control.cancel over MCP cancels a queued run
    const queuedRun = store.createRun(
      createdChatId,
      {
        request: 'Cancel me',
        expectedRevision: store.chat(createdChatId).headRevision,
        expectedSettingsRevision: store.chat(createdChatId).settingsRevision,
        idempotencyKey: 'w2-cancel-run',
      },
      (current) => ({
        chatId: createdChatId,
        parentRevision: current.headRevision,
        settingsRevision: current.settingsRevision,
        settings: current.settings,
        request: 'Cancel me',
        history: store.history(current.headRevision),
        resources: [],
      })
    ).run;
    const cancelled = await callMcp(store, 'task_control', {
      action: 'cancel',
      kind: 'run',
      id: queuedRun.id,
    });
    expect(cancelled.isError).toBe(false);
    expect(cancelled.value.status).toBe('cancelled');

    // 3. illustration_manage cut_delete confirmation gate resolves exact illustration target
    const workspace = new HelperWorkspace(store);
    const conv = workspace.open({ kind: 'chat', chatId: createdChatId });
    const fakeTask = workspace.enqueue(conv.id, 'req-cut-del', '컷 삭제', {
      scope: { kind: 'chat', chatId: createdChatId },
      model: {
        id: 'm1',
        title: 'M',
        connectionId: 'c1',
        modelId: 'gemini-4-carbon',
        inputTokenLimit: 272_000,
        maxOutputTokens: 8_192,
        temperature: null,
        revision: 1,
        timeoutMs: 30_000,
        connection: {
          id: 'c1',
          title: 'C',
          protocol: 'fixture-sse-v1',
          endpoint: 'http://127.0.0.1/t',
          enabled: true,
          revision: 1,
          catalog: [],
          catalogError: null,
        },
      },
      history: [],
      persona: '',
      limits: { helperCalls: 6, totalCalls: 12 },
    });
    const held = helperConfirmationGate(
      store,
      workspace,
      fakeTask,
      'illustration_manage',
      { action: 'cut_delete', chatId: createdChatId, targetId: 'ill-cut-42' },
      'receipt-cut-42'
    );
    expect(held).toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      confirmation: {
        reason: 'delete',
        targets: [{ kind: 'illustration', id: 'ill-cut-42' }],
      },
    });

    // 4. story_edit bulk_replace_preview returns compact excerpts + headRevision (no full before/after), while HTTP preview keeps full text
    const sceneText = `${'앞 문단 '.repeat(80)}<span data-hero="Mira">Mira</span>가 항구에서 Mira를 불렀다.${' 뒤 문단'.repeat(80)}`;
    const sceneA = seedScene(store, createdChatId, sceneText, 'w2-bulk-a');
    const sceneB = seedScene(store, createdChatId, 'Mira는 등대에 도착했다.', 'w2-bulk-b');

    const httpPreview = previewChatBulkReplace(store, createdChatId, {
      find: 'Mira',
      replace: 'Sora',
      kind: 'original',
      protectMarkup: true,
    });
    expect(httpPreview.items[0]!.before).toBe(sceneText);
    expect(httpPreview.items[0]!.after).toContain('<span data-hero="Mira">Sora</span>');

    const toolPreview = await callMcp(store, 'story_edit', {
      action: 'bulk_replace_preview',
      chatId: createdChatId,
      find: 'Mira',
      replace: 'Sora',
      kind: 'original',
      protectMarkup: true,
    });
    expect(toolPreview.isError).toBe(false);
    expect(toolPreview.value.headRevision).toBe(sceneB.id);
    expect(toolPreview.value.items[0].before).toBeUndefined();
    expect(toolPreview.value.items[0].after).toBeUndefined();
    expect(toolPreview.value.items[0].excerpts.length).toBeGreaterThan(0);
    expect(toolPreview.value.items[0].excerpts[0].after).toContain(
      '<span data-hero="Mira">Sora</span>'
    );

    // 5. 1-step bulk_replace_apply via expectedHeadRevision (and REVISION_CONFLICT on stale head)
    const staleApply = await callMcp(store, 'story_edit', {
      action: 'bulk_replace_apply',
      chatId: createdChatId,
      find: 'Mira',
      replace: 'Sora',
      kind: 'original',
      protectMarkup: true,
      expectedHeadRevision: sceneA.id,
    });
    expect(staleApply.isError).toBe(true);
    expect(staleApply.value.code).toBe('REVISION_CONFLICT');

    const oneStepApply = await callMcp(store, 'story_edit', {
      action: 'bulk_replace_apply',
      chatId: createdChatId,
      find: 'Mira',
      replace: 'Sora',
      kind: 'original',
      protectMarkup: true,
      expectedHeadRevision: sceneB.id,
    });
    expect(oneStepApply.isError).toBe(false);
    expect(oneStepApply.value.updatedCount).toBe(2);
    expect(store.source(sceneA.id).text).toContain(
      '<span data-hero="Mira">Sora</span>가 항구에서 Sora를 불렀다.'
    );
    expect(store.source(sceneB.id).text).toBe('Sora는 등대에 도착했다.');
  });

  test('Wave 3: titleLanguage setting, unclamped titleRequest/head+tail excerpt, applyStoryGuide headroom trimming, expanded parsers, and NovelAI V5 dynamic limits', async () => {
    const store = createStore();

    // 1. titleLanguage defaults to 'ko', updates via settings_manage & saveChatGenerationDefaults, and preserves when omitted
    const initialDefaults = chatGenerationDefaults(store.db);
    expect(initialDefaults.titleLanguage).toBe('ko');
    const updatedViaMcp = await callMcp(store, 'settings_manage', {
      action: 'update',
      setting: 'newChat.titleLanguage',
      expectedRevision: initialDefaults.revision,
      value: 'story',
    });
    expect(updatedViaMcp.isError, JSON.stringify(updatedViaMcp.value)).toBe(false);
    expect(chatGenerationDefaults(store.db).titleLanguage).toBe('story');

    const omittedKeep = saveChatGenerationDefaults(store, {
      expectedRevision: chatGenerationDefaults(store.db).revision,
      maxCalls: 12,
      storyUi: false,
      storyUiStyle: 'auto',
      autoRefusalRetryEnabled: true,
      autoRefusalMaxRetries: 2,
    });
    expect(omittedKeep.titleLanguage).toBe('story');
    expect(omittedKeep.maxCalls).toBe(12);

    // 2. titleRequest leaves unknown-capability maxOutputTokens unclamped and caps known lowered-reasoning models at 4096 (not 1024)
    const unknownConn: Connection = {
      id: 'c-custom',
      title: 'Custom',
      protocol: 'openai-chat-v1',
      endpoint: 'https://example.com/v1/chat/completions',
      enabled: true,
      revision: 1,
      catalog: [],
      catalogError: null,
    };
    const unknownModel: ModelPreset = {
      id: 'm-custom',
      title: 'Custom Model',
      connectionId: unknownConn.id,
      modelId: 'my-custom-thinking-model',
      inputTokenLimit: 128_000,
      maxOutputTokens: 16_384,
      temperature: null,
      revision: 1,
      timeoutMs: 30_000,
    };
    const unknownReq = titleRequest(unknownModel, unknownConn, { contract: 'Title', task: 'Body' });
    expect(unknownReq.generation?.maxOutputTokens).toBe(16_384);

    const knownConn: Connection = {
      ...unknownConn,
      id: 'c-vertex',
      protocol: 'vertex-gemini-v1',
      endpoint:
        'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models',
    };
    const knownModel: ModelPreset = {
      ...unknownModel,
      id: 'm-gemini',
      connectionId: knownConn.id,
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 65_536,
    };
    const knownReq = titleRequest(knownModel, knownConn, { contract: 'Title', task: 'Body' });
    expect(knownReq.generation?.maxOutputTokens).toBe(4_096);

    // 3. titleSourceExcerpt preserves head and tail of long scenes
    const longScene = `HEAD_MARKER ${'middle filler prose sentence. '.repeat(2_500)} TAIL_MARKER`;
    const excerpt = titleSourceExcerpt(longScene, 4_000);
    expect(excerpt).toContain('HEAD_MARKER');
    expect(excerpt).toContain('TAIL_MARKER');
    expect(excerpt).toContain('[Middle source text omitted]');

    // 4. applyStoryGuide trims oversized brief.text to remaining writer headroom instead of dropping it
    const mainModel: ModelSnapshot = {
      id: 'm-small-writer',
      title: 'Small Writer',
      connectionId: 'c-fix',
      modelId: 'fixture-main',
      inputTokenLimit: 8_192,
      maxOutputTokens: 2_048,
      temperature: null,
      revision: 1,
      timeoutMs: 30_000,
      connection: {
        id: 'c-fix',
        title: 'Fix',
        protocol: 'fixture-sse-v1',
        endpoint: 'http://127.0.0.1/turn',
        enabled: true,
        revision: 1,
        catalog: [],
        catalogError: null,
      },
    };
    const snapshot: RunSnapshot = {
      chatId: 'chat-guide-trim',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 6 },
      request: 'Write the harbor confrontation scene.',
      history: [],
      resources: [],
      profile: {
        chatId: 'chat-guide-trim',
        revision: 1,
        routes: { main: { id: mainModel.id }, translation: null },
        image: false,
        models: { main: mainModel },
        promptPresets: {},
        packageAttachments: [],
        packages: [],
      },
      storyGuide: {
        revision: 1,
        config: { ...defaultStoryGuideConfig(), enabled: true, work: 'Harbor' },
      },
    };
    const hugeBrief = 'Detailed canon fact about the harbor district and its cast. '.repeat(1_500);
    const applied = applyStoryGuide(snapshot, {
      brief: {
        fingerprint: 'fp-1',
        text: hugeBrief,
        createdAt: new Date().toISOString(),
        parentRevision: null,
        configRevision: 1,
        origin: 'run',
        modelTitle: 'Guide',
      },
      usage: { modelCalls: 1, inputTokens: 100, outputTokens: 200, costUsd: 0 },
      error: null,
      cached: false,
    });
    expect(applied.storyGuide?.error).toBeUndefined();
    expect(applied.storyGuide?.brief?.text.length).toBeGreaterThan(200);
    expect(applied.storyGuide?.brief?.text.length).toBeLessThan(hugeBrief.length);

    // 5. parseRefreshedWorldState, illustration profiles, and extractor honor expanded caps
    const refreshed = parseRefreshedWorldState(
      JSON.stringify({
        time: 'T'.repeat(380),
        location: 'L'.repeat(380),
        summary: 'S'.repeat(7_500),
        goals: [],
        characters: [],
      })
    );
    expect(refreshed.time).toHaveLength(380);
    expect(refreshed.location).toHaveLength(380);
    expect(refreshed.summary).toHaveLength(7_500);

    const validatedProfiles = validateIllustrationAppearanceProfiles([
      {
        id: 'p1',
        name: 'Mira',
        appearance: 'a'.repeat(3_500),
        outfits: [{ id: 'o1', label: 'Coat', prompt: 'p'.repeat(1_800) }],
      },
    ]);
    expect(validatedProfiles[0]!.appearance).toHaveLength(3_500);
    expect(validatedProfiles[0]!.outfits?.[0]?.prompt).toHaveLength(1_800);

    const extracted = sanitizeExtractedIllustrationProfiles(
      JSON.stringify({
        profiles: Array.from({ length: 15 }, (_, idx) => ({
          name: `Char ${idx}`,
          appearance: 'long silver hair, '.repeat(150),
          outfits: Array.from({ length: 8 }, (_, oi) => ({
            label: `Set ${oi}`,
            prompt: 'coat, scarf, '.repeat(100),
          })),
        })),
      })
    );
    expect(extracted).toHaveLength(15);
    expect(extracted[0]!.outfits).toHaveLength(8);
    expect(extracted[0]!.appearance.length).toBeGreaterThan(2_000);
    expect(extracted[0]!.outfits?.[0]?.prompt.length).toBeGreaterThan(1_000);

    // 6. NovelAI V5 dynamic character max (22 vs 6) in prompt contract and references parser
    const v5Req = novelAIIllustrationPromptRequest(
      mainModel,
      {
        text: 'Scene text',
        styleGuidance: '',
        negativeGuidance: '',
        bot: null,
        persona: null,
        allowSkip: false,
        novelaiTargetMode: 'v5',
      },
      { maxOutputTokens: 4_096, temperature: null }
    );
    const v4Req = novelAIIllustrationPromptRequest(
      mainModel,
      {
        text: 'Scene text',
        styleGuidance: '',
        negativeGuidance: '',
        bot: null,
        persona: null,
        allowSkip: false,
        novelaiTargetMode: 'v4',
      },
      { maxOutputTokens: 4_096, temperature: null }
    );
    expect(v5Req.stable.contract).toContain('at most 22');
    expect(v4Req.stable.contract).toContain('at most 6');
    const parsedV5 = parseNovelAIPromptFields(
      { references: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      { novelaiModel: 'nai-diffusion-5-full' }
    );
    expect(parsedV5.references).toHaveLength(10);
    const parsedV4 = parseNovelAIPromptFields(
      { references: [1, 2, 3, 4, 5, 6, 7, 8] },
      { novelaiModel: 'nai-diffusion-4-5-full' }
    );
    expect(parsedV4.references).toHaveLength(6);
  });

  test('audit hardening: long translation/main refusal judgments stay within JEV budget via head-tail excerpt, storyGuideReservedTokens scales on small windows, and remaining nested tool schemas are typed', async () => {
    // 1. textHeadTailTokenExcerpt keeps head+tail and strictly respects maxTokens
    const longProse = `HEAD_ANCHOR ${'긴 한국어 장문 서술 단락입니다. '.repeat(3_500)} TAIL_ANCHOR`;
    const excerpt = textHeadTailTokenExcerpt(longProse, 400, { marker: '\n[...]\n' });
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.tokens).toBeLessThanOrEqual(400);
    expect(excerpt.text).toContain('HEAD_ANCHOR');
    expect(excerpt.text).toContain('TAIL_ANCHOR');

    // 2. judgeTranslationRefusal & judgeMainRefusal excerpt >32K-token responses instead of throwing JEV_INPUT_BUDGET
    const hugeTranslation = `BEGIN_TRANSLATION\n${'달빛이 항구의 돌바닥 위로 고요히 흘러내렸다. '.repeat(3_200)}\nEND_TRANSLATION`;
    expect(countTextTokens(hugeTranslation)).toBeGreaterThan(35_000);
    const hugeHash = createHash('sha256').update(hugeTranslation).digest('hex');
    const seenBodies: Record<string, unknown>[] = [];
    const jevFetch = async (_url: unknown, init?: RequestInit) => {
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          model: 'jev-latest',
          answers: { explicitRefusal: { type: 'noul', noul: 0.02 } },
          usage: { input_tokens: 100, output_tokens: 2 },
        })
      );
    };
    const baseHooks = {
      signal: new AbortController().signal,
      credential: () => 'fixture-jev-key',
      fetch: jevFetch as typeof fetch,
      onAttemptStart: () => 'att-jev',
      onAttemptFinish: () => {},
    };

    const shortResult = await judgeTranslationRefusal(
      '짧은 번역 결과입니다.',
      'a'.repeat(64),
      { threshold: 0.9 },
      baseHooks
    );
    expect(shortResult.verdict).toBe('accepted');
    const shortState = seenBodies.at(-1)!.state as Record<string, unknown>;
    expect(shortState.response).toBe('짧은 번역 결과입니다.');
    expect(shortState.truncatedForJudgment).toBeUndefined();

    const longTransResult = await judgeTranslationRefusal(
      hugeTranslation,
      hugeHash,
      { threshold: 0.9 },
      baseHooks
    );
    expect(longTransResult.verdict).toBe('accepted');
    const longTransState = seenBodies.at(-1)!.state as Record<string, unknown>;
    expect(longTransState.truncatedForJudgment).toBe(true);
    expect(longTransState.matchesSourceVerbatim).toBe(true);
    expect(String(longTransState.response)).toContain('BEGIN_TRANSLATION');
    expect(String(longTransState.response)).toContain('END_TRANSLATION');
    expect(countTextTokens(String(longTransState.response))).toBeLessThan(31_500);

    const longMainResult = await judgeMainRefusal(mainJudgmentInput(hugeTranslation), baseHooks);
    expect(longMainResult.verdict).toBe('accepted');
    const longMainState = seenBodies.at(-1)!.state as Record<string, unknown>;
    expect(longMainState.truncatedForJudgment).toBe(true);
    expect(String(longMainState.response)).toContain('BEGIN_TRANSLATION');
    expect(String(longMainState.response)).toContain('END_TRANSLATION');

    // 3. storyGuideReservedTokens scales proportionally on small windows and preserves 6,144 on large windows
    const makeGuideSnapshot = (inputTokenLimit: number) =>
      ({
        storyGuide: { revision: 1, config: { ...defaultStoryGuideConfig(), enabled: true } },
        contextPlan: {
          budget: { inputTokenLimit, estimator: 'o200k_base-v1' },
        },
      }) as unknown as RunSnapshot;
    expect(storyGuideReservedTokens(makeGuideSnapshot(8_192))).toBe(1_228);
    expect(storyGuideReservedTokens(makeGuideSnapshot(16_384))).toBe(2_457);
    expect(storyGuideReservedTokens(makeGuideSnapshot(272_000))).toBe(6_144);

    // 4. Typed schemas on story_edit items[].translation and illustration_manage outfits[].referenceCrop
    const defs = helperToolDefinitions({ review: false, separateWebSearch: false });
    const storySchema = defs.find((d) => d.name === 'story_edit')?.inputSchema as {
      properties: Record<string, unknown>;
    };
    const storyItemProps = (
      storySchema.properties.items as { items: { properties: Record<string, unknown> } }
    ).items.properties;
    const itemTransSchema = storyItemProps.translation as { properties?: Record<string, unknown> };
    expect(itemTransSchema.properties).toHaveProperty('expectedTextHash');
    expect(itemTransSchema.properties).toHaveProperty('changes');

    const illusSchema = defs.find((d) => d.name === 'illustration_manage')?.inputSchema as {
      properties: Record<string, unknown>;
    };
    const profileProps = (
      illusSchema.properties.profiles as { items: { properties: Record<string, unknown> } }
    ).items.properties;
    const outfitItems = (
      profileProps.outfits as {
        anyOf?: { items?: { properties?: Record<string, unknown> } }[];
        items?: { properties?: Record<string, unknown> };
      }
    ).anyOf
      ? (
          profileProps.outfits as {
            anyOf: { items?: { properties?: Record<string, unknown> } }[];
          }
        ).anyOf.find((b) => b.items)?.items
      : (profileProps.outfits as { items?: { properties?: Record<string, unknown> } }).items;
    expect(JSON.stringify(outfitItems?.properties?.referenceCrop)).toContain('"x"');
    expect(JSON.stringify(outfitItems?.properties?.referenceCrop)).toContain('"w"');
  });
});
