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
  mergeStoryUiPinsWithStarters,
  parseStoryUi,
  storyUiMessagesProblem,
  validateNativeWorkStarterPins,
  type StoryUiSegment,
} from '#story-ui';
import { resolveFixedStoryUiPresentation, resolveStoryUiPresentation } from '#story-ui/scan';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { BUILTIN_THEMES } from '../core/builtin-themes.js';
import { NATIVE_WORK_FORMAT, type NativeWorkContent } from '../core/content-model.js';
import { resolvePhemeAdapter } from '../core/creative-preset.js';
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
import { encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { buildMainInput } from '../core/provider.js';
import { splitNativeHostContext } from '../core/provider-messages.js';
import { providerPromptFromCompilation } from '../core/provider-prompt.js';
import { sha256Hex } from '../core/sha256.js';
import { BUILTIN_PALETTES, THEME_PALETTE_ID } from '../core/theme-palettes.js';
import {
  DEFAULT_BUILTIN_THEME,
  defaultThemePreferences,
  resolveTheme,
  type Theme,
  type ThemeCatalog,
} from '../core/themes.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot } from '../core/types.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { createChat } from '../server/chat/chat-creation.js';
import { readerDetail } from '../server/chat/reader.js';
import { requestInput, buildSemanticHostContext } from '../server/execution/main-host-context.js';
import { inspectNextRequest } from '../server/execution/request-preview.js';
import { freezeReservationSnapshot } from '../server/execution/reservation-snapshot.js';
import {
  patchHelperResource,
  readHelperResource,
} from '../server/helper/helper-resource-editing.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  compileNativePresetToSemanticIr,
  extractNativePhemeProgram,
} from '../server/library/native-pheme-preset.js';
import {
  exportNativeArchive,
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import { compileNativeWorkToSemanticIr } from '../server/library/native-work-compiler.js';
import { compilePhemeToSemanticIr } from '../server/library/pheme-semantic-adapter.js';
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
  compileNativeWorkStarterPins,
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
import { compileWorkStoryUiCss } from '../web/features/reader/story-ui-theme.js';
import { createTestStore } from './fixtures/story.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const ZERO_USAGE = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

// Valid 1x1 RGBA PNG bytes for image blob transfer tests
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

const STARTER_STATUS_PIN = `<a2ui>
$/_uimori/pin = "status"
root = Frame(Column([
  Text("만화경 동아리실 현황", variant="title"),
  Stat("원고 마감", "D-7", tone="accent"),
  Button(Text("활동 점검"), action=Event("inspect", {slot: "status"}))
]), "동아리 현황", subtitle="1학기", kind="system", look="club")
</a2ui>`;

const STARTER_GUIDE_PIN = `<a2ui>
$/_uimori/pin = "guide"
root = Frame(Column([
  Text("부원 수첩", variant="title"),
  Text("오늘의 원고 마감과 동아리 일정을 확인하세요.")
]), "안내 보드", kind="note")
</a2ui>`;

function samplePresentation(blobHash?: string): NativeWorkPresentation {
  const imgSuffix = blobHash ? `\n참고 이미지: ![배너](/api/package-image-blobs/${blobHash})` : '';
  const pinWithImg = blobHash
    ? `<a2ui>
$/_uimori/pin = "guide"
root = Frame(Column([
  Image("/api/package-image-blobs/${blobHash}", description="부원 배너"),
  Text("부원 수첩")
]), "안내 보드", kind="note")
</a2ui>`
    : STARTER_GUIDE_PIN;
  return {
    reader: {
      baseThemeId: 'builtin:letter',
      colors: {
        light: { bg: '#fdf4e3', accent: '#b83b5e', text: '#2b1e28' },
        dark: { bg: '#1b1420', accent: '#f08a5d', text: '#f6edf0' },
      },
    },
    storyUi: {
      guideMd: `만화경 동아리에서는 상태판에 \`$/_uimori/pin = "status"\`를 사용하고, 부실 장면에는 \`look="club"\`을 적용한다.${imgSuffix}`,
      baseStyle: 'period',
      tokens: {
        light: {
          paper: '#fffaf0',
          surface: '#f4ebda',
          ink: '#241b17',
          muted: '#6e5e52',
          border: '#c7b299',
          accent: '#a63a50',
          accentInk: '#fffaf0',
        },
        dark: {
          paper: '#1d1816',
          surface: '#28211e',
          ink: '#f3ebe1',
          muted: '#b5a495',
          border: '#5e4c41',
          accent: '#f08a5d',
          accentInk: '#1d1816',
        },
        radius: 6,
      },
      looks: {
        club: {
          light: { paper: '#eef7f0', border: '#6ba37a', accent: '#1b7a43' },
          dark: { paper: '#102418', border: '#2e6b46', accent: '#5be391' },
          radius: 10,
        },
        fanzine: {
          light: { paper: '#fff0f5', accent: '#c2298a' },
          radius: 4,
        },
      },
      starterPins: [STARTER_STATUS_PIN, pinWithImg],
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
  test('validates presentation via validateNativeWork and nativeWorkSchema and omits empty containers', () => {
    const work = createEmptyNativeWork('roleplay');
    work.presentation = samplePresentation();
    const validated = validateNativeWork(work);
    expect(validated.presentation?.reader?.baseThemeId).toBe('builtin:letter');
    expect(validated.presentation?.storyUi?.baseStyle).toBe('period');
    expect(validated.presentation?.storyUi?.looks?.club?.radius).toBe(10);
    expect(validated.presentation?.storyUi?.starterPins).toHaveLength(2);
    expect(usesNativeWorkV4Fields(validated)).toBe(true);

    const zodParsed = nativeWorkSchema.safeParse(validated);
    expect(zodParsed.success).toBe(true);

    // Empty sub-objects normalize cleanly to undefined (not triggering v4)
    const emptyPresWork: NativeWork = {
      ...createEmptyNativeWork('novel'),
      presentation: {
        reader: { colors: { light: {}, dark: {} } },
        storyUi: { guideMd: '   \n  ', tokens: {}, looks: {}, starterPins: [] },
      },
    };
    const normalizedEmpty = validateNativeWork(emptyPresWork);
    expect(normalizedEmpty.presentation).toBeUndefined();
    expect(usesNativeWorkV4Fields(normalizedEmpty)).toBe(false);
  });

  test('rejects unsafe colors, invalid theme/style/radius/look names, >8 pins, and arbitrary appCss/templateHtml', () => {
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
      // Unsafe surface token color
      {
        ...base,
        presentation: {
          storyUi: { tokens: { light: { accent: 'expression(alert(1))' } } },
        },
      },
      // Radius out of bounds or fractional
      { ...base, presentation: { storyUi: { tokens: { radius: -1 } } } },
      { ...base, presentation: { storyUi: { tokens: { radius: 33 } } } },
      { ...base, presentation: { storyUi: { tokens: { radius: 8.5 } } } },
      // Invalid look names
      { ...base, presentation: { storyUi: { looks: { BadUpper: { radius: 4 } } } } },
      { ...base, presentation: { storyUi: { looks: { 'has space': { radius: 4 } } } } },
      // >16 looks
      {
        ...base,
        presentation: {
          storyUi: {
            looks: Object.fromEntries(
              Array.from({ length: 17 }, (_, i) => [`look-${i}`, { radius: 4 }])
            ),
          },
        },
      },
      // >8 starter pins
      {
        ...base,
        presentation: {
          storyUi: {
            starterPins: Array.from(
              { length: 9 },
              (_, i) => `<a2ui>$/_uimori/pin = "slot-${i}"\nroot = Text("x")</a2ui>`
            ),
          },
        },
      },
      // Non-<a2ui> or multi-block starter pin
      { ...base, presentation: { storyUi: { starterPins: ['```a2ui\nroot = Text("x")\n```'] } } },
      {
        ...base,
        presentation: {
          storyUi: {
            starterPins: ['<a2ui>root = Text("a")</a2ui> extra <a2ui>root = Text("b")</a2ui>'],
          },
        },
      },
    ];
    for (const candidate of badCases) {
      expect(() => validateNativeWork(candidate)).toThrow();
      expect(nativeWorkSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('server-side starterPins deep validator enforces valid A2UI, required unique pin slots, and allowRegex: false', () => {
    const store = createTestStore();
    const saveWithPins = (starterPins: string[]) => {
      const work = createEmptyNativeWork('roleplay');
      work.presentation = { storyUi: { starterPins } };
      return store.product.content({
        format: NATIVE_WORK_FORMAT,
        kind: 'bot',
        title: 'Starter Pin Check',
        description: '',
        work,
      });
    };

    // Valid unique slots pass
    expect(saveWithPins([STARTER_STATUS_PIN, STARTER_GUIDE_PIN]).id).toBeTruthy();

    // Missing $/_uimori/pin rejected
    expect(() => saveWithPins(['<a2ui>\nroot = Frame(Text("no pin"), "Title")\n</a2ui>'])).toThrow(
      /pin/i
    );

    // Duplicate slot rejected
    expect(() =>
      saveWithPins([
        '<a2ui>\n$/_uimori/pin = "status"\nroot = Text("one")\n</a2ui>',
        '<a2ui>\n$/_uimori/pin = "status"\nroot = Text("two")\n</a2ui>',
      ])
    ).toThrow(/duplicate/i);

    // Invalid A2UI syntax rejected
    expect(() =>
      saveWithPins(['<a2ui>\n$/_uimori/pin = "status"\nroot = UnknownWidget("boom")\n</a2ui>'])
    ).toThrow();

    // ?regex rejected inside starterPins (Trap #5!)
    expect(() =>
      saveWithPins([
        `<a2ui>
$/_uimori/pin = "status"
$/code = ""
root = TextField("코드", $/code, checks=[?regex("^[0-9]+$", "숫자만")])
</a2ui>`,
      ])
    ).toThrow(/regex/i);

    // ${regex(...)} inside formatString also rejected!
    expect(() =>
      saveWithPins([
        `<a2ui>
$/_uimori/pin = "status"
$/code = "123"
root = Text(formatString("\${regex(value: /code, pattern: '^[0-9]+$')}"))
</a2ui>`,
      ])
    ).toThrow(/regex/i);
  });

  test('core/native-work.ts never statically imports #story-ui (bundle-size boundary)', () => {
    const source = readFileSync(join(ROOT, 'core', 'native-work.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]#story-ui['"]/u);
    expect(source).toMatch(/from\s+['"]#story-ui\/scan['"]/u);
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

  test('Story UI precedence: chatStyle/Theme > botStoryUiTheme > presentation.storyUi > modelStyle > default, and storyUiThemeChoices respects work baseStyle', () => {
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
    const workStoryUi = bot.work.presentation!.storyUi!;
    const catalog: ThemeCatalog = {
      themes: [...BUILTIN_THEMES, botStoryUiTheme, chatStoryUiTheme],
      palettes: BUILTIN_PALETTES,
      preferences: defaultThemePreferences(),
    };

    // Work presentation.storyUi (baseStyle: 'period') beats modelStyle ('modern')
    const fromWork = resolveStoryUiPresentation(
      'auto',
      modelMessages,
      catalog,
      bot.id,
      workStoryUi
    );
    expect(fromWork.style).toBe('period');
    expect(fromWork.workStoryUi).toBe(workStoryUi);
    expect(fromWork.theme).toBeUndefined();

    // Work tokens/looks WITHOUT baseStyle still attach workStoryUi onto modelStyle or default
    const tokensOnly = { tokens: workStoryUi.tokens, looks: workStoryUi.looks };
    expect(resolveFixedStoryUiPresentation('auto', catalog, bot.id, tokensOnly)).toBeUndefined();
    const fromTokensOnModel = resolveStoryUiPresentation(
      'auto',
      modelMessages,
      catalog,
      bot.id,
      tokensOnly
    );
    expect(fromTokensOnModel.style).toBe('modern');
    expect(fromTokensOnModel.workStoryUi).toBe(tokensOnly);

    // botStoryUiTheme beats work presentation.storyUi
    const withBotUiCatalog: ThemeCatalog = {
      ...catalog,
      preferences: { ...catalog.preferences, botStoryUiThemes: { [bot.id]: botStoryUiTheme.id } },
    };
    const fromBotUi = resolveStoryUiPresentation(
      'auto',
      modelMessages,
      withBotUiCatalog,
      bot.id,
      workStoryUi
    );
    expect(fromBotUi.style).toBe('neon');
    expect(fromBotUi.theme?.id).toBe(botStoryUiTheme.id);
    expect(fromBotUi.workStoryUi).toBeUndefined();

    // Chat style & chat theme beat botStoryUiTheme and work presentation.storyUi
    const fromChatStyle = resolveStoryUiPresentation(
      'tactical',
      modelMessages,
      withBotUiCatalog,
      bot.id,
      workStoryUi
    );
    expect(fromChatStyle).toEqual({ style: 'tactical' });
    const fromChatTheme = resolveStoryUiPresentation(
      `theme:${chatStoryUiTheme.id}`,
      modelMessages,
      withBotUiCatalog,
      bot.id,
      workStoryUi
    );
    expect(fromChatTheme.theme?.id).toBe(chatStoryUiTheme.id);
    expect(fromChatTheme.workStoryUi).toBeUndefined();

    // storyUiThemeChoices omits unrelated themes when work fixes baseStyle, but lists them when only tokens/looks exist
    expect(storyUiThemeChoices(store, bot.id, 'auto', workStoryUi)).toBeUndefined();
    expect(storyUiThemeChoices(store, bot.id, 'auto', tokensOnly)?.themes.length).toBeGreaterThan(
      0
    );

    // Opening chat via readerDetail delivers lightweight workPresentation (no guideMd / starterPins) and NEVER mutates botThemes/botStoryUiThemes
    const { chat } = createChat(store, {
      title: '표현 확인',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });
    const detail = readerDetail(store, chat.id, {});
    expect(detail.reader.isNativeWork).toBe(true);
    expect(detail.reader.workPresentation?.reader?.baseThemeId).toBe('builtin:letter');
    expect(detail.reader.workPresentation?.storyUi?.baseStyle).toBe('period');
    expect(
      (detail.reader.workPresentation?.storyUi as Record<string, unknown>)?.guideMd
    ).toBeUndefined();
    expect(
      (detail.reader.workPresentation?.storyUi as Record<string, unknown>)?.starterPins
    ).toBeUndefined();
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

  test('compileWorkStoryUiCss emits light/dark-safe @scope CSS on data-story-ui-work and data-story-board-work (never data-story-ui-custom)', () => {
    const storyUi = samplePresentation().storyUi!;
    const surfaceCss = compileWorkStoryUiCss(storyUi, 'work-id-1', 'surface');
    expect(surfaceCss).toContain('@scope ([data-story-ui-work="work-id-1"])');
    expect(surfaceCss).not.toContain('data-story-ui-custom');
    expect(surfaceCss).toContain(':root:not([data-theme="dark"]) :scope');
    expect(surfaceCss).toContain(':root[data-theme="dark"] :scope');
    expect(surfaceCss).toContain('--story-accent-text: #a63a50;');
    expect(surfaceCss).toContain('--story-hair: color-mix(in srgb, #c7b299 82%, transparent);');
    expect(surfaceCss).toContain('.story-ui-frame { --story-hair:');
    expect(surfaceCss).toContain('.look-club');
    expect(surfaceCss).toContain('--story-radius: 6px;');
    expect(surfaceCss).toContain('--story-radius: 10px;');

    // Light-only look (fanzine) must ONLY emit under :root:not([data-theme="dark"]) (never blinds dark mode)
    const fanzineLines = surfaceCss.split('\n').filter((line) => line.includes('.look-fanzine'));
    expect(fanzineLines.some((line) => line.includes(':root:not([data-theme="dark"])'))).toBe(true);
    expect(fanzineLines.some((line) => line.includes(':root[data-theme="dark"]'))).toBe(false);

    // Board CSS maps --board-* and stops before .story-ui-block
    const boardCss = compileWorkStoryUiCss(storyUi, 'board-1', 'board');
    expect(boardCss).toContain('@scope ([data-story-board-work="board-1"]) to (.story-ui-block)');
    expect(boardCss).toContain('--board-paper: #fffaf0;');
    expect(boardCss).toContain('--board-paper: #1d1816;');
    expect(boardCss).toContain('--board-line:');
    expect(boardCss).toContain('--board-selected:');
    expect(boardCss).not.toContain('.look-club');

    // Defensive sanitization ignores unsafe colors even if passed directly
    const tainted = compileWorkStoryUiCss(
      { tokens: { light: { paper: '#fff; background:url(https://evil.test)' } } },
      'bad',
      'surface'
    );
    expect(tainted).toBe('');
  });
});

describe('Zone 2 Canon guideMd (ON vs OFF 0 tokens), 4-Provider prefix stability, and Risu-compat static host', () => {
  const PROVIDERS = [
    {
      protocol: 'vertex-gemini-v1' as const,
      modelId: 'gemini-4-carbon',
      generation: { maxOutputTokens: 4096, temperature: null, thinkingLevel: 'MEDIUM' as const },
      encode: (req: ProviderRequest) =>
        encodeVertex(req, 'vertex-gemini-v1', { executionMode: 'realtime' }),
    },
    {
      protocol: 'anthropic-messages-v1' as const,
      modelId: 'claude-sonnet-4-6',
      generation: {
        maxOutputTokens: 4096,
        temperature: null,
        cacheMode: 'explicit' as const,
        cacheTtl: '5m' as const,
      },
      encode: (req: ProviderRequest) => encodeAnthropic(req),
    },
    {
      protocol: 'openai-responses-v1' as const,
      modelId: 'gpt-5.4',
      generation: { maxOutputTokens: 4096, temperature: null },
      encode: (req: ProviderRequest) => encodeResponses(req),
    },
    {
      protocol: 'deepseek-chat-v1' as const,
      modelId: 'deepseek-chat',
      generation: { maxOutputTokens: 4096, temperature: 0.7 },
      encode: (req: ProviderRequest) => encodeChat(req),
    },
  ];

  test('all 3 Semantic IR compilers inject <work_story_ui_guide> in Zone 2 Canon ONLY when storyUi=true (0 tokens when OFF) and preserve static prefix across all 4 providers', () => {
    const store = createTestStore();
    const bot = createPresentedWork(store);
    const text1 = '부실 책상 위에 콘티가 펼쳐져 있었다.';
    const makeSnapshot = (storyUi: boolean, request: string): RunSnapshot => ({
      chatId: 'chat-guide-test',
      parentRevision: 'scene-1',
      settingsRevision: 1,
      settings: { maxCalls: 2, storyUi, promptCacheOptimizePrompt: true },
      request,
      history: [{ revision: 'scene-1', text: text1, contentHash: sha256Hex(text1) }],
      logicalHistory: [
        { id: 'request:scene-1', role: 'user', sourceRevision: 'scene-1', text: '시작' },
        { id: 'source:scene-1', role: 'assistant', sourceRevision: 'scene-1', text: text1 },
      ],
      resources: [],
      profile: {
        chatId: 'chat-guide-test',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: bot,
      },
    });

    const phemeTemplate = builtinPromptTemplate('pheme-novel')!;
    const phemeAdapter = resolvePhemeAdapter(phemeTemplate.program)!;
    const nativePhemeProgram = extractNativePhemeProgram(phemeTemplate.program);

    const compilers = [
      (snapshot: RunSnapshot) =>
        compileNativeWorkToSemanticIr({ snapshot, packages: [], input: buildMainInput(snapshot) }),
      (snapshot: RunSnapshot) =>
        compileNativePresetToSemanticIr({
          snapshot,
          program: nativePhemeProgram,
          packages: [],
          input: buildMainInput(snapshot),
        }),
      (snapshot: RunSnapshot) =>
        compilePhemeToSemanticIr({
          snapshot,
          adapter: phemeAdapter,
          evaluatedProgram: phemeTemplate.program,
          packages: [],
          input: buildMainInput(snapshot),
        }),
    ];

    const snapOff = makeSnapshot(false, '첫 번째 요청');
    const snapOnTurn1 = makeSnapshot(true, '첫 번째 요청');
    const snapOnTurn2 = makeSnapshot(true, '두 번째 요청 — 완전히 다른 입력');

    for (const compile of compilers) {
      const compOff = compile(snapOff);
      const compOn1 = compile(snapOnTurn1);
      const compOn2 = compile(snapOnTurn2);

      // OFF -> 0 guide blocks, 0 occurrences of guideMd or workLooks anywhere
      expect(compOff.messages.some((m) => m.id === 'semantic.canon.story-ui-guide')).toBe(false);
      const allOffText = JSON.stringify(compOff.messages);
      expect(allOffText).not.toContain('<work_story_ui_guide>');
      expect(allOffText).not.toContain('workLooks');

      // ON -> Zone 2 Canon session-static block + workLooks in staticHost
      const guideMsg = compOn1.messages.find((m) => m.id === 'semantic.canon.story-ui-guide');
      expect(guideMsg).toBeDefined();
      expect(compOn1.layout!.blocks['semantic.canon.story-ui-guide']).toMatchObject({
        zone: 'canon',
        authority: 'reference',
        stability: 'session-static',
      });
      const guideText = guideMsg!.content
        .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
        .join('');
      expect(guideText).toContain('<work_story_ui_guide>');
      expect(guideText).toContain('look="club"');

      const hostOn = buildSemanticHostContext(snapOnTurn1, buildMainInput(snapOnTurn1));
      expect((hostOn.staticHost?.storyUi as { workLooks?: string[] })?.workLooks).toEqual([
        'club',
        'fanzine',
      ]);
      const hostOff = buildSemanticHostContext(snapOff, buildMainInput(snapOff));
      expect(hostOff.staticHost?.storyUi).toBeUndefined();

      // 4-provider prefix fingerprint check: Zone 1-2 (including <work_story_ui_guide>) is byte-identical between Turn 1 and Turn 2!
      for (const provider of PROVIDERS) {
        const buildFp = (comp: ReturnType<typeof compile>, snapshot: RunSnapshot) => {
          const req: ProviderRequest = {
            role: 'main',
            modelId: provider.modelId,
            stable: { contract: 'Write the next scene.', tools: [] },
            generation: provider.generation,
            input: { task: snapshot.request, controls: {}, results: [] },
            prompt: providerPromptFromCompilation(comp),
          };
          const encoded = provider.encode(req);
          return buildPrefixFingerprint(
            provider.protocol,
            req.modelId,
            encoded.body,
            req,
            encoded.messageMetadata?.wireBlockMap
          )!;
        };
        const fp1 = buildFp(compOn1, snapOnTurn1);
        const fp2 = buildFp(compOn2, snapOnTurn2);
        const diff = diffPrefixFingerprints(fp1, fp2);
        expect(diff.divergedAtIndex).not.toBeNull();
        const divergedAt = diff.divergedAtIndex!;
        expect(divergedAt).toBeGreaterThan(0);
        expect(diff.matchedBlocks).toBe(divergedAt);
        // Every block before divergedAt (covering Zone 1-2 including <work_story_ui_guide> + historical assistant scene) has identical hash & prefixHash!
        for (let i = 0; i < divergedAt; i++) {
          expect(fp1.blocks[i]!.hash).toBe(fp2.blocks[i]!.hash);
          expect(fp1.blocks[i]!.prefixHash).toBe(fp2.blocks[i]!.prefixHash);
        }
        const lastAssistantIndex = fp1.blocks.findLastIndex(
          (block) => block.role === 'assistant' || block.role === 'model'
        );
        expect(lastAssistantIndex).toBeGreaterThanOrEqual(0);
        expect(divergedAt).toBeGreaterThan(lastAssistantIndex);
      }
    }
  });

  test('Risu-compat static host context splits workStoryUiGuide and workLooks into staticText when ON and omits both when OFF', () => {
    const store = createTestStore();
    const bot = createPresentedWork(store);
    const makeNonSemanticSnap = (storyUi: boolean): RunSnapshot => ({
      chatId: 'chat-risu-compat',
      parentRevision: null,
      settingsRevision: 1,
      settings: { maxCalls: 2, storyUi },
      request: '다음 장면',
      history: [],
      resources: [],
      profile: {
        chatId: 'chat-risu-compat',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: bot,
      },
    });

    const onSnap = makeNonSemanticSnap(true);
    const onParts = splitNativeHostContext({
      input: requestInput(onSnap, buildMainInput(onSnap)),
    });
    expect(onParts.staticText).toContain('workStoryUiGuide');
    expect(onParts.staticText).toContain('look=\\"club\\"');
    expect(onParts.staticText).toContain('workLooks');
    expect(onParts.dynamicText).not.toContain('workStoryUiGuide');
    expect(onParts.dynamicText).not.toContain('workLooks');

    const offSnap = makeNonSemanticSnap(false);
    const offParts = splitNativeHostContext({
      input: requestInput(offSnap, buildMainInput(offSnap)),
    });
    expect(offParts.staticText ?? '').not.toContain('workStoryUiGuide');
    expect(offParts.dynamicText).not.toContain('workStoryUiGuide');
    expect(offParts.dynamicText).not.toContain('workLooks');
  });
});

describe('Starter pins merge, Turn-0 board endpoint, botAssets gate, and prompt isolation', () => {
  test('Turn-0 returns starterPins (sourceId: null, starter: true), omits when OFF, respects botAssets, overrides with real scene pins, caps at 16, and keeps writerStoryUi clean', async () => {
    const store = createTestStore();
    const blobHash = sha256Hex(TINY_PNG);
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(blobHash, 'image/png', TINY_PNG);

    const work = createEmptyNativeWork('roleplay');
    work.images = [
      {
        id: 'img-club',
        title: '동아리 배너',
        description: '배너',
        blobHash,
        mime: 'image/png',
        allowedUse: 'inline',
      },
    ];
    work.presentation = {
      storyUi: {
        starterPins: [
          `<a2ui>
$/_uimori/pin = "status"
root = Frame(Column([
  Image("{{img::club_banner}}", description="배너"),
  Text("초기 상태")
]), "초기 현황", kind="system")
</a2ui>`,
          STARTER_GUIDE_PIN,
        ],
      },
    };
    const bot = store.product.content({
      format: NATIVE_WORK_FORMAT,
      kind: 'bot',
      title: '스타터 핀 작품',
      description: '',
      work,
    }) as NativeWorkContent;
    // Register entity storyUi alias for {{img::club_banner}}
    store.db
      .prepare(
        `INSERT INTO narrative_entities(content_id,id,slug,kind,name,aliases_json,summary_md,scene_brief_md,canon_detail_md,voice_profile_json,projection_json,sort_order,archived,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)`
      )
      .run(
        bot.id,
        'ent-club',
        'club',
        'location',
        '동아리실',
        '[]',
        '동아리실',
        '',
        '',
        '{}',
        JSON.stringify({
          storyUi: { assetAliases: [{ alias: 'club_banner', imageId: 'img-club' }] },
        }),
        0,
        new Date().toISOString()
      );

    const { chat } = createChat(store, {
      title: '0턴 보드 테스트',
      botId: bot.id,
      nativeStart: {
        packageRevision: bot.revision,
        startId: null,
        storyUi: true,
        idempotencyKey: randomUUID(),
      },
    });

    const app = Fastify();
    storyUiRoutes(app, store, {
      publish: () => {},
      execute: () => {},
      requireRequestModel: () => {},
    });

    // 1. Turn 0 with storyUi=true & botAssets=true -> returns both starter pins with resolved imageUrls
    const turn0Res = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    expect(turn0Res.statusCode).toBe(200);
    const turn0Body = turn0Res.json() as {
      pins: {
        slot: string;
        sourceId: string | null;
        starter?: true;
        original: Extract<StoryUiSegment, { kind: 'ui' }>;
      }[];
    };
    expect(turn0Body.pins.map((p) => p.slot)).toEqual(['guide', 'status']);
    expect(turn0Body.pins.every((p) => p.sourceId === null && p.starter === true)).toBe(true);
    const statusPin = turn0Body.pins.find((p) => p.slot === 'status')!;
    expect(statusPin.original.imageUrls?.club_banner).toBe(`/api/package-image-blobs/${blobHash}`);

    // 2. botAssets=false blocks card asset resolution inside starter pins
    store.settings(chat.id, chat.settingsRevision, {
      maxCalls: 2,
      storyUi: true,
      botAssets: false,
    });
    const noAssetsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    const noAssetsBody = noAssetsRes.json() as typeof turn0Body;
    expect(noAssetsBody.pins.find((p) => p.slot === 'status')!.original.imageUrls).toBeUndefined();

    // 3. storyUi=false omits starter pins completely on Turn 0
    store.settings(chat.id, store.chat(chat.id).settingsRevision, { maxCalls: 2, storyUi: false });
    const offRes = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/story-ui/pins` });
    expect(offRes.json()).toEqual({ pins: [] });

    // 4. Real scene pin overrides starter pin on same slot; starter pin on other slot survives
    store.settings(chat.id, store.chat(chat.id).settingsRevision, {
      maxCalls: 2,
      storyUi: true,
      botAssets: true,
    });
    const scenePinText = normalizeStoryUiOutput(
      `장면이 진행됐다.\n\n<a2ui>\n$/_uimori/pin = "status"\nroot = Frame(Text("실제 장면 상태"), "업데이트 현황", kind="system")\n</a2ui>`,
      undefined,
      { allowRegex: false }
    );
    const createdRun = store.transaction(() =>
      store.createRunInTransaction(
        chat.id,
        {
          request: '진행',
          expectedRevision: null,
          expectedSettingsRevision: store.chat(chat.id).settingsRevision,
          idempotencyKey: randomUUID(),
        },
        (current) => ({
          chatId: chat.id,
          parentRevision: current.headRevision,
          settingsRevision: current.settingsRevision,
          settings: current.settings,
          request: '진행',
          history: [],
          resources: [],
        })
      )
    );
    store.startRun(createdRun.run.id);
    const scene = store.transaction(() =>
      store.completeRunInTransaction(createdRun.run.id, scenePinText, ZERO_USAGE)
    );

    const mergedRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${chat.id}/story-ui/pins`,
    });
    const mergedBody = mergedRes.json() as typeof turn0Body;
    expect(mergedBody.pins.map((p) => p.slot)).toEqual(['guide', 'status']);
    const overriddenStatus = mergedBody.pins.find((p) => p.slot === 'status')!;
    expect(overriddenStatus.sourceId).toBe(scene.id);
    expect(overriddenStatus.starter).toBeUndefined();
    const keptGuide = mergedBody.pins.find((p) => p.slot === 'guide')!;
    expect(keptGuide.sourceId).toBeNull();
    expect(keptGuide.starter).toBe(true);

    // 5. writerStoryUi NEVER includes starter pins (only real scene pin "status")
    const snap: RunSnapshot = {
      chatId: chat.id,
      parentRevision: scene.id,
      settingsRevision: store.chat(chat.id).settingsRevision,
      settings: { maxCalls: 2, storyUi: true },
      request: '다음',
      history: [{ revision: scene.id, text: scene.text, contentHash: scene.hash }],
      resources: [],
      profile: {
        chatId: chat.id,
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        nativeWork: bot,
      },
    };
    const hostParts = buildSemanticHostContext(snap, buildMainInput(snap));
    const pinnedInPrompt = (hostParts.dynamicHost?.storyUi as { pinned?: Record<string, string> })
      ?.pinned;
    expect(Object.keys(pinnedInPrompt ?? {})).toEqual(['status']);

    // 6. 16-slot budget unit check: 16 real scene pins leave 0 slots for starters
    const sixteenScenePins = Array.from({ length: 16 }, (_, i) => ({
      slot: `s${String(i).padStart(2, '0')}`,
      sourceId: `src-${i}`,
      segment: statusPin.original,
      index: i,
    }));
    const capped = mergeStoryUiPinsWithStarters(
      sixteenScenePins,
      [{ slot: 'extra-starter', segment: statusPin.original }],
      16
    );
    expect(capped).toHaveLength(16);
    expect(capped.some((p) => p.slot === 'extra-starter')).toBe(false);

    await app.close();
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

describe('.uimori v4 transfer round-trip, blob URL rewriting, and MCP editing', () => {
  test('.uimori v4 archive export/import round-trips presentation + rewrites guideMd/starterPins blob URLs and rejects v2/v3 or corrupt starterPins', async () => {
    const store = createTestStore();
    const origBlobHash = sha256Hex(TINY_PNG);
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(origBlobHash, 'image/png', TINY_PNG);

    const bot = createPresentedWork(store, '아카이브 표현 작품', samplePresentation(origBlobHash));

    // Export bundle -> must be v4 and bundle the blob referenced in guideMd/starterPins
    const prepared = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'library');
    expect(prepared.version).toBe(NATIVE_TRANSFER_VERSION_V4);
    expect(prepared.images.some((img) => img.hash === origBlobHash)).toBe(true);
    expect(() => validatePreparedNativeTransfer(prepared)).not.toThrow();

    // Downgrading version to v2 with presentation fails with NATIVE_TRANSFER_FORMAT
    expect(() =>
      validatePreparedNativeTransfer({
        ...structuredClone(prepared),
        version: NATIVE_TRANSFER_VERSION_V2,
      })
    ).toThrow(/NATIVE_TRANSFER_FORMAT/);

    // Tampering starterPins with ?regex fails validatePreparedNativeTransfer with NATIVE_TRANSFER_CONTENT
    const badTransfer = structuredClone(prepared);
    const entryWork = (badTransfer.contents[0]!.source as NativeWorkContent).work;
    entryWork.presentation!.storyUi!.starterPins = [
      `<a2ui>\n$/_uimori/pin = "status"\n$/v = ""\nroot = TextField("x", $/v, checks=[?regex("^[a-z]+$", "err")])\n</a2ui>`,
    ];
    expect(() => validatePreparedNativeTransfer(badTransfer)).toThrow(/NATIVE_TRANSFER_CONTENT/);

    // Full .uimori ZIP archive round-trip into a fresh store (PNG -> WebP re-encoding rewrites hash in guideMd & starterPins!)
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
    expect(imported.work.presentation?.storyUi?.baseStyle).toBe('period');
    expect(imported.work.presentation?.storyUi?.tokens).toEqual(
      bot.work.presentation?.storyUi?.tokens
    );
    expect(imported.work.presentation?.storyUi?.looks).toEqual(
      bot.work.presentation?.storyUi?.looks
    );
    // Verify image blob URL in BOTH guideMd and starterPins points to the normalized stored hash in targetStore!
    const storedHash = (
      targetStore.db.prepare('SELECT hash FROM image_blobs LIMIT 1').get() as { hash: string }
    ).hash;
    expect(imported.work.presentation?.storyUi?.guideMd).toContain(
      `/api/package-image-blobs/${storedHash}`
    );
    expect(imported.work.presentation?.storyUi?.starterPins?.[1]).toContain(
      `/api/package-image-blobs/${storedHash}`
    );
  });

  test('MCP resource_read exposes /work/presentation readyPaths and resource_patch round-trips and validates starterPins', () => {
    const store = createTestStore();
    const bot = createPresentedWork(store, 'MCP 표현 작품', null);

    const readRes = readHelperResource(store, 'content', bot.id, {}) as {
      readyPaths?: string[];
    };
    expect(readRes.readyPaths).toContain('/work/presentation');
    expect(readRes.readyPaths).toContain('/work/presentation/reader');
    expect(readRes.readyPaths).toContain('/work/presentation/storyUi');

    // Patch /work/presentation via MCP
    const patched = patchHelperResource(store, 'content', bot.id, bot.revision, [
      { op: 'set', path: '/work/presentation', value: samplePresentation() },
    ]);
    expect(patched.revision).toBe(bot.revision + 1);
    const updated = store.product.available('content', bot.id) as NativeWorkContent;
    expect(updated.work.presentation?.reader?.baseThemeId).toBe('builtin:letter');
    expect(updated.work.presentation?.storyUi?.starterPins).toHaveLength(2);

    // Patching invalid starterPins (missing pin slot) is rejected!
    expect(() =>
      patchHelperResource(store, 'content', bot.id, updated.revision, [
        {
          op: 'set',
          path: '/work/presentation/storyUi/starterPins',
          value: ['<a2ui>\nroot = Text("missing pin")\n</a2ui>'],
        },
      ])
    ).toThrow();
  });

  test('reservation-snapshot and request-preview agree on storyUiThemeChoices when work defines baseStyle', async () => {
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
    expect(frozen.storyUiThemeChoices).toBeUndefined();
    const inspected = await inspectNextRequest(store, chat.id, '확인');
    expect(inspected.preview.snapshot.stale).toBe(false);
  });

  test('validateNativeWorkStarterPins enforces maxPins cap and lenient compileNativeWorkStarterPins skips corrupt entries', () => {
    const pins = Array.from(
      { length: 9 },
      (_, i) => `<a2ui>\n$/_uimori/pin = "p${i}"\nroot = Text("x")\n</a2ui>`
    );
    expect(() => validateNativeWorkStarterPins(pins, 8)).toThrow(/limit/i);
    const lenient = compileNativeWorkStarterPins(
      ['<a2ui>\nroot = BrokenWidget("bad")\n</a2ui>', STARTER_STATUS_PIN],
      { lenient: true }
    );
    expect(lenient.map((item) => item.slot)).toEqual(['status']);
  });
});
