import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { defaultCreativePolicy, renderCreativePolicyDirectives } from '../core/creative-policy.js';
import {
  createEmptyNativeCreativeProgram,
  hasNativeEditRequestHook,
  isNativeCreativeProgram,
  NATIVE_PRESET_CHOICES_MAX,
  NATIVE_PRESET_CONTROLS_MAX,
  resolvePhemeAdapter,
  validateNativeCreativeProgram,
  type NativeCreativeProgramV1,
  type NativePresetControl,
} from '../core/creative-preset.js';
import {
  decodeMultiPromptValue,
  decodeSelectCustomPromptValue,
  encodeMultiPromptValue,
  encodeSelectCustomPromptValue,
} from '../core/native-preset-controls.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import type { PromptPreset } from '../core/product.js';
import {
  matchesPromptCombination,
  repairPromptCombinationValues,
} from '../core/prompt-combinations.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import {
  flattenSemanticProviderPrompt,
  isSemanticProviderPrompt,
} from '../core/provider-prompt.js';
import { buildMainInput } from '../core/provider.js';
import { planNativeMessages } from '../core/provider-messages.js';
import {
  PROMPT_COMPILER_VERSION,
  promptControls,
  reconcilePromptValues,
  resolveControlValues,
  resolvePromptValues,
  validateControlDefinitions,
  validateEditableRisuPrompt,
} from '../core/risu-prompt.js';
import { SEMANTIC_PROMPT_IR_VERSION } from '../core/semantic-prompt-ir.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createApp } from '../server/app.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { inspectNextRequest, previewNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import { resolveEffectiveMainPreset } from '../server/library/effective-main-preset.js';
import {
  buildNativePhemeControls,
  compileNativePresetToSemanticIr,
  extractNativePhemeProgram,
} from '../server/library/native-pheme-preset.js';
import { compileNativeWorkToSemanticIr } from '../server/library/native-work-compiler.js';
import {
  applyWorkspacePromptPreset,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import {
  captureResourceBundle,
  importResourceBundle,
  prepareBundle,
} from '../server/library/resource-bundle.js';
import { prepareNativeRisuRequest } from '../server/risu/risu-native-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { withContextProjection } from '../server/story/context-planning.js';

const dirs: string[] = [];
const stores: Store[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-pr3-'));
  dirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test',
    testMode: true,
    updateCheck: false,
  });
  await app.ready();
  apps.push(app);
  const store = (app as FastifyInstance & { store: Store }).store;
  const conn = store.product.connection({
    title: 'Test OpenAI',
    protocol: 'openai-responses-v1',
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'sk-test-pr3',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Test Main Model',
    connectionId: conn.id,
    modelId: 'gpt-5.4',
    maxOutputTokens: 1024,
    temperature: null,
    enabled: true,
  });
  const mw = modelWorkspace(store);
  updateModelWorkspace(store, {
    expectedRevision: mw.revision,
    routes: { ...mw.routes, main: { id: model.id } },
    translationPolicy: mw.translationPolicy,
  });
  return { app, store, dir, model };
}

function makeNativeWork(
  store: Store,
  options: { title?: string; mode?: 'novel' | 'roleplay' } = {}
) {
  const work = createEmptyNativeWork(options.mode ?? 'novel');
  work.premiseMd = '안개 낀 항구 도시의 야간 기록.';
  work.worldMd = '기차역과 낡은 등대가 마주 보는 해안 소도시.';
  return store.product.content({
    kind: 'bot',
    format: NATIVE_WORK_FORMAT,
    title: options.title ?? 'PR3 네이티브 작품',
    description: '선언형 컨트롤 검증용 작품',
    work,
  });
}

