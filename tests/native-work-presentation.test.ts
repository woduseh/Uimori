import Fastify from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { nativeWorkSchema } from '#contracts/operations';
import {
  compileStoryUiExpress,
  evaluateStoryUiFunction,
  extractStoryUiVariableBindings,
  collectStoryUiBoundVariables,
  parseStoryUi,
  storyUiMessagesProblem,
} from '#story-ui';
import { resolveStoryUiPresentation } from '#story-ui/scan';
import { BUILTIN_THEMES } from '../core/builtin-themes.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { NATIVE_TRANSFER_VERSION_V2, NATIVE_TRANSFER_VERSION_V4 } from '../core/native-transfer.js';
import { validatePreparedNativeTransfer } from '../core/native-transfer-validation.js';
import {
  createEmptyNativeWork,
  toReaderWorkPresentation,
  usesNativeWorkV4Fields,
  validateNativeWork,
  type NativeWork,
  type NativeWorkPresentation,
} from '../core/native-work.js';
import { BUILTIN_PALETTES, THEME_PALETTE_ID } from '../core/theme-palettes.js';
import {
  DEFAULT_BUILTIN_THEME,
  defaultThemePreferences,
  resolveTheme,
  type Theme,
  type ThemeCatalog,
} from '../core/themes.js';
import type { RunSnapshot } from '../core/types.js';
import { createChat } from '../server/chat/chat-creation.js';
import { readerDetail } from '../server/chat/reader.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import {
  patchHelperResource,
  readHelperResource,
} from '../server/helper/helper-resource-editing.js';
import {
  exportNativeArchive,
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import {
  captureResourceBundle,
  importPreparedResourceBundle,
} from '../server/library/resource-bundle.js';
import {
  saveTheme,
  selectTheme,
  storyUiThemeChoices,
  themePreferences,
} from '../server/library/themes.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { nativeRisuStartPreview } from '../server/risu/risu-native-preview.js';
import {
  compileStoryUiBlocks,
  normalizeStoryUiOutput,
  storyUiPrompt,
} from '../server/story/story-ui.js';
import {
  compileAuthoredOpeningStoryUi,
  compileEditedSourceText,
} from '../server/story/story-ui-assets.js';
import { storyUiRoutes } from '../server/story/story-ui-routes.js';
import type { Store } from '../server/store.js';
import { createTestStore } from './fixtures/story.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ZERO_USAGE = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

function samplePresentation(): NativeWorkPresentation {
  return {
    reader: {
      baseThemeId: 'builtin:letter',
      colors: {
        light: { bg: '#fdf4e3', accent: '#b83b5e', text: '#2b1e28' },
        dark: { bg: '#1b1420', accent: '#f08a5d', text: '#f6edf0' },
      },
    },
  };
}

function createPresentedWork(
  store: Store,
  title = '만화경에 어서 오세요',
  presentation: NativeWorkPresentation | null = samplePresentation()
): NativeWorkContent {
  const work = createEmptyNativeWork('roleplay');
  work.premiseMd = '학교 뒤편 동아리실에서 원고를 마감하며 펼쳐지는 일상.';
  work.worldMd = '매 학기 회지를 발간하는 만화경 동아리.';
  work.openings = [
    {
      id: 'ep01',
      title: '첫 모임',
      textMd: '부실 문을 열자 잉크 냄새가 반긴다.',
    },
  ];
  if (presentation !== null) work.presentation = presentation;
  return store.product.content({
    format: NATIVE_WORK_FORMAT,
    kind: 'bot',
    title,
    description: 'PR 3 표현/이야기 UI 검증 작품',
    work,
  }) as NativeWorkContent;
}

function createLegacyRisuBot(store: Store, title = '레거시 리스 봇') {
  return store.product.content({
    kind: 'bot',
    title,
    description: '레거시 봇',
    text: '옛 카드 본문',
    loading: 'pinned',
    relatedIds: [],
  });
}

describe('NativeWork.presentation validation, schema & bundle boundary', () => {
  test('validates presentation.reader via validateNativeWork and nativeWorkSchema and omits empty containers', () => {
    const work = createEmptyNativeWork('roleplay');
    work.presentation = samplePresentation();
    const validated = validateNativeWork(work);
    expect(validated.presentation?.reader?.baseThemeId).toBe('builtin:letter');
    expect(usesNativeWorkV4Fields(validated)).toBe(true);

    const zodParsed = nativeWorkSchema.safeParse(validated);
    expect(zodParsed.success).toBe(true);

    // Empty sub-objects normalize cleanly to undefined (not triggering v4)
    const emptyPresWork: NativeWork = {
      ...createEmptyNativeWork('novel'),
      presentation: {
        reader: { colors: { light: {}, dark: {} } },
      },
    };
    const normalizedEmpty = validateNativeWork(emptyPresWork);
    expect(normalizedEmpty.presentation).toBeUndefined();
    expect(usesNativeWorkV4Fields(normalizedEmpty)).toBe(false);
  });

  test('rejects unsafe colors, invalid reader themes, arbitrary appCss/templateHtml, and removed presentation.storyUi', () => {
    const base = createEmptyNativeWork('roleplay');
    const badCases: unknown[] = [
      // Arbitrary appCss / templateHtml forbidden
      { ...base, presentation: { reader: { appCss: 'body{display:none}' } } },
      { ...base, presentation: { reader: { templateHtml: '<script>x</script>' } } },
      // Non-builtin reader theme id
      { ...base, presentation: { reader: { baseThemeId: 'user-custom-theme' } } },
      // CSS injection in reader colors
      {
        ...base,
        presentation: {
          reader: {
            colors: { light: { bg: '#fff; background: url(https://evil.test/x)' }, dark: {} },
          },
        },
      },
      // Unsupported reader color key
      {
        ...base,
        presentation: {
          reader: { colors: { light: { 'not-a-color-key': '#ffffff' }, dark: {} } },
        },
      },
      // Removed legacy Native Work presentation.storyUi is rejected
      { ...base, presentation: { storyUi: { baseStyle: 'period' } } },
      {
        ...base,
        presentation: {
          storyUi: {
            starterPins: ['<a2ui>\n$/_uimori/pin = "status"\nroot = Text("x")\n</a2ui>'],
          },
        },
      },
    ];
    for (const candidate of badCases) {
      expect(() => validateNativeWork(candidate)).toThrow();
      expect(nativeWorkSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('core/native-work.ts never statically imports #story-ui (bundle-size boundary)', () => {
    const source = readFileSync(join(ROOT, 'core', 'native-work.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]#story-ui['"]/u);
  });
});

describe('Resolution-time theme & Story UI cascade (zero botThemes/botStoryUiThemes pollution)', () => {
  test('resolveTheme obeys chatTheme > botTheme > presentation.reader > defaultTheme > builtin:forest and preserves explicit palette overrides', () => {
    const customChatTheme: Theme = {
      ...DEFAULT_BUILTIN_THEME,
      id: 'theme-chat',
      revision: 1,
      title: '채팅 테마',
    };
    const customBotTheme: Theme = {
      ...DEFAULT_BUILTIN_THEME,
      id: 'theme-bot',
      revision: 1,
      title: '봇 테마',
    };
    const customDefaultTheme: Theme = {
      ...DEFAULT_BUILTIN_THEME,
      id: 'theme-default',
      revision: 1,
      title: '기본 테마',
    };
    const presentation = toReaderWorkPresentation(samplePresentation())!;
    const baseCatalog: ThemeCatalog = {
      themes: [...BUILTIN_THEMES, customChatTheme, customBotTheme, customDefaultTheme],
      palettes: BUILTIN_PALETTES,
      preferences: {
        ...defaultThemePreferences(),
        defaultThemeId: customDefaultTheme.id,
        defaultPaletteId: THEME_PALETTE_ID,
      },
    };

    // 1. Work presentation.reader beats global defaultThemeId and merges colors without mutating BUILTIN_THEMES
    const beforeLetterBg = BUILTIN_THEMES.find((t) => t.id === 'builtin:letter')!.colors.light.bg;
    const fromWork = resolveTheme(baseCatalog, {
      botId: 'bot-1',
      chatId: 'chat-1',
      workPresentation: presentation,
    });
    expect(fromWork.id).toBe('builtin:letter');
    expect(fromWork.colors.light.bg).toBe('#fdf4e3');
    expect(fromWork.colors.dark.bg).toBe('#1b1420');
    expect(BUILTIN_THEMES.find((t) => t.id === 'builtin:letter')!.colors.light.bg).toBe(
      beforeLetterBg
    );

    // 2. botTheme beats presentation.reader
    const withBotTheme = resolveTheme(
      {
        ...baseCatalog,
        preferences: { ...baseCatalog.preferences, botThemes: { 'bot-1': customBotTheme.id } },
      },
      { botId: 'bot-1', chatId: 'chat-1', workPresentation: presentation }
    );
    expect(withBotTheme.id).toBe(customBotTheme.id);

    // 3. chatTheme beats botTheme and presentation.reader
    const withChatTheme = resolveTheme(
      {
        ...baseCatalog,
        preferences: {
          ...baseCatalog.preferences,
          botThemes: { 'bot-1': customBotTheme.id },
          chatThemes: { 'chat-1': customChatTheme.id },
        },
      },
      { botId: 'bot-1', chatId: 'chat-1', workPresentation: presentation }
    );
    expect(withChatTheme.id).toBe(customChatTheme.id);

    // 4. Explicit user palette overrides presentation.reader.colors while preserving builtin:letter layout
    const withExplicitPalette = resolveTheme(
      {
        ...baseCatalog,
        preferences: { ...baseCatalog.preferences, defaultPaletteId: 'midnight' },
      },
      { botId: 'bot-1', chatId: 'chat-1', workPresentation: presentation }
    );
    expect(withExplicitPalette.id).toBe('builtin:letter');
    const midnight = BUILTIN_PALETTES.find((p) => p.id === 'midnight')!;
    expect(withExplicitPalette.colors.light.bg).toBe(midnight.colors.light.bg);

    // 5. Without presentation.reader, global defaultThemeId still applies
    const withoutWork = resolveTheme(baseCatalog, { botId: 'bot-1', chatId: 'chat-1' });
    expect(withoutWork.id).toBe(customDefaultTheme.id);
  });

  test('Story UI precedence: chatStyle/Theme > botStoryUiTheme > modelStyle > default, and readerDetail delivers presentation.reader without mutating botThemes', () => {
    const store = createTestStore();
    const bot = createPresentedWork(store);
    const botStoryUiTheme = saveTheme(store, {
      title: '봇 전용 UI',
      description: '',
      colors: { light: {}, dark: {} },
      appCss: '',
      messageCss: '',
      templateHtml: '',
      templateCss: '',
      storyUi: { baseStyle: 'neon', css: '& { --story-paper: #000; }' },
    });
    const chatStoryUiTheme = saveTheme(store, {
      title: '채팅 전용 UI',
      description: '',
      colors: { light: {}, dark: {} },
      appCss: '',
      messageCss: '',
      templateHtml: '',
      templateCss: '',
      storyUi: { baseStyle: 'fantasy', css: '& { --story-paper: #221; }' },
    });
    const modelMessages = [
      {
        version: '1.0',
        createSurface: {
          surfaceId: 'main',
          catalogId: 'uimori.story-ui.v1',
          components: [{ id: 'root', component: 'Text', text: 'hi' }],
          dataModel: { _uimori: { style: 'modern' } },
        },
      },
    ];
    const catalog: ThemeCatalog = {
      themes: [...BUILTIN_THEMES, botStoryUiTheme, chatStoryUiTheme],
      palettes: BUILTIN_PALETTES,
      preferences: defaultThemePreferences(),
    };

    const fromModel = resolveStoryUiPresentation('auto', modelMessages, catalog, bot.id);
    expect(fromModel.style).toBe('modern');
    expect(fromModel.theme).toBeUndefined();

    // botStoryUiTheme beats modelStyle
    const withBotUiCatalog: ThemeCatalog = {
      ...catalog,
      preferences: { ...catalog.preferences, botStoryUiThemes: { [bot.id]: botStoryUiTheme.id } },
    };
    const fromBotUi = resolveStoryUiPresentation('auto', modelMessages, withBotUiCatalog, bot.id);
    expect(fromBotUi.style).toBe('neon');
    expect(fromBotUi.theme?.id).toBe(botStoryUiTheme.id);

    // Chat style & chat theme beat botStoryUiTheme
    const fromChatStyle = resolveStoryUiPresentation(
      'tactical',
      modelMessages,
      withBotUiCatalog,
      bot.id
    );
    expect(fromChatStyle).toEqual({ style: 'tactical' });
    const fromChatTheme = resolveStoryUiPresentation(
      `theme:${chatStoryUiTheme.id}`,
      modelMessages,
      withBotUiCatalog,
      bot.id
    );
    expect(fromChatTheme.theme?.id).toBe(chatStoryUiTheme.id);
    expect(storyUiThemeChoices(store, bot.id, 'auto')?.themes.length).toBeGreaterThan(0);

    // Opening chat via readerDetail delivers presentation.reader and NEVER mutates botThemes/botStoryUiThemes
    const { chat } = createChat(store, {
      title: '표현 확인',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        idempotencyKey: randomUUID(),
      },
    });
    const detail = readerDetail(store, chat.id, {});
    expect(detail.reader.isNativeWork).toBe(true);
    expect(detail.reader.workPresentation?.reader?.baseThemeId).toBe('builtin:letter');
    const prefs = themePreferences(store);
    expect(prefs.botThemes).toEqual({});
    expect(prefs.botStoryUiThemes).toBeUndefined();

    // Also verify selectTheme still works cleanly on bot without touching work
    selectTheme(store, {
      dimension: 'storyUi',
      scope: 'bot',
      targetId: bot.id,
      themeId: botStoryUiTheme.id,
    });
    expect(themePreferences(store).botStoryUiThemes?.[bot.id]).toBe(botStoryUiTheme.id);
  });
});

describe('Trap #5 — Disable ?regex(...) and implicit chat-variable sync on Native Work Story UI while preserving legacy Risu', () => {
  const regexBlock = `<a2ui>
$/code = "1234"
root = Column([
  TextField("암호", $/code, checks=[?regex("^[0-9]+$", "숫자만 입력하세요")])
])
</a2ui>`;

  const formatRegexBlock = `<a2ui>
$/code = "1234"
root = Text(formatString("\${regex(value: /code, pattern: '^[0-9]+$')}"))
</a2ui>`;

  test('compile/validate/eval/prompt block regex on Native Work (allowRegex: false) and allow on legacy (default)', () => {
    // Legacy default allows ?regex and formatString regex
    const legacyMsgs = compileStoryUiExpress(regexBlock);
    expect(storyUiMessagesProblem(legacyMsgs)).toBeNull();
    const legacyFmtMsgs = compileStoryUiExpress(formatRegexBlock);
    expect(storyUiMessagesProblem(legacyFmtMsgs)).toBeNull();

    // Native Work (allowRegex: false) rejects both at compile AND validation!
    expect(() => compileStoryUiExpress(regexBlock, { allowRegex: false })).toThrow(/regex/i);
    expect(storyUiMessagesProblem(legacyMsgs, { allowRegex: false })).toMatch(/regex/i);
    expect(storyUiMessagesProblem(legacyFmtMsgs, { allowRegex: false })).toMatch(/regex/i);

    // Runtime evaluator respects ctx.allowRegex === false while keeping legacy intact
    expect(
      evaluateStoryUiFunction(
        'regex',
        { value: '1234', pattern: '^[0-9]+$' },
        { data: {}, basePath: '/', allowRegex: false },
        0
      )
    ).toBeUndefined();
    expect(
      evaluateStoryUiFunction(
        'regex',
        { value: '1234', pattern: '^[0-9]+$' },
        { data: {}, basePath: '/' },
        0
      )
    ).toEqual({ valid: true });

    // Prompt syntax: native omits ?regex, legacy retains it
    const nativePrompt = storyUiPrompt({ allowRegex: false });
    const legacyPrompt = storyUiPrompt({ allowRegex: true });
    expect(nativePrompt).not.toContain('?regex(');
    expect(nativePrompt).toContain('?length(min, max)');
    expect(legacyPrompt).toContain('?regex(');

    // normalizeStoryUiOutput / compileStoryUiBlocks
    const nativeCompiled = compileStoryUiBlocks(regexBlock, { allowRegex: false });
    expect(nativeCompiled.failures.length).toBeGreaterThan(0);
    expect(parseStoryUi(nativeCompiled.text).some((seg) => seg.kind === 'ui')).toBe(false);

    const legacyCompiled = compileStoryUiBlocks(regexBlock, { allowRegex: true });
    expect(legacyCompiled.failures).toEqual([]);
    expect(parseStoryUi(legacyCompiled.text).some((seg) => seg.kind === 'ui')).toBe(true);

    // Pre-existing stored block is preserved verbatim during unrelated edits via previousText
    const preserved = compileStoryUiBlocks(`${legacyCompiled.text}\n추가 문장`, {
      previousText: legacyCompiled.text,
      allowRegex: false,
    });
    expect(preserved.failures).toEqual([]);
    expect(parseStoryUi(preserved.text).some((seg) => seg.kind === 'ui')).toBe(true);
  });

  test('opening compile, edited source compile, and start preview enforce allowRegex: false on Native Work', async () => {
    const store = createTestStore();
    const bot = createPresentedWork(store);
    const nativeSnapshot: RunSnapshot = {
      chatId: 'chat-native',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 2, storyUi: true },
      request: '시작',
      history: [],
      resources: [],
      profile: {
        chatId: 'chat-native',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: bot,
      },
    };
    const openingOut = compileAuthoredOpeningStoryUi(regexBlock, nativeSnapshot);
    expect(parseStoryUi(openingOut).some((s) => s.kind === 'ui')).toBe(false);

    // Start preview for Native Work rejects ?regex
    const botWithRegexOpening = store.product.content(
      {
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: bot.title,
        description: bot.description,
        expectedRevision: bot.revision,
        work: {
          ...bot.work,
          openings: [{ id: 'ep-regex', title: 'Regex Test', textMd: regexBlock }],
        },
      },
      bot.id
    ) as NativeWorkContent;
    const preview = await nativeRisuStartPreview(store, botWithRegexOpening.id, {
      startId: 'ep-regex',
    });
    expect('storyUiText' in preview && preview.storyUiText).toBeTruthy();
    expect(
      parseStoryUi((preview as { storyUiText?: string }).storyUiText ?? '').some(
        (s) => s.kind === 'ui'
      )
    ).toBe(false);

    // compileEditedSourceText blocks new ?regex in Native Work chat
    const { chat } = createChat(store, {
      title: '편집 검사',
      botId: bot.id,
      nativeStart: {
        packageRevision: botWithRegexOpening.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    const createdRun = store.transaction(() =>
      store.createRunInTransaction(
        chat.id,
        {
          request: '첫 장면',
          expectedRevision: null,
          expectedSettingsRevision: store.chat(chat.id).settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: current.headRevision,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '첫 장면',
          history: [],
          resources: [],
          profile: store.product.snapshot(chat.id),
        })
      )
    );
    store.startRun(createdRun.run.id);
    const source = store.transaction(() =>
      store.completeRunInTransaction(createdRun.run.id, '초기 산문', ZERO_USAGE)
    );
    const editResult = compileEditedSourceText(store, source.id, regexBlock);
    expect(editResult.failures.length).toBeGreaterThan(0);
  });

  test('variable bindings & HTTP saveStoryUiInputs / runStoryUiAction.inputValues are blocked on Native Work and preserved on legacy Risu', async () => {
    const formBlock = `<a2ui>
$/note = "초안"
root = Column([
  TextField("메모", $/note),
  Button(Text("제출"), action=Event("submit", {ok: true}))
])
</a2ui>`;
    const msgs = compileStoryUiExpress(formBlock, { allowRegex: false });
    expect(extractStoryUiVariableBindings(msgs)).toHaveLength(1);
    expect(extractStoryUiVariableBindings(msgs, { disableVariableSync: true })).toEqual([]);
    expect(collectStoryUiBoundVariables(msgs, { note: '초안' })).toEqual({ note: '초안' });
    expect(
      collectStoryUiBoundVariables(msgs, { note: '초안' }, { disableVariableSync: true })
    ).toEqual({});

    const store = createTestStore();
    const nativeBot = createPresentedWork(store);
    const legacyBot = createLegacyRisuBot(store);

    const app = Fastify();
    storyUiRoutes(app, store, {
      publish: () => {},
      execute: () => {},
      requireRequestModel: () => {},
    });

    const compiledFormText = normalizeStoryUiOutput(formBlock, undefined, { allowRegex: false });
    const formSegment = parseStoryUi(compiledFormText).find((s) => s.kind === 'ui')!;
    if (formSegment.kind !== 'ui') throw new Error('expected ui segment');

    // Native Work chat
    const { chat: nativeChat } = createChat(store, {
      title: '네이티브 변수 차단',
      botId: nativeBot.id,
      nativeStart: {
        packageRevision: nativeBot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    const nativeRun = store.transaction(() =>
      store.createRunInTransaction(
        nativeChat.id,
        {
          request: '시작',
          expectedRevision: null,
          expectedSettingsRevision: store.chat(nativeChat.id).settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (current) => ({
          chatId: nativeChat.id,
          parentRevision: current.headRevision,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '시작',
          history: [],
          resources: [],
          profile: store.product.snapshot(nativeChat.id),
        })
      )
    );
    store.startRun(nativeRun.run.id);
    const nativeSource = store.transaction(() =>
      store.completeRunInTransaction(nativeRun.run.id, compiledFormText, ZERO_USAGE)
    );

    // 1. saveStoryUiInputs blocked with 400 STORY_UI_INVALID_ACTION on Native Work
    const saveNative = await app.inject({
      method: 'POST',
      url: `/api/chats/${nativeChat.id}/story-ui/inputs`,
      payload: {
        sourceRevision: nativeSource.id,
        sourceHash: nativeSource.hash,
        blockId: formSegment.id,
        values: { note: '수정됨' },
      },
    });
    expect(saveNative.statusCode).toBe(400);
    expect(saveNative.json().code).toBe('STORY_UI_INVALID_ACTION');

    // 2. runStoryUiAction WITH inputValues blocked with 400 on Native Work
    const actionWithInputs = await app.inject({
      method: 'POST',
      url: `/api/chats/${nativeChat.id}/story-ui/actions`,
      payload: {
        sourceRevision: nativeSource.id,
        sourceHash: nativeSource.hash,
        blockId: formSegment.id,
        eventName: 'submit',
        context: { ok: true },
        mode: 'short',
        idempotencyKey: randomUUID(),
        inputValues: { note: '수정됨' },
      },
    });
    expect(actionWithInputs.statusCode).toBe(400);
    expect(actionWithInputs.json().code).toBe('STORY_UI_INVALID_ACTION');

    // 3. runStoryUiAction WITHOUT inputValues succeeds on Native Work
    const actionClean = await app.inject({
      method: 'POST',
      url: `/api/chats/${nativeChat.id}/story-ui/actions`,
      payload: {
        sourceRevision: nativeSource.id,
        sourceHash: nativeSource.hash,
        blockId: formSegment.id,
        eventName: 'submit',
        context: { ok: true },
        mode: 'short',
        idempotencyKey: randomUUID(),
      },
    });
    expect(actionClean.statusCode).toBe(200);

    // 4. Legacy Risu chat still allows saveStoryUiInputs cleanly!
    const legacyChat = store.createChat('레거시 채팅', { botId: legacyBot.id });
    store.settings(legacyChat.id, legacyChat.settingsRevision, { maxCalls: 2, storyUi: true });
    const legacyRun = store.transaction(() =>
      store.createRunInTransaction(
        legacyChat.id,
        {
          request: '시작',
          expectedRevision: null,
          expectedSettingsRevision: store.chat(legacyChat.id).settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (current) => ({
          chatId: legacyChat.id,
          parentRevision: current.headRevision,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '시작',
          history: [],
          resources: [],
          profile: store.product.snapshot(legacyChat.id),
        })
      )
    );
    store.startRun(legacyRun.run.id);
    const legacySource = store.transaction(() =>
      store.completeRunInTransaction(legacyRun.run.id, compiledFormText, ZERO_USAGE)
    );
    const saveLegacy = await app.inject({
      method: 'POST',
      url: `/api/chats/${legacyChat.id}/story-ui/inputs`,
      payload: {
        sourceRevision: legacySource.id,
        sourceHash: legacySource.hash,
        blockId: formSegment.id,
        values: { note: '레거시 저장' },
      },
    });
    expect(saveLegacy.statusCode).toBe(200);
    expect(saveLegacy.json().values.note).toBe('레거시 저장');

    await app.close();
  });
});

describe('.uimori v4 transfer round-trip and MCP editing', () => {
  test('.uimori v4 archive export/import round-trips presentation.reader and rejects v2 downgrade', async () => {
    const store = createTestStore();
    const bot = createPresentedWork(store, '아카이브 표현 작품', samplePresentation());

    // Export bundle -> must be v4
    const prepared = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'library');
    expect(prepared.version).toBe(NATIVE_TRANSFER_VERSION_V4);
    expect(() => validatePreparedNativeTransfer(prepared)).not.toThrow();

    // Downgrading version to v2 with presentation fails with NATIVE_TRANSFER_FORMAT
    expect(() =>
      validatePreparedNativeTransfer({
        ...structuredClone(prepared),
        version: NATIVE_TRANSFER_VERSION_V2,
      })
    ).toThrow(/NATIVE_TRANSFER_FORMAT/);

    // Full .uimori ZIP archive round-trip into a fresh store
    const archiveStream = exportNativeArchive(store, prepared);
    const chunks: Buffer[] = [];
    for await (const chunk of archiveStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const zipBytes = Buffer.concat(chunks);

    const targetStore = createTestStore();
    const uploadDir = uploadDirectory(targetStore.path);
    mkdirSync(uploadDir, { recursive: true });
    const uploadId = randomBytes(16).toString('hex');
    writeFileSync(join(uploadDir, `${uploadId}.bin`), zipBytes);

    const preparedArchive = await prepareNativeArchive(targetStore, uploadId, 'resources');
    const staged = readPreparedArchive(
      targetStore,
      preparedArchive.preparedId,
      preparedArchive.digest,
      'resources'
    );
    const receipt = importPreparedResourceBundle(
      targetStore,
      staged.manifest.resources,
      staged.images,
      {
        idempotencyKey: randomUUID(),
      }
    );
    const importedId = receipt.items.find((item) => item.kind === 'content')!.id;
    const imported = targetStore.product.available('content', importedId) as NativeWorkContent;
    expect(imported.work.presentation?.reader).toEqual(bot.work.presentation?.reader);
  });

  test('MCP resource_read exposes /work/presentation/reader and /work/scripts readyPaths and rejects removed presentation.storyUi', () => {
    const store = createTestStore();
    const bot = createPresentedWork(store, 'MCP 표현 작품', null);

    const readRes = readHelperResource(store, 'content', bot.id, {}) as {
      readyPaths?: string[];
    };
    expect(readRes.readyPaths).toContain('/work/presentation');
    expect(readRes.readyPaths).toContain('/work/presentation/reader');
    expect(readRes.readyPaths).toContain('/work/scripts');
    expect(readRes.readyPaths).not.toContain('/work/presentation/storyUi');

    // Patch /work/presentation via MCP
    const patched = patchHelperResource(store, 'content', bot.id, bot.revision, [
      { op: 'set', path: '/work/presentation', value: samplePresentation() },
    ]);
    expect(patched.revision).toBe(bot.revision + 1);
    const updated = store.product.available('content', bot.id) as NativeWorkContent;
    expect(updated.work.presentation?.reader?.baseThemeId).toBe('builtin:letter');

    // Patching removed presentation.storyUi is rejected!
    expect(() =>
      patchHelperResource(store, 'content', bot.id, updated.revision, [
        {
          op: 'set',
          path: '/work/presentation/storyUi',
          value: { baseStyle: 'period' },
        },
      ])
    ).toThrow();
  });

  test('reservation-snapshot and request-preview agree on storyUiThemeChoices', async () => {
    const store = createTestStore();
    saveTheme(store, {
      title: '공용 UI 테마',
      description: '',
      colors: { light: {}, dark: {} },
      appCss: '',
      messageCss: '',
      templateHtml: '',
      templateCss: '',
      storyUi: { baseStyle: 'modern', css: '& { --story-paper: #fff; }' },
    });
    const bot = createPresentedWork(store);
    const { chat } = createChat(store, {
      title: '스냅샷 정합',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    const frozen = freezeReservationSnapshot(
      store,
      {
        chatId: chat.id,
        parentRevision: null,
        settingsRevision: chat.settingsRevision,
        settings: chat.settings,
        request: '확인',
        history: [],
        resources: [],
        profile: store.product.snapshot(chat.id),
      },
      {
        purpose: 'preview-main',
        executionClock: () => ({ iso: '2026-12-17T00:00:00.000Z', unix: 1797465600 }),
      }
    );
    expect(frozen.storyUiThemeChoices?.themes.length).toBeGreaterThan(0);
    const inspected = await inspectNextRequest(store, chat.id, '확인');
    expect(inspected.preview.snapshot.stale).toBe(false);
  });
});
