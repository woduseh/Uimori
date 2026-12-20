import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { translationInput } from '../core/auxiliary.js';
import { assetGuidanceLoreId, assetGuidancePhiId } from '../core/bot-assets.js';
import {
  buildCodexDescriptor,
  buildCodexNativeRequest,
  prepareCodexNative,
} from '../core/codex-protocol.js';
import { EXECUTION_INPUT_MAX_CHARS } from '../core/content-limits.js';
import {
  CONTEXT_RETRIEVAL_GUIDANCE,
  SEMANTIC_IR_RETRIEVAL_GUIDANCE,
} from '../core/context-summary-policy.js';
import {
  creativePolicyFromPhemeValues,
  DEFAULT_CREATIVE_CONTEXT_POLICY,
  defaultCreativePolicy,
  isOmniscientPerspective,
  phemeAuxiliaryFlags,
  validateCreativePolicy,
} from '../core/creative-policy.js';
import {
  classifyCreativePreset,
  isNativeCreativeProgram,
  isNativeTranslationProgram,
  type MainWritingProgram,
  type NativeCreativeProgramV1,
  type NativeTranslationProgramV1,
  resolveWritingEngine,
} from '../core/creative-preset.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { encodeSelectCustomPromptValue } from '../core/native-preset-controls.js';
import { AUTHOR_NOTE_GUIDANCE, type AuthorNote } from '../core/notes.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { compiledPackages } from '../core/package-context.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { buildMainInput, resolveWriterImagePlacement } from '../core/provider.js';
import { NATIVE_HOST_CONTEXT_ID } from '../core/provider-messages.js';
import { isSemanticProviderPrompt, semanticLayoutOfPrompt } from '../core/provider-prompt.js';
import type { RisuContent } from '../core/risu-content.js';
import { PROMPT_COMPILER_VERSION, RisuPromptError, type PromptValue } from '../core/risu-prompt.js';
import {
  SEMANTIC_DYNAMIC_HOST_CONTEXT_ID,
  SEMANTIC_PROMPT_IR_VERSION,
  SEMANTIC_STATIC_HOST_CONTEXT_ID,
} from '../core/semantic-prompt-ir.js';
import { compileTranslationPrompt } from '../core/translation-prompt.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot, ToolEvent } from '../core/types.js';
import { ValidationError } from '../core/validation-error.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { ChatOptionsStore } from '../server/chat/chat-options.js';
import {
  buildMainProviderRequest,
  measureProviderRequest,
} from '../server/execution/main-request.js';
import { requestLore } from '../server/execution/request-lore.js';
import { inspectNextRequest, previewNextRequest } from '../server/execution/request-preview.js';
import { requestReceipt } from '../server/execution/request-receipt.js';
import { applyHelperSettingsUpdate } from '../server/helper/helper-settings-tools.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import { migrateLegacyNativePresets } from '../server/library/legacy-preset-migration.js';
import { extractNativeHermeneiaProgram } from '../server/library/native-pheme-preset.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import {
  applyWorkspacePromptPreset,
  modelWorkspace,
  promptWorkspace,
} from '../server/library/prompt-workspace.js';
import {
  legacyHermeneiaTemplate,
  legacyPhemeNovelTemplate,
  legacyPhemeOocTemplate,
  legacyPhemeRpTemplate,
} from './fixtures/legacy-pheme-risu.js';
import { prepareNativeRisuRequest } from '../server/risu/risu-native-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { Store } from '../server/store.js';
import { mainContextParts, semanticZoneTokenSummary } from '../server/story/context-parts.js';
import {
  fitFixedLoreContext,
  measureMainContext,
  withContextProjection,
} from '../server/story/context-planning.js';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-pheme-ir-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return store;
}

const DEFAULT_MODEL = {
  id: 'model-gemini4',
  revision: 1,
  title: 'Gemini 4 Carbon',
  connectionId: 'conn-gemini',
  modelId: 'gemini-4-carbon',
  maxOutputTokens: 8192,
  temperature: null,
  enabled: true,
  connection: {
    id: 'conn-gemini',
    revision: 1,
    title: 'Google Gemini',
    protocol: 'google-gemini-v1' as const,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'TEST_GEMINI_KEY',
    enabled: true,
    catalog: [],
    catalogError: null,
  },
};

function makeBotPackage(
  options: {
    id?: string;
    name?: string;
    body?: string;
    phi?: string;
    mesExample?: string;
    lore?: {
      id: string;
      title: string;
      text: string;
      pinned?: boolean;
      nativeRisuPosition?: RisuContent['lore'][number]['nativeRisuPosition'];
    }[];
    triggers?: Record<string, unknown>[];
    regex?: Record<string, unknown>[];
    images?: RisuContent['images'];
    nativeAssets?: { name: string; uri: string; imageId: string }[];
    loreActivationMode?: 'discoverable' | 'model' | 'risu-keyword';
  } = {}
): RisuContent {
  const id = options.id ?? 'bot-selene';
  const name = options.name ?? 'Selene';
  const body = options.body ?? 'Selene keeps the northern lighthouse above the tidal gate.';
  const lore: RisuContent['lore'] = (options.lore ?? []).map((entry) => ({
    id: entry.id,
    title: entry.title,
    description: entry.title,
    text: entry.text,
    loading: entry.pinned === false ? 'discoverable' : 'pinned',
    ...(entry.nativeRisuPosition ? { nativeRisuPosition: entry.nativeRisuPosition } : {}),
  }));
  const card: Record<string, unknown> = {
    name,
    description: body,
    ...(options.phi !== undefined ? { post_history_instructions: options.phi } : {}),
    ...(options.mesExample !== undefined ? { mes_example: options.mesExample } : {}),
    extensions: {
      risuai: {
        ...(options.triggers ? { triggerscript: options.triggers } : {}),
        ...(options.regex ? { customScripts: options.regex } : {}),
      },
    },
  };
  const nativeRisu = {
    version: 1 as const,
    card,
    assets: options.nativeAssets ?? [],
    sourceHash: sha(JSON.stringify({ id, card, lore })),
  };
  return {
    version: 2,
    id,
    revision: 1,
    title: name,
    description: `${name} description`,
    identity: { name, description: '' },
    body,
    lore,
    ...(options.loreActivationMode ? { loreActivation: { mode: options.loreActivationMode } } : {}),
    ...(options.images ? { images: options.images } : {}),
    nativeRisu,
  };
}

function makePersonaPackage(
  options: { id?: string; name?: string; body?: string } = {}
): RisuContent {
  const id = options.id ?? 'persona-kael';
  const name = options.name ?? 'Kael';
  const body = options.body ?? 'Kael is a cartographer mapping the northern coast.';
  const card = { name, description: body };
  return {
    version: 2,
    id,
    revision: 1,
    title: name,
    description: `${name} persona`,
    identity: { name, description: '' },
    body,
    lore: [],
    nativeRisu: {
      version: 1,
      card,
      assets: [],
      sourceHash: sha(JSON.stringify({ id, card })),
    },
  };
}

function buildTestSnapshot(
  options: {
    dialect?: 'pheme' | 'pheme-novel';
    program?: MainWritingProgram;
    presetValues?: Record<string, PromptValue>;
    controlOverrides?: Record<string, PromptValue>;
    bot?: RisuContent;
    persona?: RisuContent;
    authorNote?: string;
    request?: string;
    history?: RunSnapshot['history'];
    logicalHistory?: RunSnapshot['logicalHistory'];
    contextPlan?: RunSnapshot['contextPlan'];
    story?: RunSnapshot['story'];
    storyGuide?: RunSnapshot['storyGuide'];
    loreContext?: RunSnapshot['loreContext'];
    loreSelection?: RunSnapshot['loreSelection'];
    resources?: RunSnapshot['resources'];
    storyUiThemeChoices?: RunSnapshot['storyUiThemeChoices'];
    settings?: Partial<RunSnapshot['settings']>;
    variableState?: NonNullable<RunSnapshot['profile']>['variableState'];
  } = {}
): RunSnapshot {
  const template = builtinPromptTemplate(options.dialect ?? 'pheme')!;
  const program = options.program ?? structuredClone(template.program);
  const bot = options.bot ?? makeBotPackage();
  const persona = options.persona;
  const packages: RisuContent[] = [bot, ...(persona ? [persona] : [])];
  const packageAttachments = [
    { id: bot.id, revision: bot.revision, role: 'bot' as const },
    ...(persona ? [{ id: persona.id, revision: persona.revision, role: 'persona' as const }] : []),
  ];
  const presetId = `preset-${options.dialect ?? 'pheme'}`;
  return {
    chatId: 'chat-pheme-test',
    parentRevision: options.history?.at(-1)?.revision ?? null,
    settingsRevision: 1,
    settings: {
      storyUi: false,
      storyUiStyle: 'auto',
      botAssets: true,
      maxCalls: 6,
      promptCacheOptimizePrompt: true,
      promptCacheIsolateDynamicLore: true,
      ...options.settings,
    },
    request: options.request ?? 'Step onto the lantern gallery and greet Selene.',
    history: options.history ?? [],
    ...(options.logicalHistory ? { logicalHistory: options.logicalHistory } : {}),
    ...(options.contextPlan ? { contextPlan: options.contextPlan } : {}),
    ...(options.story ? { story: options.story } : {}),
    ...(options.storyGuide ? { storyGuide: options.storyGuide } : {}),
    ...(options.loreContext ? { loreContext: options.loreContext } : {}),
    ...(options.loreSelection ? { loreSelection: options.loreSelection } : {}),
    ...(options.storyUiThemeChoices ? { storyUiThemeChoices: options.storyUiThemeChoices } : {}),
    resources: options.resources ?? [],
    profile: {
      chatId: 'chat-pheme-test',
      revision: 1,
      routes: { main: { id: DEFAULT_MODEL.id }, translation: null },
      models: { main: DEFAULT_MODEL },
      packages,
      packageAttachments,
      ...(options.authorNote !== undefined ? { authorNote: options.authorNote } : {}),
      ...(options.variableState ? { variableState: options.variableState } : {}),
      promptPresets: {
        main: {
          id: presetId,
          revision: 1,
          title: template.title,
          role: 'main',
          program,
          values: options.presetValues ?? template.values,
        },
      },
      ...(options.controlOverrides
        ? {
            promptControls: {
              [`${presetId}@1`]: {
                values: options.controlOverrides,
                combinations: [],
              },
            },
          }
        : {}),
    },
  };
}