describe('v0.61 PR 3 — Declarative Native Preset Controls, Option Bridge & Zone 1-4 Prefix Cache', () => {
  test('supports select+allowCustomText, boolean, multi, text with >54 controls & >30 choices while keeping PromptValue primitive', () => {
    const base = createEmptyNativeCreativeProgram('novel');
    const manyControls: NativePresetControl[] = [];
    // 55 controls (exceeding WORK_FIELDS_MAX=40) including a multi control with 45 choices (exceeding WORK_CHOICES_MAX=30)
    manyControls.push({
      id: 'big_multi',
      type: 'multi',
      label: '확장 장르',
      group: '장르',
      maxSelected: 5,
      options: Array.from({ length: 45 }, (_, i) => ({
        id: `genre_${i + 1}`,
        label: `장르 ${i + 1}`,
        intent: `Genre directive ${i + 1}.`,
      })),
    });
    manyControls.push({
      id: 'custom_lang',
      type: 'select',
      label: '언어',
      group: '기본',
      default: 'ko',
      allowCustomText: true,
      customPlaceholder: '언어 입력',
      options: [
        { id: 'ko', label: '한국어', intent: 'Write in Korean.' },
        { id: 'en', label: 'English', intent: 'Write in English.' },
      ],
      template: 'Write in custom language: {{value}}.',
    });
    for (let i = 0; i < 53; i++) {
      manyControls.push({
        id: `flag_${i + 1}`,
        type: 'boolean',
        label: `토글 ${i + 1}`,
        default: false,
        intent: `Flag ${i + 1} enabled.`,
      });
    }
    expect(manyControls.length).toBe(55);

    const validated = validateNativeCreativeProgram({
      ...base,
      controls: manyControls,
      defaultControlValues: {
        big_multi: encodeMultiPromptValue(['genre_10', 'genre_2']),
        custom_lang: encodeSelectCustomPromptValue('고어체 한국어'),
        flag_1: true,
      },
    });
    expect(validated.controls?.length).toBe(55);

    const defs = promptControls(validated);
    expect(defs.length).toBe(55);
    expect(validateControlDefinitions(defs).length).toBe(55);

    // Multi values canonicalize into option-definition order so === equality is deterministic
    const resolved = resolveControlValues(defs, {
      big_multi: JSON.stringify(['genre_10', 'genre_2']),
      custom_lang: 'custom:고어체 한국어',
      flag_1: true,
    });
    expect(resolved.big_multi).toBe(JSON.stringify(['genre_2', 'genre_10']));
    expect(decodeMultiPromptValue(resolved.big_multi)).toEqual(['genre_2', 'genre_10']);
    expect(decodeSelectCustomPromptValue(resolved.custom_lang)).toBe('고어체 한국어');

    // Duplicate entries inside a multi value are strictly rejected
    expect(() =>
      resolveControlValues(defs, {
        big_multi: JSON.stringify(['genre_10', 'genre_2', 'genre_10']),
      })
    ).toThrow(/PROMPT_INVALID_CONTROL_VALUE/);

    // Every resolved value is strictly primitive (string | number | boolean | null) for v0.18.0+ compatibility
    for (const val of Object.values(resolved)) {
      expect(val === null || ['string', 'number', 'boolean'].includes(typeof val)).toBe(true);
    }

    // Exceeding maxSelected on multi fails validation/reconciles cleanly
    const tooManySelected = reconcilePromptValues(defs, {
      big_multi: JSON.stringify(['genre_1', 'genre_2', 'genre_3', 'genre_4', 'genre_5', 'genre_6']),
    });
    expect(tooManySelected.resetKeys).toContain('big_multi');

    // Dedicated native preset caps still fail closed when exceeded
    const tooManyControls = Array.from({ length: NATIVE_PRESET_CONTROLS_MAX + 1 }, (_, i) => ({
      id: `overflow_${i}`,
      type: 'boolean' as const,
      label: `초과 ${i}`,
      intent: 'Overflow.',
    }));
    expect(() => validateNativeCreativeProgram({ ...base, controls: tooManyControls })).toThrow();

    const tooManyChoices: NativePresetControl = {
      id: 'overflow_choices',
      type: 'multi',
      label: '선택지 초과',
      options: Array.from({ length: NATIVE_PRESET_CHOICES_MAX + 1 }, (_, i) => ({
        id: `c_${i}`,
        label: `C ${i}`,
        intent: `Choice ${i}`,
      })),
    };
    expect(() => validateNativeCreativeProgram({ ...base, controls: [tooManyChoices] })).toThrow();
  });

  test('extractNativePhemeProgram preserves all Phēmē options as declarative controls without baking into responseStyleMd or readerPreferencesMd', async () => {
    const { app, store } = await makeApp();
    const phemeNovel = builtinPromptTemplate('pheme-novel')!;
    const sourceValues = {
      pheme_output_language: '5',
      pheme_custom_language: '우아한 고전 한국어',
      pheme_persona: '1',
      pheme_adult_context: '1',
      pheme_register: '1',
      pheme_style_reference: '어슐러 르 귄',
      pheme_genre_noir_crime: '1',
      pheme_genre_mystery: '1',
      pheme_genre_size: '1',
      pheme_size_scenario: '1',
      pheme_custom_genre: '항구 안개 미스터리',
      pheme_emphasis_dialogue: '1',
      pheme_emphasis_monologue: '1',
      pheme_initiative: '2',
      pheme_pacing: '2',
      pheme_density: '1',
      pheme_novel_length: '5',
      pheme_custom_length: '1200',
      pheme_reader_preference: '고요한 밤바다와 절제된 여운을 좋아합니다.',
    };

    const extracted = extractNativePhemeProgram(phemeNovel.program, sourceValues);
    expect(extracted.controls?.length).toBe(buildNativePhemeControls('novel').length);
    // Not baked into static markdown!
    expect(extracted.direction.responseStyleMd).toBeUndefined();
    expect(extracted.direction.readerPreferencesMd).toBeUndefined();
    // Preserved as declarative defaultControlValues!
    expect(extracted.defaultControlValues?.language).toBe('custom:우아한 고전 한국어');
    expect(extracted.defaultControlValues?.persona_unused).toBe(true);
    expect(extracted.defaultControlValues?.adult_context).toBe(true);
    expect(extracted.defaultControlValues?.register).toBe('contemporary_literary');
    expect(extracted.defaultControlValues?.style_reference).toBe('어슐러 르 귄');
    expect(decodeMultiPromptValue(extracted.defaultControlValues?.genres)).toEqual([
      'mystery',
      'noir_crime',
      'size',
    ]);
    expect(extracted.defaultControlValues?.size_scenario).toBe('giant');
    expect(extracted.defaultControlValues?.custom_genre).toBe('항구 안개 미스터리');
    expect(decodeMultiPromptValue(extracted.defaultControlValues?.emphasis)).toEqual([
      'dialogue',
      'monologue',
    ]);
    expect(extracted.defaultControlValues?.initiative).toBe('proactive');
    expect(extracted.defaultControlValues?.pacing).toBe('event_advance');
    expect(extracted.defaultControlValues?.density).toBe('compressed');
    expect(extracted.defaultControlValues?.length).toBe('custom:1200');
    expect(extracted.defaultControlValues?.reader_preference).toBe(
      '고요한 밤바다와 절제된 여운을 좋아합니다.'
    );

    // Clone via HTTP endpoint saves resolved defaultControlValues on preset.values too
    const savedSource = store.product.promptPreset({
      title: 'Phēmē Novel 원본',
      role: 'main',
      program: phemeNovel.program,
      values: sourceValues,
    }) as PromptPreset;
    const cloneRes = await app.inject({
      method: 'POST',
      url: `/api/prompt-presets/${savedSource.id}/clone-native`,
      payload: {},
    });
    expect(cloneRes.statusCode).toBe(200);
    const cloned = cloneRes.json() as PromptPreset;
    expect(isNativeCreativeProgram(cloned.program)).toBe(true);
    expect(cloned.values?.language).toBe('custom:우아한 고전 한국어');
    expect(cloned.values?.register).toBe('contemporary_literary');
    expect(decodeMultiPromptValue(cloned.values?.genres)).toEqual([
      'mystery',
      'noir_crime',
      'size',
    ]);

    // Works with SavedPromptCombination + repair + chat_prompt_options fixed/one-off + .uimori v3 transfer!
    const ws = promptWorkspace(store);
    applyWorkspacePromptPreset(store, {
      expectedRevision: ws.revision,
      role: 'main',
      presetId: cloned.id,
    });
    const comboRes = await app.inject({
      method: 'POST',
      url: '/api/prompt-combinations',
      payload: {
        title: '느와르 장문 조합',
        role: 'main',
        values: {
          ...cloned.values,
          register: 'web_novel',
          genres: JSON.stringify(['noir_crime', 'cyberpunk']),
        },
        workspaceRevision: promptWorkspace(store).revision,
      },
    });
    expect(comboRes.statusCode).toBe(200);
    const combo = comboRes.json();
    expect(
      matchesPromptCombination(combo, { kind: 'preset', id: cloned.id }, 'main', cloned.program)
    ).toBe(true);
    const repaired = repairPromptCombinationValues(combo, cloned.program);
    expect(repaired.register).toBe('web_novel');
    expect(repaired.genres).toBe(JSON.stringify(['cyberpunk', 'noir_crime']));

    // chat_prompt_options fixed + one-off overrides work seamlessly on Native preset
    const chatOptions = new ChatOptionsStore(store);
    const work = makeNativeWork(store, { title: '옵션 연동 작품', mode: 'novel' });
    const chat = store.createChat('옵션 연동 채팅', { botId: work.id });
    const initialState = chatOptions.get(chat.id);
    expect(initialState.controls?.length).toBe(buildNativePhemeControls('novel').length);
    chatOptions.fixed(
      chat.id,
      {
        operationId: 'op-fix-1',
        expectedRevision: initialState.revision,
        binding: initialState.binding,
        values: {
          language: 'en',
          genres: JSON.stringify(['noir_crime', 'cyberpunk']),
        },
      },
      'req-fix-1'
    );
    const afterFix = chatOptions.get(chat.id);
    expect(afterFix.fixedValues.language).toBe('en');
    // Canonical order matches PHEME_GENRE_SPECS order (cyberpunk precedes noir_crime)
    expect(afterFix.fixedValues.genres).toBe(JSON.stringify(['cyberpunk', 'noir_crime']));

    // .uimori v3 bundle round-trip preserves controls, defaultControlValues, values, and combinations
    const bundle = captureResourceBundle(
      store,
      [{ kind: 'prompt-preset', id: cloned.id }],
      'library'
    );
    const prepared = prepareBundle(bundle);
    expect(prepared.preview.warnings.filter((w) => w.code === 'COMBINATION_INACTIVE')).toEqual([]);
    const importDir = mkdtempSync(join(tmpdir(), 'uimori-v061-pr3-import-'));
    dirs.push(importDir);
    const importStore = new Store(join(importDir, 'import.sqlite'));
    stores.push(importStore);
    importResourceBundle(importStore, {
      file: bundle,
      digest: prepared.preview.digest,
      idempotencyKey: 'pr3-native-controls-roundtrip',
    });
    const importedPreset = importStore.product
      .all('prompt-preset')
      .find((item) => item.title === cloned.title) as PromptPreset;
    expect(importedPreset).toBeTruthy();
    expect(isNativeCreativeProgram(importedPreset.program)).toBe(true);
    expect((importedPreset.program as NativeCreativeProgramV1).controls?.length).toBe(
      buildNativePhemeControls('novel').length
    );
    expect(importedPreset.values?.language).toBe('custom:우아한 고전 한국어');
  });

  test('changing declarative controls leaves Zones 1-4 byte-for-byte identical (0-byte prefix cache drift) and updates Zone 5 only', async () => {
    const { store } = await makeApp();
    const phemeNovel = builtinPromptTemplate('pheme-novel')!;
    const nativeProgram = extractNativePhemeProgram(phemeNovel.program, {});
    const preset = store.product.promptPreset({
      title: '캐시 불변 네이티브 Phēmē',
      role: 'main',
      program: nativeProgram,
      values: resolvePromptValues(nativeProgram, {}),
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: preset.id,
    });
    const work = makeNativeWork(store, { title: '프리픽스 캐시 검증 작품', mode: 'novel' });
    const chat = store.createChat('캐시 불변 채팅', { botId: work.id });

    const chatOptions = new ChatOptionsStore(store);
    let fixSeq = 0;
    const compileWith = (overrides: Record<string, string | boolean>) => {
      const state = chatOptions.get(chat.id);
      chatOptions.fixed(
        chat.id,
        {
          operationId: `op-cache-${++fixSeq}`,
          expectedRevision: state.revision,
          binding: state.binding,
          values: overrides,
        },
        `req-cache-${fixSeq}`
      );
      const profile = store.product.snapshot(chat.id, 'main', null);
      const snapshot = store.transaction(() =>
        freezeReservationSnapshot(
          store,
          {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: chat.settingsRevision,
            settings: chat.settings,
            request: '항구 등대 앞 돌계단에 발을 디딘다.',
            history: [],
            resources: store.product.resources(chat.id, profile),
            profile,
          },
          { purpose: 'run', runId: `run-cache-${Math.random()}` }
        )
      );
      const readySnapshot = snapshot.contextPlan
        ? withContextProjection(snapshot, [], null)
        : snapshot;
      const built = buildMainProviderRequest(readySnapshot);
      expect(isSemanticProviderPrompt(built.request.prompt)).toBe(true);
      return built.request.prompt;
    };

    const promptA = compileWith({
      language: 'ko',
      register: 'auto',
      genres: '[]',
      emphasis: '[]',
      persona_unused: false,
      adult_context: false,
      reader_preference: '',
    });
    const promptB = compileWith({
      language: 'custom:고어체 한국어',
      register: 'contemporary_literary',
      genres: JSON.stringify(['noir_crime', 'mystery']),
      emphasis: JSON.stringify(['dialogue', 'monologue']),
      persona_unused: true,
      adult_context: true,
      length: 'custom:1500',
      reader_preference: '빗소리와 젖은 돌바닥의 감각을 살려 주세요.',
    });

    if (!isSemanticProviderPrompt(promptA) || !isSemanticProviderPrompt(promptB)) {
      throw new Error('Expected SemanticProviderPrompt');
    }

    const extractZones1to4 = (prompt: typeof promptA) =>
      prompt.messages
        .filter((msg) => {
          const zone = prompt.layout.blocks[msg.id]?.zone;
          return (
            zone === 'constitution' ||
            zone === 'canon' ||
            zone === 'workingMemory' ||
            zone === 'immutableTranscript'
          );
        })
        .map((msg) => ({
          id: msg.id,
          role: msg.role,
          zone: prompt.layout.blocks[msg.id]?.zone,
          content: msg.content,
        }));

    // Zone 1-4 MUST be byte-for-byte identical!
    expect(JSON.stringify(extractZones1to4(promptB))).toBe(
      JSON.stringify(extractZones1to4(promptA))
    );

    // Zone 5 carries all active control directives + reader preference + personaUse meta!
    const zone5B = JSON.stringify(
      promptB.messages.filter((msg) => promptB.layout.blocks[msg.id]?.zone === 'turnFrame')
    );
    expect(zone5B).toContain('Response Language — Custom: 고어체 한국어.');
    expect(zone5B).toContain('**Prose Register —** Contemporary Literary Fiction.');
    expect(zone5B).toContain('**Noir / Crime**');
    expect(zone5B).toContain('**Mystery / Investigation**');
    expect(zone5B).toContain('**Dialogue**');
    expect(zone5B).toContain('**Internal Monologue**');
    expect(zone5B).toContain('Approximate floor: 1500 English-equivalent words');
    expect(zone5B).toContain('**Persona Use — Unused.**');
    expect(zone5B).toContain('adult fiction content policy');
    expect(zone5B).toContain('<reader_preference priority=\\"soft\\">');
    expect(zone5B).toContain('빗소리와 젖은 돌바닥의 감각을 살려 주세요.');
    expect(promptB.meta?.personaUse).toBe('unused');
    expect(promptA.meta?.personaUse).toBe('included');
  });
});

