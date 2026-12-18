import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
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
  computeNormalizedRisuPresetHash,
  PHEME_V611_BLOCK_IDS,
  resolvePhemeAdapter,
  resolveWritingEngine,
  VERIFIED_PHEME_V611_HASHES,
} from '../core/creative-preset.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { AUTHOR_NOTE_GUIDANCE, type AuthorNote } from '../core/notes.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { compiledPackages } from '../core/package-context.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { buildMainInput, resolveWriterImagePlacement } from '../core/provider.js';
import { NATIVE_HOST_CONTEXT_ID } from '../core/provider-messages.js';
import { isSemanticProviderPrompt, semanticLayoutOfPrompt } from '../core/provider-prompt.js';
import type { RisuContent } from '../core/risu-content.js';
import {
  PROMPT_COMPILER_VERSION,
  RisuPromptError,
  validateEditableRisuPrompt,
  type PromptValue,
  type RisuPrompt,
} from '../core/risu-prompt.js';
import {
  SEMANTIC_DYNAMIC_HOST_CONTEXT_ID,
  SEMANTIC_PROMPT_IR_VERSION,
  SEMANTIC_STATIC_HOST_CONTEXT_ID,
} from '../core/semantic-prompt-ir.js';
import type { ProviderRequest } from '../core/transport.js';
import type { RunSnapshot, ToolEvent } from '../core/types.js';
import { ValidationError } from '../core/validation-error.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import {
  buildMainProviderRequest,
  measureProviderRequest,
} from '../server/execution/main-request.js';
import { requestLore } from '../server/execution/request-lore.js';
import { inspectNextRequest, previewNextRequest } from '../server/execution/request-preview.js';
import { requestReceipt } from '../server/execution/request-receipt.js';
import { applyHelperSettingsUpdate } from '../server/helper/helper-settings-tools.js';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import { compilePhemeToSemanticIr } from '../server/library/pheme-semantic-adapter.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import { modelWorkspace, promptWorkspace } from '../server/library/prompt-workspace.js';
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
    program?: RisuPrompt;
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