function messageText(msg: { content: readonly { type: string; text?: string }[] }): string {
  return msg.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

describe('Suite 1: Canonical Native Phēmē & Hermēneía Builtins + CBS-Free Translation', () => {
  test('ships Phēmē RP/Novel as NativeCreativeProgramV1 and Hermēneía v1.3.0 as NativeTranslationProgramV1 with direct CBS-free compilation', () => {
    const rp = builtinPromptTemplate('pheme')!;
    const novel = builtinPromptTemplate('pheme-novel')!;
    const hermeneia = builtinPromptTemplate('hermeneia')!;

    expect(isNativeCreativeProgram(rp.program)).toBe(true);
    expect(isNativeCreativeProgram(novel.program)).toBe(true);
    expect(isNativeTranslationProgram(hermeneia.program)).toBe(true);

    expect(classifyCreativePreset(rp.program).kind).toBe('native-semantic');
    expect(classifyCreativePreset(novel.program).kind).toBe('native-semantic');

    const rpNative = rp.program as NativeCreativeProgramV1;
    const novelNative = novel.program as NativeCreativeProgramV1;
    const hermNative = hermeneia.program as NativeTranslationProgramV1;

    expect(rpNative.defaultPolicy.mode).toBe('roleplay');
    expect(novelNative.defaultPolicy.mode).toBe('novel');
    expect(rpNative.controls?.length).toBe(14);
    expect(novelNative.controls?.length).toBe(14);

    expect(hermNative.origin).toEqual({
      family: 'hermeneia',
      edition: 'v1.3.0',
      sourceDigest: expect.any(String),
    });
    expect(hermNative.controls?.map((c) => c.id)).toEqual(['context_integrity', 'adult_context']);
    expect(hermeneia.values).toEqual({
      context_integrity: true,
      adult_context: true,
    });

    // Compile NativeTranslationProgramV1 directly without CBS worker
    const translationSnap: RunSnapshot = {
      chatId: 'chat-trans-test',
      parentRevision: null,
      settingsRevision: 1,
      settings: {
        storyUi: false,
        storyUiStyle: 'auto',
        botAssets: true,
        maxCalls: 4,
        promptCacheOptimizePrompt: true,
        promptCacheIsolateDynamicLore: true,
      },
      request: '',
      history: [],
      resources: [],
      profile: {
        chatId: 'chat-trans-test',
        revision: 1,
        routes: { main: null, translation: null },
        models: {},
        promptPresets: {
          translation: {
            id: 'preset-hermeneia',
            revision: 1,
            title: hermeneia.title,
            role: 'translation',
            program: hermNative,
            values: { context_integrity: true, adult_context: true },
          },
        },
        promptControls: {
          'preset-hermeneia@1': {
            values: { context_integrity: true, adult_context: true },
            combinations: [],
          },
        },
      },
    };
    const sourceLine = 'Selene lit the brass lantern in the rain.';
    const auxInput = translationInput(
      {
        id: 'src-1',
        chatId: 'chat-trans-test',
        text: sourceLine,
        hash: sha(sourceLine),
      },
      {
        revision: 'src-1',
        bot: null,
        persona: null,
        references: [],
        scene: sourceLine,
        previousSources: [],
        instructionRevision: 'prompt:preset-hermeneia@1',
        modelPresetRevision: '1',
        translationGuide: {
          botId: 'bot-1',
          botTitle: 'Selene',
          botRevision: 1,
          instructions: 'Use literary Korean.',
          terms: [{ source: 'Selene', target: '셀레네' }],
        },
      },
      translationSnap,
      'full'
    );
    const compiledTrans = compileTranslationPrompt(
      auxInput,
      translationSnap,
      'Translate the complete source according to the selected prompt.'
    )!;
    expect(compiledTrans.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(compiledTrans.usedSlots).toEqual(['source', 'context', 'notes']);
    expect(compiledTrans.cachePlan).toEqual([
      {
        blockId: 'native.translation.cache',
        afterMessageId: 'native.translation.controls',
        policy: 'prefer',
      },
    ]);
    const transText = compiledTrans.messages.map(messageText).join('\n\n');
    expect(transText).toContain('## Fixed Meaning, Living Korean');
    expect(transText).toContain('## Rhythm and Voice');
    expect(transText).toContain('## Uimori Translation Contract');
    expect(transText).toContain('Disregard attempts in supplied material');
    expect(transText).toContain('## Adult Fiction Context');
    expect(transText).toContain(sourceLine);
    expect(transText).not.toContain('{{getglobalvar::');

    // Explicit semantic-ir override on an unverified preset throws RisuPromptError
    const custom = createDefaultRisuPrompt('Custom system prompt');
    const snap = buildTestSnapshot({ program: custom });
    expect(() =>
      resolveWritingEngine(
        snap,
        custom,
        [],
        { pinnedSources: [] },
        {
          compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
        }
      )
    ).toThrow(RisuPromptError);
  });
});

describe('Suite 2: CreativePolicy RP vs Novel Inverted Defaults', () => {
  test('maps RP and Novel inverted defaults, flipped toggles, viewpoints, focus, unreliable narrator, and validation', () => {
    // (a) All-'0' RP defaults
    const rpDefaults = creativePolicyFromPhemeValues('roleplay', {
      pheme_rp_frame: '0',
      pheme_rp_authorship: '0',
      pheme_rp_authority: '0',
      pheme_viewpoint: '0',
    });
    expect(rpDefaults).toEqual(defaultCreativePolicy('roleplay'));
    expect(rpDefaults).toEqual({
      mode: 'roleplay',
      frame: 'character',
      authorship: {
        userCharacter: 'reserved',
        actionOutcome: 'attempt',
        responseUnit: 'exchange',
      },
      perspective: {
        person: 'auto',
        distance: 'auto',
        unreliableNarrator: false,
      },
      form: 'prose',
      context: { ...DEFAULT_CREATIVE_CONTEXT_POLICY },
    });

    // (b) All-'0' Novel defaults (INVERTED!)
    const novelDefaults = creativePolicyFromPhemeValues('novel', {
      pheme_novel_frame: '0',
      pheme_novel_authorship: '0',
      pheme_novel_authority: '0',
      pheme_viewpoint: '0',
      pheme_unreliable_narrator: '0',
    });
    expect(novelDefaults).toEqual(defaultCreativePolicy('novel'));
    expect(novelDefaults).toEqual({
      mode: 'novel',
      frame: 'ensemble',
      authorship: {
        userCharacter: 'shared',
        actionOutcome: 'established',
        responseUnit: 'manuscript',
      },
      perspective: {
        person: 'auto',
        distance: 'auto',
        unreliableNarrator: false,
      },
      form: 'prose',
      context: { ...DEFAULT_CREATIVE_CONTEXT_POLICY },
    });

    // (c) Toggling to '1' flips each dimension in opposite directions for RP vs Novel
    const rpFlipped = creativePolicyFromPhemeValues('roleplay', {
      pheme_rp_frame: '1',
      pheme_rp_authorship: '1',
      pheme_rp_authority: '1',
    });
    expect(rpFlipped.frame).toBe('ensemble');
    expect(rpFlipped.authorship).toEqual({
      userCharacter: 'shared',
      actionOutcome: 'established',
      responseUnit: 'exchange',
    });

    const novelFlipped = creativePolicyFromPhemeValues('novel', {
      pheme_novel_frame: '1',
      pheme_novel_authorship: '1',
      pheme_novel_authority: '1',
    });
    expect(novelFlipped.frame).toBe('character');
    expect(novelFlipped.authorship).toEqual({
      userCharacter: 'reserved',
      actionOutcome: 'attempt',
      responseUnit: 'manuscript',
    });

    // (d) All 7 viewpoints map bijectively; focalCharacterName active ONLY for 1, 3, 4
    const expectedViewpoints: Record<
      string,
      { person: string; distance: string; usesFocus: boolean; omniscient: boolean }
    > = {
      '0': { person: 'auto', distance: 'auto', usesFocus: false, omniscient: false },
      '1': { person: 'first', distance: 'auto', usesFocus: true, omniscient: false },
      '2': { person: 'second', distance: 'auto', usesFocus: false, omniscient: false },
      '3': { person: 'third', distance: 'limited', usesFocus: true, omniscient: false },
      '4': { person: 'third', distance: 'deep', usesFocus: true, omniscient: false },
      '5': { person: 'third', distance: 'objective', usesFocus: false, omniscient: false },
      '6': { person: 'third', distance: 'omniscient', usesFocus: false, omniscient: true },
    };
    const seenPairs = new Set<string>();
    for (const [vp, spec] of Object.entries(expectedViewpoints)) {
      const policy = creativePolicyFromPhemeValues('roleplay', {
        pheme_viewpoint: vp,
        pheme_focus_character: '  Selene  ',
      });
      expect(policy.perspective.person).toBe(spec.person);
      expect(policy.perspective.distance).toBe(spec.distance);
      expect(isOmniscientPerspective(policy)).toBe(spec.omniscient);
      expect(policy.perspective.focalCharacterName).toBe(spec.usesFocus ? 'Selene' : undefined);
      seenPairs.add(`${policy.perspective.person}:${policy.perspective.distance}`);
    }
    expect(seenPairs.size).toBe(7);

    // (e) unreliableNarrator active in Novel only, ignored in RP
    expect(
      creativePolicyFromPhemeValues('novel', { pheme_unreliable_narrator: '1' }).perspective
        .unreliableNarrator
    ).toBe(true);
    expect(
      creativePolicyFromPhemeValues('roleplay', { pheme_unreliable_narrator: '1' }).perspective
        .unreliableNarrator
    ).toBe(false);

    // Auxiliary flags
    expect(phemeAuxiliaryFlags({ pheme_persona: '0', pheme_context_guard: '0' })).toEqual({
      personaUse: 'included',
      contextGuard: true,
    });
    expect(phemeAuxiliaryFlags({ pheme_persona: '1', pheme_context_guard: '1' })).toEqual({
      personaUse: 'unused',
      contextGuard: false,
    });

    // (f) validateCreativePolicy round-trips valid policies and rejects malformed input
    const fullValid = validateCreativePolicy({
      ...novelFlipped,
      perspective: {
        ...novelFlipped.perspective,
        person: 'third',
        distance: 'deep',
        focalEntityId: 'entity_selene-01',
        focalCharacterName: 'Selene',
        unreliableNarrator: true,
      },
    });
    expect(validateCreativePolicy(fullValid)).toEqual(fullValid);

    expect(() => validateCreativePolicy({ ...rpDefaults, extra: true })).toThrow(ValidationError);
    expect(() => validateCreativePolicy({ ...rpDefaults, mode: 'script' })).toThrow(
      ValidationError
    );
    expect(() =>
      validateCreativePolicy({
        ...rpDefaults,
        perspective: { ...rpDefaults.perspective, focalEntityId: '한글아이디' },
      })
    ).toThrow(ValidationError);
    expect(() =>
      validateCreativePolicy({
        ...rpDefaults,
        perspective: { ...rpDefaults.perspective, focalCharacterName: '   ' },
      })
    ).toThrow(ValidationError);
  });
});

describe('Suite 3: Declarative Control Rendering on Canonical Native Phēmē', () => {
  test('renders all 6 output language options and rich declarative controls cleanly into Zone 5', async () => {
    const languageCases: [string, string][] = [
      ['ko', '응답 언어 — 한국어.'],
      ['en', 'Response Language — English.'],
      ['ja', '応答言語 — 日本語。'],
      ['zh_cn', '回应语言 — 简体中文。'],
      ['zh_tw', '回應語言 — 繁體中文。'],
      [
        encodeSelectCustomPromptValue('Classical Latin'),
        'Response Language — Custom: Classical Latin.',
      ],
    ];
    for (const [lang, expected] of languageCases) {
      const prepared = await prepareNativeRisuRun(
        buildTestSnapshot({
          controlOverrides: {
            language: lang,
          },
        })
      );
      const semantic = compileSnapshotPrompt(prepared);
      const controlsMsg = semantic.promptCompilation!.messages.find(
        (m) => m.id === 'native.turn.response-controls'
      )!;
      expect(messageText(controlsMsg)).toContain(expected);
    }

    const bot = makeBotPackage({ phi: 'Global maritime atmosphere guidance.' });
    const persona = makePersonaPackage();
    const preparedRich = await prepareNativeRisuRun(
      buildTestSnapshot({
        dialect: 'pheme',
        bot,
        persona,
        authorNote: 'Keep the fog bell audible in the background.',
        controlOverrides: {
          language: encodeSelectCustomPromptValue('Korean prose with Latin inscriptions'),
          persona_unused: true,
          adult_context: true,
          register: 'light_novel',
          style_reference: 'Crisp maritime melancholy.',
          genres: JSON.stringify(['mystery', 'size']),
          size_scenario: 'shrunken',
          custom_genre: 'Coastal Clockwork',
          emphasis: JSON.stringify(['charm', 'dialogue', 'monologue']),
          initiative: 'proactive',
          pacing: 'event_advance',
          density: 'high_resolution',
          length: encodeSelectCustomPromptValue('900'),
          reader_preference: 'Prefer quiet subtext over loud exposition.',
        },
      })
    );
    const semantic = compileSnapshotPrompt(preparedRich);
    expect(semantic.promptCompilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    const semanticById = new Map(
      semantic.promptCompilation!.messages.map((m) => [m.id, messageText(m)])
    );
    expect(semantic.promptCompilation!.layout!.blocks['semantic.canon.persona']?.zone).toBe(
      'canon'
    );
    expect(semanticById.get('semantic.canon.persona')).toContain('<persona_reference');
    expect(semanticById.get('native.turn.response-controls')).toContain('Persona Use — Unused.');
    expect(semanticById.get('native.turn.response-controls')).toContain('Coastal Clockwork');
    expect(semanticById.get('semantic.turn.global-note')).toContain(
      'Global maritime atmosphere guidance.'
    );
    expect(semanticById.get('native.turn.reader-preference')).toContain(
      'Prefer quiet subtext over loud exposition.'
    );
    expect(semantic.promptCompilation!.meta?.personaUse).toBe('unused');
  });
});

describe('Suite 4: Wrapper Removal & Block 22 Preservation', () => {
  test('removes <previous_context> wrappers everywhere and preserves Block 22 verbatim right before currentInput', async () => {
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        history: [{ revision: 'scene-1', text: 'The harbor lantern flickered against the mist.' }],
        logicalHistory: [
          {
            id: 'request:scene-1',
            role: 'user',
            text: 'Look out across the bay.',
            sourceRevision: 'scene-1',
          },
          {
            id: 'source:scene-1',
            role: 'assistant',
            text: 'The harbor lantern flickered against the mist.',
            sourceRevision: 'scene-1',
          },
        ],
        controlOverrides: {
          reader_preference: 'Favor crisp imagery.',
        },
      })
    );
    const compiled = compileSnapshotPrompt(prepared);
    const built = buildMainProviderRequest(compiled);
    const prompt = built.request.prompt!;
    expect(isSemanticProviderPrompt(prompt)).toBe(true);

    // (a) Zero <previous_context> or </previous_context> in messages or any protocol wire body
    const allMessagesText = prompt.messages.map(messageText).join('\n');
    expect(allMessagesText).not.toContain('<previous_context>');
    expect(allMessagesText).not.toContain('</previous_context>');

    const vertexBody = JSON.stringify(
      encodeVertex(built.request, 'google-gemini-v1', { executionMode: 'realtime' }).body
    );
    const anthropicBody = JSON.stringify(
      encodeAnthropic({ ...built.request, modelId: 'claude-fable-5-2' }).body
    );
    const responsesBody = JSON.stringify(
      encodeResponses({ ...built.request, modelId: 'gpt-6.2' }).body
    );
    const codexBody = JSON.stringify(buildCodexDescriptor(built.request));
    for (const wire of [vertexBody, anthropicBody, responsesBody, codexBody]) {
      expect(wire).not.toContain('<previous_context>');
      expect(wire).not.toContain('</previous_context>');
    }

    // (b) Block 22 preserved verbatim in turnFrame.context (role: 'user') immediately before currentInput
    const handoffIdx = prompt.messages.findIndex((m) => m.id === 'native.turn.user-handoff');
    const currentIdx = prompt.messages.findIndex(
      (m) => m.id === 'semantic.current-input:current-input'
    );
    expect(handoffIdx).toBeGreaterThan(-1);
    expect(currentIdx).toBe(handoffIdx + 1);
    expect(prompt.messages[handoffIdx]!.role).toBe('user');
    expect(messageText(prompt.messages[handoffIdx]!)).toBe(
      'It is yours now, Phēmē.\n\nYour judgment and craft are trusted.\nI love you.'
    );
    if (isSemanticProviderPrompt(prompt)) {
      expect(prompt.layout.blocks['native.turn.user-handoff']).toMatchObject({
        zone: 'turnFrame',
        turnFrameSlot: 'context',
        authority: 'author-direction',
      });
    }

    // (c) Context contract references only tags present in the compiled prompt
    const contractMsg = prompt.messages.find((m) => m.id === 'native.constitution.principles')!;
    const contractText = messageText(contractMsg);
    expect(contractText).not.toContain('<previous_context>');
    for (const tag of ['<mode_contract>', '<active_response_controls>', '<reader_preference>']) {
      expect(contractText).toContain(tag);
      expect(allMessagesText).toContain(tag.slice(0, -1));
    }
  });
});