describe('v0.61 PR 3 — Unified CreativePolicy Renderer', () => {
  test('renders identical CreativePolicy directives across NativePreset and NativeWork compilers (including RP Input Authority)', () => {
    const rpPolicy = defaultCreativePolicy('roleplay');
    const rpText = renderCreativePolicyDirectives(rpPolicy);
    expect(rpText).toContain('**Input Authority — Attempt.**');
    expect(rpText).toContain('**Authorship Scope — Reserved.**');
    expect(rpText).toContain('**Response Unit — Exchange.**');

    const novelPolicy = {
      ...defaultCreativePolicy('novel'),
      form: 'epistolary' as const,
      perspective: {
        person: 'first' as const,
        distance: 'deep' as const,
        focalCharacterName: '서하',
        unreliableNarrator: true,
      },
    };
    const novelText = renderCreativePolicyDirectives(novelPolicy);
    expect(novelText).toContain('**Input Authority — Established Direction.**');
    expect(novelText).toContain('**Authorship Scope — Shared.**');
    expect(novelText).toContain('**Response Unit — Manuscript.**');
    expect(novelText).toContain('**Selected POV —**');
    expect(novelText).toContain('서하');
    expect(novelText).toContain('**Narrator — Unreliable.**');
    expect(novelText).toContain('**Literary Form — Epistolary.**');

    // Verify both compileNativePresetToSemanticIr and compileNativeWorkToSemanticIr emit the unified clauses
    const work = createEmptyNativeWork('roleplay');
    work.premiseMd = '야간 서점의 손님.';
    const dummySnapshot = {
      chatId: 'chat-unified',
      parentRevision: null,
      settingsRevision: 1,
      settings: {
        promptCacheOptimizePrompt: true,
        promptCacheIsolateDynamicLore: true,
      } as never,
      request: '문을 열고 인사한다.',
      history: [],
      resources: [],
      profile: {
        nativeWork: {
          contentId: 'w-1',
          revision: 1,
          title: '서점',
          description: '',
          work,
        },
      } as never,
      narrative: {
        effectivePolicy: novelPolicy,
        hasAuthoritativePerspective: true,
        isNativeWork: true,
        hasStrictEpistemics: false,
        isVerifiedPhemeRisu: false,
        canonEntityIndexMd: '',
        turnFrameMd: '',
        factCount: 0,
        openThreadCount: 0,
      } as never,
    };
    const dummyInput = buildMainInput(dummySnapshot as never, [], []);
    const fromPreset = compileNativePresetToSemanticIr({
      snapshot: dummySnapshot as never,
      program: createEmptyNativeCreativeProgram('novel'),
      packages: [],
      input: dummyInput,
    });
    const fromWork = compileNativeWorkToSemanticIr({
      snapshot: dummySnapshot as never,
      packages: [],
      input: dummyInput,
    });
    const extractDirectives = (compiled: ReturnType<typeof compileNativePresetToSemanticIr>) =>
      compiled.messages
        .filter((msg) => compiled.layout?.blocks[msg.id]?.turnFrameSlot === 'directives')
        .flatMap((msg) =>
          msg.content.filter((part) => part.type === 'text').map((part) => part.text)
        )
        .join('\n\n');
    const presetDir = extractDirectives(fromPreset);
    const workDir = extractDirectives(fromWork);
    expect(presetDir).toBe(novelText);
    expect(workDir).toBe(novelText);
  });
});

