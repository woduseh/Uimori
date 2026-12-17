import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { estimateContextTokens } from '../core/context-budget.js';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { defaultCreativePolicy } from '../core/creative-policy.js';
import {
  createEmptyNativeCreativeProgram,
  resolvePhemeAdapter,
  resolveWritingEngine,
} from '../core/creative-preset.js';
import { buildCanonEntityIndex, renderNarrativeTurnFrame } from '../core/entity-projection.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import type { NarrativeGraph } from '../core/narrative-entities.js';
import { replayNarrativeLedger } from '../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../core/narrative-visibility.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import {
  isSemanticCompatibleMainProgram,
  matchPhemeStructuralSkeleton,
} from '../core/pheme-skeleton.js';
import type { PromptPreset } from '../core/product.js';
import {
  matchesPromptCombination,
  matchingPromptCombination,
} from '../core/prompt-combinations.js';
import { planNativeMessages } from '../core/provider-messages.js';
import {
  flattenSemanticProviderPrompt,
  isSemanticOriginPrompt,
  isSemanticProviderPrompt,
} from '../core/provider-prompt.js';
import { effectiveRisuControls } from '../core/risu-effective-controls.js';
import {
  PROMPT_COMPILER_VERSION,
  promptControls,
  resolvePromptValues,
  validateEditableRisuPrompt,
} from '../core/risu-prompt.js';
import {
  SEMANTIC_PROMPT_IR_VERSION,
  SEMANTIC_STORY_OPENING_TEXT,
} from '../core/semantic-prompt-ir.js';
import { sha256Hex } from '../core/sha256.js';
import type { RunSnapshot } from '../core/types.js';
import { ValidationError } from '../core/validation-error.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createApp } from '../server/app.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import type { MainHooks } from '../server/execution/model-runner.js';
import { requestLore } from '../server/execution/request-lore.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import { createEntity, readNarrativeGraph } from '../server/library/narrative-graph-store.js';
import { extractNativePhemeProgram } from '../server/library/native-pheme-preset.js';
import {
  applyWorkspacePromptPreset,
  modelWorkspace,
  promptWorkspace,
  updateModelWorkspace,
} from '../server/library/prompt-workspace.js';
import { nativeRisuContext } from '../server/risu/risu-native-context.js';
import { prepareNativeRisuRequest } from '../server/risu/risu-native-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import type { Store } from '../server/store.js';
import { mainContextParts } from '../server/story/context-parts.js';
import { prepareLoreSelection } from '../server/story/lore-selection.js';
import { appErrorUiMessage } from '../web/lib/api-errors.js';
import { completedSource } from './fixtures/story.js';

const dirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeApp(
  protocol: 'openai-responses-v1' | 'anthropic-messages-v1' = 'openai-responses-v1'
) {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-v061-fix-prompt-'));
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
    title: 'Test Connection',
    protocol,
    endpoint:
      protocol === 'anthropic-messages-v1'
        ? 'https://api.anthropic.com/v1'
        : 'https://api.openai.com/v1',
    apiKey: 'sk-test-v061-fix',
    enabled: true,
  });
  const model = store.product.model({
    title: 'Test Main Model',
    connectionId: conn.id,
    modelId: protocol === 'anthropic-messages-v1' ? 'claude-fable-5-2' : 'gpt-5.4',
    maxOutputTokens: 2048,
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

function installNativePheme(
  store: Store,
  dialect: 'pheme' | 'pheme-novel' = 'pheme',
  values: Record<string, string> = {}
): { preset: PromptPreset; program: ReturnType<typeof extractNativePhemeProgram> } {
  const program = extractNativePhemeProgram(builtinPromptTemplate(dialect)!.program, values);
  const preset = store.product.promptPreset({
    title: `네이티브 Phēmē (${dialect})`,
    role: 'main',
    program,
    values: resolvePromptValues(program, program.defaultControlValues ?? {}),
  }) as PromptPreset;
  applyWorkspacePromptPreset(store, {
    expectedRevision: promptWorkspace(store).revision,
    role: 'main',
    presetId: preset.id,
  });
  return { preset, program };
}

const sampleRequestImage = {
  hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  mime: 'image/webp' as const,
  name: 'harbor.webp',
  width: 512,
  height: 512,
  input: {
    hash: 'b1c2d3e4f5061728394a5b6c7d8e9f00a1b2c3d4e5f60718293a4b5c6d7e8f90',
    width: 512,
    height: 512,
  },
};

describe('v0.61 review fixes — prompt flattening, Phēmē guard, Turn Frame, toggles, docs', () => {
  test('#1 [P1] Semantic IR excludes snapshot.requestImages when Lua removes current input (requestPresent === false)', async () => {
    const { store } = await makeApp();
    installNativePheme(store, 'pheme');
    const work = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '이미지 가드 테스트 작품',
      description: '설명',
      work: createEmptyNativeWork('roleplay'),
    });
    const chat = store.createChat('이미지 가드 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '부두에 빗방울이 떨어졌다.');
    const profile = store.product.snapshot(chat.id, 'main', s1.id);

    const baseSnapshot: RunSnapshot = {
      chatId: chat.id,
      parentRevision: s1.id,
      settingsRevision: chat.settingsRevision,
      settings: chat.settings,
      request: '이 사진 속 부두를 살펴본다.',
      requestImages: [sampleRequestImage],
      history: store.history(s1.id),
      resources: store.product.resources(chat.id, profile),
      profile,
    };

    // Case A: requestPresent === false (Lua removed current-input)
    const omittedSnapshot: RunSnapshot = {
      ...structuredClone(baseSnapshot),
      nativeRisuExecution: {
        version: 2,
        beforeVariableRevision: 0,
        variables: {},
        fields: {},
        request: '',
        requestPresent: false,
        messages: [{ id: `source:${s1.id}`, role: 'char', data: '부두에 빗방울이 떨어졌다.' }],
        history: [
          {
            id: `source:${s1.id}`,
            role: 'assistant',
            text: '부두에 빗방울이 떨어졌다.',
            sourceRevision: s1.id,
            sourceHash: sha256Hex('부두에 빗방울이 떨어졌다.'),
          },
        ],
        issues: [],
      },
    };
    const omittedBuilt = buildMainProviderRequest(omittedSnapshot);
    expect(isSemanticProviderPrompt(omittedBuilt.request.prompt)).toBe(true);
    const omittedDump = JSON.stringify(omittedBuilt.request.prompt);
    expect(omittedDump).not.toContain(sampleRequestImage.hash);
    expect(omittedDump).not.toContain(sampleRequestImage.input.hash);
    expect(
      omittedBuilt.request.prompt!.messages.some((m) => m.provenance.origin === 'current')
    ).toBe(false);

    // Control Case B: requestPresent === true keeps the attached image in Zone 6 currentInput
    const presentSnapshot: RunSnapshot = {
      ...structuredClone(baseSnapshot),
      nativeRisuExecution: {
        ...structuredClone(omittedSnapshot.nativeRisuExecution!),
        request: baseSnapshot.request,
        requestPresent: true,
      },
    };
    const presentBuilt = buildMainProviderRequest(presentSnapshot);
    const presentDump = JSON.stringify(presentBuilt.request.prompt);
    expect(presentDump).toContain(sampleRequestImage.hash);
    expect(
      presentBuilt.request.prompt!.messages.some((m) =>
        m.content.some((part) => part.type === 'image')
      )
    ).toBe(true);
  });

  test('#2 [P1] Modified Phēmē removed wrapper blocks route safely to legacy-risu instead of silently dropping user instructions', async () => {
    const { store } = await makeApp();
    const rpTemplate = builtinPromptTemplate('pheme')!;

    const makeModifiedPheme = (blockId: string, extraInstruction: string) => {
      const cloned = structuredClone(rpTemplate.program);
      const tpl = cloned.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
      const target = tpl.find((b) => b.id === blockId);
      if (!target) throw new Error(`Missing block ${blockId}`);
      target.text = `${String(target.text)}\n${extraInstruction}`;
      return validateEditableRisuPrompt(cloned);
    };

    const expectUnverifiedCloneError = (program: ReturnType<typeof makeModifiedPheme>) => {
      try {
        extractNativePhemeProgram(program);
        throw new Error('Expected ValidationError');
      } catch (caught) {
        expect(caught).toBeInstanceOf(ValidationError);
        expect((caught as ValidationError).code).toBe('NATIVE_PHEME_SOURCE_UNVERIFIED');
      }
    };

    // Case A: Modified pheme-v3-previous-context-introduction -> MUST fall back to legacy-risu
    const editedIntro = makeModifiedPheme(
      'pheme-v3-previous-context-introduction',
      'USER_INTRO_GUARD_MARKER_7011'
    );
    expect(matchPhemeStructuralSkeleton(editedIntro)).toBeUndefined();
    expect(resolvePhemeAdapter(editedIntro)).toBeUndefined();
    expect(isSemanticCompatibleMainProgram(editedIntro)).toBe(false);
    expectUnverifiedCloneError(editedIntro);

    const introPreset = store.product.promptPreset({
      title: 'Intro 수정 Phēmē',
      role: 'main',
      program: editedIntro,
      values: rpTemplate.values,
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: introPreset.id,
    });
    const work = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '래퍼 가드 테스트 작품',
      description: '설명',
      work: createEmptyNativeWork('roleplay'),
    });
    const chat = store.createChat('래퍼 가드 채팅', { botId: work.id });
    const introInspected = await inspectNextRequest(store, chat.id, '문을 연다.');
    expect(introInspected.compilation?.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(JSON.stringify(introInspected.compilation?.messages)).toContain(
      'USER_INTRO_GUARD_MARKER_7011'
    );

    // Case B: Modified pheme-v3-previous-context-close -> MUST fall back to legacy-risu
    const editedClose = makeModifiedPheme(
      'pheme-v3-previous-context-close',
      'USER_CLOSE_GUARD_MARKER_7022'
    );
    expect(matchPhemeStructuralSkeleton(editedClose)).toBeUndefined();
    expect(resolvePhemeAdapter(editedClose)).toBeUndefined();
    expect(isSemanticCompatibleMainProgram(editedClose)).toBe(false);
    expectUnverifiedCloneError(editedClose);

    const closePreset = store.product.promptPreset({
      title: 'Close 수정 Phēmē',
      role: 'main',
      program: editedClose,
      values: rpTemplate.values,
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: closePreset.id,
    });
    const closeInspected = await inspectNextRequest(store, chat.id, '문을 연다.');
    expect(closeInspected.compilation?.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(JSON.stringify(closeInspected.compilation?.messages)).toContain(
      'USER_CLOSE_GUARD_MARKER_7022'
    );

    // Control Case C: Modified preserved block (welcome) STAYS on Semantic IR and preserves edit
    const editedWelcome = makeModifiedPheme('pheme-v6-welcome', 'USER_WELCOME_KEEP_7033');
    expect(resolvePhemeAdapter(editedWelcome)?.verifiedBuiltin).toBe(false);
    expect(isSemanticCompatibleMainProgram(editedWelcome)).toBe(true);
    const welcomePreset = store.product.promptPreset({
      title: 'Welcome 수정 Phēmē',
      role: 'main',
      program: editedWelcome,
      values: rpTemplate.values,
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: welcomePreset.id,
    });
    const welcomeInspected = await inspectNextRequest(store, chat.id, '문을 연다.');
    expect(welcomeInspected.compilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(JSON.stringify(welcomeInspected.compilation?.messages)).toContain(
      'USER_WELCOME_KEEP_7033'
    );

    // Explicit engine router check
    const decision = resolveWritingEngine(
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: 1,
        settings: chat.settings,
        request: 'hi',
        history: [],
        resources: [],
      },
      editedIntro,
      [],
      { pinnedSources: [] }
    );
    expect(decision).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'unverified-preset-program',
    });
  });

  test('#3a [P1] flattenSemanticProviderPrompt aligns turnDirectives before currentInput, keeps data[#data] as user input, preserves Gemini 4 system_input, and prevents Anthropic 400 across authored-start, blank continue, and Sonnet 4.5', async () => {
    const { store } = await makeApp('anthropic-messages-v1');
    installNativePheme(store, 'pheme');

    const editReqBot = store.product.content({
      kind: 'bot',
      title: 'editRequest 검사 봇',
      description: '항구 봇',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-editreq-order',
        revision: 1,
        title: '항구 안내인',
        description: '항구 안내인 설명',
        identity: { name: '항구 안내인', description: '항구 안내인 설명' },
        body: '항구 안내인 본문 설정',
        starts: [
          {
            id: 'start-1',
            title: '첫 장면',
            mode: 'authored',
            text: '안개가 자욱한 부두에 등불이 켜졌다.',
          },
        ],
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: '항구 안내인',
            description: '항구 안내인 본문 설정',
            first_mes: '안개가 자욱한 부두에 등불이 켜졌다.',
            extensions: {
              risuai: {
                triggerscript: [
                  {
                    comment: 'inspect tail and inject tag',
                    type: 'start',
                    conditions: [],
                    effect: [
                      {
                        type: 'triggerlua',
                        code: `
listenEdit('editRequest', function(triggerId, data)
  local tail = data[#data]
  setChatVar(triggerId, 'tail_role', tail and tail.role or 'none')
  setChatVar(triggerId, 'tail_content', tail and tail.content or '')
  table.insert(data, { role = 'system', content = 'LUA_TAIL_SYS_TAG_9901' })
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
          sourceHash: 'e'.repeat(64),
        },
      },
    });

    const chat = store.createChat('editRequest 순서/Anthropic 테스트', { botId: editReqBot.id });
    const profile = store.product.snapshot(chat.id, 'main', null);
    const frozen: RunSnapshot = {
      ...store.transaction(() =>
        freezeReservationSnapshot(
          store,
          {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: chat.settingsRevision,
            settings: chat.settings,
            request: '등대 쪽으로 걸어간다.',
            history: [],
            resources: store.product.resources(chat.id, profile),
            profile,
          },
          { purpose: 'run', runId: 'run-editreq-order' }
        )
      ),
      logicalHistory: [
        {
          id: 'authored-start:start-1',
          role: 'assistant',
          text: '안개가 자욱한 부두에 등불이 켜졌다.',
          sourceKind: 'authored-start',
        },
      ],
    };

    const prepared = await prepareNativeRisuRun(frozen);
    const built = buildMainProviderRequest(prepared);
    const semanticPrompt = built.request.prompt;
    if (!isSemanticProviderPrompt(semanticPrompt))
      throw new Error('Expected SemanticProviderPrompt');

    // Direct flatten puts turnDirectives BEFORE turnContext (user-handoff) and currentInput!
    const flattened = flattenSemanticProviderPrompt(semanticPrompt);
    expect(isSemanticOriginPrompt(flattened)).toBe(true);
    const dirIdx = flattened.messages.findIndex((m) => m.id === 'native.turn.response-controls');
    const handoffIdx = flattened.messages.findIndex((m) => m.id === 'native.turn.user-handoff');
    const inputIdx = flattened.messages.findIndex((m) => m.provenance.origin === 'current');
    expect(dirIdx).toBeGreaterThanOrEqual(0);
    expect(handoffIdx).toBeGreaterThan(dirIdx);
    expect(inputIdx).toBe(flattened.messages.length - 1);
    expect(inputIdx).toBeGreaterThan(handoffIdx);

    // Gemini 4 preserves native system_input WITHOUT GEMINI_MID_SYSTEM_PLACEMENT_TO_USER downgrade!
    const geminiEncoded = encodeVertex(
      {
        ...built.request,
        modelId: 'gemini-4-neon',
        generation: { maxOutputTokens: 2048, temperature: null, thinkingLevel: 'HIGH' },
        prompt: flattened,
      },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const geminiInput = (geminiEncoded.body as { input: { type: string }[] }).input;
    expect(geminiInput.some((step) => step.type === 'system_input')).toBe(true);
    expect(
      geminiEncoded.messageMetadata?.diagnostics.some(
        (d) => d.code === 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER'
      )
    ).toBe(false);

    // Real prepareNativeRisuRequest: Lua sees user's currentInput at data[#data]
    const executed = await prepareNativeRisuRequest(built.snapshot, built.request);
    expect(executed.snapshot.nativeRisuExecution?.variables.tail_role).toBe('user');
    expect(executed.snapshot.nativeRisuExecution?.variables.tail_content).toBe(
      '등대 쪽으로 걸어간다.'
    );
    expect(isSemanticOriginPrompt(executed.request.prompt)).toBe(true);

    // Anthropic Fable 5.2 & Opus 5.5: prepends <story_opening/> before authored-start assistant,
    // never throws PROMPT_MID_SYSTEM_PLACEMENT_UNSUPPORTED!
    for (const modelId of ['claude-fable-5-2', 'claude-opus-5-5']) {
      const anth = encodeAnthropic({ ...executed.request, modelId });
      const msgs = (anth.body as { messages: { role: string; content: { text?: string }[] }[] })
        .messages;
      expect(msgs[0]).toEqual({
        role: 'user',
        content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
      });
      expect(msgs[1]?.role).toBe('assistant');
      expect(msgs.at(-1)?.role).toBe('system');
      expect(msgs.at(-1)?.content[0]?.text).toBe('LUA_TAIL_SYS_TAG_9901');
    }

    // Anthropic Sonnet 4.5 (NOT in ANTHROPIC_AFTER_USER_SYSTEM_MODELS):
    // prepends <story_opening/> AND folds ALL mid/tail system messages into role='user'!
    const sonnet = encodeAnthropic({ ...executed.request, modelId: 'claude-sonnet-4-5' });
    const sonnetMsgs = (
      sonnet.body as { messages: { role: string; content: { text?: string }[] }[] }
    ).messages;
    expect(sonnetMsgs[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: SEMANTIC_STORY_OPENING_TEXT }],
    });
    expect(sonnetMsgs[1]?.role).toBe('assistant');
    expect(sonnetMsgs.every((m) => m.role !== 'system')).toBe(true);
    expect(JSON.stringify(sonnetMsgs)).toContain('LUA_TAIL_SYS_TAG_9901');

    // Blank-input ("계속하기") turn right after assistant with zero turnContext blocks:
    // turnDirectives folds cleanly into role='user' on Fable 5.2, Opus 5.5, Sonnet 4.5, and Gemini 4!
    const minimalNative = createEmptyNativeCreativeProgram('roleplay');
    minimalNative.constitution.welcomeMd = '차분하게 이야기를 이어 쓴다.';
    const minPreset = store.product.promptPreset({
      title: '최소 네이티브 프리셋',
      role: 'main',
      program: minimalNative,
      values: {},
    }) as PromptPreset;
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: minPreset.id,
    });
    const blankChat = store.createChat('빈 입력 계속하기 채팅', { botId: editReqBot.id });
    const blankProfile = store.product.snapshot(blankChat.id, 'main', null);
    const blankFrozen: RunSnapshot = {
      chatId: blankChat.id,
      parentRevision: null,
      settingsRevision: blankChat.settingsRevision,
      settings: blankChat.settings,
      request: '',
      history: [],
      logicalHistory: [
        {
          id: 'authored-start:start-1',
          role: 'assistant',
          text: '안개가 자욱한 부두에 등불이 켜졌다.',
          sourceKind: 'authored-start',
        },
      ],
      resources: store.product.resources(blankChat.id, blankProfile),
      profile: blankProfile,
    };
    const blankPrepared = await prepareNativeRisuRun(blankFrozen);
    const blankBuilt = buildMainProviderRequest(blankPrepared);
    if (!isSemanticProviderPrompt(blankBuilt.request.prompt)) {
      throw new Error('Expected SemanticProviderPrompt');
    }
    const blankFlattened = flattenSemanticProviderPrompt(blankBuilt.request.prompt);
    for (const modelId of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-4-5']) {
      const plan = planNativeMessages(
        { ...blankBuilt.request, modelId, prompt: blankFlattened },
        'anthropic-messages-v1'
      )!;
      const plannedMsgs = plan.messages as { role: string }[];
      expect(plannedMsgs[0]?.role).toBe('user');
      expect(plannedMsgs.at(-1)?.role).toBe('user');
      expect(plannedMsgs.every((m) => m.role !== 'system')).toBe(true);
    }
    expect(() =>
      encodeVertex(
        {
          ...blankBuilt.request,
          modelId: 'gemini-4-neon',
          generation: { maxOutputTokens: 2048, temperature: null, thinkingLevel: 'HIGH' },
          prompt: blankFlattened,
        },
        'vertex-gemini-v1',
        { executionMode: 'realtime' }
      )
    ).not.toThrow();
  });

  test('#3b [P2] Flattened editRequest prompts preserve requestLore verification (pinned/selected/retained) and mainContextParts buckets without degrading to other/unverified', async () => {
    const { store } = await makeApp('anthropic-messages-v1');
    installNativePheme(store, 'pheme');

    const loreBot = store.product.content({
      kind: 'bot',
      title: '로어 + editRequest 봇',
      description: '항구 로어 봇',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-lore-editreq',
        revision: 1,
        title: '항구 로어 봇',
        description: '항구 로어 봇 설명',
        identity: { name: '항구 로어 봇', description: '항구 로어 봇 설명' },
        body: '항구 도시 오르카의 주요 배경 설명입니다.',
        lore: [
          {
            id: 'lore-pinned',
            title: '항구 규약',
            description: '항구 규약 설명',
            text: '야간 통행은 등대지기의 허가가 필요하다.',
            loading: 'pinned',
          },
          {
            id: 'lore-selected',
            title: '은빛열쇠 전설',
            description: '은빛열쇠 전설 설명',
            text: '은빛열쇠는 북쪽 등대 지하실로 통한다.',
            loading: 'discoverable',
          },
        ],
        loreActivation: { mode: 'risu-keyword' },
        nativeRisu: {
          version: 1,
          card: {
            name: '항구 로어 봇',
            description: '항구 도시 오르카의 주요 배경 설명입니다.',
            character_book: {
              scan_depth: 4,
              entries: [
                {
                  keys: [],
                  constant: true,
                  comment: '항구 규약',
                  content: '야간 통행은 등대지기의 허가가 필요하다.',
                },
                {
                  keys: ['은빛열쇠'],
                  constant: false,
                  comment: '은빛열쇠 전설',
                  content: '은빛열쇠는 북쪽 등대 지하실로 통한다.',
                },
              ],
            },
            extensions: {
              risuai: {
                triggerscript: [
                  {
                    comment: 'editRequest passthrough',
                    type: 'start',
                    conditions: [],
                    effect: [
                      {
                        type: 'triggerlua',
                        code: `
listenEdit('editRequest', function(triggerId, data)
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
          sourceHash: 'f'.repeat(64),
        },
      },
    });

    const chat = store.createChat('관측 메타 보존 채팅', { botId: loreBot.id });
    const profile = store.product.snapshot(chat.id, 'main', null);
    profile.loreContext = { ...DEFAULT_LORE_CONTEXT };

    const retainedText = '오래전 무너진 남쪽 방파제에는 소금 결정이 맺혀 있다.';
    const dummyHooks: MainHooks = {
      signal: new AbortController().signal,
      authorize: (c) => c,
      onInput: () => {},
      onToolEvent: () => {},
      onAttemptStart: () => 'unused',
      onAttemptFinish: () => {},
    };
    const baseFrozen: RunSnapshot = {
      ...store.transaction(() =>
        freezeReservationSnapshot(
          store,
          {
            chatId: chat.id,
            parentRevision: null,
            settingsRevision: chat.settingsRevision,
            settings: chat.settings,
            request: '은빛열쇠를 꺼내 살펴본다.',
            history: [],
            resources: store.product.resources(chat.id, profile),
            profile,
          },
          { purpose: 'run', runId: 'run-obs-meta' }
        )
      ),
      loreContext: {
        version: 1,
        policy: { ...DEFAULT_LORE_CONTEXT },
        canonHash: sha256Hex('canon'),
        dependencies: [],
        stats: {
          retainedChars: retainedText.length,
          retainedTokens: 20,
          retainedEntries: 1,
          appendedChars: 0,
          droppedEntries: 0,
          reasons: [],
        },
        entries: [
          {
            id: 'retained-lore-1',
            revision: 1,
            hash: sha256Hex(retainedText),
            title: '남쪽 방파제 기록',
            start: 0,
            end: retainedText.length,
            text: retainedText,
            retention: 'selection',
            origin: {
              sourceRevision: 's1',
              sourceHash: sha256Hex('s1'),
              runId: 'r0',
              callId: 'c0',
            },
            lastUsed: '2026-12-17T00:00:00Z',
          },
        ],
      },
      storyGuide: {
        revision: 1,
        config: {
          enabled: true,
          work: '항구 도시',
          reference: '',
          position: '',
          followCanon: true,
          webSearch: false,
        },
        brief: {
          fingerprint: sha256Hex('brief'),
          text: '등대 지하실 단서를 자연스럽게 이어 가세요.',
          createdAt: '2026-12-17T00:00:00Z',
          parentRevision: null,
          configRevision: 1,
          modelTitle: 'Test Main Model',
        },
      },
    };
    const lorePrepared = await prepareLoreSelection(baseFrozen, dummyHooks, { reserveCalls: 1 });
    const prepared = await prepareNativeRisuRun(lorePrepared.snapshot);
    const built = buildMainProviderRequest(prepared);
    const executed = await prepareNativeRisuRequest(built.snapshot, built.request);
    expect(isSemanticProviderPrompt(executed.request.prompt)).toBe(false);
    expect(isSemanticOriginPrompt(executed.request.prompt)).toBe(true);

    const encoded = encodeAnthropic({ ...executed.request, modelId: 'claude-fable-5-2' });
    const lore = requestLore(
      executed.snapshot,
      executed.request,
      {
        connectionId: 'conn-1',
        protocol: 'anthropic-messages-v1',
        role: 'main',
        url: 'https://api.anthropic.com/v1/messages',
        method: 'POST',
        headers: {},
        body: encoded.body,
        bodySha256: sha256Hex(JSON.stringify(encoded.body)),
        stablePrefixSha256: sha256Hex('stable'),
        modelId: 'claude-fable-5-2',
      },
      { pinned: built.input.pinnedSources ?? [] }
    );

    expect(lore.status).toBe('complete');
    expect(lore.entries.some((e) => e.delivery === 'unverified')).toBe(false);
    expect(lore.entries.some((e) => e.title === '항구 규약' && e.delivery === 'full')).toBe(true);
    expect(
      lore.entries.some(
        (e) => e.title === '은빛열쇠 전설' && e.via === 'selected' && e.delivery === 'full'
      )
    ).toBe(true);
    expect(
      lore.entries.some(
        (e) => e.title === '남쪽 방파제 기록' && e.via === 'retained' && e.delivery === 'full'
      )
    ).toBe(true);

    const realTotal = estimateContextTokens(encoded.body, executed.request.contextBudget!);
    const partsBefore = mainContextParts(built.snapshot, built.request, realTotal)!;
    const partsAfter = mainContextParts(executed.snapshot, executed.request, realTotal)!;
    expect(partsAfter).toEqual(partsBefore);
    expect(partsAfter.prompt).toBeGreaterThan(0);
    expect(partsAfter.botDescription).toBeGreaterThan(0);
    expect(partsAfter.lore).toBeGreaterThan(0);
    expect(partsAfter.storyGuide).toBeGreaterThan(0);
    expect(partsAfter.request).toBeGreaterThan(0);
    expect(partsAfter.other ?? 0).toBeLessThan(
      (partsAfter.prompt ?? 0) + (partsAfter.botDescription ?? 0)
    );
  });

  test('#4 [P1] Turn Frame scoreDisclosure scores activeLocId (+80) and never cuts Visibility-Gate-passed known-fact/dramatic-irony truths at score <= 0 when budget permits', () => {
    const graph: NarrativeGraph = {
      contentId: 'work-1',
      entities: [],
      relations: [],
      voiceSeeds: [],
      epistemics: [],
    };
    const updatedAt = '2026-12-17T00:00:00Z';
    graph.entities.push(
      {
        id: 'ent-hero',
        contentId: 'work-1',
        slug: 'hero',
        kind: 'character',
        name: '서하',
        aliases: [],
        summaryMd: '항구 조사관',
        sceneBriefMd: '항구 조사관 서하',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: 1,
        archived: false,
        updatedAt,
      },
      {
        id: 'ent-offstage',
        contentId: 'work-1',
        slug: 'offstage',
        kind: 'character',
        name: '원격인물',
        aliases: [],
        summaryMd: '멀리 떨어진 도시의 인물',
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: 2,
        archived: false,
        updatedAt,
      },
      {
        id: 'loc-harbor',
        contentId: 'work-1',
        slug: 'harbor',
        kind: 'location',
        name: '북쪽 등대',
        aliases: [],
        summaryMd: '안개 낀 절벽 위 등대',
        sceneBriefMd: '',
        canonDetailMd: '',
        voiceProfile: {},
        projection: {},
        sortOrder: 3,
        archived: false,
        updatedAt,
      }
    );
    graph.epistemics.push(
      {
        id: 'epi-loc-truth',
        contentId: 'work-1',
        slug: 'loc-truth',
        title: '등대 지하 통로',
        subjectEntityId: 'loc-harbor',
        truthMd: '북쪽 등대 바닥 아래에는 밀수용 지하 수로가 연결돼 있다.',
        revealConditionMd: '',
        disclosurePolicy: 'strict',
        defaultRevealed: true,
        holders: [],
        updatedAt,
      },
      {
        id: 'epi-offstage-known',
        contentId: 'work-1',
        slug: 'offstage-known',
        title: '왕도의 휴전 조약',
        subjectEntityId: 'ent-offstage',
        truthMd: '원격인물이 서명한 비밀 휴전 조약은 사흘 전 이미 발효되었다.',
        revealConditionMd: '',
        disclosurePolicy: 'strict',
        defaultRevealed: true,
        holders: [],
        updatedAt,
      },
      {
        id: 'epi-offstage-irony',
        contentId: 'work-1',
        slug: 'offstage-irony',
        title: '가짜 인장',
        subjectEntityId: 'ent-offstage',
        truthMd: '원격인물이 보낸 편지의 붉은 인장은 위조된 것이다.',
        revealConditionMd: '',
        disclosurePolicy: 'dramatic_irony',
        defaultRevealed: false,
        holders: [
          {
            contentId: 'work-1',
            epistemicId: 'epi-offstage-irony',
            holderEntityId: 'ent-offstage',
            state: 'knows',
            perceivedMd: '',
            coverStoryMd: '정품 인장이라 주장한다.',
            observableBehaviorMd: '',
            permittedCluesMd: '',
            updatedAt,
          },
        ],
        updatedAt,
      },
      {
        id: 'epi-offstage-surface-only',
        contentId: 'work-1',
        slug: 'offstage-surface',
        title: '비등장 비밀',
        subjectEntityId: 'ent-offstage',
        truthMd: '절대 노출되면 안 되는 비등장 비밀 본문.',
        revealConditionMd: '',
        disclosurePolicy: 'strict',
        defaultRevealed: false,
        holders: [
          {
            contentId: 'work-1',
            epistemicId: 'epi-offstage-surface-only',
            holderEntityId: 'ent-offstage',
            state: 'knows',
            perceivedMd: '',
            coverStoryMd: '화면 밖 인물의 표정.',
            observableBehaviorMd: '화면 밖에서 손을 떤다.',
            permittedCluesMd: '',
            updatedAt,
          },
        ],
        updatedAt,
      }
    );

    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger(graph, [], []),
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: 'ent-hero',
        epistemicMode: 'dramatic_irony',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const rendered = renderNarrativeTurnFrame(
      visible,
      {
        cast: [
          {
            entityId: 'ent-hero',
            role: 'focal',
            confidence: 'high',
            selectedTiers: [0, 1],
            evidence: [{ kind: 'author-focal', detail: '초점' }],
          },
        ],
        candidates: [],
        activeLocationId: 'loc-harbor',
        activeRelationIds: [],
      },
      [],
      defaultCreativePolicy('novel'),
      'work-1',
      { request: '가만히 바다를 바라본다.' }
    );

    // 1) Active location truth included
    expect(rendered.turnFrameMd).toContain(
      '북쪽 등대 바닥 아래에는 밀수용 지하 수로가 연결돼 있다.'
    );
    // 2) Off-stage Visibility-Gate-passed known-fact & dramatic-irony truths preserved (not dropped at score <= 0!)
    expect(rendered.turnFrameMd).toContain(
      '원격인물이 서명한 비밀 휴전 조약은 사흘 전 이미 발효되었다.'
    );
    expect(rendered.turnFrameMd).toContain('원격인물이 보낸 편지의 붉은 인장은 위조된 것이다.');
    // 3) Off-stage strict surface-only stays excluded
    expect(rendered.turnFrameMd).not.toContain('절대 노출되면 안 되는 비등장 비밀 본문.');
    expect(rendered.turnFrameMd).not.toContain('화면 밖 인물의 표정.');

    // 4) Under disclosure cap saturation (>32 disclosures), activeLocId (+80) beats score-0 off-stage items
    for (let i = 1; i <= 35; i++) {
      graph.epistemics.push({
        id: `epi-pad-${String(i).padStart(2, '0')}`,
        contentId: 'work-1',
        slug: `pad-${i}`,
        title: `원격 기록 ${i}`,
        subjectEntityId: 'ent-offstage',
        truthMd: `원격 도시의 일반 기록 ${i}번.`,
        revealConditionMd: '',
        disclosurePolicy: 'strict',
        defaultRevealed: true,
        holders: [],
        updatedAt,
      });
    }
    const crowdedVisible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger(graph, [], []),
      {
        audience: 'writer',
        narration: 'limited',
        focalEntityId: 'ent-hero',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );
    const crowdedRendered = renderNarrativeTurnFrame(
      crowdedVisible,
      {
        cast: [
          {
            entityId: 'ent-hero',
            role: 'focal',
            confidence: 'high',
            selectedTiers: [0, 1],
            evidence: [{ kind: 'author-focal', detail: '초점' }],
          },
        ],
        candidates: [],
        activeLocationId: 'loc-harbor',
        activeRelationIds: [],
      },
      [],
      defaultCreativePolicy('novel'),
      'work-1',
      { request: '가만히 바다를 바라본다.' }
    );
    expect(crowdedRendered.turnFrameMd).toContain(
      '북쪽 등대 바닥 아래에는 밀수용 지하 수로가 연결돼 있다.'
    );
    expect(crowdedRendered.hasOmittedLedgerItems).toBe(true);
  });

  test('#5 [P2] Large work (26+ entities) preserves full Turn Frame summaries for entities truncated in <entity_index> while omitting truly untruncated summaries', async () => {
    const { store } = await makeApp();
    const work = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '28엔티티 요약 보존 작품',
      description: '대규모 작품',
      work: createEmptyNativeWork('novel'),
    });

    const locTail = '전쟁 이후 정문은 영구 폐쇄됐다.';
    const locSummary = `북쪽 성채의 중앙 광장으로 사방이 높은 화강암 성벽과 탑으로 둘러싸여 있으며, ${locTail}`;
    expect(locSummary.length).toBeGreaterThan(60);

    const charTail = '왼손에 오래된 화상 흉터가 있다.';
    const longCharSummary = `항구 세관의 전직 서기관으로 이십 년 동안 모든 선박과 화물 출입 기록을 암기하고 있으며, ${charTail}`;
    expect(longCharSummary.length).toBeGreaterThan(60);

    const shortCharSummary = '항구 등대지기.';
    expect(shortCharSummary.length).toBeLessThan(60);

    const loc = createEntity(store, work.id, {
      slug: 'citadel_plaza',
      kind: 'location',
      name: '성채 중앙 광장',
      aliases: [],
      summaryMd: locSummary,
      sceneBriefMd: '',
      canonDetailMd: '',
      sortOrder: 1,
    }).entity;
    const longMentioned = createEntity(store, work.id, {
      slug: 'clerk_min',
      kind: 'character',
      name: '민서기',
      aliases: [],
      summaryMd: longCharSummary,
      sceneBriefMd: '',
      canonDetailMd: '',
      sortOrder: 2,
    }).entity;
    const shortMentioned = createEntity(store, work.id, {
      slug: 'keeper_jin',
      kind: 'character',
      name: '진등대지기',
      aliases: [],
      summaryMd: shortCharSummary,
      sceneBriefMd: '',
      canonDetailMd: '',
      sortOrder: 3,
    }).entity;

    // Add enough dense background entities so adaptive <entity_index> steps down summary length, truncating loc & longMentioned while keeping shortMentioned full!
    for (let i = 4; i <= 440; i++) {
      createEntity(store, work.id, {
        slug: `extra_${i}`,
        kind: 'character',
        name: `인물${i}`,
        aliases: [],
        summaryMd: `북쪽 성채 외곽 ${i}번 초소를 지키는 수비대원으로 야간 봉화 신호와 성문 통행증을 점검하며 교대 근무 일지를 작성한다.`,
        sortOrder: i,
      });
    }

    const graph = readNarrativeGraph(store.db, work.id);

    const visible = evaluateNarrativeVisibility(
      graph,
      replayNarrativeLedger(graph, [], []),
      {
        audience: 'writer',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: null,
      },
      []
    );

    const index = buildCanonEntityIndex(visible);
    // <entity_index> truncated loc & longMentioned at 60 chars
    expect(index.markdown).not.toContain(locTail);
    expect(index.markdown).not.toContain(charTail);
    expect(index.indexedSummaryEntityIds).toContain(loc.id);
    expect(index.indexedSummaryEntityIds).toContain(longMentioned.id);
    // Only untruncated entities belong in fullySummarizedIds!
    expect(index.fullySummarizedIds).not.toContain(loc.id);
    expect(index.fullySummarizedIds).not.toContain(longMentioned.id);
    expect(index.fullySummarizedIds).toContain(shortMentioned.id);

    const rendered = renderNarrativeTurnFrame(
      visible,
      {
        cast: [
          {
            entityId: longMentioned.id,
            role: 'mentioned',
            confidence: 'high',
            selectedTiers: [0],
            evidence: [{ kind: 'current-input-mention', detail: '언급' }],
          },
          {
            entityId: shortMentioned.id,
            role: 'mentioned',
            confidence: 'high',
            selectedTiers: [0],
            evidence: [{ kind: 'current-input-mention', detail: '언급' }],
          },
        ],
        candidates: [],
        activeLocationId: loc.id,
        activeRelationIds: [],
      },
      [],
      defaultCreativePolicy('novel'),
      work.id,
      { fullySummarizedIds: index.fullySummarizedIds }
    );

    // Truncated location & mentioned character keep their full summary in Turn Frame!
    expect(rendered.turnFrameMd).toContain(`- 현재 장소: 성채 중앙 광장 — ${locSummary}`);
    expect(rendered.turnFrameMd).toContain(`- 민서기 (언급): ${longCharSummary}`);
    // Untruncated short summary stays omitted in Turn Frame (already cached in full in <entity_index>)
    expect(rendered.turnFrameMd).toContain('- 진등대지기 (언급)');
    expect(rendered.turnFrameMd).not.toContain(`- 진등대지기 (언급): ${shortCharSummary}`);

    // End-to-end narrative-context pipeline (freezeReservationSnapshot) passes fullySummarizedIds into Turn Frame!
    const chat = store.createChat('28엔티티 풀파이프라인 채팅', { botId: work.id });
    const s1 = completedSource(store, chat.id, '광장에 도착했다.');
    const profile = store.product.snapshot(chat.id, 'main', s1.id);
    const frozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: s1.id,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '민서기와 진등대지기를 떠올리며 주변을 본다.',
          history: store.history(s1.id),
          resources: store.product.resources(chat.id, profile),
          profile,
          turnDirection: { locationId: loc.id },
        },
        { purpose: 'run', runId: 'run-28-entities-full-summary' }
      )
    );
    expect(frozen.narrative?.canonEntityIndexMd).not.toContain(locTail);
    expect(frozen.narrative?.turnFrameMd).toContain(locTail);
  });

  test('#6 [P2] Colliding native preset control ID and Risu bot toggle ID (e.g. language) stay isolated in UI, CBS globalVariables, and saved option combinations', async () => {
    const { store } = await makeApp();
    const { preset, program } = installNativePheme(store, 'pheme');

    // Verify native Phēmē declares control id === 'language'
    expect(promptControls(program).some((c) => c.id === 'language')).toBe(true);

    const toggleBot = store.product.content({
      kind: 'bot',
      title: 'language 토글 충돌 봇',
      description: '토글 충돌 테스트 봇',
      text: '',
      loading: 'pinned',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-toggle-collision',
        revision: 1,
        title: '토글충돌봇',
        description: '설명',
        identity: { name: '토글충돌봇', description: '설명' },
        body: '봇말투={{#when::{{? {{getglobalvar::toggle_language}}=1}}}}고어체_활성{{:else}}표준어_기본{{/when}} 분위기={{#when::{{? {{getglobalvar::toggle_mood}}=1}}}}긴장_활성{{:else}}평온_기본{{/when}}',
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: '토글충돌봇',
            description:
              '봇말투={{#when::{{? {{getglobalvar::toggle_language}}=1}}}}고어체_활성{{:else}}표준어_기본{{/when}} 분위기={{#when::{{? {{getglobalvar::toggle_mood}}=1}}}}긴장_활성{{:else}}평온_기본{{/when}}',
            extensions: {
              risuai: {
                customScripts: [],
                toggles:
                  'language=봇 대사 말투=select=표준어,고어체\nmood=장면 분위기=select=평온,긴장',
              },
            },
          },
          assets: [],
          sourceHash: '9'.repeat(64),
        },
      },
    });

    const chat = store.createChat('토글 충돌 격리 채팅', { botId: toggleBot.id });
    const chatOptions = new ChatOptionsStore(store);
    const optionState = chatOptions.get(chat.id);

    // Settings UI controls expose BOTH native 'language' AND isolated bot 'risu-toggle:language' AND non-colliding 'mood'!
    const nativeLangCtrl = optionState.controls?.find((c) => c.id === 'language');
    const botLangCtrl = optionState.controls?.find((c) => c.id === 'risu-toggle:language');
    const botMoodCtrl = optionState.controls?.find((c) => c.id === 'mood');
    expect(nativeLangCtrl).toBeDefined();
    expect(botLangCtrl).toMatchObject({
      id: 'risu-toggle:language',
      nativeKey: 'language',
      label: '봇 대사 말투',
    });
    expect(botMoodCtrl).toMatchObject({
      id: 'mood',
      label: '장면 분위기',
    });

    // Save independent values for native 'language' ('en') and bot's colliding 'risu-toggle:language' ('1') + 'mood' ('1')
    chatOptions.fixed(
      chat.id,
      {
        expectedRevision: optionState.revision,
        binding: optionState.binding,
        values: {
          language: 'en',
          'risu-toggle:language': '1',
          mood: '1',
        },
        operationId: 'op-fix-toggle-collision',
      },
      'test:fix'
    );

    const profile = store.product.snapshot(chat.id, 'main', null);
    expect(
      effectiveRisuControls(profile, program).some(
        (c) => c.id === 'risu-toggle:language' && c.nativeKey === 'language'
      )
    ).toBe(true);

    const frozen = store.transaction(() =>
      freezeReservationSnapshot(
        store,
        {
          chatId: chat.id,
          parentRevision: null,
          settingsRevision: chat.settingsRevision,
          settings: chat.settings,
          request: '인사를 건넨다.',
          history: [],
          resources: store.product.resources(chat.id, profile),
          profile,
        },
        { purpose: 'run', runId: 'run-toggle-collision' }
      )
    );

    // CBS globalVariables receives toggle_language='1' (NOT stuck at '0' and NOT polluted by 'en')!
    const risuCtx = nativeRisuContext(frozen)!;
    expect(risuCtx.globalVariables.toggle_language).toBe('1');
    expect(risuCtx.globalVariables.toggle_mood).toBe('1');

    // Full runtime pipeline evaluates BOTH bot CBS (고어체_활성 / 긴장_활성) AND native preset directive (English)!
    const prepared = await prepareNativeRisuRun(frozen);
    const built = buildMainProviderRequest(prepared);
    const compiledDump = JSON.stringify(built.request.prompt);
    expect(compiledDump).toContain('**Response Language — English.**');
    expect(compiledDump).toContain('봇말투=고어체_활성 분위기=긴장_활성');

    // Existing saved native option combinations using 'language' remain 100% compatible!
    const savedCombo = {
      id: 'combo-en',
      revision: 1,
      title: '영어 조합',
      role: 'main' as const,
      owner: { kind: 'preset' as const, id: preset.id },
      controls: promptControls(program),
      values: resolvePromptValues(program, {
        ...(program.defaultControlValues ?? {}),
        language: 'en',
      }),
      createdAt: '2026-12-17T00:00:00Z',
      updatedAt: '2026-12-17T00:00:00Z',
    };
    expect(
      matchesPromptCombination(savedCombo, { kind: 'preset', id: preset.id }, 'main', program)
    ).toBe(true);
    expect(
      matchingPromptCombination([savedCombo], program, frozen.profile!.chatOptions!.values)?.id
    ).toBe('combo-en');
  });

  test('#7 [P2] Updated documentation and web api-errors copy stay aligned without legacy block text or middle dots', () => {
    const promptRuntimeDoc = readFileSync(join(process.cwd(), 'docs', 'PROMPT-RUNTIME.md'), 'utf8');
    const builtinPromptsDoc = readFileSync(
      join(process.cwd(), 'docs', 'BUILTIN-PROMPTS.md'),
      'utf8'
    );
    const narrativeDoc = readFileSync(join(process.cwd(), 'docs', 'NARRATIVE.md'), 'utf8');

    expect(promptRuntimeDoc).toContain('Risu 훅 안전 호환');
    expect(promptRuntimeDoc).toContain('triggerlua');
    expect(promptRuntimeDoc).toContain('editRequest');
    expect(promptRuntimeDoc).not.toContain('Risu 훅 비호환 차단');

    expect(builtinPromptsDoc).toContain('pheme-v3-previous-context-introduction');
    expect(builtinPromptsDoc).toContain('pheme-v3-previous-context-close');
    expect(builtinPromptsDoc).toContain('controls');

    expect(narrativeDoc).toContain('비용 $0 공개 확인 칩');
    expect(narrativeDoc).toContain('contextModel');

    const hookMsg = appErrorUiMessage('NATIVE_PRESET_RISU_HOOK_INCOMPATIBLE');
    const cloneMsg = appErrorUiMessage('NATIVE_PHEME_SOURCE_UNVERIFIED');
    expect(hookMsg).not.toContain('·');
    expect(hookMsg).not.toContain('editRequest 또는 Lua');
    expect(cloneMsg).not.toContain('·');
    expect(cloneMsg).toContain('Phēmē V6.1.1');
  });
});