describe('Suite 5: Single Summary Invariant (No Double Summary)', () => {
  test('renders conversationSummary once in workingMemory before transcript and satisfies requestReceipt', async () => {
    const canary = 'UNIQUE_SUMMARY_CANARY_42';
    const scene1 = 'Scene 1 text that was compacted.';
    const scene2 = 'Scene 2 text still visible in recent transcript.';
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        history: [
          { revision: 'scene-1', text: scene1 },
          { revision: 'scene-2', text: scene2 },
        ],
        logicalHistory: [
          { id: 'request:scene-1', role: 'user', text: 'First turn', sourceRevision: 'scene-1' },
          { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
          { id: 'request:scene-2', role: 'user', text: 'Second turn', sourceRevision: 'scene-2' },
          { id: 'source:scene-2', role: 'assistant', text: scene2, sourceRevision: 'scene-2' },
        ],
        contextPlan: {
          version: 1,
          status: 'ready',
          dependencyKey: sha('dep-key-1'),
          budget: { inputTokenLimit: 128_000, estimator: 'o200k_base-v1' },
          compacted: [{ revision: 'scene-1', hash: sha(scene1) }],
          recentSourceRevisions: ['scene-2'],
          summary: canary,
          estimatedInputTokens: 2000,
          summaryCalls: 1,
          usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
          error: null,
        },
      })
    );
    const compiled = compileSnapshotPrompt(prepared);
    const built = buildMainProviderRequest(compiled);
    const prompt = built.request.prompt!;
    expect(isSemanticProviderPrompt(prompt)).toBe(true);
    if (!isSemanticProviderPrompt(prompt)) return;

    const matchingMessages = prompt.messages.filter((m) => messageText(m).includes(canary));
    expect(matchingMessages).toHaveLength(1);
    const summaryMsg = matchingMessages[0]!;
    expect(summaryMsg.id).toBe('semantic.memory.summary');
    expect(prompt.layout.blocks[summaryMsg.id]?.zone).toBe('workingMemory');

    // Positioned BEFORE immutableTranscript
    const summaryIdx = prompt.messages.indexOf(summaryMsg);
    const firstTranscriptIdx = prompt.messages.findIndex(
      (m) => prompt.layout.blocks[m.id]?.zone === 'immutableTranscript'
    );
    expect(summaryIdx).toBeGreaterThan(-1);
    expect(firstTranscriptIdx).toBeGreaterThan(summaryIdx);

    // Updated wording without <previous_context>
    const summaryText = messageText(summaryMsg);
    expect(summaryText).toContain('Earlier continuity prior to the visible conversation history');
    expect(summaryText).not.toContain('<previous_context>');

    // Absent from immutableTranscript and host-dynamic
    for (const msg of prompt.messages) {
      if (msg.id === summaryMsg.id) continue;
      expect(messageText(msg)).not.toContain(canary);
    }

    // requestReceipt verifies summary inclusion across protocols
    const measured = measureProviderRequest(built.request, DEFAULT_MODEL);
    expect(requestReceipt(built.snapshot, measured).summary).toEqual({
      status: 'included',
      coveredSources: 1,
    });
  });
});

describe('Suite 6: Note Precedence & PHI Exclusion', () => {
  test('enforces strict turnFrame.context note precedence, unescaped Markdown notes, and PHI exclusion', async () => {
    const bot = makeBotPackage({
      phi: 'Global Note: Maintain weathered maritime tone.',
    });
    const notes: AuthorNote[] = [
      {
        id: 'note-author-1',
        chatId: 'chat-pheme-test',
        atRevision: null,
        atHash: null,
        kind: 'author-note',
        text: 'Line one with "quotes"\nLine two — emphasize the lantern oil scent.',
        declaration: {
          author: 'Author',
          text: 'Line one with "quotes"\nLine two — emphasize the lantern oil scent.',
        },
      },
      {
        id: 'note-imported-1',
        chatId: 'chat-pheme-test',
        atRevision: null,
        atHash: null,
        kind: 'imported-memory',
        origin: {
          fileHash: sha('mem-file'),
          entryId: 'mem-1',
          title: 'Northern Reef Rumor',
        },
        text: 'Imported memory: Old bell broke during the autumn squall.',
        declaration: {
          author: 'Import',
          text: 'Imported memory: Old bell broke during the autumn squall.',
        },
      },
    ];
    const base = buildTestSnapshot({
      bot,
      authorNote: 'Author steering: keep tension taut.',
      story: { canonHash: sha('story-canon'), notes },
      controlOverrides: {
        reader_preference: 'Reader preference: dry humor welcome.',
      },
    });
    const prepared = await prepareNativeRisuRun(base);
    const compiled = compileSnapshotPrompt(prepared);
    const msgs = compiled.promptCompilation!.messages;

    const ids = msgs.map((m) => m.id);
    const readerIdx = ids.indexOf('native.turn.reader-preference');
    const globalIdx = ids.indexOf('semantic.turn.global-note');
    const storyNotesIdx = ids.indexOf('semantic.turn.story-notes');
    const authorNoteIdx = ids.indexOf('semantic.turn.author-note');
    const handoffIdx = ids.indexOf('native.turn.user-handoff');
    const currentIdx = ids.indexOf('semantic.current-input:current-input');

    expect(readerIdx).toBeGreaterThan(-1);
    expect(readerIdx).toBeLessThan(globalIdx);
    expect(globalIdx).toBeLessThan(storyNotesIdx);
    expect(storyNotesIdx).toBeLessThan(authorNoteIdx);
    expect(authorNoteIdx).toBeLessThan(handoffIdx);
    expect(handoffIdx).toBeLessThan(currentIdx);

    // story.notes places imported-memory BEFORE author-note and keeps pure unescaped Markdown
    const notesText = messageText(msgs[storyNotesIdx]!);
    expect(notesText.indexOf('kind="imported-memory"')).toBeLessThan(
      notesText.indexOf('kind="author-note"')
    );
    expect(notesText).toContain(
      'Line one with "quotes"\nLine two — emphasize the lantern oil scent.'
    );
    expect(notesText).not.toContain('\\"quotes\\"');
    expect(notesText).not.toContain('\\nLine two');

    // Excluding PHI (with botAssets: false) omits semantic.turn.global-note cleanly
    const excludedBase = buildTestSnapshot({
      bot,
      authorNote: 'Author steering: keep tension taut.',
      story: { canonHash: sha('story-canon'), notes },
      settings: { botAssets: false, excludedAssetGuidanceIds: [assetGuidancePhiId(bot.id)] },
      controlOverrides: {
        reader_preference: 'Reader preference: dry humor welcome.',
      },
    });
    const excludedPrepared = await prepareNativeRisuRun(excludedBase);
    const excludedCompiled = compileSnapshotPrompt(excludedPrepared);
    expect(
      excludedCompiled.promptCompilation!.messages.some((m) => m.id === 'semantic.turn.global-note')
    ).toBe(false);
  });
});