describe('v0.61 PR 3 — Lua & editRequest Risu Card Safe Compatibility', () => {
  test('pure triggerlua Risu card without editRequest stays on Semantic IR directly and isolates native preset controls from CBS globals', async () => {
    const { store } = await makeApp();
    const nativeProgram = extractNativePhemeProgram(builtinPromptTemplate('pheme')!.program, {
      pheme_register: '1',
    });
    nativeProgram.constitution.proseCraftMd = `${nativeProgram.constitution.proseCraftMd ?? ''}\nUNIQUE_NATIVE_PROSE_EDIT_8821`;
    const preset = store.product.promptPreset({
      title: '네이티브 + 순수 Lua 호환',
      role: 'main',
      program: nativeProgram,
      values: resolvePromptValues(nativeProgram, nativeProgram.defaultControlValues ?? {}),
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: preset.id,
    });

    const luaBot = store.product.content({
      kind: 'bot',
      title: '순수 Lua 봇',
      description: 'editRequest 없는 Lua 카드',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-pure-lua',
        revision: 1,
        title: '루아봇',
        description: '항구 안내자',
        identity: { name: '루아봇', description: '항구 안내자' },
        body: '항구 안내자',
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: '루아봇',
            description: '항구 안내자',
            extensions: {
              risuai: {
                triggerscript: [
                  {
                    comment: 'pure lua',
                    type: 'input',
                    conditions: [],
                    effect: [
                      {
                        type: 'triggerlua',
                        code: `
function onInput(triggerId)
  setChatVar(triggerId, 'lua_input_seen', 'yes')
end
listenEdit('editDisplay', function(triggerId, text)
  return text
end)
`,
                      },
                    ],
                  },
                ],
              },
            },
          },
          assets: [],
          sourceHash: 'c'.repeat(64),
        },
      },
    });
    const chat = store.createChat('순수 Lua + 네이티브 채팅', { botId: luaBot.id });
    const profile = store.product.snapshot(chat.id, 'main', null);
    const frozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '항구로 걸어간다.',
          history: [],
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        { purpose: 'run', runId: 'run-pure-lua-native' }
      )
    );
    expect(hasNativeEditRequestHook(frozen)).toBe(false);

    const prepared = await prepareNativeRisuRun(frozen);
    expect(prepared.nativeRisuExecution?.variables.lua_input_seen).toBe('yes');
    const built = buildMainProviderRequest(prepared);
    expect(isSemanticProviderPrompt(built.request.prompt)).toBe(true);

    // prepareNativeRisuRequest keeps SemanticProviderPrompt untouched!
    const afterReq = await prepareNativeRisuRequest(built.snapshot, built.request);
    expect(isSemanticProviderPrompt(afterReq.request.prompt)).toBe(true);
    expect(JSON.stringify(afterReq.request.prompt)).toContain('UNIQUE_NATIVE_PROSE_EDIT_8821');
    expect(JSON.stringify(afterReq.request.prompt)).toContain(
      '**Prose Register —** Contemporary Literary Fiction.'
    );

    // Preview does NOT emit NATIVE_EDIT_REQUEST_DEFERRED for pure triggerlua without editRequest
    const preview = await previewNextRequest(store, chat.id, '항구로 걸어간다.');
    expect(preview.error).toBeNull();
    expect(preview.semantic?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(preview.caveats).not.toContain('NATIVE_EDIT_REQUEST_DEFERRED');
  });

  test('Lua listenEdit("editRequest") Risu card flattens Native IR in-memory without 400, preserves 100% of user edits, replays deterministically, and encodes across all providers', async () => {
    const { store } = await makeApp();
    const nativeProgram = extractNativePhemeProgram(builtinPromptTemplate('pheme-novel')!.program, {
      pheme_register: '1',
      pheme_genre_noir_crime: '1',
    });
    nativeProgram.constitution.creativePrinciplesMd = `${nativeProgram.constitution.creativePrinciplesMd ?? ''}\nUSER_CUSTOM_PRINCIPLE_MARKER_9914`;
    const preset = store.product.promptPreset({
      title: '편집된 네이티브 + editRequest 호환',
      role: 'main',
      program: nativeProgram,
      values: resolvePromptValues(nativeProgram, nativeProgram.defaultControlValues ?? {}),
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: preset.id,
    });

    const editReqLuaBot = store.product.content({
      kind: 'bot',
      title: 'Lua editRequest 봇',
      description: 'listenEdit editRequest 포함',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-lua-editreq',
        revision: 1,
        title: '에딧리퀘봇',
        description: '요청 변환 봇',
        identity: { name: '에딧리퀘봇', description: '요청 변환 봇' },
        body: '요청 변환 봇',
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: '에딧리퀘봇',
            description: '요청 변환 봇',
            extensions: {
              risuai: {
                triggerscript: [
                  {
                    comment: 'lua editRequest hook',
                    type: 'start',
                    conditions: [],
                    effect: [
                      {
                        type: 'triggerlua',
                        code: `
listenEdit('editRequest', function(triggerId, data)
  setChatVar(triggerId, 'edit_req_ran', 'true')
  table.insert(data, { role = 'system', content = 'LUA_EDIT_REQUEST_INJECTED_TAG_4420' })
  return data
end)
`,
                      },
                    ],
                  },
                ],
              },
            },
          },
          assets: [],
          sourceHash: 'd'.repeat(64),
        },
      },
    });
    const chat = store.createChat('Lua editRequest 호환 채팅', { botId: editReqLuaBot.id });
    const profile = store.product.snapshot(chat.id, 'main', null);
    const frozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '빗속의 역 광장으로 들어간다.',
          history: [],
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        { purpose: 'run', runId: 'run-lua-editreq-native' }
      )
    );
    expect(hasNativeEditRequestHook(frozen)).toBe(true);

    // Preview succeeds without 400 and honestly notes NATIVE_EDIT_REQUEST_DEFERRED
    const preview = await previewNextRequest(store, chat.id, '빗속의 역 광장으로 들어간다.');
    expect(preview.error).toBeNull();
    expect(preview.caveats).toContain('NATIVE_EDIT_REQUEST_DEFERRED');

    const prepared = await prepareNativeRisuRun(frozen);
    const built = buildMainProviderRequest(prepared);
    const semanticPrompt = built.request.prompt;
    if (!isSemanticProviderPrompt(semanticPrompt)) {
      throw new Error('Expected SemanticProviderPrompt');
    }

    // Flattening helper produces a valid LegacyRisuProviderPrompt preserving all messages
    const flatDirect = flattenSemanticProviderPrompt(semanticPrompt);
    expect(flatDirect.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(flatDirect.messages.length).toBe(semanticPrompt.messages.length);
    expect(() =>
      planNativeMessages({ ...built.request, prompt: flatDirect }, 'anthropic-messages-v1')
    ).not.toThrow();

    // Real prepareNativeRisuRequest runs Lua editRequest against flattened IR
    const executed = await prepareNativeRisuRequest(built.snapshot, built.request);
    expect(isSemanticProviderPrompt(executed.request.prompt)).toBe(false);
    expect(executed.snapshot.nativeRisuExecution?.variables.edit_req_ran).toBe('true');

    const serialized = JSON.stringify(executed.request.prompt);
    // 100% of user's custom constitution edit, declarative controls, request, AND Lua editRequest injection survive!
    expect(serialized).toContain('USER_CUSTOM_PRINCIPLE_MARKER_9914');
    expect(serialized).toContain('**Prose Register —** Contemporary Literary Fiction.');
    expect(serialized).toContain('**Noir / Crime**');
    expect(serialized).toContain('빗속의 역 광장으로 들어간다.');
    expect(serialized).toContain('LUA_EDIT_REQUEST_INJECTED_TAG_4420');

    // Deterministic replay via recorded requestEdits produces identical prompt
    const replayed = await prepareNativeRisuRequest(executed.snapshot, built.request);
    expect(replayed.request.prompt).toEqual(executed.request.prompt);

    // Flattened prompt encodes cleanly across all 4 wire protocols!
    expect(() =>
      encodeAnthropic({ ...executed.request, modelId: 'claude-sonnet-4-5' })
    ).not.toThrow();
    expect(() => encodeResponses({ ...executed.request, modelId: 'gpt-5.4' })).not.toThrow();
    expect(() => encodeChat({ ...executed.request, modelId: 'gpt-5.4' })).not.toThrow();
    expect(() =>
      encodeVertex({ ...executed.request, modelId: 'gemini-2.5-pro' }, 'google-gemini-v1', {
        executionMode: 'realtime',
      })
    ).not.toThrow();
  });
});

