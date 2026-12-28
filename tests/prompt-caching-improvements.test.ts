import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import {
  compileTranslationPrompt,
  isTranslationContextDelivered,
  parseStructuredTranslation,
  translationInput,
  translationPromptContext,
  type SourceTimeContext,
} from '../core/auxiliary.js';
import { contextBudgetForModel } from '../core/context-budget.js';
import {
  codexIllustrationPromptRequest,
  illustrationPromptContinuationRequest,
  illustrationPromptRequest,
  novelAIIllustrationPromptRequest,
  sceneCharacterProfile,
  type IllustrationCharacterProfile,
  type IllustrationScene,
} from '../core/illustration.js';
import { ILLUSTRATION_PROMPT_PROFILE_THRESHOLD } from '../core/illustration-profiles.js';
import { storyboardRequest } from '../core/illustration-storyboard.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import {
  helperGenerationFromModel,
  lowEffortGenerationFromModel,
  mainGenerationFromModel,
  modelCapability,
  promptCapabilities,
  validateModelOptions,
} from '../core/model-capabilities.js';
import { modelRequestFields } from '../core/model-request-fields.js';
import { modelAuthorNotes } from '../core/notes.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { createDefaultRisuPrompt } from '../core/prompt-defaults.js';
import { providerCacheBoundaries } from '../core/provider-cache-diagnostics.js';
import { withNativeHostContext } from '../core/provider-messages.js';
import { providerPromptFromCompilation } from '../core/provider-prompt.js';
import type { Json, ProviderRequest } from '../core/transport.js';
import type { Run, RunSnapshot, Source } from '../core/types.js';
import { prepareStoryUiTranslation } from '#story-ui';
import { builtinPromptTemplate } from '../server/library/builtin-prompts.js';
import {
  applyTranslationPartialContinuation,
  TRANSLATION_READ_TOOLS,
} from '../server/library/product-auxiliary.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { planInputContext, seedContextPlan } from '../server/story/context-planning.js';
import { freezeLoreContext } from '../server/story/lore-context.js';
import { retainCompletedLore } from '../server/story/lore-retention-state.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { chatWithSource, completedSource, createTestStore } from './fixtures/story.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function makeHttpModel(
  protocol: 'anthropic-messages-v1' | 'openai-responses-v1' | 'google-gemini-v1',
  modelId: string,
  overrides: Partial<ModelSnapshot> = {}
): ModelSnapshot {
  return {
    id: `m-${modelId}`,
    revision: 1,
    title: modelId,
    connectionId: `c-${protocol}`,
    modelId,
    maxOutputTokens: 16_384,
    temperature: null,
    ...overrides,
    connection: {
      id: `c-${protocol}`,
      revision: 1,
      title: protocol,
      protocol,
      endpoint:
        protocol === 'anthropic-messages-v1'
          ? 'https://api.anthropic.com'
          : protocol === 'openai-responses-v1'
            ? 'https://api.openai.com/v1'
            : 'https://generativelanguage.googleapis.com/v1beta',
      credentialRef: 'KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

function buildTranslationWireRequest(options: {
  model: ModelSnapshot;
  snapshot: RunSnapshot;
  sourceId: string;
  sourceText: string;
  previousSources?: { revision: string; text: string }[];
  translationsCount?: number;
  mode?: 'full' | 'source-only';
  structuredOutput?: boolean;
  protectStoryUiAndMedia?: boolean;
}): ProviderRequest {
  const mode = options.mode ?? 'full';
  const preset = options.snapshot.profile?.promptPresets?.translation;
  const context: SourceTimeContext = {
    revision: `${options.snapshot.chatId}@1`,
    bot: { id: 'bot-1', revision: 1, text: 'Selene is an archivist at the drowned lighthouse.' },
    persona: { id: 'persona-1', revision: 1, text: 'Reader companion.' },
    references: [],
    scene:
      'Use the supplied source blocks and source-time references; later revisions are excluded.',
    previousSources: options.previousSources ?? [],
    instructionRevision: preset
      ? `prompt:${preset.id}@${preset.revision}`
      : 'default-translation-1',
    modelPresetRevision: `${options.model.id}@${options.model.revision}`,
    translationGuide: {
      botId: 'bot-1',
      botTitle: 'Selene',
      botRevision: 1,
      instructions: 'Keep Selene calm and formal.',
      terms: [{ source: 'Selene', target: '셀레네' }],
    },
  };
  let effectiveText = options.sourceText;
  const protectedResult = options.protectStoryUiAndMedia
    ? prepareStoryUiTranslation(options.sourceText, { protectMedia: true })
    : undefined;
  const auxInput = translationInput(
    {
      id: options.sourceId,
      chatId: options.snapshot.chatId,
      text: options.sourceText,
      hash: sha(options.sourceText),
    },
    context,
    options.snapshot,
    mode,
    options.translationsCount ?? 0,
    options.sourceText
  );
  if (protectedResult?.protected) {
    effectiveText = protectedResult.text;
    auxInput.sourceText = effectiveText;
    const rules: string[] = [];
    if (auxInput.dynamicGuidance) rules.push(auxInput.dynamicGuidance);
    if (protectedResult.hasStoryUiBlocks) {
      rules.push(
        `Translate the prose and the human text strings in each ${protectedResult.markerPrefix} tag.`
      );
    }
    if (protectedResult.hasMediaTokens) {
      rules.push(
        `Preserve each self-closing <${protectedResult.mediaMarkerPrefix}_N/> media marker verbatim.`
      );
    }
    if (rules.length > 0) auxInput.dynamicGuidance = rules.join('\n');
  }

  const task = 'Translate the entire source into Korean. Return only translated text.';
  const compilation = compileTranslationPrompt(auxInput, options.snapshot, task);
  const promptCtx = translationPromptContext(auxInput);
  const delivered = (slot: string, value: string) =>
    !!value &&
    !!compilation?.usedSlots?.includes(slot) &&
    compilation.messages.some((message) =>
      message.content.some((part) => part.type === 'text' && part.text.includes(value))
    );
  const generation = {
    ...helperGenerationFromModel(options.model, options.model.connection.protocol),
    ...(options.structuredOutput ? { structuredOutput: true } : {}),
  };
  const notes = mode !== 'source-only' ? modelAuthorNotes(options.snapshot.story?.notes ?? []) : [];
  return withNativeHostContext({
    role: 'translation',
    ...modelRequestFields(options.model),
    stable: {
      contract:
        auxInput.contract + (auxInput.referencePolicy ? '\n' + auxInput.referencePolicy : ''),
      tools: TRANSLATION_READ_TOOLS.filter((tool) => auxInput.tools.includes(tool.name)).map(
        (tool) => structuredClone(tool)
      ),
    },
    generation,
    ...(compilation ? { prompt: providerPromptFromCompilation(compilation) } : {}),
    input: {
      task,
      controls:
        mode === 'source-only'
          ? {}
          : {
              instructionRevision: auxInput.context.instructionRevision,
              modelPresetRevision: auxInput.context.modelPresetRevision,
              ...(auxInput.customPrompt ? { customPrompt: true } : {}),
            },
      source: {
        sourceRevision: auxInput.sourceRevision,
        sourceHash: auxInput.sourceHash,
        ...(!isTranslationContextDelivered(compilation, promptCtx)
          ? { context: promptCtx as unknown as Json }
          : {}),
        ...(!delivered('source', auxInput.sourceText ?? '')
          ? { text: auxInput.sourceText ?? '' }
          : {}),
        ...(notes.length && !delivered('notes', JSON.stringify(notes))
          ? { notes: notes as unknown as Json }
          : {}),
        outputSchema: {},
      },
      ...((!compilation || auxInput.catalog.length > 0) &&
      !delivered('catalog', JSON.stringify(auxInput.catalog))
        ? { catalog: auxInput.catalog as unknown as Json }
        : {}),
      results: [],
    },
  });
}

function makeTranslationSnapshot(
  controlValues: Record<string, string | boolean> = {
    context_integrity: true,
    adult_context: true,
    prose_tone: 'auto',
    translation_preference: '',
  }
): RunSnapshot {
  const hermeneia = builtinPromptTemplate('hermeneia')!;
  return {
    chatId: 'chat-trans-cache',
    parentRevision: 'src-0',
    settingsRevision: 1,
    settings: {
      storyUi: true,
      storyUiStyle: 'auto',
      botAssets: true,
      maxCalls: 6,
      promptCacheOptimizePrompt: true,
      promptCacheIsolateDynamicLore: true,
    },
    request: '',
    history: [
      {
        revision: 'src-0',
        text: 'Earlier lantern light flickered across the tide chart.',
        contentHash: sha('Earlier lantern light flickered across the tide chart.'),
      },
    ],
    resources: [
      {
        id: 'lore:harbor',
        chatId: 'chat-trans-cache',
        kind: 'lore',
        title: 'Drowned Harbor',
        description: 'Harbor setting note',
        revision: 1,
        text: 'Salt-stained stone arches.',
      },
    ],
    story: {
      notes: [
        {
          id: 'note-1',
          chatId: 'chat-trans-cache',
          kind: 'author-note',
          atRevision: null,
          atHash: null,
          text: 'Keep maritime terms archaic.',
          declaration: { author: 'user', text: 'Keep maritime terms archaic.' },
        },
      ],
    } as unknown as RunSnapshot['story'],
    profile: {
      chatId: 'chat-trans-cache',
      revision: 1,
      routes: { main: null, translation: null },
      models: {},
      promptPresets: {
        translation: {
          id: 'preset-hermeneia',
          revision: 1,
          title: hermeneia.title,
          role: 'translation',
          program: hermeneia.program,
          values: controlValues,
        },
      },
      promptControls: {
        'preset-hermeneia@1': {
          values: controlValues,
          combinations: [],
        },
      },
    },
  };
}

describe('GPT-6.3 Astra registration and default automatic cache propagation', () => {
  test('preserves xhigh reasoning, high verbosity, 50k output budget, developer-first placement, and automatic caching', () => {
    const cap = modelCapability('openai-responses-v1', 'gpt-6.3-astra');
    expect(cap).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      maxOutputTokens: 128_000,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      verbosities: ['low', 'medium', 'high'],
      cacheModes: ['disabled', 'explicit', 'automatic'],
      cacheTtls: ['30m'],
    });
    expect(promptCapabilities('openai-responses-v1', 'gpt-6.3-astra')).toEqual({
      instructionPlacement: 'responses-turn-instructions',
      supportsAssistantFirst: true,
      cacheStrategy: 'hybrid',
      maxCacheBreakpoints: 3,
    });

    const astraModel = makeHttpModel('openai-responses-v1', 'gpt-6.3-astra', {
      maxOutputTokens: 50_000,
      reasoningEffort: 'xhigh',
      verbosity: 'high',
    });
    expect(contextBudgetForModel(astraModel).inputTokenLimit).toBe(450_000);
    expect(
      contextBudgetForModel({ ...astraModel, inputTokenLimit: 1_000_000 }).inputTokenLimit
    ).toBe(1_000_000);

    const mainGen = mainGenerationFromModel(astraModel, 'openai-responses-v1');
    const helperGen = helperGenerationFromModel(astraModel, 'openai-responses-v1');
    const lowGen = lowEffortGenerationFromModel(astraModel, 'openai-responses-v1');
    expect(() => validateModelOptions(mainGen, 'openai-responses-v1')).not.toThrow();
    expect(mainGen).toMatchObject({
      maxOutputTokens: 50_000,
      reasoningEffort: 'xhigh',
      verbosity: 'high',
      cacheMode: 'automatic',
    });
    expect(helperGen.cacheMode).toBe('automatic');
    expect(lowGen).toMatchObject({
      reasoningEffort: 'low',
      verbosity: 'high',
      cacheMode: 'automatic',
    });
  });
});

describe('Hermēneía v2.0.0 and translation wire prefix stability', () => {
  test.each([
    ['anthropic-messages-v1', 'claude-fable-5-2'],
    ['openai-responses-v1', 'gpt-6.3-astra'],
  ] as const)(
    '%s (%s) keeps constitution and work-reference cache boundaries byte-identical across scenes, prior count 0→1, UI/media markers, volatile tone controls, structured output, and continuation',
    (protocol, modelId) => {
      const model = makeHttpModel(protocol, modelId);
      const encode = (req: ProviderRequest) =>
        protocol === 'anthropic-messages-v1'
          ? encodeAnthropic(req).body
          : encodeResponses(req).body;

      const baseSnap = makeTranslationSnapshot();

      // 1. Scene A (0 prior translations, plain prose) vs Scene B (2 prior translations, recent scenes added)
      const reqSceneA = buildTranslationWireRequest({
        model,
        snapshot: baseSnap,
        sourceId: 'src-1',
        sourceText: 'Selene opened the brass logbook.',
        previousSources: [],
        translationsCount: 0,
      });
      const reqSceneB = buildTranslationWireRequest({
        model,
        snapshot: baseSnap,
        sourceId: 'src-2',
        sourceText: 'Rain hammered the lantern glass.',
        previousSources: [{ revision: 'src-1', text: 'Selene opened the brass logbook.' }],
        translationsCount: 2,
      });

      expect(reqSceneA.stable.tools.map((t) => t.name)).toEqual(
        reqSceneB.stable.tools.map((t) => t.name)
      );
      expect(reqSceneA.stable.tools.some((t) => t.name === 'translation.search')).toBe(true);
      expect(reqSceneA.stable.contract).toBe(reqSceneB.stable.contract);

      // No duplicate context dump inside native.host-context
      const hostCtxMsg = reqSceneB.prompt!.messages.find((m) => m.id === 'native.host-context')!;
      expect(JSON.stringify(hostCtxMsg)).not.toContain('archivist at the drowned lighthouse');
      expect(JSON.stringify(hostCtxMsg)).not.toContain('"catalog"');

      const boundsA = providerCacheBoundaries(protocol, encode(reqSceneA));
      const boundsB = providerCacheBoundaries(protocol, encode(reqSceneB));
      expect(boundsA).toHaveLength(2);
      expect(boundsB).toEqual(boundsA);

      // 2. Plain prose -> Story UI + native media markers scene
      const reqWithMarkers = buildTranslationWireRequest({
        model,
        snapshot: baseSnap,
        sourceId: 'src-3',
        sourceText:
          '```uimori-ui\n{"view":"notice","title":"Storm Warning","body":"High tide at dusk."}\n```\n\n![cut](/api/illustration-images/' +
          'a'.repeat(64) +
          ')\n\nSelene barred the door.',
        previousSources: [{ revision: 'src-2', text: 'Rain hammered the lantern glass.' }],
        translationsCount: 3,
        protectStoryUiAndMedia: true,
      });
      expect(reqWithMarkers.stable.contract).toBe(reqSceneA.stable.contract);
      const boundsMarkers = providerCacheBoundaries(protocol, encode(reqWithMarkers));
      expect(boundsMarkers).toEqual(boundsA);
      expect(JSON.stringify(encode(reqWithMarkers))).toContain('UIMORI_UI_TRANSLATION');

      // 3. Changing volatile reader-preference controls (prose_tone + translation_preference) keeps BP1 & BP2 intact
      const tunedSnap = makeTranslationSnapshot({
        context_integrity: true,
        adult_context: true,
        prose_tone: 'literary',
        translation_preference: '구어체 대사를 자연스럽게 살리고 불필요한 외래어를 줄여 주세요.',
      });
      const reqTuned = buildTranslationWireRequest({
        model,
        snapshot: tunedSnap,
        sourceId: 'src-4',
        sourceText: 'The bell rang twice through the fog.',
        translationsCount: 3,
      });
      expect(providerCacheBoundaries(protocol, encode(reqTuned))).toEqual(boundsA);
      const tunedLastText = JSON.stringify(reqTuned.prompt!.messages.at(-1));
      expect(tunedLastText).toContain('Contemporary Literary');
      expect(tunedLastText).toContain('구어체 대사를 자연스럽게 살리고');

      // 4. Structured translation across different sourceRevision/sourceHash keeps identical cache boundaries
      const reqStruct1 = buildTranslationWireRequest({
        model,
        snapshot: baseSnap,
        sourceId: 'src-struct-1',
        sourceText: 'First structured passage.',
        structuredOutput: true,
      });
      const reqStruct2 = buildTranslationWireRequest({
        model,
        snapshot: baseSnap,
        sourceId: 'src-struct-2',
        sourceText: 'Second structured passage.',
        structuredOutput: true,
      });
      const boundsStruct1 = providerCacheBoundaries(protocol, encode(reqStruct1));
      const boundsStruct2 = providerCacheBoundaries(protocol, encode(reqStruct2));
      expect(boundsStruct1).toHaveLength(2);
      expect(boundsStruct2).toEqual(boundsStruct1);

      // Server-side identity verification still rejects mismatched sourceRevision/sourceHash
      const validSource = {
        id: 'src-struct-1',
        chatId: 'chat-trans-cache',
        text: 'First structured passage.',
        hash: sha('First structured passage.'),
      };
      expect(
        parseStructuredTranslation(
          validSource,
          JSON.stringify({
            sourceRevision: validSource.id,
            sourceHash: validSource.hash,
            text: '첫 번째 구조화 문단.',
          })
        )
      ).toBe('첫 번째 구조화 문단.');
      expect(() =>
        parseStructuredTranslation(
          validSource,
          JSON.stringify({
            sourceRevision: 'wrong-rev',
            sourceHash: validSource.hash,
            text: '첫 번째 구조화 문단.',
          })
        )
      ).toThrow('SOURCE_DEPENDENCY_MISMATCH');

      // 5. Partial translation continuation preserves identical prefix and boundaries
      const reqContinued = applyTranslationPartialContinuation(reqSceneB, {
        text: '빗방울이 등대 유리창을',
        instruction: '끊긴 지점 뒤부터 이어서 번역하세요.',
      });
      expect(providerCacheBoundaries(protocol, encode(reqContinued))).toEqual(boundsB);
      expect(reqContinued.prompt!.messages.slice(0, reqSceneB.prompt!.messages.length)).toEqual(
        reqSceneB.prompt!.messages
      );
    }
  );

  test('preserves source-only isolation and custom Risu translation preset compatibility', () => {
    const model = makeHttpModel('openai-responses-v1', 'gpt-6.3-astra');
    const baseSnap = makeTranslationSnapshot();

    // source-only exposes translationGuide only and zero tools/work context
    const sourceOnlyReq = buildTranslationWireRequest({
      model,
      snapshot: baseSnap,
      sourceId: 'src-so',
      sourceText: 'Selene waited.',
      previousSources: [{ revision: 'src-0', text: 'Secret prior scene.' }],
      translationsCount: 5,
      mode: 'source-only',
    });
    expect(sourceOnlyReq.stable.tools).toEqual([]);
    const wireText = JSON.stringify(encodeResponses(sourceOnlyReq).body);
    expect(wireText).toContain('셀레네');
    expect(wireText).not.toContain('archivist at the drowned lighthouse');
    expect(wireText).not.toContain('Secret prior scene');
    expect(wireText).not.toContain('Keep maritime terms archaic');

    // Custom Risu translation preset keeps <Sample_Text> + <Additional_Information> without duplication
    const risuSnap: RunSnapshot = {
      ...baseSnap,
      profile: {
        ...baseSnap.profile!,
        promptPresets: {
          translation: {
            id: 'preset-risu-custom',
            revision: 1,
            title: 'Custom Risu Trans',
            role: 'translation',
            program: createDefaultRisuPrompt('Translate cleanly into Korean.', 'translation'),
            values: {},
          },
        },
      },
    };
    const risuReq = buildTranslationWireRequest({
      model,
      snapshot: risuSnap,
      sourceId: 'src-risu',
      sourceText:
        '```uimori-ui\n{"view":"notice","title":"Alert","body":"Check lantern."}\n```\nHello.',
      protectStoryUiAndMedia: true,
    });
    const risuCurrent = risuReq.prompt!.messages.find((m) => m.provenance.origin === 'current')!;
    const risuText = JSON.stringify(risuCurrent);
    expect(risuText).toContain('<Sample_Text>');
    expect(risuText).toContain('<Additional_Information>');
    expect(risuText).toContain('UIMORI_UI_TRANSLATION');
    const risuHostCtx = risuReq.prompt!.messages.find((m) => m.id === 'native.host-context')!;
    expect(JSON.stringify(risuHostCtx)).not.toContain('archivist at the drowned lighthouse');
  });
});

describe('Illustration shared director prefix and work-reference boundary', () => {
  const sampleProfiles: IllustrationCharacterProfile[] = [
    { id: 'p-1', name: 'Selene', gender: 'girl', appearance: 'silver hair, deep blue coat' },
    { id: 'p-2', name: 'Noah', gender: 'boy', appearance: 'dark hair, wool sweater' },
  ];

  function makeSource(id: string, text: string): Source {
    return {
      id,
      chatId: 'chat-illust',
      runId: `run-${id}`,
      parentRevision: null,
      text,
      hash: sha(text),
    };
  }

  test.each([
    ['anthropic-messages-v1', 'claude-fable-5-2'],
    ['openai-responses-v1', 'gpt-6.3-astra'],
  ] as const)(
    '%s (%s) shares identical system + Reference data (JSON) cache boundary across Scene A storyboard, Scene B storyboard, single-cut render, redraw, and continuation',
    (protocol, modelId) => {
      const model = makeHttpModel(protocol, modelId);
      const generation = helperGenerationFromModel(model, protocol);
      const encode = (req: ProviderRequest) =>
        protocol === 'anthropic-messages-v1'
          ? encodeAnthropic(req).body
          : encodeResponses(req).body;

      const baseScene: IllustrationScene = {
        text: 'Selene held the lantern high over the wet pier.\n\nNoah moored the skiff beside the stone stairs.',
        characterProfiles: sampleProfiles.map(sceneCharacterProfile),
        styleGuidance: '1.1::cinematic painterly ::, soft rim lighting',
        negativeGuidance: 'blurry, extra limbs',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
        directingMode: 'ensemble',
        novelaiTargetMode: 'v5',
        bot: 'Selene — lighthouse archivist.',
        persona: 'Noah — harbor courier.',
        allowSkip: false,
        references: [{ role: 'character', label: 'Selene (portrait)' }],
      };

      const sourceA = makeSource('s-a', baseScene.text);
      const sourceB = makeSource(
        's-b',
        'Inside the archive tower, Selene unrolled the brass-weighted chart.\n\nNoah brewed tea over the stove.'
      );

      const storyboardA = storyboardRequest(
        model,
        baseScene,
        sourceA,
        { maxTargets: 2, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
        generation
      );
      const storyboardB = storyboardRequest(
        model,
        {
          ...baseScene,
          text: sourceB.text,
          visualCanon: [{ name: 'Selene', appearance: 'silver hair' }],
        },
        sourceB,
        { maxTargets: 3, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
        generation
      );
      const cutPrompt = novelAIIllustrationPromptRequest(
        model,
        {
          ...baseScene,
          targeted: true,
          text: 'Inside the archive tower, Selene unrolled the brass-weighted chart.',
          visualCanon: [{ name: 'Selene', appearance: 'silver hair' }],
          redraw: { changeRequest: 'Show closer angle on the chart.' },
        },
        generation
      );
      const continuation = illustrationPromptContinuationRequest(
        cutPrompt,
        { basePrompt: '1girl, 1boy, archive tower' },
        { generation: lowEffortGenerationFromModel(model, protocol) }
      );

      expect(storyboardA.stable.contract).toBe(storyboardB.stable.contract);
      expect(storyboardA.stable.contract).toBe(cutPrompt.stable.contract);
      expect(storyboardA.stable.contract).toBe(continuation.stable.contract);

      const boundsStoryA = providerCacheBoundaries(protocol, encode(storyboardA));
      const boundsStoryB = providerCacheBoundaries(protocol, encode(storyboardB));
      const boundsCut = providerCacheBoundaries(protocol, encode(cutPrompt));
      expect(boundsStoryA.length).toBeGreaterThanOrEqual(1);
      // Compare the final Reference data (JSON) boundary sha256 across all three requests
      expect(boundsStoryB.at(-1)!.sha256).toBe(boundsStoryA.at(-1)!.sha256);
      expect(boundsCut.at(-1)!.sha256).toBe(boundsStoryA.at(-1)!.sha256);

      // ComfyUI and Codex modes also share prefix between storyboard and single-cut prompt
      const comfyStory = storyboardRequest(
        model,
        baseScene,
        sourceA,
        { maxTargets: 2, existingTargets: [], generator: 'comfyui', promptMode: 'comfyui' },
        generation
      );
      const comfyCut = illustrationPromptRequest(model, baseScene, generation);
      expect(providerCacheBoundaries(protocol, encode(comfyCut)).at(-1)!.sha256).toBe(
        providerCacheBoundaries(protocol, encode(comfyStory)).at(-1)!.sha256
      );

      const codexStory = storyboardRequest(
        model,
        baseScene,
        sourceA,
        { maxTargets: 2, existingTargets: [], generator: 'codex', promptMode: 'codex' },
        generation
      );
      const codexCut = codexIllustrationPromptRequest(model, baseScene, generation);
      expect(providerCacheBoundaries(protocol, encode(codexCut)).at(-1)!.sha256).toBe(
        providerCacheBoundaries(protocol, encode(codexStory)).at(-1)!.sha256
      );

      // Large-cast (>32) scopedCharacterProfiles stay in volatile Request data (JSON) so Reference boundary never churns
      expect(ILLUSTRATION_PROMPT_PROFILE_THRESHOLD).toBe(32);
      const largeCastA = novelAIIllustrationPromptRequest(
        model,
        {
          ...baseScene,
          characterProfiles: undefined,
          scopedCharacterProfiles: [sceneCharacterProfile(sampleProfiles[0]!)],
        },
        generation
      );
      const largeCastB = novelAIIllustrationPromptRequest(
        model,
        {
          ...baseScene,
          characterProfiles: undefined,
          scopedCharacterProfiles: [sceneCharacterProfile(sampleProfiles[1]!)],
        },
        generation
      );
      expect(providerCacheBoundaries(protocol, encode(largeCastB)).at(-1)!.sha256).toBe(
        providerCacheBoundaries(protocol, encode(largeCastA)).at(-1)!.sha256
      );
    }
  );
});

describe('Ultra-long-form context compaction hysteresis and inherited boundary', () => {
  async function buildLongSnapshot(options: {
    scenes: string[];
    revisions?: string[];
    chatId?: string;
    inputTokenLimit?: number;
    fixedPaddingRepeats?: number;
    inheritedFrom?: RunSnapshot;
    narrativePolicyKey?: string;
    flashback?: boolean;
    withRetainedLore?: boolean;
  }): Promise<RunSnapshot> {
    const limit = options.inputTokenLimit ?? 8_192;
    const model = makeHttpModel('google-gemini-v1', 'gemini-4-neon', {
      inputTokenLimit: limit,
      maxOutputTokens: 2_048,
    });
    const profile = defaultProfile(options.chatId ?? 'chat-hysteresis');
    const history = options.scenes.map((text, idx) => ({
      revision: options.revisions?.[idx] ?? `s-${idx + 1}`,
      parentRevision: idx === 0 ? null : (options.revisions?.[idx - 1] ?? `s-${idx}`),
      text,
      contentHash: sha(text),
    }));
    const logicalHistory = history.flatMap((entry, idx) => [
      {
        id: `request:${entry.revision}`,
        role: 'user' as const,
        text: `Turn ${idx + 1}`,
        sourceRevision: entry.revision,
        sourceHash: entry.contentHash,
      },
      {
        id: `source:${entry.revision}`,
        role: 'assistant' as const,
        text: entry.text,
        sourceRevision: entry.revision,
        sourceHash: entry.contentHash,
      },
    ]);
    const contractPadding = options.fixedPaddingRepeats
      ? '고정 세계관 헌법 문장입니다. '.repeat(options.fixedPaddingRepeats)
      : 'Write Korean literary prose.';
    const prepared = await prepareNativeRisuRun({
      chatId: profile.chatId,
      parentRevision: history.at(-1)?.revision ?? null,
      settingsRevision: 1,
      settings: { maxCalls: 8 },
      request: '다음 장면을 이어 써 주세요.',
      history,
      logicalHistory,
      resources: [],
      ...(options.flashback
        ? {
            readScope: {
              mode: 'flashback' as const,
              writeParentRevision: history.at(-1)?.revision ?? null,
              readThroughRevision: 's-2',
            },
          }
        : {}),
      ...(options.narrativePolicyKey
        ? {
            narrativeReceipt: {
              policyKey: options.narrativePolicyKey,
            } as unknown as RunSnapshot['narrativeReceipt'],
          }
        : {}),
      ...(options.withRetainedLore
        ? {
            loreContext: {
              version: 1,
              policy: { ...DEFAULT_LORE_CONTEXT },
              canonHash: sha('canon'),
              dependencies: [],
              entries: [
                {
                  id: 'lore-harbor',
                  revision: 1,
                  hash: sha('등대지기 보관소 세부 설정입니다. '.repeat(40)),
                  title: '등대지기 보관소',
                  start: 0,
                  end: 400,
                  text: '등대지기 보관소 세부 설정입니다. '.repeat(40),
                  origin: {
                    sourceRevision: history[0]?.revision ?? 's-1',
                    sourceHash: history[0]?.contentHash ?? sha(''),
                    runId: 'run-1',
                    callId: 'call-1',
                  },
                  lastUsed: history[0]?.revision ?? 's-1',
                },
              ],
              stats: {
                droppedEntries: 0,
                retainedEntries: 1,
                retainedChars: 400,
                retainedTokens: 300,
                appendedChars: 0,
                reasons: [],
              },
            },
          }
        : {}),
      ...(options.inheritedFrom?.contextPlan
        ? { contextPlan: options.inheritedFrom.contextPlan }
        : {}),
      profile: {
        ...profile,
        models: { main: model },
        promptPresets: {
          main: {
            id: 'preset-hysteresis',
            revision: 1,
            title: 'Hysteresis Prompt',
            role: 'main',
            program: nativePrompt(contractPadding),
          },
        },
      },
    });
    return seedContextPlan(prepared, model);
  }

  const makeScene = (n: number) =>
    `SCENE_${n} ` + '안개 낀 등대와 파도 소리가 부딪히는 밤바다 묘사입니다. '.repeat(22);

  test('moves compaction boundary in staircase epochs across consecutive turns and preserves retained lore on first compaction', async () => {
    const allScenes = Array.from({ length: 28 }, (_, idx) => makeScene(idx + 1));

    // When history first overflows hardLimit, compacting down to <=85% preserves non-selection retained lore instead of evicting it against uncompacted history
    const firstOverflowWithLore = planInputContext(
      await buildLongSnapshot({
        scenes: allScenes.slice(0, 22),
        withRetainedLore: true,
      })
    );
    expect(firstOverflowWithLore.contextPlan!.compacted.length).toBeGreaterThan(0);
    expect(firstOverflowWithLore.loreContext?.entries).toHaveLength(1);

    const cuts: number[] = [];
    let previous: RunSnapshot | undefined;

    for (let turn = 14; turn <= 26; turn++) {
      const snap = await buildLongSnapshot({
        scenes: allScenes.slice(0, turn),
        inheritedFrom: previous,
      });
      const planned = planInputContext(snap);
      expect(planned.contextPlan!.estimatedInputTokens!).toBeLessThanOrEqual(8_192);
      cuts.push(planned.contextPlan!.compacted.length);
      previous = planned;
    }

    // Must hit compaction (>0), stay monotonically non-decreasing, and hold the exact same cut across multiple consecutive turns (staircase epoch!)
    expect(cuts.at(-1)!).toBeGreaterThan(0);
    for (let i = 1; i < cuts.length; i++) {
      expect(cuts[i]!).toBeGreaterThanOrEqual(cuts[i - 1]!);
    }
    const stationaryTransitions = cuts.filter((c, i) => i > 0 && c > 0 && c === cuts[i - 1]).length;
    expect(stationaryTransitions).toBeGreaterThanOrEqual(3);
  });

  test('rejects inherited compaction on compacted scene edit, policy change, flashback, or expanded budget, and falls back to hard limit on oversized fixed input', async () => {
    const scenes = Array.from({ length: 14 }, (_, idx) => makeScene(idx + 1));
    const first = planInputContext(
      await buildLongSnapshot({ scenes, narrativePolicyKey: 'pol-a' })
    );
    const initialCut = first.contextPlan!.compacted.length;
    expect(initialCut).toBeGreaterThanOrEqual(2);
    // Find a prefix count >= initialCut + 1 that fits <= 8,192 uncompacted, so valid inheritance keeps initialCut while rejected inheritance returns []
    const subsetScenes = scenes.slice(0, 11);
    expect(subsetScenes.length).toBeGreaterThan(initialCut);
    const uninheritedSubset = planInputContext(
      await buildLongSnapshot({ scenes: subsetScenes, narrativePolicyKey: 'pol-a' })
    );
    expect(uninheritedSubset.contextPlan!.compacted).toEqual([]);

    const inheritedSubset = planInputContext(
      await buildLongSnapshot({
        scenes: subsetScenes,
        inheritedFrom: first,
        narrativePolicyKey: 'pol-a',
      })
    );
    expect(inheritedSubset.contextPlan!.compacted.length).toBe(initialCut);

    // 1. Expanding inputTokenLimit restores history instead of staying pinned at initialCut
    const expanded = planInputContext(
      await buildLongSnapshot({
        scenes: [...scenes, makeScene(15)],
        inputTokenLimit: 65_536,
        inheritedFrom: first,
        narrativePolicyKey: 'pol-a',
      })
    );
    expect(expanded.contextPlan!.compacted).toEqual([]);

    // 2. Editing a compacted scene invalidates inherited boundary and recomputes cleanly
    const editedScenes = [...subsetScenes];
    editedScenes[0] = 'EDITED_SCENE_1 short replacement.';
    const afterEdit = planInputContext(
      await buildLongSnapshot({
        scenes: editedScenes,
        inheritedFrom: first,
        narrativePolicyKey: 'pol-a',
      })
    );
    expect(afterEdit.contextPlan!.compacted).toEqual([]);

    // 3. Narrative policy change invalidates inherited boundary
    const policyChanged = planInputContext(
      await buildLongSnapshot({
        scenes: subsetScenes,
        inheritedFrom: first,
        narrativePolicyKey: 'pol-b',
      })
    );
    expect(policyChanged.contextPlan!.compacted).toEqual([]);

    // 4. Flashback mode ignores inherited boundary
    const flashbackPlanned = planInputContext(
      await buildLongSnapshot({
        scenes: subsetScenes,
        inheritedFrom: first,
        narrativePolicyKey: 'pol-a',
        flashback: true,
      })
    );
    expect(flashbackPlanned.contextPlan!.compacted).toEqual([]);

    // 5. Huge fixed input (>85% of 8,192, <=100% of 8,192) falls back cleanly to hard limit without throwing
    const heavyFixed = planInputContext(
      await buildLongSnapshot({
        scenes: [makeScene(1), makeScene(2), makeScene(3), '짧은 최근 장면 넷.'],
        fixedPaddingRepeats: 550,
      })
    );
    expect(heavyFixed.contextPlan!.status).toBe('ready');
    expect(heavyFixed.contextPlan!.compacted.length).toBeGreaterThan(0);
    expect(heavyFixed.contextPlan!.estimatedInputTokens!).toBeGreaterThan(Math.floor(8_192 * 0.85));
    expect(heavyFixed.contextPlan!.estimatedInputTokens!).toBeLessThanOrEqual(8_192);
  });

  test('round-trips inherited compaction through SQLite chat_lore_state via retainCompletedLore and freezeLoreContext', async () => {
    const store = createTestStore();
    const { chat, source: firstSource } = chatWithSource(store, 'Hysteresis SQLite test');
    let head = firstSource;
    for (let i = 2; i <= 26; i++) {
      head = completedSource(store, chat.id, makeScene(i));
    }
    const history = store.history(head.id).map((s) => ({
      revision: s.revision,
      text: s.text,
      contentHash: s.contentHash ?? sha(s.text),
    }));
    const alignedSnap10 = await buildLongSnapshot({
      chatId: chat.id,
      scenes: history.map((h) => h.text),
      revisions: history.map((h) => h.revision),
      withRetainedLore: true,
    });
    const planned10 = planInputContext(alignedSnap10);
    expect(planned10.contextPlan!.compacted.length).toBeGreaterThan(0);

    retainCompletedLore(
      store,
      {
        id: 'run-10',
        chatId: chat.id,
        status: 'completed',
        parentRevision: history.at(-2)!.revision,
        sourceRevision: head.id,
        snapshot: {
          ...planned10,
          loreContext: {
            ...planned10.loreContext!,
            canonHash: store.story.notes.canonHash(
              store.story.notes.scope(chat.id, history.at(-2)!.revision)
            ),
            dependencies: history.slice(0, -1).map((h) => ({
              sourceRevision: h.revision,
              sourceHash: h.contentHash,
            })),
          },
        },
        toolEvents: [],
        usage: { modelCalls: 1, inputTokens: 7000, outputTokens: 500, costUsd: 0 },
        error: null,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
      } as unknown as Run,
      head,
      []
    );

    // Next turn appends a modest scene that still fits <= 8,192 at the inherited boundary
    const nextTurnBase: RunSnapshot = {
      ...alignedSnap10,
      parentRevision: head.id,
      request: '짧은 후속 장면 요청',
      contextPlan: undefined,
      inheritedCompaction: undefined,
    };
    const frozen11 = freezeLoreContext(store, nextTurnBase);
    expect(frozen11.inheritedCompaction?.compacted).toEqual(planned10.contextPlan!.compacted);
    const planned11 = planInputContext(seedContextPlan(frozen11));
    expect(planned11.contextPlan!.compacted).toEqual(planned10.contextPlan!.compacted);
  });
});