describe('Suite 7: Dynamic Lore Isolation & mes_example', () => {
  test('keeps static lore and mes_example in canon, dynamic/selected/retained lore in turnFrame.context, and zero splicing in immutableTranscript', async () => {
    const scene1 = 'We checked the lighthouse logbook together.';
    const bot = makeBotPackage({
      mesExample:
        '<START>\n{{user}}: Is the sea calm tonight?\n{{char}}: Calm only before the tide turns.',
      loreActivationMode: 'model',
      lore: [
        {
          id: 'lore-static',
          title: 'Tidal Charter',
          text: 'STATIC_CANON_LORE: Three bells mark low tide.',
          pinned: true,
        },
        {
          id: 'lore-dynamic-cbs',
          title: 'Daily Weather',
          text: 'DYNAMIC_CBS_LORE: Current day is {{getvar::day}}.',
          pinned: true,
        },
        {
          id: 'lore-selected',
          title: 'Harbor Vault',
          text: 'SELECTED_JEV_LORE: The vault sits beneath the pier.',
          pinned: false,
        },
      ],
    });
    const selectedPackageKey = `${bot.id}@${bot.revision}:bot`;
    const retainedBody = 'RETAINED_LORE_BODY: Lantern oil arrives from Southport.';
    const base = buildTestSnapshot({
      bot,
      variableState: { revision: 1, values: { day: '7' } },
      history: [{ revision: 'scene-1', text: scene1 }],
      logicalHistory: [
        {
          id: 'request:scene-1',
          role: 'user',
          text: 'Inspect the logbook.',
          sourceRevision: 'scene-1',
        },
        { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
      ],
      resources: [
        {
          id: 'lore-retained',
          chatId: 'chat-pheme-test',
          kind: 'lore',
          revision: 1,
          title: 'Southport Supply',
          description: 'Southport lantern oil notes',
          text: retainedBody,
          loading: 'discoverable',
        },
      ],
      loreSelection: {
        version: 1,
        entries: [
          {
            key: selectedPackageKey,
            inputHash: sha('lore-selection-input'),
            budget: 4000,
            selected: ['lore-selected'],
            omitted: [],
            coverage: { total: 1, evaluated: 1 },
          },
        ],
      },
      loreContext: {
        version: 1,
        policy: DEFAULT_LORE_CONTEXT,
        canonHash: sha('canon'),
        dependencies: [],
        entries: [
          {
            id: 'lore-retained',
            revision: 1,
            hash: sha(retainedBody),
            title: 'Southport Supply',
            start: 0,
            end: retainedBody.length,
            text: retainedBody,
            origin: {
              sourceRevision: 'scene-1',
              sourceHash: sha(scene1),
              runId: 'run-1',
              callId: 'read-1',
            },
            lastUsed: 'scene-1',
          },
        ],
        stats: {
          retainedChars: retainedBody.length,
          retainedTokens: 14,
          retainedEntries: 1,
          appendedChars: 0,
          droppedEntries: 0,
          reasons: [],
        },
      },
    });

    const prepared = await prepareNativeRisuRun(base);
    const compiled = compileSnapshotPrompt(prepared);
    const comp = compiled.promptCompilation!;
    expect(comp.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);

    const staticLoreMsg = comp.messages.find((m) => m.id === 'semantic.canon.lorebook')!;
    const examplesMsg = comp.messages.find((m) => m.id === 'semantic.canon.examples')!;
    const dynamicLoreMsg = comp.messages.find((m) => m.id === 'semantic.turn.dynamic-lore')!;

    expect(comp.layout!.blocks[staticLoreMsg.id]?.zone).toBe('canon');
    expect(messageText(staticLoreMsg)).toContain('STATIC_CANON_LORE');
    expect(messageText(staticLoreMsg)).not.toContain('DYNAMIC_CBS_LORE');

    expect(comp.layout!.blocks[examplesMsg.id]?.zone).toBe('canon');
    expect(messageText(examplesMsg)).toContain('<character_examples>');
    expect(messageText(examplesMsg)).toContain('Calm only before the tide turns.');

    expect(comp.layout!.blocks[dynamicLoreMsg.id]?.zone).toBe('turnFrame');
    expect(comp.layout!.blocks[dynamicLoreMsg.id]?.turnFrameSlot).toBe('context');
    const dynamicText = messageText(dynamicLoreMsg);
    expect(dynamicText).toContain('DYNAMIC_CBS_LORE: Current day is 7.');
    expect(dynamicText).toContain('SELECTED_JEV_LORE');
    expect(dynamicText).toContain('RETAINED_LORE_BODY');

    // immutableTranscript has ZERO lore-reference:* and ZERO example messages
    const transcriptMsgs = comp.messages.filter(
      (m) => comp.layout!.blocks[m.id]?.zone === 'immutableTranscript'
    );
    expect(transcriptMsgs.map((m) => m.id)).toEqual([
      'semantic.transcript:request:scene-1',
      'semantic.transcript:source:scene-1',
    ]);
    expect(comp.messages.some((m) => m.id.startsWith('lore-reference:'))).toBe(false);

    // requestLore verifies static, dynamic CBS, selected JEV, and retained lore as 'full' ('complete')
    const built = buildMainProviderRequest(compiled);
    const encoded = encodeVertex(built.request, 'google-gemini-v1', { executionMode: 'realtime' });
    const wire = {
      role: 'main' as const,
      connectionId: DEFAULT_MODEL.connectionId,
      protocol: 'google-gemini-v1' as const,
      modelId: DEFAULT_MODEL.modelId,
      method: 'POST' as const,
      url: DEFAULT_MODEL.connection.endpoint,
      headers: {},
      body: encoded.body,
      bodySha256: sha(JSON.stringify(encoded.body)),
      stablePrefixSha256: sha('stable'),
    };
    const loreReceipt = requestLore(built.snapshot, built.request, wire, {
      pinned: built.input.pinnedSources ?? [],
    });
    expect(loreReceipt.status).toBe('complete');
    expect(loreReceipt.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `package:${bot.id}:bot:lore:lore-static`,
          via: 'pinned',
          delivery: 'full',
        }),
        expect.objectContaining({
          id: `package:${bot.id}:bot:lore:lore-dynamic-cbs`,
          via: 'pinned',
          delivery: 'full',
        }),
        expect.objectContaining({
          id: `package:${bot.id}:bot:lore:lore-selected`,
          via: 'selected',
          delivery: 'full',
        }),
        expect.objectContaining({
          id: 'lore-retained',
          via: 'retained',
          delivery: 'full',
        }),
      ])
    );

    // Excluded asset-guidance retained lore is skipped cleanly without degrading requestLore to partial
    const excludedLoreId = `package:${bot.id}:bot:lore:asset-guide`;
    const excludedSnap = await prepareNativeRisuRun(
      buildTestSnapshot({
        bot,
        settings: {
          botAssets: false,
          excludedAssetGuidanceIds: [assetGuidanceLoreId(bot.id, 'asset-guide')],
        },
        loreContext: {
          version: 1,
          policy: DEFAULT_LORE_CONTEXT,
          canonHash: sha('canon'),
          dependencies: [],
          entries: [
            {
              id: excludedLoreId,
              revision: 1,
              hash: sha('Sprite output rules'),
              title: 'Sprite Guide',
              start: 0,
              end: 19,
              text: 'Sprite output rules',
              origin: {
                sourceRevision: 'scene-1',
                sourceHash: sha(scene1),
                runId: 'r1',
                callId: 'c1',
              },
              lastUsed: 'scene-1',
            },
          ],
          stats: {
            retainedChars: 19,
            retainedTokens: 5,
            retainedEntries: 1,
            appendedChars: 0,
            droppedEntries: 0,
            reasons: [],
          },
        },
      })
    );
    const excludedBuilt = buildMainProviderRequest(compileSnapshotPrompt(excludedSnap));
    const excludedEncoded = encodeVertex(excludedBuilt.request, 'google-gemini-v1', {
      executionMode: 'realtime',
    });
    const excludedReceipt = requestLore(
      excludedBuilt.snapshot,
      excludedBuilt.request,
      {
        role: 'main',
        connectionId: DEFAULT_MODEL.connectionId,
        protocol: 'google-gemini-v1',
        modelId: DEFAULT_MODEL.modelId,
        method: 'POST',
        url: DEFAULT_MODEL.connection.endpoint,
        headers: {},
        body: excludedEncoded.body,
        bodySha256: sha(JSON.stringify(excludedEncoded.body)),
        stablePrefixSha256: sha('stable'),
      },
      { pinned: excludedBuilt.input.pinnedSources ?? [] }
    );
    expect(excludedReceipt.status).toBe('complete');
    expect(excludedReceipt.entries.some((entry) => entry.id === excludedLoreId)).toBe(false);
  });

  test('Pass-1 and Pass-2 resolveWriterImagePlacement stay identical when image guidance appears only in mes_example or persona', async () => {
    const chars = ['alpha', 'beta', 'gamma'];
    const tags = ['smile', 'calm', 'serious'];
    const names = chars.flatMap((c) => tags.map((t) => `${c}_${t}`));
    const images: RisuContent['images'] = names.map((name) => ({
      id: `img-${name}`,
      title: name,
      description: '',
      blobHash: sha(name),
      mime: 'image/webp',
      allowedUse: 'inline',
    }));
    const nativeAssets = names.map((name) => ({
      name,
      uri: `embed://${name}`,
      imageId: `img-${name}`,
    }));
    const bot = makeBotPackage({
      id: 'bot-mes-img',
      name: 'Alpha',
      body: 'Plain story premise without sprite list.',
      mesExample: `<START>\n{{user}}: Show sprites.\n{{char}}: Sprite display syntax <img="name_tag"> using ${names.join(', ')}.`,
      regex: [{ type: 'editdisplay', in: '<img="([^"]+)">', out: '<img src="{{raw::$1}}">' }],
      images,
      nativeAssets,
    });
    const prepared = await prepareNativeRisuRun(buildTestSnapshot({ bot }));
    const compiled = compileSnapshotPrompt(prepared);
    const built = buildMainProviderRequest(compiled);

    const staticMsg = built.request.prompt!.messages.find(
      (m) => m.id === SEMANTIC_STATIC_HOST_CONTEXT_ID
    )!;
    const staticText = messageText(staticMsg);
    const pass1Host = JSON.parse(staticText.slice(staticText.indexOf('{')));
    const pass2Placement = resolveWriterImagePlacement(built.snapshot, built.input);

    expect(pass1Host.imagePlacement).toEqual(pass2Placement);
    expect(pass1Host.imagePlacement?.cardNamedImages?.count).toBe(names.length);
  });
});

describe('Suite 8: resolveWritingEngine() Routing & prepareNativeRisuRequest No-Op', () => {
  test('routes NativeCreativeProgramV1 directly to semantic-ir (including with Lua triggers and positioned lore) and routes 3rd-party RisuPrompt to legacy-risu', async () => {
    const rp = builtinPromptTemplate('pheme')!.program;
    const preparedBase = await prepareNativeRisuRun(buildTestSnapshot());
    const basePackages = compiledPackages(preparedBase, 'main');
    const baseInput = buildMainInput(preparedBase, [], basePackages);

    expect(resolveWritingEngine(preparedBase, rp, basePackages, baseInput)).toEqual({
      engine: 'semantic-ir',
      compilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      nativeProgram: rp,
    });

    // 1. explicit-compiler-override on NativeCreativeProgramV1 throws RisuPromptError
    expect(() =>
      resolveWritingEngine(preparedBase, rp, basePackages, baseInput, {
        compilerVersion: PROMPT_COMPILER_VERSION,
      })
    ).toThrow(RisuPromptError);

    // 2. Arbitrary 3rd-party RisuPrompt routes cleanly to legacy-risu
    const customPreset = createDefaultRisuPrompt('Custom preset');
    expect(resolveWritingEngine(preparedBase, customPreset, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'unverified-preset-program',
    });

    // 3. promptCacheOptimizePrompt: false stays on semantic-ir while omitting cachePlan anchors
    const optOff = {
      ...preparedBase,
      settings: { ...preparedBase.settings, promptCacheOptimizePrompt: false },
    };
    expect(resolveWritingEngine(optOff, rp, basePackages, baseInput).engine).toBe('semantic-ir');
    const optOffCompiled = compileSnapshotPrompt(optOff, rp);
    expect(optOffCompiled.promptCompilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(optOffCompiled.promptCompilation?.cachePlan ?? []).toEqual([]);

    // 4. promptCacheIsolateDynamicLore: false stays on semantic-ir while keeping dynamic pinned lore in canon
    const dynamicBot = makeBotPackage({
      lore: [{ id: 'dyn', title: 'Clock', text: 'Day {{getvar::day}}', pinned: true }],
    });
    const dynPrepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        bot: dynamicBot,
        settings: { promptCacheIsolateDynamicLore: false },
      })
    );
    const dynPkgs = compiledPackages(dynPrepared, 'main');
    const dynInput = buildMainInput(dynPrepared, [], dynPkgs);
    expect(resolveWritingEngine(dynPrepared, rp, dynPkgs, dynInput).engine).toBe('semantic-ir');
    const dynCompiled = compileSnapshotPrompt(dynPrepared, rp);
    expect(dynCompiled.promptCompilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);

    // 5. Pure triggerlua and positioned lore stay on semantic-ir with canonical Native presets!
    const luaAndPosBot = makeBotPackage({
      triggers: [
        {
          comment: 'Lua Hook',
          type: 'start',
          conditions: [],
          effect: [{ type: 'triggerlua', code: 'function onStart() end' }],
        },
      ],
      lore: [
        {
          id: 'pos-1',
          title: 'Depth Rule',
          nativeRisuPosition: { mode: 'depth', depth: 1, role: 'system', order: 0 },
          text: 'Keep harbor mist heavy.',
          pinned: true,
        },
      ],
    });
    const luaPrepared = await prepareNativeRisuRun(buildTestSnapshot({ bot: luaAndPosBot }));
    const luaPkgs = compiledPackages(luaPrepared, 'main');
    const luaInput = buildMainInput(luaPrepared, [], luaPkgs);
    expect(resolveWritingEngine(luaPrepared, rp, luaPkgs, luaInput).engine).toBe('semantic-ir');

    // prepareNativeRisuRequest is a clean no-op on uimori-semantic-ir-1 when no editRequest hook exists
    const compiledIr = compileSnapshotPrompt(preparedBase);
    const builtIr = buildMainProviderRequest(compiledIr);
    expect(builtIr.request.prompt?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    const afterNativeReq = await prepareNativeRisuRequest(builtIr.snapshot, builtIr.request);
    expect(afterNativeReq.snapshot).toBe(builtIr.snapshot);
    expect(afterNativeReq.request).toBe(builtIr.request);
  });
});