describe('Suite 1: Hash Verification & Drift Guard', () => {
  test('verifies bundled Phēmē RP & Novel hashes, historical fe14a0d1 hashes, benign renames, and rejects tampering', () => {
    const rp = builtinPromptTemplate('pheme')!;
    const novel = builtinPromptTemplate('pheme-novel')!;

    // (a) Bundled templates match VERIFIED_PHEME_V611_HASHES and resolve to v6.1.1
    const rpHash = computeNormalizedRisuPresetHash(rp.program);
    const novelHash = computeNormalizedRisuPresetHash(novel.program);
    expect(VERIFIED_PHEME_V611_HASHES.has(rpHash)).toBe(true);
    expect(VERIFIED_PHEME_V611_HASHES.has(novelHash)).toBe(true);

    expect(resolvePhemeAdapter(rp.program)).toEqual({
      family: 'pheme',
      edition: 'v6.1.1',
      dialect: 'roleplay',
      revisionTag: 'v6.1.1-5dcf87f7',
      normalizedHash: rpHash,
      verifiedBuiltin: true,
    });
    expect(resolvePhemeAdapter(novel.program)).toEqual({
      family: 'pheme',
      edition: 'v6.1.1',
      dialect: 'novel',
      revisionTag: 'v6.1.1-5dcf87f7',
      normalizedHash: novelHash,
      verifiedBuiltin: true,
    });

    // (b) Historical fe14a0d1 hashes remain registered in allowlist
    expect(
      VERIFIED_PHEME_V611_HASHES.get(
        '43b04fa90955c83b3d909d335f8e3beafcd45495716c442711e4fa145aca3fc2'
      )
    ).toEqual({
      family: 'pheme',
      edition: 'v6.1.1',
      dialect: 'roleplay',
      revisionTag: 'v6.1.1-fe14a0d1',
    });
    expect(
      VERIFIED_PHEME_V611_HASHES.get(
        '3434c26600a6fd948226b6101fbe3ed5f7a821b92dc09c31ec56d521a2b04458'
      )
    ).toEqual({
      family: 'pheme',
      edition: 'v6.1.1',
      dialect: 'novel',
      revisionTag: 'v6.1.1-fe14a0d1',
    });

    // (c) Renaming preset.name (syncNativeName: true) and toggling execution.storySubmission still match
    const renamedWithSubmit = structuredClone(rp.program);
    renamedWithSubmit.nativeRisuPreset.preset.name = '내 커스텀 복제 페메 RP';
    renamedWithSubmit.execution = { storySubmission: true };
    const matchedRenamed = resolvePhemeAdapter(renamedWithSubmit);
    expect(matchedRenamed?.dialect).toBe('roleplay');
    expect(matchedRenamed?.normalizedHash).toBe(rpHash);
    expect(classifyCreativePreset(renamedWithSubmit).kind).toBe('pheme-builtin');

    // (d) Benign prose/toggle/variable edits preserve the Phēmē V6.1.1 structural skeleton
    // (stay on Semantic IR with verifiedBuiltin: false so user edits never fall off a 4-hash cliff)
    const benignEdits: (() => RisuPrompt)[] = [
      // Block 1 text 1-char edit
      () => {
        const p = structuredClone(rp.program);
        const tpl = p.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
        tpl[0]!.text = `${String(tpl[0]!.text)} `;
        return p;
      },
      // Block 21 text 1-char edit
      () => {
        const p = structuredClone(rp.program);
        const tpl = p.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
        tpl[20]!.text = String(tpl[20]!.text).replace('current_response', 'current_turn');
        return p;
      },
      // customPromptTemplateToggle edit
      () => {
        const p = structuredClone(rp.program);
        p.nativeRisuPreset.preset.customPromptTemplateToggle = `${String(p.nativeRisuPreset.preset.customPromptTemplateToggle)}\nextra_toggle=추가`;
        return p;
      },
      // templateDefaultVariables edit
      () => {
        const p = structuredClone(rp.program);
        p.nativeRisuPreset.preset.templateDefaultVariables = `${String(p.nativeRisuPreset.preset.templateDefaultVariables)}\nfoo=bar`;
        return p;
      },
    ];

    for (const mutate of benignEdits) {
      const edited = validateEditableRisuPrompt(mutate());
      const adapter = resolvePhemeAdapter(edited);
      expect(adapter).toBeDefined();
      expect(adapter?.verifiedBuiltin).toBe(false);
      expect(adapter?.revisionTag).toBe('v6.1.1-custom');
      expect(adapter?.dialect).toBe('roleplay');
      expect(classifyCreativePreset(edited).kind).toBe('pheme-builtin');
    }

    // (e) Structural tampering or unsupported preset features still fall back safely to legacy-risu
    const structuralTampering: (() => RisuPrompt)[] = [
      // promptSettings.assistantPrefill edit
      () => {
        const p = structuredClone(rp.program);
        (p.nativeRisuPreset.preset.promptSettings as Record<string, unknown>).assistantPrefill =
          'Prefill:';
        return p;
      },
      // regex edit
      () => {
        const p = structuredClone(rp.program);
        p.nativeRisuPreset.preset.regex = [{ type: 'editoutput', in: 'a', out: 'b' }];
        return p;
      },
      // reordered blocks
      () => {
        const p = structuredClone(rp.program);
        const tpl = p.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
        [tpl[0], tpl[1]] = [tpl[1]!, tpl[0]!];
        return p;
      },
      // renamed block ID
      () => {
        const p = structuredClone(rp.program);
        const tpl = p.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
        tpl[0]!.id = 'pheme-v6-welcome-custom';
        return p;
      },
    ];

    for (const mutate of structuralTampering) {
      const tampered = validateEditableRisuPrompt(mutate());
      expect(resolvePhemeAdapter(tampered)).toBeUndefined();
      expect(classifyCreativePreset(tampered).kind).toBe('legacy-risu');
    }

    // Explicit semantic-ir override on an unverified preset throws PROMPT_UNSUPPORTED_SEMANTIC_PROGRAM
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

describe('Suite 3: CBS Toggle Semantic Equivalence (RP & Novel)', () => {
  test.each<{
    name: string;
    dialect: 'pheme' | 'pheme-novel';
    overrides: Record<string, PromptValue>;
  }>([
    {
      name: 'RP rich toggles (custom language, persona unused, context guard off, adult, flipped frame/authorship/authority, deep POV + focus, register, style ref, genres + size scenario + custom genre, emphasis, initiative, pacing, density, custom length, reader preference)',
      dialect: 'pheme' as const,
      overrides: {
        pheme_output_language: '5',
        pheme_custom_language: 'Korean prose with Latin inscriptions',
        pheme_persona: '1',
        pheme_context_guard: '1',
        pheme_adult_context: '1',
        pheme_rp_frame: '1',
        pheme_rp_authorship: '1',
        pheme_rp_authority: '1',
        pheme_viewpoint: '4',
        pheme_focus_character: 'Selene',
        pheme_register: '8',
        pheme_style_reference: 'Crisp maritime melancholy.',
        pheme_genre_mystery: '1',
        pheme_genre_size: '1',
        pheme_size_scenario: '2',
        pheme_custom_genre: 'Coastal Clockwork',
        pheme_emphasis_dialogue: '1',
        pheme_emphasis_monologue: '1',
        pheme_emphasis_charm: '1',
        pheme_initiative: '2',
        pheme_pacing: '2',
        pheme_density: '2',
        pheme_rp_length: '4',
        pheme_custom_length: '900',
        pheme_reader_preference: 'Prefer quiet subtext over loud exposition.',
      } satisfies Record<string, PromptValue>,
    },
    {
      name: 'Novel rich toggles (English, persona included, context guard on, character frame, reserved authorship, attempt authority, 3rd-limited + focus, unreliable narrator, literary register, multiple genres, novel length)',
      dialect: 'pheme-novel' as const,
      overrides: {
        pheme_output_language: '1',
        pheme_persona: '0',
        pheme_context_guard: '0',
        pheme_novel_frame: '1',
        pheme_novel_authorship: '1',
        pheme_novel_authority: '1',
        pheme_viewpoint: '3',
        pheme_focus_character: 'Captain Orin',
        pheme_unreliable_narrator: '1',
        pheme_register: '1',
        pheme_genre_historical_drama: '1',
        pheme_genre_psychological: '1',
        pheme_initiative: '1',
        pheme_pacing: '1',
        pheme_density: '1',
        pheme_novel_length: '3',
        pheme_reader_preference: 'Slow burn with crisp sensory anchors.',
      } satisfies Record<string, PromptValue>,
    },
  ])('$name matches legacy CBS clauses block-for-block', async ({ dialect, overrides }) => {
    const bot = makeBotPackage({ phi: 'Global maritime atmosphere guidance.' });
    const persona = makePersonaPackage();
    const base = buildTestSnapshot({
      dialect,
      bot,
      persona,
      authorNote: 'Keep the fog bell audible in the background.',
      controlOverrides: overrides,
    });
    const prepared = await prepareNativeRisuRun(base);
    const legacy = compileSnapshotPrompt(prepared, undefined, undefined, {
      compilerVersion: PROMPT_COMPILER_VERSION,
    });
    const semantic = compileSnapshotPrompt(prepared);

    expect(legacy.promptCompilation?.compilerVersion).toBe(PROMPT_COMPILER_VERSION);
    expect(semantic.promptCompilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);

    const legacyByIndex = new Map(
      legacy.promptCompilation!.messages.map((m) => [m.provenance.blockId, messageText(m)])
    );
    const semanticById = new Map(
      semantic.promptCompilation!.messages.map((m) => [m.id, messageText(m)])
    );

    // Blocks 1–6 (Constitution), 7–8 (Persona & Character/Setting), 17–19 (Global, Reader, Author), 21 (Controls)
    const pairs: [string, string][] = [
      ['risu-block-1', 'pheme-v6-welcome'],
      ['risu-block-2', 'pheme-v6-context-contract'],
      ['risu-block-3', 'pheme-v6-mode-contract'],
      ['risu-block-4', 'pheme-v6-character-engine'],
      ['risu-block-5', 'pheme-v6-authorship-viewpoint'],
      ['risu-block-6', 'pheme-v6-prose-world'],
      ['risu-block-7', 'pheme-v3-persona-slot'],
      ['risu-block-8', 'pheme-v3-character-setting-slot'],
      ['risu-block-17', 'pheme-v3-global-note'],
      ['risu-block-18', 'pheme-v3-reader-context'],
      ['risu-block-19', 'pheme-v3-author-note'],
      ['risu-block-21', 'pheme-v6-active-response-controls'],
    ];
    for (const [legacyBlockId, semanticBlockId] of pairs) {
      expect(semanticById.get(semanticBlockId)?.trim()).toBe(
        legacyByIndex.get(legacyBlockId)?.trim()
      );
    }

    if (overrides.pheme_persona === '1') {
      // Persona stays in canon for cache stability while directive declares Persona Use — Unused.
      expect(semantic.promptCompilation!.layout!.blocks['pheme-v3-persona-slot']?.zone).toBe(
        'canon'
      );
      expect(semanticById.get('pheme-v3-persona-slot')).toContain('<persona_reference');
      expect(semanticById.get('pheme-v6-active-response-controls')).toContain(
        'Persona Use — Unused.'
      );
      expect(semantic.promptCompilation!.meta?.personaUse).toBe('unused');
    }
    if (overrides.pheme_context_guard === '1') {
      expect(semanticById.get('pheme-v6-context-contract')).not.toContain('### Context Integrity');
      expect(semantic.promptCompilation!.meta?.contextGuard).toBe(false);
    } else {
      expect(semanticById.get('pheme-v6-context-contract')).toContain('### Context Integrity');
      expect(semantic.promptCompilation!.meta?.contextGuard).toBe(true);
    }
  });

  test('evaluates all 6 output language options identically to legacy', async () => {
    const languageCanaries = [
      '응답 언어 — 한국어.',
      'Response Language — English.',
      '応答言語 — 日本語。',
      '回应语言 — 简体中文。',
      '回應語言 — 繁體中文。',
      'Response Language — Custom: Classical Latin.',
    ];
    for (let lang = 0; lang <= 5; lang++) {
      const prepared = await prepareNativeRisuRun(
        buildTestSnapshot({
          controlOverrides: {
            pheme_output_language: String(lang),
            ...(lang === 5 ? { pheme_custom_language: 'Classical Latin' } : {}),
          },
        })
      );
      const semantic = compileSnapshotPrompt(prepared);
      const controlsMsg = semantic.promptCompilation!.messages.find(
        (m) => m.id === 'pheme-v6-active-response-controls'
      )!;
      expect(messageText(controlsMsg)).toContain(languageCanaries[lang]);
    }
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
          pheme_reader_preference: 'Favor crisp imagery.',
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
    const handoffIdx = prompt.messages.findIndex((m) => m.id === 'pheme-v6-user-handoff');
    const currentIdx = prompt.messages.findIndex(
      (m) => m.id === 'pheme-v3-current-input-slot:current-input'
    );
    expect(handoffIdx).toBeGreaterThan(-1);
    expect(currentIdx).toBe(handoffIdx + 1);
    expect(prompt.messages[handoffIdx]!.role).toBe('user');
    expect(messageText(prompt.messages[handoffIdx]!)).toBe(
      'It is yours now, Phēmē.\n\nYour judgment and craft are trusted.\nI love you.'
    );
    if (isSemanticProviderPrompt(prompt)) {
      expect(prompt.layout.blocks['pheme-v6-user-handoff']).toMatchObject({
        zone: 'turnFrame',
        turnFrameSlot: 'context',
        authority: 'author-direction',
      });
    }

    // (c) Block 2 references only tags present in the compiled prompt
    const contractMsg = prompt.messages.find((m) => m.id === 'pheme-v6-context-contract')!;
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
    expect(summaryMsg.id).toBe('pheme-v3-past-summary-slot');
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
        pheme_reader_preference: 'Reader preference: dry humor welcome.',
      },
    });
    const prepared = await prepareNativeRisuRun(base);
    const compiled = compileSnapshotPrompt(prepared);
    const msgs = compiled.promptCompilation!.messages;

    const ids = msgs.map((m) => m.id);
    const readerIdx = ids.indexOf('pheme-v3-reader-context');
    const globalIdx = ids.indexOf('pheme-v3-global-note');
    const storyNotesIdx = ids.indexOf('semantic.turn.story-notes');
    const authorNoteIdx = ids.indexOf('pheme-v3-author-note');
    const handoffIdx = ids.indexOf('pheme-v6-user-handoff');
    const currentIdx = ids.indexOf('pheme-v3-current-input-slot:current-input');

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

    // Excluding PHI (with botAssets: false) omits pheme-v3-global-note cleanly
    const excludedBase = buildTestSnapshot({
      bot,
      authorNote: 'Author steering: keep tension taut.',
      story: { canonHash: sha('story-canon'), notes },
      settings: { botAssets: false, excludedAssetGuidanceIds: [assetGuidancePhiId(bot.id)] },
      controlOverrides: {
        pheme_reader_preference: 'Reader preference: dry humor welcome.',
      },
    });
    const excludedPrepared = await prepareNativeRisuRun(excludedBase);
    const excludedCompiled = compileSnapshotPrompt(excludedPrepared);
    expect(
      excludedCompiled.promptCompilation!.messages.some((m) => m.id === 'pheme-v3-global-note')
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

    const staticLoreMsg = comp.messages.find((m) => m.id === 'pheme-v3-lorebook-slot')!;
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
      'pheme-v3-previous-context-slot:request:scene-1',
      'pheme-v3-previous-context-slot:source:scene-1',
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

describe('Suite 8: resolveWritingEngine() Activation & Lossless Fallback Matrix', () => {
  test('returns exact fallback reason for all 9 legacy conditions and makes prepareNativeRisuRequest a no-op on IR', async () => {
    const rp = builtinPromptTemplate('pheme')!.program;
    const preparedBase = await prepareNativeRisuRun(buildTestSnapshot());
    const basePackages = compiledPackages(preparedBase, 'main');
    const baseInput = buildMainInput(preparedBase, [], basePackages);

    // Baseline activates semantic-ir
    expect(resolveWritingEngine(preparedBase, rp, basePackages, baseInput).engine).toBe(
      'semantic-ir'
    );

    // 1. explicit-compiler-override
    expect(
      resolveWritingEngine(preparedBase, rp, basePackages, baseInput, {
        compilerVersion: PROMPT_COMPILER_VERSION,
      })
    ).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'explicit-compiler-override',
    });

    // 2. Prose-edited Phēmē stays on semantic-ir (structural skeleton intact, verifiedBuiltin: false),
    //    while structurally altered Phēmē & arbitrary custom presets fall back to legacy-risu.
    const editedPheme = structuredClone(rp);
    (editedPheme.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[])[0]!.text =
      'Modified welcome.';
    const editedDecision = resolveWritingEngine(preparedBase, editedPheme, basePackages, baseInput);
    expect(editedDecision.engine).toBe('semantic-ir');
    if (editedDecision.engine === 'semantic-ir') {
      expect(editedDecision.adapter?.verifiedBuiltin).toBe(false);
      expect(editedDecision.adapter?.revisionTag).toBe('v6.1.1-custom');
    }
    const structurallyBrokenPheme = structuredClone(rp);
    (
      structurallyBrokenPheme.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[]
    )[0]!.id = 'pheme-custom-renamed';
    expect(
      resolveWritingEngine(preparedBase, structurallyBrokenPheme, basePackages, baseInput)
    ).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'unverified-preset-program',
    });
    const customPreset = createDefaultRisuPrompt('Custom preset');
    expect(resolveWritingEngine(preparedBase, customPreset, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'unverified-preset-program',
    });

    // 3. native-preset-cbs-pending
    const unprepared = buildTestSnapshot();
    expect(resolveWritingEngine(unprepared, rp, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'native-preset-cbs-pending',
    });

    // 4. promptCacheOptimizePrompt: false stays on semantic-ir (preserves creative policy) while omitting cachePlan anchors
    const optOff = {
      ...preparedBase,
      settings: { ...preparedBase.settings, promptCacheOptimizePrompt: false },
    };
    expect(resolveWritingEngine(optOff, rp, basePackages, baseInput).engine).toBe('semantic-ir');
    const optOffCompiled = compileSnapshotPrompt(optOff, rp);
    expect(optOffCompiled.promptCompilation?.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(optOffCompiled.promptCompilation?.cachePlan ?? []).toEqual([]);

    // 5. promptCacheIsolateDynamicLore: false stays on semantic-ir while keeping dynamic pinned lore in canon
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

    // 6. native-lua-trigger-present
    const luaBot = makeBotPackage({
      triggers: [
        {
          comment: 'Lua Hook',
          type: 'start',
          conditions: [],
          effect: [{ type: 'triggerlua', code: 'function onStart() end' }],
        },
      ],
    });
    const luaSnap = {
      ...preparedBase,
      profile: {
        ...preparedBase.profile!,
        packages: [luaBot],
        packageAttachments: [{ id: luaBot.id, revision: luaBot.revision, role: 'bot' as const }],
      },
    };
    expect(resolveWritingEngine(luaSnap, rp, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'native-lua-trigger-present',
    });

    // 7. native-edit-request-trigger-present
    const editReqBot = makeBotPackage({
      triggers: [
        {
          comment: 'EditRequest Script',
          type: 'editRequest',
          conditions: [],
          effect: [{ type: 'setvar', var: 'flag', value: '1' }],
        },
      ],
    });
    const editReqSnap = {
      ...preparedBase,
      profile: {
        ...preparedBase.profile!,
        packages: [editReqBot],
        packageAttachments: [
          { id: editReqBot.id, revision: editReqBot.revision, role: 'bot' as const },
        ],
      },
    };
    expect(resolveWritingEngine(editReqSnap, rp, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'native-edit-request-trigger-present',
    });

    // 8. native-positioned-lore-present
    const positionedBot = makeBotPackage({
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
    const posPrepared = await prepareNativeRisuRun(buildTestSnapshot({ bot: positionedBot }));
    const posPkgs = compiledPackages(posPrepared, 'main');
    const posInput = buildMainInput(posPrepared, [], posPkgs);
    expect(resolveWritingEngine(posPrepared, rp, posPkgs, posInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'native-positioned-lore-present',
    });

    // 9. current-input-omitted-by-native-script
    const omittedInputSnap: RunSnapshot = {
      ...preparedBase,
      nativeRisuExecution: {
        ...preparedBase.nativeRisuExecution!,
        requestPresent: false,
      },
    };
    expect(resolveWritingEngine(omittedInputSnap, rp, basePackages, baseInput)).toEqual({
      engine: 'legacy-risu',
      compilerVersion: PROMPT_COMPILER_VERSION,
      reason: 'current-input-omitted-by-native-script',
    });

    // prepareNativeRisuRequest is a clean no-op on uimori-semantic-ir-1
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
          pheme_pacing: opts.pacing,
          pheme_viewpoint: opts.viewpoint,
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
            baseStyle: 'blue-archive',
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
      edition: 'v6.1.1',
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

    // Switch to a prose-edited Phēmē preset -> stays on Semantic IR with edited prose preserved!
    const editedProgram = structuredClone(builtinPromptTemplate('pheme')!.program);
    (editedProgram.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[])[0]!.text =
      'User-customized welcome line.';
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
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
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

    // Pinned semantic-ir version still falls back cleanly to legacy when non-semantic Risu script hooks trigger (never throws PROMPT_INVALID_COMPILED)
    const fallbackWithSemanticPin = compileSnapshotPrompt({
      ...prepared,
      promptCompilerVersion: SEMANTIC_PROMPT_IR_VERSION,
      nativeRisuExecution: {
        ...(prepared.nativeRisuExecution ?? {
          messages: [],
          variables: {},
        }),
        requestPresent: false,
      } as RunSnapshot['nativeRisuExecution'],
    });
    expect(fallbackWithSemanticPin.promptCompilation!.compilerVersion).toBe(
      PROMPT_COMPILER_VERSION
    );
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
        controlOverrides: { pheme_reader_preference: 'Favor crisp cadence.' },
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
    const readerIdx = ids.indexOf('pheme-v3-reader-context');
    const notesIdx = ids.indexOf('semantic.turn.story-notes');
    const authorIdx = ids.indexOf('pheme-v3-author-note');
    const handoffIdx = ids.indexOf('pheme-v6-user-handoff');
    const currentIdx = ids.indexOf('pheme-v3-current-input-slot:current-input');

    expect(toolIdx).toBeGreaterThan(-1);
    expect(toolIdx).toBeLessThan(readerIdx);
    expect(readerIdx).toBeLessThan(notesIdx);
    expect(notesIdx).toBeLessThan(authorIdx);
    expect(authorIdx).toBeLessThan(handoffIdx);
    expect(currentIdx).toBe(handoffIdx + 1);

    // zoneOrder.turnFrame stays synchronized with messages[]
    const tfOrder = prompt.layout.zoneOrder?.turnFrame ?? [];
    expect(tfOrder.indexOf('semantic.turn.tool-history')).toBeLessThan(
      tfOrder.indexOf('pheme-v3-reader-context')
    );
    expect(tfOrder.indexOf('pheme-v3-author-note')).toBeLessThan(
      tfOrder.indexOf('pheme-v6-user-handoff')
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

  test('P2 #5: cloned program argument without explicit values still resolves chat promptControls into creativePolicy', async () => {
    const prepared = await prepareNativeRisuRun(
      buildTestSnapshot({
        controlOverrides: {
          pheme_viewpoint: '4',
          pheme_focus_character: 'Selene',
        },
      })
    );
    const clonedProgram = structuredClone(prepared.profile!.promptPresets!.main!.program);
    const compiled = compileSnapshotPrompt(prepared, clonedProgram);
    expect(compiled.promptCompilation!.compilerVersion).toBe(SEMANTIC_PROMPT_IR_VERSION);
    expect(compiled.promptCompilation!.meta?.creativePolicy?.perspective).toEqual({
      person: 'third',
      distance: 'deep',
      focalCharacterName: 'Selene',
      unreliableNarrator: false,
    });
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

describe('Adapter Block ID contract check', () => {
  test('PHEME_V611_BLOCK_IDS stays 1:1 with both builtin Phēmē templates', () => {
    for (const id of ['pheme', 'pheme-novel'] as const) {
      const template = builtinPromptTemplate(id)!;
      const blocks = template.program.nativeRisuPreset.preset.promptTemplate as { id: string }[];
      expect(blocks.map((block) => block.id)).toEqual([...PHEME_V611_BLOCK_IDS]);
    }
    expect(typeof compilePhemeToSemanticIr).toBe('function');
  });
});