describe('v0.61 PR 3 — Phēmē Structural Skeleton Detection & No-Silent-Swap Guard', () => {
  test('never silently swaps a user-modified Phēmē .risup on NativeWork mode mismatch and preserves edited prose + custom toggles on Semantic IR', async () => {
    const { store } = await makeApp();
    const rpTemplate = builtinPromptTemplate('pheme')!;
    const modifiedProgram = structuredClone(rpTemplate.program);
    const tpl = modifiedProgram.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
    tpl[0]!.text = `${String(tpl[0]!.text)}\nUSER_PHEME_PROSE_SIGNATURE_5512`;
    tpl[20]!.text = `${String(tpl[20]!.text)}\n{{#if {{? {{getglobalvar::toggle_user_secret_rule}}=1}}}}USER_CUSTOM_TOGGLE_RULE_7789{{/if}}`;
    modifiedProgram.nativeRisuPreset.preset.customPromptTemplateToggle = `${String(
      modifiedProgram.nativeRisuPreset.preset.customPromptTemplateToggle
    )}\nuser_secret_rule=내 커스텀 규칙`;
    const validatedModified = validateEditableRisuPrompt(modifiedProgram);

    // Structural skeleton matches with verifiedBuiltin: false
    const adapter = resolvePhemeAdapter(validatedModified);
    expect(adapter).toBeDefined();
    expect(adapter?.verifiedBuiltin).toBe(false);
    expect(adapter?.dialect).toBe('roleplay');
    expect(adapter?.revisionTag).toBe('v6.1.1-custom');

    const modifiedPreset = store.product.promptPreset({
      title: '사용자가 수정한 Phēmē RP',
      role: 'main',
      program: validatedModified,
      values: {
        ...rpTemplate.values,
        user_secret_rule: '1',
      },
    }) as PromptPreset;

    // Metadata marks phemeBuiltin as undefined (not built-in) while semanticCompatible is true!
    const summary = store.product.promptMetadata().find((item) => item.id === modifiedPreset.id);
    expect(summary?.phemeBuiltin).toBeUndefined();
    expect(summary?.semanticCompatible).toBe(true);

    // Pair this modified RP Phēmē with a NOVEL-mode NativeWork (mode mismatch!)
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: modifiedPreset.id,
    });
    const novelWork = makeNativeWork(store, { title: '소설 모드 작품', mode: 'novel' });
    const chat = store.createChat('수정 Phēmē 보존 채팅', { botId: novelWork.id });
    const profile = store.product.snapshot(chat.id, 'main', null);

    // EffectiveMainPreset MUST NOT swap user-modified Phēmē to built-in Novel template!
    const modifiedFrozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '첫 문장을 연다.',
          history: [],
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        { purpose: 'run', runId: 'run-modified-pheme-no-swap' }
      )
    );
    const effective = resolveEffectiveMainPreset(modifiedFrozen);
    expect(effective?.swappedDialect).toBe(false);
    expect(effective?.adapter?.verifiedBuiltin).toBe(false);
    expect(effective?.values.user_secret_rule).toBe('1');

    // Full preview/compile pipeline preserves user's edited prose AND evaluated custom toggle on Semantic IR!
    const inspected = await inspectNextRequest(store, chat.id, '첫 문장을 연다.');
    expect(inspected.preview.error).toBeNull();
    expect(inspected.compilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    const compiledDump = JSON.stringify(inspected.compilation?.messages);
    expect(compiledDump).toContain('USER_PHEME_PROSE_SIGNATURE_5512');
    expect(compiledDump).toContain('USER_CUSTOM_TOGGLE_RULE_7789');

    // Contrast: unmodified verified built-in Phēmē RP still auto-swaps cleanly for Novel NativeWork
    const builtinRpPreset = store.product.promptPreset({
      title: '내장 Phēmē RP 원본',
      role: 'main',
      program: rpTemplate.program,
      values: rpTemplate.values,
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: builtinRpPreset.id,
    });
    const builtinProfile = store.product.snapshot(chat.id, 'main', null);
    const builtinFrozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '첫 문장을 연다.',
          history: [],
          resources: store.product.resources(chat.id, builtinProfile),
          profile: builtinProfile,
        },
        { purpose: 'run', runId: 'run-builtin-pheme-swap' }
      )
    );
    const builtinEffective = resolveEffectiveMainPreset(builtinFrozen);
    expect(builtinEffective?.swappedDialect).toBe(true);
    expect(builtinEffective?.adapter?.dialect).toBe('novel');
    expect(builtinEffective?.adapter?.verifiedBuiltin).toBe(true);

    // Contrast: arbitrary third-party .risup stays legacy-risu with semanticCompatible: false
    const thirdParty = store.product.promptPreset({
      title: '제3자 레거시 프리셋',
      role: 'main',
      program: createDefaultRisuPrompt('External third-party instructions.'),
      values: {},
    }) as PromptPreset;
    const thirdPartySummary = store.product
      .promptMetadata()
      .find((item) => item.id === thirdParty.id);
    expect(Boolean(thirdPartySummary?.semanticCompatible)).toBe(false);
    expect(resolvePhemeAdapter(thirdParty.program)).toBeUndefined();
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: thirdParty.id,
    });
    const thirdPartyInspected = await inspectNextRequest(store, chat.id, '첫 문장을 연다.');
    expect(thirdPartyInspected.compilation?.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
  });
});