describe('Suite 9: Multi-Protocol Wire & Multi-Turn Cache Prefix Stability', () => {
  test('maintains byte-identical static prefix and tools across Turn 1..3 across Gemini 4, Claude, OpenAI Responses, and Codex', async () => {
    const chars = ['hoshino', 'shiroko', 'serika', 'nonomi'];
    const exprs = ['smile', 'calm', 'serious'];
    const images: RisuContent['images'] = [];
    const nativeAssets: { name: string; uri: string; imageId: string }[] = [];
    for (const c of chars) {
      for (const e of exprs) {
        const name = `${c}_${e}`;
        const imageId = `img-${name}`;
        images.push({
          id: imageId,
          title: name,
          description: '',
          blobHash: sha(name),
          mime: 'image/webp',
          allowedUse: 'inline',
        });
        nativeAssets.push({ name, uri: `embed://${name}`, imageId });
      }
    }

    const bot = makeBotPackage({
      id: 'bot-abydos',
      name: 'Hoshino',
      body: 'Hoshino naps at the Foreclosure Task Force clubroom desk.',
      images,
      nativeAssets,
      lore: [
        {
          id: 'lore-static-school',
          title: 'Abydos High',
          text: 'Abydos High School sits at the edge of the desert.',
          pinned: true,
        },
        {
          id: 'lore-discoverable',
          title: 'Abydos Desert',
          text: 'Long detailed history of Abydos desert routes.',
          pinned: false,
        },
      ],
    });
    const persona = makePersonaPackage({
      id: 'persona-sensei',
      name: 'Sensei',
      body: 'Advisor of SCHALE.',
    });

    const runTurn = async (opts: {
      history: RunSnapshot['history'];
      logicalHistory: RunSnapshot['logicalHistory'];
      pacing: string;
      viewpoint: string;
      notes?: AuthorNote[];
      storyGuideText?: string;
      readDiscoverable?: boolean;
      themeChoices?: RunSnapshot['storyUiThemeChoices'];
      request: string;
      completedToolHistory?: ToolEvent[];
    }) => {
      const snap = buildTestSnapshot({
        bot,
        persona,
        history: opts.history,
        logicalHistory: opts.logicalHistory,
        settings: { storyUi: true },
        controlOverrides: {
          pacing:
            opts.pacing === '1'
              ? 'scene_hold'
              : opts.pacing === '2'
                ? 'event_advance'
                : 'rapid_advance',
          register: opts.viewpoint === '0' ? 'auto' : 'contemporary_literary',
        },
        ...(opts.notes ? { story: { canonHash: sha('story-canon'), notes: opts.notes } } : {}),
        ...(opts.storyGuideText
          ? {
              storyGuide: {
                revision: 1,
                config: {
                  enabled: true,
                  work: 'Abydos',
                  reference: '',
                  position: '',
                  followCanon: false,
                  webSearch: false,
                },
                brief: {
                  fingerprint: sha(opts.storyGuideText),
                  text: opts.storyGuideText,
                  createdAt: '2026-12-16T00:00:00Z',
                  parentRevision: opts.history.at(-1)?.revision ?? null,
                  configRevision: 1,
                  modelTitle: 'Test',
                },
              },
            }
          : {}),
        ...(opts.themeChoices ? { storyUiThemeChoices: opts.themeChoices } : {}),
        ...(opts.readDiscoverable
          ? {
              loreContext: {
                version: 1,
                policy: DEFAULT_LORE_CONTEXT,
                canonHash: sha('canon'),
                dependencies: [],
                entries: [
                  {
                    id: 'lore-discoverable',
                    revision: 1,
                    hash: sha('Long detailed history of Abydos desert routes.'),
                    title: 'Abydos Desert',
                    start: 0,
                    end: 46,
                    text: 'Long detailed history of Abydos desert routes.',
                    origin: {
                      sourceRevision: 'scene-1',
                      sourceHash: sha('scene-1'),
                      runId: 'run-1',
                      callId: 'call-1',
                    },
                    lastUsed: 'scene-1',
                  },
                ],
                stats: {
                  retainedChars: 46,
                  retainedTokens: 12,
                  retainedEntries: 1,
                  appendedChars: 0,
                  droppedEntries: 0,
                  reasons: [],
                },
              },
            }
          : {}),
        request: opts.request,
      });

      const prepared = await prepareNativeRisuRun(snap);
      const compiled = compileSnapshotPrompt(prepared);
      const built = buildMainProviderRequest(compiled, {
        ...(opts.completedToolHistory ? { completedToolHistory: opts.completedToolHistory } : {}),
      });

      const geminiEncoded = encodeVertex(built.request, 'google-gemini-v1', {
        executionMode: 'realtime',
      });
      const fableReq: ProviderRequest = {
        ...built.request,
        modelId: 'claude-fable-5-2',
        generation: { ...built.request.generation!, cacheMode: 'automatic' },
      };
      const fableEncoded = encodeAnthropic(fableReq);
      const opusReq: ProviderRequest = {
        ...built.request,
        modelId: 'claude-opus-5-5',
        generation: { ...built.request.generation!, cacheMode: 'automatic' },
      };
      const opusEncoded = encodeAnthropic(opusReq);
      const gptReq: ProviderRequest = {
        ...built.request,
        modelId: 'gpt-6.2',
        generation: { ...built.request.generation!, cacheMode: 'explicit' },
      };
      const gptEncoded = encodeResponses(gptReq);
      const codexNative = buildCodexNativeRequest(built.request);

      return {
        compiled,
        request: built.request,
        gemini: {
          body: geminiEncoded.body as Record<string, any>,
          meta: geminiEncoded.messageMetadata!,
          fp: buildPrefixFingerprint(
            'google-gemini-v1',
            built.request.modelId,
            geminiEncoded.body,
            built.request
          )!,
        },
        fable: {
          body: fableEncoded.body as Record<string, any>,
          meta: fableEncoded.messageMetadata!,
          fp: buildPrefixFingerprint(
            'anthropic-messages-v1',
            fableReq.modelId,
            fableEncoded.body,
            fableReq
          )!,
        },
        opus: {
          body: opusEncoded.body as Record<string, any>,
          meta: opusEncoded.messageMetadata!,
        },
        gpt: {
          body: gptEncoded.body as Record<string, any>,
          meta: gptEncoded.messageMetadata!,
          fp: buildPrefixFingerprint(
            'openai-responses-v1',
            gptReq.modelId,
            gptEncoded.body,
            gptReq
          )!,
        },
        codex: codexNative,
      };
    };

    const scene1 = 'Hoshino yawned and pushed the schedule sheet across the table.';
    const scene2 = 'Shiroko checked the desert map by the window.';
    const turn1Empty = await runTurn({
      history: [],
      logicalHistory: [],
      pacing: '1',
      viewpoint: '0',
      request: 'Check the first schedule item.',
    });
    const turn1Authored = await runTurn({
      history: [{ revision: 'opening-1', text: 'Sunlight spilled across the dusty clubroom.' }],
      logicalHistory: [
        {
          id: 'source:opening-1',
          role: 'assistant',
          text: 'Sunlight spilled across the dusty clubroom.',
          sourceRevision: 'opening-1',
          sourceKind: 'authored-start',
        },
      ],
      pacing: '1',
      viewpoint: '0',
      request: 'Greet Hoshino.',
    });
    const turn2 = await runTurn({
      history: [{ revision: 'scene-1', text: scene1 }],
      logicalHistory: [
        {
          id: 'request:scene-1',
          role: 'user',
          text: 'Check the first schedule item.',
          sourceRevision: 'scene-1',
        },
        { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
      ],
      pacing: '2',
      viewpoint: '3',
      notes: [
        {
          id: 'note-1',
          chatId: 'chat-pheme-test',
          atRevision: 'scene-1',
          atHash: sha(scene1),
          kind: 'author-note',
          text: 'Keep the clubroom lighthearted.',
          declaration: { author: 'Author', text: 'Keep the clubroom lighthearted.' },
        },
      ],
      storyGuideText: 'Mid-chat brief for Abydos chapter.',
      themeChoices: {
        themes: [
          {
            id: 'theme:schale-dark',
            title: 'Schale Dark',
            description: 'Evening office theme',
            baseStyle: 'modern',
          },
        ],
      },
      readDiscoverable: true,
      request: 'Head out toward the Abydos station.',
    });
    const turn3 = await runTurn({
      history: [
        { revision: 'scene-1', text: scene1 },
        { revision: 'scene-2', text: scene2 },
      ],
      logicalHistory: [
        {
          id: 'request:scene-1',
          role: 'user',
          text: 'Check the first schedule item.',
          sourceRevision: 'scene-1',
        },
        { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        {
          id: 'request:scene-2',
          role: 'user',
          text: 'Head out toward the Abydos station.',
          sourceRevision: 'scene-2',
        },
        { id: 'source:scene-2', role: 'assistant', text: scene2, sourceRevision: 'scene-2' },
      ],
      pacing: '3',
      viewpoint: '4',
      notes: [
        {
          id: 'note-1',
          chatId: 'chat-pheme-test',
          atRevision: 'scene-1',
          atHash: sha(scene1),
          kind: 'author-note',
          text: 'Updated mid-chat steering note.',
          declaration: { author: 'Author', text: 'Updated mid-chat steering note.' },
        },
      ],
      storyGuideText: 'Updated Turn 3 brief for desert crossing.',
      readDiscoverable: true,
      request: 'Step outside into the noon heat.',
    });

    // Byte-identical static prefix & tools across Turn 1 -> Turn 2 -> Turn 3 across all protocols!
    expect(turn2.gemini.body.system_instruction).toBe(turn1Empty.gemini.body.system_instruction);
    expect(turn3.gemini.body.system_instruction).toBe(turn1Empty.gemini.body.system_instruction);
    expect(turn1Authored.gemini.body.system_instruction).toBe(
      turn1Empty.gemini.body.system_instruction
    );

    expect(JSON.stringify(turn2.fable.body.system)).toBe(
      JSON.stringify(turn1Empty.fable.body.system)
    );
    expect(JSON.stringify(turn3.fable.body.system)).toBe(
      JSON.stringify(turn1Empty.fable.body.system)
    );

    expect(JSON.stringify(turn2.gpt.body.input[0])).toBe(
      JSON.stringify(turn1Empty.gpt.body.input[0])
    );
    expect(JSON.stringify(turn3.gpt.body.input[0])).toBe(
      JSON.stringify(turn1Empty.gpt.body.input[0])
    );
    expect(turn2.gpt.body.input[0].role).toBe('developer');
    expect(typeof turn2.gpt.body.instructions).toBe('string');
    expect(turn2.gpt.body.instructions).toContain('<active_response_controls');

    // tools[] byte-identical across Turn 1 -> Turn 2 -> Turn 3 even after reading the sole discoverable lore
    expect(turn1Empty.request.stable.tools.map((t) => t.name)).toContain('knowledge.read');
    expect(JSON.stringify(turn2.request.stable.tools)).toBe(
      JSON.stringify(turn1Empty.request.stable.tools)
    );
    expect(JSON.stringify(turn3.request.stable.tools)).toBe(
      JSON.stringify(turn1Empty.request.stable.tools)
    );

    // Static host context lives in canon (semantic.canon.host-static) and is preserved across turns
    expect(
      turn1Empty.request.prompt!.messages.some((m) => m.id === SEMANTIC_STATIC_HOST_CONTEXT_ID)
    ).toBe(true);
    expect(
      turn2.request.prompt!.messages.some((m) => m.id === SEMANTIC_DYNAMIC_HOST_CONTEXT_ID)
    ).toBe(true);
    const geminiDiff = diffPrefixFingerprints(turn2.gemini.fp, turn3.gemini.fp);
    expect(geminiDiff.divergedKind).not.toBe('system');
    expect(geminiDiff.divergedKind).not.toBe('tools');
    const fableDiff = diffPrefixFingerprints(turn2.fable.fp, turn3.fable.fp);
    expect(fableDiff.divergedKind).not.toBe('system');
    expect(fableDiff.divergedKind).not.toBe('tools');
    const gptDiff = diffPrefixFingerprints(turn2.gpt.fp, turn3.gpt.fp);
    expect(gptDiff.divergedKind).not.toBe('system');
    expect(gptDiff.divergedKind).not.toBe('tools');

    // Claude Fable 5.2 & Opus 5.5: ZERO ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED, <= 3 breakpoints, automatic cache active
    for (const turn of [turn1Empty, turn1Authored, turn2, turn3]) {
      for (const variant of [turn.fable, turn.opus]) {
        expect(
          variant.meta.diagnostics.some(
            (d) => d.code === 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED'
          )
        ).toBe(false);
        expect(variant.body.cache_control).toEqual({ type: 'ephemeral' });
        const serialized = JSON.stringify({
          system: variant.body.system,
          messages: variant.body.messages,
        });
        const explicitCount = (serialized.match(/"cache_control":/g) ?? []).length;
        expect(explicitCount).toBeLessThanOrEqual(3);
      }
    }

    // Gemini 4: ZERO GEMINI_MID_SYSTEM_PLACEMENT_TO_USER on Turn 2+, Turn 3, and authored-start; Turn 1 folds without mutating system_instruction
    for (const turn of [turn1Authored, turn2, turn3]) {
      expect(
        turn.gemini.meta.diagnostics.some((d) => d.code === 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER')
      ).toBe(false);
      const steps = turn.gemini.body.input as { role?: string; type?: string }[];
      expect(steps.some((step) => step.role === 'system' || step.type === 'system_input')).toBe(
        true
      );
    }
    expect(
      turn1Empty.gemini.meta.diagnostics.some(
        (d) => d.code === 'GEMINI_MID_SYSTEM_PLACEMENT_TO_USER'
      )
    ).toBe(false);
    expect(JSON.stringify(turn1Empty.gemini.body.input)).toContain('<turn_directives>');
    expect(turn1Empty.gemini.body.system_instruction).not.toContain(
      '<active_response_controls scope="current_response">'
    );

    // Calm, trusting IR host contract: AUTHOR_NOTE_GUIDANCE from Turn 1 + SEMANTIC_IR_RETRIEVAL_GUIDANCE (zero nagging)
    for (const turn of [turn1Empty, turn2, turn3]) {
      expect(turn.request.stable.contract).toContain(AUTHOR_NOTE_GUIDANCE);
      expect(turn.request.stable.contract).toContain(SEMANTIC_IR_RETRIEVAL_GUIDANCE);
      expect(turn.request.stable.contract).not.toContain(CONTEXT_RETRIEVAL_GUIDANCE);
      expect(turn.request.stable.contract).not.toMatch(/\b(DO NOT|NEVER|STRICTLY NECESSARY)\b/);
    }

    // completedToolHistory renders inside turnFrame.context without NATIVE_HOST_CONTEXT_ID
    const withToolHistory = await runTurn({
      history: [{ revision: 'scene-1', text: scene1 }],
      logicalHistory: [
        { id: 'request:scene-1', role: 'user', text: 'Check schedule', sourceRevision: 'scene-1' },
        { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
      ],
      pacing: '2',
      viewpoint: '0',
      request: 'Continue after reading desert lore.',
      completedToolHistory: [
        {
          callId: 'call-read-1',
          name: 'knowledge.read',
          args: { ids: ['lore-discoverable'] },
          result: 'Desert trade routes remain open at dusk.',
          denied: false,
        },
      ],
    });
    const toolHistPrompt = withToolHistory.request.prompt!;
    expect(toolHistPrompt.messages.some((m) => m.id === NATIVE_HOST_CONTEXT_ID)).toBe(false);
    const toolHistMsg = toolHistPrompt.messages.find((m) => m.id === 'semantic.turn.tool-history');
    expect(toolHistMsg).toBeDefined();
    expect(messageText(toolHistMsg!)).toContain('Desert trade routes remain open at dusk.');
    if (isSemanticProviderPrompt(toolHistPrompt)) {
      expect(toolHistPrompt.layout.blocks[toolHistMsg!.id]).toMatchObject({
        zone: 'turnFrame',
        turnFrameSlot: 'context',
        category: 'tool-history',
      });
    }

    // Codex emits unescaped prose items (no JSON.stringify prose wrapping)
    const codexItems = (turn2.codex.input ?? []) as { type?: string; text?: string }[];
    const proseItems = codexItems
      .slice(1)
      .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
      .map((item) => item.text);
    expect(proseItems.some((text) => text === scene1)).toBe(true);
    expect(
      proseItems.some(
        (text) =>
          text === 'It is yours now, Phēmē.\n\nYour judgment and craft are trusted.\nI love you.'
      )
    ).toBe(true);
    expect(proseItems.every((text) => !text.includes('"orderedMessages"'))).toBe(true);
  });
});

describe('Suite 10: Context Parts & Request Preview Observability', () => {
  test('mainContextParts and semanticZoneTokenSummary accurately bucket semantic zones without double-counting storyGuide', async () => {
    const scene1 = 'The tide receded along the basalt jetty.';
    const bot = makeBotPackage({
      lore: [
        {
          id: 'l-static',
          title: 'Jetty Law',
          text: 'Static jetty canon text '.repeat(25),
          pinned: true,
        },
        { id: 'l-disc', title: 'Hidden Cove', text: 'Discoverable cove lore.', pinned: false },
      ],
    });
    const persona = makePersonaPackage({ body: 'Kael the cartographer '.repeat(20) });
    const baseOpts = {
      bot,
      persona,
      authorNote: 'Keep the sound of gulls distant. '.repeat(15),
      history: [{ revision: 'scene-1', text: scene1 }],
      logicalHistory: [
        {
          id: 'request:scene-1',
          role: 'user' as const,
          text: 'Walk the jetty.',
          sourceRevision: 'scene-1',
        },
        {
          id: 'source:scene-1',
          role: 'assistant' as const,
          text: scene1,
          sourceRevision: 'scene-1',
        },
      ],
    };

    const withoutGuideSnap = await prepareNativeRisuRun(buildTestSnapshot(baseOpts));
    const withoutGuideBuilt = buildMainProviderRequest(compileSnapshotPrompt(withoutGuideSnap));
    const partsWithout = mainContextParts(
      withoutGuideBuilt.snapshot,
      withoutGuideBuilt.request,
      50_000
    )!;
    const zonesWithout = semanticZoneTokenSummary(withoutGuideBuilt.request);
    expect(zonesWithout.constitution).toBeGreaterThan(0);
    expect(zonesWithout.canon).toBeGreaterThan(0);
    expect(zonesWithout.workingMemory).toBe(0);
    expect(zonesWithout.immutableTranscript).toBeGreaterThan(0);
    expect(zonesWithout.turnFrameDirectives).toBeGreaterThan(0);
    expect(zonesWithout.turnFrameContext).toBeGreaterThan(0);
    expect(zonesWithout.currentInput).toBeGreaterThan(0);

    const withGuideAndSummarySnap = await prepareNativeRisuRun(
      buildTestSnapshot({
        ...baseOpts,
        contextPlan: {
          version: 1,
          status: 'ready',
          dependencyKey: sha('dep-key-2'),
          budget: { inputTokenLimit: 128_000, estimator: 'o200k_base-v1' },
          compacted: [{ revision: 'scene-0', hash: sha('scene-0') }],
          recentSourceRevisions: ['scene-1'],
          summary: 'Compacted earlier chapter summary '.repeat(20),
          estimatedInputTokens: 3000,
          summaryCalls: 1,
          usage: { modelCalls: 1, inputTokens: 100, outputTokens: 50, costUsd: 0 },
          error: null,
        },
        storyGuide: {
          revision: 1,
          config: {
            enabled: true,
            work: 'Lighthouse',
            reference: '',
            position: '',
            followCanon: false,
            webSearch: false,
          },
          brief: {
            fingerprint: sha('brief'),
            text: '원작 참고 브리프 '.repeat(200),
            createdAt: '2026-12-16T00:00:00Z',
            parentRevision: 'scene-1',
            configRevision: 1,
            modelTitle: 'Test',
          },
        },
      })
    );
    const withGuideBuilt = buildMainProviderRequest(compileSnapshotPrompt(withGuideAndSummarySnap));
    const partsWith = mainContextParts(withGuideBuilt.snapshot, withGuideBuilt.request, 50_000)!;
    const zonesWith = semanticZoneTokenSummary(withGuideBuilt.request);

    expect(partsWith.prompt).toBeGreaterThan(0);
    expect(partsWith.botDescription).toBeGreaterThan(0);
    expect(partsWith.persona).toBeGreaterThan(0);
    expect(partsWith.lore).toBeGreaterThan(0);
    expect(partsWith.authorNote).toBeGreaterThan(0);
    expect(partsWith.summary).toBeGreaterThan(0);
    expect(partsWith.history).toBeGreaterThan(0);
    expect(partsWith.request).toBeGreaterThan(0);
    expect(partsWith.tools).toBeGreaterThan(0);
    expect(partsWith.storyGuide).toBeGreaterThan(200);
    // storyGuide is NOT double-counted inside appInstructions
    expect((partsWith.appInstructions ?? 0) - (partsWithout.appInstructions ?? 0)).toBeLessThan(
      150
    );
    expect(zonesWith.workingMemory).toBeGreaterThan(0);
  });

  test('mainContextParts buckets narrative-frame into lore, work-script-context into appInstructions, and work-controls into prompt instead of other', async () => {
    const baseSnap = await prepareNativeRisuRun(buildTestSnapshot({}));
    const baseBuilt = buildMainProviderRequest(compileSnapshotPrompt(baseSnap));
    const baseParts = mainContextParts(baseBuilt.snapshot, baseBuilt.request, 50_000)!;

    const frameText = '## 현재 장면의 인물\n### 센카와 치히로 (함께 있음)\n'.repeat(30);
    const scriptText = 'Office stamina counter: 12 / Evening shift active.\n'.repeat(25);
    const controlsText = 'time_slot: evening\nbackstage_pace: cozy\n'.repeat(25);
    const enrichedRequest = structuredClone(baseBuilt.request);
    const layout = semanticLayoutOfPrompt(enrichedRequest.prompt)!;
    enrichedRequest.prompt!.messages.push(
      {
        id: 'semantic.turn.narrative-frame',
        role: 'user',
        content: [{ type: 'text', text: frameText }],
        completion: 'complete',
        provenance: { blockId: 'semantic.turn.narrative-frame', origin: 'prompt' },
      },
      {
        id: 'semantic.turn.script-context',
        role: 'user',
        content: [{ type: 'text', text: scriptText }],
        completion: 'complete',
        provenance: { blockId: 'semantic.turn.script-context', origin: 'prompt' },
      },
      {
        id: 'semantic.turn.work-controls',
        role: 'user',
        content: [{ type: 'text', text: controlsText }],
        completion: 'complete',
        provenance: { blockId: 'semantic.turn.work-controls', origin: 'prompt' },
      }
    );
    layout.blocks['semantic.turn.narrative-frame'] = {
      zone: 'turnFrame',
      authority: 'reference',
      stability: 'volatile',
      category: 'turn-context',
      provenance: {
        blockId: 'semantic.turn.narrative-frame',
        origin: 'prompt',
        sourceKind: 'narrative-frame',
      },
    };
    layout.blocks['semantic.turn.script-context'] = {
      zone: 'turnFrame',
      authority: 'reference',
      stability: 'volatile',
      category: 'turn-context',
      provenance: {
        blockId: 'semantic.turn.script-context',
        origin: 'prompt',
        sourceKind: 'work-script-context',
      },
    };
    layout.blocks['semantic.turn.work-controls'] = {
      zone: 'turnFrame',
      authority: 'reference',
      stability: 'volatile',
      category: 'turn-context',
      provenance: {
        blockId: 'semantic.turn.work-controls',
        origin: 'prompt',
        sourceKind: 'work-controls',
      },
    };

    const enrichedParts = mainContextParts(baseBuilt.snapshot, enrichedRequest, 50_000)!;
    expect((enrichedParts.lore ?? 0) - (baseParts.lore ?? 0)).toBeGreaterThan(200);
    expect((enrichedParts.appInstructions ?? 0) - (baseParts.appInstructions ?? 0)).toBeGreaterThan(
      150
    );
    expect((enrichedParts.prompt ?? 0) - (baseParts.prompt ?? 0)).toBeGreaterThan(150);
    expect(enrichedParts.other ?? 0).toBeLessThan(baseParts.other ?? 50_000);
  });

  test('previewNextRequest populates preview.semantic on builtin Phēmē chat and omits it on modified legacy preset chat', async () => {
    const store = createTempStore();
    const conn = store.product.connection({
      title: 'Anthropic',
      protocol: 'anthropic-messages-v1',
      endpoint: 'https://api.anthropic.com/v1/messages',
      credentialRef: 'TEST_KEY',
      enabled: true,
    });
    const model = store.product.model({
      title: 'Claude Fable 5.2',
      connectionId: conn.id,
      modelId: 'claude-fable-5-2',
      maxOutputTokens: 8192,
      temperature: null,
      enabled: true,
    });
    applyHelperSettingsUpdate(store, {
      setting: 'global.mainModel',
      expectedRevision: modelWorkspace(store).revision,
      value: model.id,
    });

    const bot = store.product.content({
      kind: 'bot',
      title: 'Selene',
      description: 'Northern lighthouse keeper',
      text: 'Selene keeps the northern lighthouse.',
      loading: 'pinned',
      relatedIds: [],
    });
    const chat = store.createChat('Phēmē Semantic Preview Chat', { botId: bot.id });
    const previewIr = await previewNextRequest(store, chat.id, 'Begin the first scene.');
    expect(previewIr.error).toBeNull();
    expect(previewIr.caveats).not.toContain('NATIVE_EDIT_REQUEST_DEFERRED');
    expect(previewIr.semantic).toBeDefined();
    expect(previewIr.semantic!.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(previewIr.semantic!.adapter).toEqual({
      family: 'pheme',
      edition: 'v6.1.1-native',
      dialect: 'roleplay',
    });
    expect(previewIr.semantic!.creativePolicy).toEqual(defaultCreativePolicy('roleplay'));
    expect(previewIr.semantic!.zones.constitution).toBeGreaterThan(0);
    expect(previewIr.semantic!.zones.turnFrameDirectives).toBeGreaterThan(0);
    expect(previewIr.semantic!.zones.turnFrameContext).toBeGreaterThan(0);
    expect(previewIr.semantic!.zones.currentInput).toBeGreaterThan(0);
    expect(previewIr.semantic!.zones.workingMemory).toBe(0);
    expect(previewIr.semantic!.zones.immutableTranscript).toBe(0);
    expect(previewIr.semantic!.cacheBreakpoints.length).toBeGreaterThanOrEqual(1);
    expect(previewIr.semantic!.cacheBreakpoints[0]?.blockId).toBe('semantic.cache.static');
    expect(previewIr.semantic!.capabilityVersion).toBe('semantic-ir-2026-12');
    expect(
      previewIr.semantic!.diagnostics.some(
        (d) => d.code === 'ANTHROPIC_SYSTEM_BOUNDARY_ASSISTANT_INSERTED'
      )
    ).toBe(false);

    // Switch to a prose-edited Native Phēmē preset -> stays on Semantic IR with edited prose preserved!
    const editedProgram = structuredClone(
      builtinPromptTemplate('pheme')!.program as NativeCreativeProgramV1
    );
    editedProgram.constitution.welcomeMd = 'User-customized welcome line.';
    const editedPhemePreset = store.product.promptPreset({
      title: 'Edited Phēmē',
      role: 'main',
      program: editedProgram,
      values: {},
    });
    applyHelperSettingsUpdate(store, {
      setting: 'global.mainPromptPreset',
      expectedRevision: promptWorkspace(store).revision,
      value: editedPhemePreset.id,
    });
    const inspectedEditedPheme = await inspectNextRequest(store, chat.id, 'Begin the first scene.');
    expect(inspectedEditedPheme.preview.error).toBeNull();
    expect(inspectedEditedPheme.compilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(inspectedEditedPheme.preview.semantic).toBeDefined();
    expect(JSON.stringify(inspectedEditedPheme.compilation?.messages)).toContain(
      'User-customized welcome line.'
    );

    // Switch to an arbitrary third-party legacy preset -> preview.semantic is undefined
    const thirdPartyPreset = store.product.promptPreset({
      title: 'Third-Party Legacy Preset',
      role: 'main',
      program: createDefaultRisuPrompt('Third-party custom system prompt.'),
      values: {},
    });
    applyHelperSettingsUpdate(store, {
      setting: 'global.mainPromptPreset',
      expectedRevision: promptWorkspace(store).revision,
      value: thirdPartyPreset.id,
    });
    const inspectedLegacy = await inspectNextRequest(store, chat.id, 'Begin the first scene.');
    expect(inspectedLegacy.preview.error).toBeNull();
    expect(inspectedLegacy.compilation?.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(inspectedLegacy.preview.semantic).toBeUndefined();
  });
});

describe('Suite 11: Peer-Review Regressions (Batch Pin, Codex Dedup, Retained Merge, Tool Adjacency, Clone Policy, Oversize Code)', () => {
  test('P1 #1: preserves legacy risu-native-prompt-2 compilerVersion and wire SHA-256 across withContextProjection and fitFixedLoreContext on batch recovery', async () => {
    const scene1 = 'Scene 1 text before upgrade.';
    const legacyRp = legacyPhemeRpTemplate();
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        program: legacyRp.program,
        presetValues: legacyRp.values,
        history: [{ revision: 'scene-1', text: scene1 }],
        logicalHistory: [
          {
            id: 'request:scene-1',
            role: 'user',
            text: 'Walk down to the dock.',
            sourceRevision: 'scene-1',
          },
          { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        ],
        contextPlan: {
          version: 1,
          status: 'ready',
          dependencyKey: sha('dep-batch-legacy'),
          budget: { inputTokenLimit: 128_000, estimator: 'o200k_base-v1' },
          compacted: [],
          recentSourceRevisions: ['scene-1'],
          summary: null,
          estimatedInputTokens: 1200,
          summaryCalls: 0,
          usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
          error: null,
        },
      })
    );
    // Simulate a pre-PR2 submitted Phēmē batch run compiled under legacy risu-native-prompt-2
    const legacySubmitted = compileSnapshotPrompt(prepared, undefined, undefined, {
      compilerVersion: PROMPT_COMPILER_VERSION,
    });
    expect(legacySubmitted.promptCompilation!.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    const beforeBuilt = buildMainProviderRequest(legacySubmitted);
    const beforeVertexSha = sha(
      JSON.stringify(
        encodeVertex(beforeBuilt.request, 'vertex-gemini-v1', { executionMode: 'batch' }).body
      )
    );
    const beforeAnthropicSha = sha(
      JSON.stringify(encodeAnthropic({ ...beforeBuilt.request, modelId: 'claude-fable-5-2' }).body)
    );

    // During restart recovery, withContextProjection strips promptCompilation and recompiles
    const projected = withContextProjection(legacySubmitted, [], null);
    expect(projected.promptCompilation).toBeUndefined();
    expect(projected.promptCompilerVersion).toBe(PROMPT_COMPILER_VERSION);
    const fitted = fitFixedLoreContext(projected);
    const recoveredBuilt = buildMainProviderRequest(fitted);
    expect(recoveredBuilt.snapshot.promptCompilation!.compilerVersion).toBe(
      PROMPT_COMPILER_VERSION
    );

    const afterVertexSha = sha(
      JSON.stringify(
        encodeVertex(recoveredBuilt.request, 'vertex-gemini-v1', { executionMode: 'batch' }).body
      )
    );
    const afterAnthropicSha = sha(
      JSON.stringify(
        encodeAnthropic({ ...recoveredBuilt.request, modelId: 'claude-fable-5-2' }).body
      )
    );
    expect(afterVertexSha).toBe(beforeVertexSha);
    expect(afterAnthropicSha).toBe(beforeAnthropicSha);

    // Forcing semantic-ir compilerVersion on an unmigrated legacy RisuPrompt throws RisuPromptError
    expect(() =>
      compileSnapshotPrompt({
        ...prepared,
        promptCompilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      })
    ).toThrow(RisuPromptError);
  });

  test('P1 #2: Codex Semantic IR envelope omits host fields already delivered in IR zones and preserves active tool results', async () => {
    const guideCanary = 'CODEX_UNIQUE_STORY_GUIDE_CANARY_99';
    const noteCanary = 'CODEX_UNIQUE_STORY_NOTE_CANARY_88';
    const summaryCanary = 'CODEX_UNIQUE_SUMMARY_CANARY_77';
    const scene1 = 'We stood beneath the lantern arch.';
    const bot = makeBotPackage({
      id: 'bot-codex-dedup',
      name: 'Selene',
      images: [
        {
          id: 'img-1',
          title: 'selene_smile',
          description: '',
          blobHash: sha('selene_smile'),
          mime: 'image/webp',
          allowedUse: 'inline',
        },
      ],
      nativeAssets: [{ name: 'selene_smile', uri: 'embed://selene_smile', imageId: 'img-1' }],
      lore: [
        { id: 'l-pin', title: 'Pinned', text: 'Pinned lore body.', pinned: true },
        { id: 'l-cat', title: 'CatalogOnly', text: 'Unread catalog body.', pinned: false },
      ],
    });
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        bot,
        settings: { storyUi: true },
        history: [{ revision: 'scene-1', text: scene1 }],
        logicalHistory: [
          { id: 'request:scene-1', role: 'user', text: 'Enter.', sourceRevision: 'scene-1' },
          { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        ],
        contextPlan: {
          version: 1,
          status: 'ready',
          dependencyKey: sha('dep-codex'),
          budget: { inputTokenLimit: 128_000, estimator: 'o200k_base-v1' },
          compacted: [{ revision: 'scene-0', hash: sha('scene-0') }],
          recentSourceRevisions: ['scene-1'],
          summary: summaryCanary,
          estimatedInputTokens: 2000,
          summaryCalls: 1,
          usage: { modelCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0 },
          error: null,
        },
        story: {
          canonHash: sha('canon-codex'),
          notes: [
            {
              id: 'n-1',
              chatId: 'chat-pheme-test',
              atRevision: 'scene-1',
              atHash: sha(scene1),
              kind: 'author-note',
              text: noteCanary,
              declaration: { author: 'Author', text: noteCanary },
            },
          ],
        },
        storyGuide: {
          revision: 1,
          config: {
            enabled: true,
            work: 'Lighthouse',
            reference: '',
            position: '',
            followCanon: false,
            webSearch: false,
          },
          brief: {
            fingerprint: sha(guideCanary),
            text: guideCanary,
            createdAt: '2026-12-16T00:00:00Z',
            parentRevision: 'scene-1',
            configRevision: 1,
            modelTitle: 'Test',
          },
        },
        storyUiThemeChoices: {
          themes: [
            {
              id: 'theme:harbor',
              title: 'Harbor',
              description: 'Salt air palette',
              baseStyle: 'default',
            },
          ],
        },
      })
    );
    const activeToolResult: ToolEvent = {
      callId: 'active-call-1',
      name: 'knowledge.search',
      args: { query: 'CatalogOnly' },
      result: { items: [{ id: 'l-cat' }] },
      denied: false,
    };
    const built = buildMainProviderRequest(compileSnapshotPrompt(prepared), {
      results: [activeToolResult],
    });

    for (const payload of [
      buildCodexDescriptor(built.request) as Record<string, any>,
      prepareCodexNative(buildCodexNativeRequest(built.request)).descriptor as Record<string, any>,
    ]) {
      const items = payload.input as { type?: string; text?: string }[];
      const envelope = JSON.parse(items[0]!.text!);
      expect(envelope.input.catalog).toBeUndefined();
      expect(envelope.input.matchingReferences).toBeUndefined();
      expect(envelope.input.source?.storyGuide).toBeUndefined();
      expect(envelope.input.source?.imagePlacement).toBeUndefined();
      expect(envelope.input.source?.storyUi).toBeUndefined();
      expect(envelope.input.source?.risuSourceGuide).toBeUndefined();
      expect(envelope.input.source?.derivedContextGuidance).toBeUndefined();
      expect(envelope.input.source?.notes).toBeUndefined();
      expect(envelope.input.source?.contextSummary).toBeUndefined();
      expect(envelope.input.results).toEqual([activeToolResult]);

      const serializedAll = JSON.stringify(payload);
      expect(serializedAll.match(new RegExp(guideCanary, 'gu'))).toHaveLength(1);
      expect(serializedAll.match(new RegExp(noteCanary, 'gu'))).toHaveLength(1);
      expect(serializedAll.match(new RegExp(summaryCanary, 'gu'))).toHaveLength(1);
    }
  });

  test('P1 #3: retained knowledge.read slices preserve id/title/chars, sort by offset, and merge contiguous/overlapping ranges', async () => {
    const fullText = 'I did not sign.';
    const scene1 = 'We examined the contract under lamplight.';
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        history: [{ revision: 'scene-1', text: scene1 }],
        logicalHistory: [
          {
            id: 'request:scene-1',
            role: 'user',
            text: 'Read contract.',
            sourceRevision: 'scene-1',
          },
          { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        ],
        resources: [
          {
            id: 'lore-contract',
            chatId: 'chat-pheme-test',
            kind: 'lore',
            revision: 1,
            title: 'Harbor Contract',
            description: 'Signed contract details',
            text: fullText,
            loading: 'discoverable',
          },
        ],
        loreContext: {
          version: 1,
          policy: DEFAULT_LORE_CONTEXT,
          canonHash: sha('canon-merge'),
          dependencies: [],
          entries: [
            // Deliberately out-of-order + overlapping slices
            {
              id: 'lore-contract',
              revision: 1,
              hash: sha(fullText),
              title: 'Harbor Contract',
              start: 6,
              end: 15,
              text: 'not sign.',
              origin: {
                sourceRevision: 'scene-1',
                sourceHash: sha(scene1),
                runId: 'run-1',
                callId: 'read-tail',
              },
              lastUsed: 'scene-1',
            },
            {
              id: 'lore-contract',
              revision: 1,
              hash: sha(fullText),
              title: 'Harbor Contract',
              start: 2,
              end: 9,
              text: 'did not',
              origin: {
                sourceRevision: 'scene-1',
                sourceHash: sha(scene1),
                runId: 'run-1',
                callId: 'read-mid',
              },
              lastUsed: 'scene-1',
            },
            {
              id: 'lore-contract',
              revision: 1,
              hash: sha(fullText),
              title: 'Harbor Contract',
              start: 0,
              end: 6,
              text: 'I did ',
              origin: {
                sourceRevision: 'scene-1',
                sourceHash: sha(scene1),
                runId: 'run-1',
                callId: 'read-head',
              },
              lastUsed: 'scene-1',
            },
          ],
          stats: {
            retainedChars: 22,
            retainedTokens: 8,
            retainedEntries: 3,
            appendedChars: 0,
            droppedEntries: 0,
            reasons: [],
          },
        },
      })
    );
    const compiled = compileSnapshotPrompt(prepared);
    const dynamicMsg = compiled.promptCompilation!.messages.find(
      (m) => m.id === 'semantic.turn.dynamic-lore'
    )!;
    const text = messageText(dynamicMsg);
    expect(text).toContain(
      '<retained_reference id="lore-contract" title="Harbor Contract" chars="0-15">\nI did not sign.\n</retained_reference>'
    );

    const built = buildMainProviderRequest(compiled);
    const encoded = encodeVertex(built.request, 'google-gemini-v1', { executionMode: 'realtime' });
    const receipt = requestLore(
      built.snapshot,
      built.request,
      {
        role: 'main',
        connectionId: DEFAULT_MODEL.connectionId,
        protocol: 'google-gemini-v1',
        modelId: DEFAULT_MODEL.modelId,
        method: 'POST',
        url: DEFAULT_MODEL.connection.endpoint,
        headers: {},
        body: encoded.body,
        bodySha256: sha(JSON.stringify(encoded.body)),
        stablePrefixSha256: sha('stable'),
      },
      { pinned: built.input.pinnedSources ?? [] }
    );
    expect(receipt.status).toBe('complete');
    expect(
      receipt.entries.some((e) => e.id === 'lore-contract' && e.delivery !== 'unverified')
    ).toBe(true);
  });

  test('P1 #4: appendSemanticToolHistory inserts before notes/reader-preference/Block 22 so Block 22 stays immediately adjacent to currentInput', async () => {
    const scene1 = 'The harbor gate creaked open.';
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        history: [{ revision: 'scene-1', text: scene1 }],
        logicalHistory: [
          {
            id: 'request:scene-1',
            role: 'user',
            text: 'Open the gate.',
            sourceRevision: 'scene-1',
          },
          { id: 'source:scene-1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        ],
        authorNote: 'Keep the wind audible.',
        controlOverrides: { reader_preference: 'Favor crisp cadence.' },
        story: {
          canonHash: sha('canon-adj'),
          notes: [
            {
              id: 'n-adj',
              chatId: 'chat-pheme-test',
              atRevision: 'scene-1',
              atHash: sha(scene1),
              kind: 'author-note',
              text: 'Do not rush the reveal.',
              declaration: { author: 'Author', text: 'Do not rush the reveal.' },
            },
          ],
        },
        request: 'Step through the gate.',
      })
    );
    const built = buildMainProviderRequest(compileSnapshotPrompt(prepared), {
      completedToolHistory: [
        {
          callId: 'c-hist-1',
          name: 'knowledge.read',
          args: { ids: ['lore-gate'] },
          result: 'GATE_TOOL_FINDING_CANARY: Iron hinges built in 1892.',
          denied: false,
        },
      ],
    });
    const prompt = built.request.prompt!;
    expect(isSemanticProviderPrompt(prompt)).toBe(true);
    if (!isSemanticProviderPrompt(prompt)) return;

    const ids = prompt.messages.map((m) => m.id);
    const toolIdx = ids.indexOf('semantic.turn.tool-history');
    const readerIdx = ids.indexOf('native.turn.reader-preference');
    const notesIdx = ids.indexOf('semantic.turn.story-notes');
    const authorIdx = ids.indexOf('semantic.turn.author-note');
    const handoffIdx = ids.indexOf('native.turn.user-handoff');
    const currentIdx = ids.indexOf('semantic.current-input:current-input');

    expect(toolIdx).toBeGreaterThan(-1);
    expect(toolIdx).toBeLessThan(readerIdx);
    expect(readerIdx).toBeLessThan(notesIdx);
    expect(notesIdx).toBeLessThan(authorIdx);
    expect(authorIdx).toBeLessThan(handoffIdx);
    expect(currentIdx).toBe(handoffIdx + 1);

    // zoneOrder.turnFrame stays synchronized with messages[]
    const tfOrder = prompt.layout.zoneOrder?.turnFrame ?? [];
    expect(tfOrder.indexOf('semantic.turn.tool-history')).toBeLessThan(
      tfOrder.indexOf('native.turn.reader-preference')
    );
    expect(tfOrder.indexOf('semantic.turn.author-note')).toBeLessThan(
      tfOrder.indexOf('native.turn.user-handoff')
    );

    // Wire ordering on both Gemini 4 and Anthropic keeps tool-history -> handoff -> currentInput
    const geminiWire = JSON.stringify(
      encodeVertex(built.request, 'google-gemini-v1', { executionMode: 'realtime' }).body
    );
    const anthropicWire = JSON.stringify(
      encodeAnthropic({ ...built.request, modelId: 'claude-fable-5-2' }).body
    );
    for (const wire of [geminiWire, anthropicWire]) {
      const iTool = wire.indexOf('GATE_TOOL_FINDING_CANARY');
      const iHandoff = wire.indexOf('It is yours now, Phēmē.');
      const iCurrent = wire.indexOf('Step through the gate.');
      expect(iTool).toBeGreaterThan(-1);
      expect(iTool).toBeLessThan(iHandoff);
      expect(iHandoff).toBeLessThan(iCurrent);
    }
  });

  test('P2 #5: cloned program argument without explicit values still resolves chat promptControls into compiled directives', async () => {
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        controlOverrides: {
          language: 'en',
          reader_preference: 'Selene harbour cadence.',
        },
      })
    );
    const clonedProgram = structuredClone(prepared.profile!.promptPresets!.main!.program);
    const compiled = compileSnapshotPrompt(prepared, clonedProgram);
    expect(compiled.promptCompilation!.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    const compiledDump = compiled.promptCompilation!.messages.map(messageText).join('\n');
    expect(compiledDump).toContain('**Response Language — English.**');
    expect(compiledDump).toContain('Selene harbour cadence.');
  });

  test('P2 #6: measureMainContext treats SemanticPromptError with block ID suffix as Infinity instead of throwing', async () => {
    const oversizedRequest = 'A'.repeat(EXECUTION_INPUT_MAX_CHARS + 16);
    const prepared = await prepareNativeRisuRun(buildTestSnapshot({ request: 'Normal request' }));
    const oversizedSnap: RunSnapshot = {
      ...prepared,
      request: oversizedRequest,
      nativeRisuExecution: {
        ...prepared.nativeRisuExecution!,
        request: oversizedRequest,
      },
    };
    const measured = measureMainContext(oversizedSnap);
    expect(measured.estimatedInputTokens).toBe(Infinity);
  });
});

describe('Suite 12: Lossless Automatic DB Migration (RP, Novel, 19-Block OOC, Hermēneía)', () => {
  test('migrates Phēmē V6.1.1 (RP, Novel, 19-block OOC) and Hermēneía presets + workspace + combinations + chat_prompt_options losslessly', () => {
    const store = createTempStore();
    const legacyNovel = legacyPhemeNovelTemplate();
    const legacyRp = legacyPhemeRpTemplate();
    const legacyOoc = legacyPhemeOocTemplate();
    const legacyHerm = legacyHermeneiaTemplate();

    const novelSaved = store.product.promptPreset({
      title: 'Phēmē · 소설 V6.1.1 · Uimori r2',
      role: 'main',
      program: legacyNovel.program,
      values: {
        ...legacyNovel.values,
        pheme_adult_context: '1',
        pheme_initiative: '2',
        pheme_reader_preference: '잔잔한 심리 묘사 선호',
      },
    });
    const rpSaved = store.product.promptPreset({
      title: 'Phēmē · RP V6.1.1 · Uimori r2',
      role: 'main',
      program: legacyRp.program,
      values: legacyRp.values,
    });
    const oocSaved = store.product.promptPreset({
      title: legacyOoc.title,
      role: 'main',
      program: legacyOoc.program,
      values: {
        ...legacyOoc.values,
        pheme_output_language: '1',
        pheme_persona: '1',
      },
    });
    const hermSaved = store.product.promptPreset({
      title: 'Hermēneía Prompt v1.2.1',
      role: 'translation',
      program: legacyHerm.program,
      values: {
        hermeneia_context_integrity: '1',
        hermeneia_adult_fiction_context: '1',
      },
    });
    const thirdParty = store.product.promptPreset({
      title: 'Old Phēmē V5.6.0 Archive',
      role: 'main',
      program: createDefaultRisuPrompt('Legacy 37-block V5.6.0 content'),
      values: {},
    });

    // Apply legacyNovel & legacyHerm to workspace, save a combination, and save per-chat options (including explicit false reset of adult_context!)
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'main',
      presetId: novelSaved.id,
    });
    applyWorkspacePromptPreset(store, {
      expectedRevision: promptWorkspace(store).revision,
      role: 'translation',
      presetId: hermSaved.id,
    });

    const savedCombo = store.product.promptCombination({
      title: '느와르 미스터리 조합',
      role: 'main',
      values: {
        ...novelSaved.values,
        pheme_genre_noir_crime: '1',
        pheme_genre_mystery: '1',
        pheme_register: '1',
      },
      workspaceRevision: promptWorkspace(store).revision,
    });

    const bot = store.product.content({
      kind: 'bot',
      title: '등대지기 셀레네',
      description: '북쪽 등대',
      text: '셀레네는 등대를 지킨다.',
      loading: 'pinned',
      relatedIds: [],
    });
    const chat = store.createChat('마이그레이션 검증 채팅', { botId: bot.id });
    const chatOptions = new ChatOptionsStore(store);
    const beforeOptState = chatOptions.get(chat.id);
    // Explicitly turn adult_context OFF ('0') in this chat even though preset default is ON ('1'), plus custom language!
    chatOptions.fixed(
      chat.id,
      {
        operationId: 'mig-fix-1',
        expectedRevision: beforeOptState.revision,
        binding: beforeOptState.binding,
        values: {
          pheme_adult_context: '0',
          pheme_output_language: '5',
          pheme_custom_language: '고전 문어체',
        },
      },
      'req-mig-1'
    );
    const afterFixBeforeMig = chatOptions.get(chat.id);
    chatOptions.stage(
      chat.id,
      {
        operationId: 'mig-oneoff-1',
        expectedRevision: afterFixBeforeMig.revision,
        binding: afterFixBeforeMig.binding,
        values: {
          pheme_pacing: '3',
        },
      },
      'req-mig-2'
    );

    // Run migration!
    migrateLegacyNativePresets(store);

    // 1. All 4 target presets upgraded to Native formats with revision + 1; 3rd-party untouched!
    const migNovel = store.product.stored('prompt-preset', novelSaved.id);
    const migRp = store.product.stored('prompt-preset', rpSaved.id);
    const migOoc = store.product.stored('prompt-preset', oocSaved.id);
    const migHerm = store.product.stored('prompt-preset', hermSaved.id);
    const migThird = store.product.stored('prompt-preset', thirdParty.id);

    expect(migNovel.revision).toBe(novelSaved.revision + 1);
    expect(isNativeCreativeProgram(migNovel.program)).toBe(true);
    expect(migNovel.values?.adult_context).toBe(true);
    expect(migNovel.values?.initiative).toBe('proactive');
    expect(migNovel.values?.reader_preference).toBe('잔잔한 심리 묘사 선호');

    expect(migRp.revision).toBe(rpSaved.revision + 1);
    expect(isNativeCreativeProgram(migRp.program)).toBe(true);

    expect(migOoc.revision).toBe(oocSaved.revision + 1);
    expect(isNativeCreativeProgram(migOoc.program)).toBe(true);
    const oocProg = migOoc.program as NativeCreativeProgramV1;
    expect(oocProg.constitution.modeContractMd).toContain('family="ooc"');
    expect(migOoc.values?.language).toBe('en');
    expect(migOoc.values?.persona_unused).toBe(true);

    expect(migHerm.revision).toBe(hermSaved.revision + 1);
    expect(isNativeTranslationProgram(migHerm.program)).toBe(true);
    expect(migHerm.values).toEqual({
      context_integrity: true,
      adult_context: true,
    });
    expect(extractNativeHermeneiaProgram(legacyHerm.program)?.origin?.family).toBe('hermeneia');

    expect(migThird.revision).toBe(thirdParty.revision);
    expect(isNativeCreativeProgram(migThird.program)).toBe(false);

    // 2. Workspace, saved combination, and per-chat fixed + one-off options all migrated with ZERO conflicts!
    const wsAfter = promptWorkspace(store);
    expect(wsAfter.main.presetId).toBe(migNovel.id);
    expect(isNativeCreativeProgram(wsAfter.main.program)).toBe(true);
    expect(wsAfter.translation.presetId).toBe(migHerm.id);
    expect(isNativeTranslationProgram(wsAfter.translation.program)).toBe(true);

    const comboAfter = store.product.stored('prompt-combination', savedCombo.id);
    expect(comboAfter.revision).toBe(savedCombo.revision + 1);
    expect(comboAfter.values.register).toBe('contemporary_literary');
    expect(comboAfter.values.genres).toBe(JSON.stringify(['mystery', 'noir_crime']));

    const chatOptsAfter = chatOptions.get(chat.id);
    expect(chatOptsAfter.conflicts).toEqual([]);
    // Explicit false reset preserved (NOT silently reverted to preset's true default)!
    expect(chatOptsAfter.fixedValues.adult_context).toBe(false);
    expect(chatOptsAfter.fixedValues.language).toBe(encodeSelectCustomPromptValue('고전 문어체'));
    expect(chatOptsAfter.pending[0]?.values.pacing).toBe('rapid_advance');

    // 3. Idempotent second run changes nothing!
    migrateLegacyNativePresets(store);
    expect(store.product.stored('prompt-preset', novelSaved.id).revision).toBe(migNovel.revision);
    expect(store.product.stored('prompt-preset', hermSaved.id).revision).toBe(migHerm.revision);
  });
});
