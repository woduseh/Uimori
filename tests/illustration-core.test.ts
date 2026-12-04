import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import sharp from 'sharp';
import {
  appendIllustrationContractNote,
  applyNovelAICrossCharacterNegatives,
  CODEX_ILLUSTRATION_PROMPT_CONTRACT,
  composeFixedPrompt,
  detectComfyWorkflowPlaceholders,
  detectImageMime,
  excerptScene,
  fillComfyWorkflow,
  finalizeIllustrationPrompt,
  fixNovelAIEmphasisSpacing,
  ILLUSTRATION_ADULT_FICTION_CONTEXT,
  ILLUSTRATION_CONTEXT_GUARD,
  ILLUSTRATION_EXCERPT_TOKENS,
  ILLUSTRATION_PROMPT_CONTRACT,
  illustrationPromptRequest,
  IllustrationError,
  isRetryableIllustrationCode,
  isValidIllustrationCropRect,
  NOVELAI_ILLUSTRATION_PROMPT_CONTRACT,
  normalizeIllustrationCropRect,
  novelAIIllustrationPromptRequest,
  parseCodexIllustrationCaption,
  parseComfyWorkflow,
  parseIllustrationPlan,
  randomComfySeed,
  sanitizeIllustrationRefusalReason,
  sceneCharacterProfile,
  splitPromptSegments,
} from '../core/illustration.js';
import {
  illustrationPlacementRequest,
  storyboardRequest,
} from '../core/illustration-storyboard.js';
import { novelAIReferenceImage } from '../server/illustration/image-processing.js';
import {
  encodeNovelAIImageRequest,
  novelAIImageRequest,
} from '../server/illustration/novelai-client.js';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { providerCacheBoundaries } from '../core/provider-cache-diagnostics.js';
import { requestDataBlocks } from '../core/provider-messages.js';
import {
  BUILTIN_ILLUSTRATION_PRESET,
  DEFAULT_ILLUSTRATION_PRESET_ID,
  defaultIllustrationPresetPreferences,
  emptyIllustrationPreset,
  neighborIllustrationPresetTarget,
  normalizeIllustrationPresetPreferences,
  orderIllustrationPresets,
  reorderIllustrationPresetIds,
  resolveEffectiveIllustrationPreset,
  resolveInheritedIllustrationPreset,
  type IllustrationPreset,
} from '../core/illustration-presets.js';
import { sanitizeExtractedIllustrationProfiles } from '../server/illustration/illustration-profile-extractor.js';
import { FIXTURE_WORKFLOW } from './fixtures/comfyui-server.js';
import { PNG_BASE64 } from './fixtures/illustration.js';
import { countTextTokens } from '../core/text-tokens.js';

describe('ComfyUI API-format workflow templates', () => {
  test('parses an API workflow, rejects the UI export and requires the prompt placeholder', () => {
    expect(() => parseComfyWorkflow('not json')).toThrow(
      new IllustrationError('COMFYUI_WORKFLOW_INVALID')
    );
    expect(() => parseComfyWorkflow(JSON.stringify({ nodes: [], links: [] }))).toThrow(
      'COMFYUI_WORKFLOW_UI_FORMAT'
    );
    expect(() =>
      parseComfyWorkflow(JSON.stringify({ '1': { class_type: 'X', inputs: { text: 'fixed' } } }))
    ).toThrow('COMFYUI_WORKFLOW_PROMPT_PLACEHOLDER_MISSING');
    expect(() => parseComfyWorkflow(JSON.stringify({ '1': { inputs: {} } }))).toThrow(
      'COMFYUI_WORKFLOW_INVALID'
    );
    expect(() => parseComfyWorkflow('﻿' + FIXTURE_WORKFLOW)).not.toThrow();
  });
  test.each([
    { class_type: 'CLIPTextEncode', inputs: { text: 'fixed' }, _meta: { title: '{{prompt}}' } },
    { class_type: 'X', inputs: { nested: { '{{prompt}}': ['fixed'] } } },
  ])('rejects markers outside substitutable input values: %j', (node) => {
    expect(() => parseComfyWorkflow(JSON.stringify({ '1': node }))).toThrow(
      'COMFYUI_WORKFLOW_PROMPT_PLACEHOLDER_MISSING'
    );
  });
  test('validates nested input strings using the substitution traversal', () => {
    const workflow = parseComfyWorkflow(
      JSON.stringify({
        '1': {
          class_type: 'X',
          inputs: { nested: [{ text: 'before {{prompt}} after', seed: '{{seed}}' }] },
          _meta: { title: '{{prompt}}' },
        },
      })
    );
    const filled = fillComfyWorkflow(workflow, {
      prompt: 'a red bird',
      negativePrompt: '',
      seed: 42,
    });
    expect(filled['1'].inputs.nested).toEqual([{ text: 'before a red bird after', seed: 42 }]);
    expect(filled['1']._meta).toEqual({ title: '{{prompt}}' });
  });
  test('fills only string inputs, turns a bare seed placeholder into a number and keeps the template intact', () => {
    const workflow = parseComfyWorkflow(FIXTURE_WORKFLOW);
    const before = JSON.stringify(workflow);
    const filled = fillComfyWorkflow(workflow, {
      prompt: 'a lantern over a river, night',
      negativePrompt: 'lowres',
      seed: 42,
    });
    expect(filled['6'].inputs.text).toBe('a lantern over a river, night');
    expect(filled['7'].inputs.text).toBe('blurry, lowres');
    expect(filled['3'].inputs.seed).toBe(42);
    expect(filled['3'].inputs.model).toEqual(['4', 0]);
    expect(JSON.stringify(workflow)).toBe(before);
    expect(() =>
      fillComfyWorkflow(workflow, { prompt: 'x', negativePrompt: '', seed: -1 })
    ).toThrow('COMFYUI_WORKFLOW_INVALID');
    const seed = randomComfySeed(() => 0.5);
    expect(Number.isSafeInteger(seed) && seed >= 0).toBe(true);
  });
});

describe('prompt model output and Codex caption parsing', () => {
  test('accepts fenced, BOM-prefixed and embedded JSON without cutting image prompts', () => {
    expect(
      parseIllustrationPlan(
        '```json\n{"prompt":"a girl","negativePrompt":"text","caption":"소녀"}\n```',
        false
      )
    ).toEqual({
      kind: 'generate',
      prompt: { prompt: 'a girl', negativePrompt: 'text', caption: '소녀' },
    });
    expect(parseIllustrationPlan('﻿ {"prompt":"a"} ', false)).toEqual({
      kind: 'generate',
      prompt: { prompt: 'a', negativePrompt: '', caption: '' },
    });
    expect(parseIllustrationPlan('Sure! {"prompt":"b","caption":"c"} done', false)).toMatchObject({
      kind: 'generate',
      prompt: { prompt: 'b', caption: 'c' },
    });
    const prompt = 'silver hair, blue cloak, '.repeat(200);
    const negativePrompt = 'blurry, text, '.repeat(200);
    expect(
      parseIllustrationPlan(
        JSON.stringify({ prompt, negativePrompt, caption: '장면'.repeat(200) }),
        false
      )
    ).toEqual({
      kind: 'generate',
      prompt: {
        prompt: prompt.trim(),
        negativePrompt: negativePrompt.trim(),
        caption: '장면'.repeat(150),
      },
    });
    for (const bad of ['', 'nope', '{"negativePrompt":"only"}', '{"prompt":"  "}', '[1]'])
      expect(() => parseIllustrationPlan(bad, false)).toThrow('ILLUSTRATION_PROMPT_INVALID');
    try {
      parseIllustrationPlan('nope', false);
    } catch (error) {
      expect((error as IllustrationError).retryable).toBe(true);
    }
  });
  test('honors a skip decision only when the host allowed it', () => {
    expect(parseIllustrationPlan('{"decision":"skip","reason":"dialogue only"}', true)).toEqual({
      kind: 'skip',
      reason: 'dialogue only',
    });
    expect(parseIllustrationPlan('{"skip":true}', true)).toMatchObject({ kind: 'skip' });
    expect(() => parseIllustrationPlan('{"decision":"skip","reason":"x"}', false)).toThrow(
      'ILLUSTRATION_PROMPT_INVALID'
    );
    expect(parseIllustrationPlan('{"prompt":"a lantern"}', true)).toEqual({
      kind: 'generate',
      prompt: { prompt: 'a lantern', negativePrompt: '', caption: '' },
    });
    expect(parseCodexIllustrationCaption('{"caption":"SKIP: only dialogue"}')).toMatchObject({
      skipped: 'only dialogue',
    });
    expect(parseCodexIllustrationCaption('{"caption":"강 위의 등불"}').skipped).toBeNull();
  });
  test('reads the Codex caption envelope, plain text and the unavailable marker', () => {
    expect(parseCodexIllustrationCaption('{"caption":"달빛 아래 소녀"}')).toEqual({
      caption: '달빛 아래 소녀',
      unavailable: false,
      skipped: null,
    });
    expect(parseCodexIllustrationCaption('  plain caption ')).toEqual({
      caption: 'plain caption',
      unavailable: false,
      skipped: null,
    });
    expect(parseCodexIllustrationCaption('{"caption":"UNAVAILABLE: tool disabled"}')).toMatchObject(
      { unavailable: true, unavailableReason: 'tool disabled' }
    );
  });
  test('bounds scene and character notes by tokens and carries the selected model input budget', () => {
    const request = illustrationPromptRequest(
      {
        id: 'm',
        revision: 1,
        title: 'Prompt model',
        connectionId: 'c',
        modelId: 'provider/model',
        maxOutputTokens: 1024,
        inputTokenLimit: 16_384,
        temperature: null,
        connection: {
          id: 'c',
          revision: 1,
          title: 'C',
          protocol: 'openai-chat-v1',
          endpoint: 'https://api.openai.com/v1',
          enabled: true,
          catalog: [],
          catalogError: null,
        },
      },
      {
        text: '강가에서 은빛 머리의 소녀가 등불을 흔들었다. '.repeat(3000) + '마지막 장면',
        styleGuidance: 'watercolor',
        negativeGuidance: 'lowres',
        bot: 'Mira has silver hair. '.repeat(3000),
        persona: '나그네는 푸른 옷을 입고 있다. '.repeat(3000),
        allowSkip: false,
      },
      { maxOutputTokens: 1024, temperature: null }
    );
    expect(request.role).toBe('illustration');
    expect(request.modelId).toBe('provider/model');
    expect(request.stable.tools).toEqual([]);
    expect(request.contextBudget?.inputTokenLimit).toBe(16_384);
    const source = request.input.source as {
      scene: string;
      characterNotes: { bot: string; persona: string };
    };
    for (const [key, value] of Object.entries({ scene: source.scene, ...source.characterNotes })) {
      expect(value.startsWith('[Earlier text omitted]\n')).toBe(true);
      expect(countTextTokens(value)).toBeLessThanOrEqual(
        ILLUSTRATION_EXCERPT_TOKENS[key as keyof typeof ILLUSTRATION_EXCERPT_TOKENS]
      );
    }
    expect(source.scene.endsWith('마지막 장면')).toBe(true);
  });
});

describe('image bytes, excerpts and retry classes', () => {
  test('detects PNG, JPEG and WebP by magic bytes only', () => {
    expect(detectImageMime(Buffer.from(PNG_BASE64, 'base64'))).toBe('image/png');
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(
      detectImageMime(
        Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])
      )
    ).toBe('image/webp');
    expect(detectImageMime(Buffer.from('<svg/>'))).toBeNull();
  });
  test('excerpts long scenes from the end and keeps short scenes verbatim', () => {
    expect(excerptScene('short')).toBe('short');
    const inexpensive = 'x'.repeat(30_000);
    expect(excerptScene(inexpensive)).toBe(inexpensive);
    const excerpt = excerptScene('등불 아래 두 사람이 강을 바라본다. 🌙 '.repeat(100) + 'END', 80);
    expect(excerpt.startsWith('[Earlier text omitted]\n')).toBe(true);
    expect(excerpt.endsWith('END')).toBe(true);
    expect(countTextTokens(excerpt)).toBeLessThanOrEqual(80);
    expect(new TextDecoder().decode(new TextEncoder().encode(excerpt))).toBe(excerpt);
  });
  test('retries known-safe failures and leaves uncertain remote outcomes final', () => {
    for (const code of [
      'COMFYUI_EXECUTION_FAILED',
      'CODEX_IMAGE_NOT_GENERATED',
      'FIXTURE_FAILURE',
      'ILLUSTRATION_PROMPT_CODEX_BUSY',
      'ILLUSTRATION_PROMPT_INVALID',
    ])
      expect(isRetryableIllustrationCode(code)).toBe(true);
    for (const code of [
      'CODEX_IMAGE_UNAVAILABLE',
      'ILLUSTRATION_PROMPT_FAILED',
      'ILLUSTRATION_PROMPT_TIMEOUT',
      'ILLUSTRATION_PROMPT_CODEX_CLOSED',
      'ILLUSTRATION_PROMPT_TRANSPORT_ERROR',
      'ILLUSTRATION_PROMPT_HTTP_503',
      'COMFYUI_UNREACHABLE',
      'COMFYUI_HTTP_5XX',
      'TIMEOUT',
      'TRANSPORT_ERROR',
      'CODEX_UNAVAILABLE',
      'CODEX_TURN_FAILED',
      'CODEX_EXECUTION_INTERRUPTED',
      'AUXILIARY_PROVIDER_HTTP_503',
      'UND_ERR_SOCKET',
      'COMFYUI_PROMPT_REJECTED',
      'COMFYUI_TIMEOUT',
      'COMFYUI_WORKFLOW_INVALID',
      'CODEX_IMAGE_USAGE_LIMIT',
      'ILLUSTRATION_CANCELLED',
      'AUXILIARY_PROVIDER_HTTP_400',
      'ILLUSTRATION_GENERATOR_UNCONFIGURED',
    ])
      expect(isRetryableIllustrationCode(code)).toBe(false);
  });

  test('sceneCharacterProfile keeps appearance immutable and forwards structured activeOutfit parts', () => {
    expect(
      sceneCharacterProfile({
        name: 'Shiroko',
        gender: 'girl',
        appearance: 'silver hair, cyan eyes, wolf ears',
        outfits: [
          {
            id: 'school',
            label: '교복',
            prompt: 'white shirt, cyan scarf, pleated skirt, loafers',
            parts: {
              head: 'cyan scarf',
              top: 'white dress shirt, blue necktie',
              bottom: 'pleated skirt',
              legs: 'white socks',
              feet: 'brown loafers',
            },
          },
          { id: 'casual', label: '사복', prompt: 'cream knit sweater' },
        ],
        activeOutfitId: 'school',
      })
    ).toEqual({
      name: 'Shiroko',
      gender: 'girl',
      appearance: 'silver hair, cyan eyes, wolf ears',
      activeOutfit: {
        label: '교복',
        parts: {
          head: 'cyan scarf',
          top: 'white dress shirt, blue necktie',
          bottom: 'pleated skirt',
          legs: 'white socks',
          feet: 'brown loafers',
        },
      },
    });

    expect(
      sceneCharacterProfile({
        name: 'Shiroko',
        appearance: 'silver hair, cyan eyes',
        outfits: [{ id: 'casual', label: '사복', prompt: 'cream knit sweater' }],
        activeOutfitId: 'casual',
      })
    ).toEqual({
      name: 'Shiroko',
      appearance: 'silver hair, cyan eyes',
      activeOutfit: { label: '사복', prompt: 'cream knit sweater' },
    });

    expect(
      sceneCharacterProfile({
        name: 'Shiroko',
        appearance: 'silver hair, cyan eyes',
        outfits: [{ id: 'school', label: '교복', prompt: 'navy blazer' }],
      })
    ).toEqual({
      name: 'Shiroko',
      appearance: 'silver hair, cyan eyes',
    });
  });

  test('illustration requestDataBlocks stabilizes static chat context for cross-turn prompt caching', () => {
    const model = {
      id: 'm1',
      revision: 1,
      title: 'Claude',
      connectionId: 'c1',
      modelId: 'claude-sonnet-4-5',
      maxOutputTokens: 2048,
      temperature: null,
      connection: {
        id: 'c1',
        revision: 1,
        title: 'Anthropic',
        protocol: 'anthropic-messages-v1' as const,
        endpoint: 'https://api.anthropic.com',
        enabled: true,
        credential: { kind: 'env' as const, name: 'ANTHROPIC_API_KEY' },
        catalog: [],
        catalogError: null,
      },
    };
    const sharedScene = {
      allowSkip: false,
      styleGuidance: 'Subtle anime coloring.',
      negativeGuidance: 'lowres, blurry',
      characterProfiles: [
        sceneCharacterProfile({
          name: 'Mira',
          gender: 'girl',
          appearance: 'silver hair, red eyes',
          outfits: [
            {
              id: 'uniform',
              label: '교복',
              prompt: 'navy blazer, skirt',
              parts: { top: 'navy blazer', bottom: 'pleated skirt' },
            },
          ],
          activeOutfitId: 'uniform',
        }),
      ],
      bot: 'Long bot setting description that stays fixed across all turns.',
      persona: 'Persona description fixed across turns.',
    };
    const staticCatalogEntry = {
      id: 'resource:0',
      revision: 1,
      title: 'Bot Card',
      role: 'bot',
      fields: [{ path: '/package/nativeRisu/card/character_book', entries: 42 }],
    };

    const turn1 = novelAIIllustrationPromptRequest(
      model,
      { ...sharedScene, text: 'Turn 1: Mira opens the classroom window at dawn.' },
      { temperature: null, cacheMode: 'automatic', maxOutputTokens: 2048 }
    );
    turn1.input.catalog = [staticCatalogEntry];

    const turn2 = novelAIIllustrationPromptRequest(
      model,
      {
        ...sharedScene,
        text: 'Turn 2: Mira laughs on the rooftop under evening clouds.',
        sceneAppearanceNotes: ['Previous cut sticky continuity: uniform, calm sunset'],
      },
      { temperature: null, cacheMode: 'automatic', maxOutputTokens: 2048 }
    );
    turn2.input.catalog = [
      staticCatalogEntry,
      { id: 'illustration:cut-1', revision: null, title: 'Turn 1 cut', role: 'prior-illustration' },
    ];

    const blocks1 = requestDataBlocks(turn1.input, 'illustration');
    const blocks2 = requestDataBlocks(turn2.input, 'illustration');
    expect(blocks1).toHaveLength(2);
    expect(blocks2).toHaveLength(2);
    expect(blocks1[0]).toBe(blocks2[0]);
    expect(blocks1[0]).toContain('Reference data (JSON):');
    expect(blocks1[0]).toContain('Long bot setting description');
    expect(blocks1[0]).toContain('pleated skirt');
    expect(blocks1[0]).not.toContain('Turn 1:');
    expect(blocks2[0]).not.toContain('prior-illustration');
    expect(blocks2[1]).toContain('prior-illustration');
    expect(blocks2[1]).toContain('Turn 2:');

    const anth1 = encodeAnthropic(turn1);
    const anth2 = encodeAnthropic(turn2);
    const anthBounds1 = providerCacheBoundaries('anthropic-messages-v1', anth1.body);
    const anthBounds2 = providerCacheBoundaries('anthropic-messages-v1', anth2.body);
    const msgBound1 = anthBounds1.find((b) => b.path === 'messages[0].content[0]');
    const msgBound2 = anthBounds2.find((b) => b.path === 'messages[0].content[0]');
    expect(msgBound1).toBeDefined();
    expect(msgBound1?.sha256).toBe(msgBound2?.sha256);

    const openaiTurn1 = {
      ...turn1,
      modelId: 'gpt-5.4',
      generation: { temperature: null, cacheMode: 'explicit' as const, maxOutputTokens: 2048 },
    };
    const openaiTurn2 = {
      ...turn2,
      modelId: 'gpt-5.4',
      generation: { temperature: null, cacheMode: 'explicit' as const, maxOutputTokens: 2048 },
    };
    const oaiBounds1 = providerCacheBoundaries(
      'openai-responses-v1',
      encodeResponses(openaiTurn1).body
    );
    const oaiBounds2 = providerCacheBoundaries(
      'openai-responses-v1',
      encodeResponses(openaiTurn2).body
    );
    expect(oaiBounds1[0]?.path).toBe('input[0].content[0]');
    expect(oaiBounds1[0]?.sha256).toBe(oaiBounds2[0]?.sha256);

    const placementBlocks = requestDataBlocks(
      {
        task: 'Connect these existing illustrations to translated paragraphs.',
        controls: { purpose: 'illustration-placement' },
        source: { targets: [], translationBlocks: [] },
      },
      'illustration'
    );
    expect(placementBlocks).toHaveLength(1);
  });

  test('applyNovelAICrossCharacterNegatives adds cross-character hair/eye negatives without mutating positive prompts', () => {
    const result = applyNovelAICrossCharacterNegatives({
      prompt: '2girls, cafe, warm light',
      negativePrompt: 'blurry',
      caption: '두 사람이 마주 앉았다.',
      characters: [
        {
          name: 'Mira',
          prompt: 'girl, mira, silver hair, red eyes, smiling',
          negativePrompt: '',
          position: { x: 0.3, y: 0.5 },
        },
        {
          name: 'Ara',
          prompt: 'girl, ara, black hair, golden eyes, reading',
          negativePrompt: 'red eyes',
          position: { x: 0.7, y: 0.5 },
        },
      ],
    });

    expect(result.prompt).toBe('2girls, cafe, warm light');
    expect(result.characters?.[0]?.prompt).toBe('girl, mira, silver hair, red eyes, smiling');
    expect(result.characters?.[0]?.negativePrompt).toContain('black hair');
    expect(result.characters?.[0]?.negativePrompt).toContain('golden eyes');
    expect(result.characters?.[1]?.negativePrompt).toBe('red eyes, silver hair');
  });

  test('applyNovelAICrossCharacterNegatives extracts hyphenated and prose-modified V5 hair/eye colors without self-negating shared base hues', () => {
    const result = applyNovelAICrossCharacterNegatives({
      prompt: '2girls, dim bedroom, warm candlelight',
      negativePrompt: 'lowres',
      caption: '두 검령이 나란히 앉아 있다.',
      characters: [
        {
          prompt:
            'girl, She has cascading platinum-blonde wavy hair and clear glowing amber-gold almond eyes.',
          negativePrompt: '',
          position: { x: 0.32, y: 0.52 },
        },
        {
          prompt:
            'girl, She has layered silver-white medium hair, blonde hair ribbon, and vivid glowing blood-red narrowed eyes.',
          negativePrompt: '',
          position: { x: 0.68, y: 0.54 },
        },
      ],
    });

    expect(result.characters?.[0]?.negativePrompt).toBe('silver hair, white hair, red eyes');
    expect(result.characters?.[1]?.negativePrompt).toBe(
      'platinum blonde hair, amber eyes, golden eyes'
    );
  });
});

describe('NovelAI V5 & simplified ComfyUI prompt composition', () => {
  test('composeFixedPrompt keeps suffix at the end of the tag lane before prose without period-comma glitches', () => {
    expect(
      composeFixedPrompt({
        body: '1girl, blue archive, cafe, warm lamp light\nWarm pendant light spills across the rain-streaked glass.',
        suffix: 'high complexity, 0.7::artist:sample ::',
        novelaiSpacing: true,
      })
    ).toBe(
      '1girl, blue archive, cafe, warm lamp light, high complexity, 0.7::artist:sample ::\nWarm pendant light spills across the rain-streaked glass.'
    );

    expect(
      composeFixedPrompt({
        body: '1girl, cafe, warm light. Soft afternoon rays spill across the wooden table.',
        suffix: 'high complexity, artist:sample',
        novelaiSpacing: true,
      })
    ).toBe(
      '1girl, cafe, warm light, high complexity, artist:sample\nSoft afternoon rays spill across the wooden table.'
    );

    expect(
      composeFixedPrompt({
        prefix: 'masterpiece, best quality',
        body: '1girl, rooftop, twilight',
        suffix: 'soft rim lighting',
      })
    ).toBe('masterpiece, best quality, 1girl, rooftop, twilight, soft rim lighting');
  });

  test('fixes NovelAI numeric emphasis spacing and splits segments without breaking nested weights or kaomoji', () => {
    expect(fixNovelAIEmphasisSpacing('1.3::warm light, rain::')).toBe('1.3::warm light, rain::');
    expect(fixNovelAIEmphasisSpacing('1.3::2025::')).toBe('1.3::2025 ::');
    expect(fixNovelAIEmphasisSpacing('1.2::glowing lantern, night')).toBe(
      '1.2::glowing lantern, night ::'
    );
    expect(
      splitPromptSegments(
        '0.5::1.2::pleated skirt, belt :: ::, (@mx2j:1.1), (masterpiece, best quality:1.1), :(, blue eyes'
      )
    ).toEqual([
      '0.5::1.2::pleated skirt, belt :: ::',
      '(@mx2j:1.1)',
      '(masterpiece, best quality:1.1)',
      ':(',
      'blue eyes',
    ]);
  });

  test('parses NovelAI V5 native basePrompt + characters and supports lossless preset switching via finalizeIllustrationPrompt', () => {
    const plan = parseIllustrationPlan(
      JSON.stringify({
        aspect: 'landscape',
        basePrompt: '2girls, cafe, warm evening light\nSteam rises gently from two ceramic mugs.',
        characters: [
          {
            name: 'Mira',
            prompt: 'girl, silver hair, red eyes, white shirt, gentle smile, source#hold hands',
            negativePrompt: '',
            position: { x: 0.32, y: 0.5 },
          },
          {
            name: 'Ara',
            prompt: 'girl, black hair, golden eyes, cardigan, target#hold hands',
            position: 'auto',
          },
        ],
        negativePrompt: 'crowd',
        caption: '카페에서 두 사람이 손을 맞잡았다.',
      }),
      false,
      { novelai: true }
    );
    if (plan.kind !== 'generate') throw new Error('expected generate');
    expect(plan.prompt.characters?.[0]?.name).toBe('Mira');
    expect(plan.prompt.characters?.[1]?.position).toBe('auto');

    const withPresetA = finalizeIllustrationPrompt(plan.prompt, {
      mode: 'novelai',
      fixedPositiveSuffix: 'high complexity, 0.7::artist:alpha ::',
      fixedNegative: 'legacy_neg_a',
      aspectMode: 'auto',
      allowedAspects: ['portrait', 'landscape'],
    });
    expect(withPresetA.aspect).toBe('landscape');
    expect(withPresetA.prompt).toBe(
      '2girls, cafe, warm evening light, high complexity, 0.7::artist:alpha ::\nSteam rises gently from two ceramic mugs.'
    );
    expect(withPresetA.negativePrompt).toBe('legacy_neg_a, crowd');
    expect(withPresetA.characters?.[0]?.negativePrompt).toContain('black hair');
    expect(withPresetA.characters?.[1]?.negativePrompt).toContain('silver hair');

    // Re-finalizing with Preset B uses rawPrompt/rawNegativePrompt/rawCharacters cleanly
    const withPresetB = finalizeIllustrationPrompt(withPresetA, {
      mode: 'novelai',
      directingMode: 'comic',
      fixedPositiveSuffix: '0.6::artist:beta ::',
      fixedNegative: 'clean_neg_b',
      aspectMode: 'fixed',
    });
    expect(withPresetB.aspect).toBeUndefined();
    expect(withPresetB.prompt).toContain('0.6::artist:beta ::');
    expect(withPresetB.prompt).toContain('comic');
    expect(withPresetB.prompt).not.toContain('artist:alpha');
    expect(withPresetB.negativePrompt).toBe('clean_neg_b, crowd');
    expect(withPresetB.negativePrompt).not.toContain('legacy_neg_a');

    // Ensemble distributes unpositioned characters evenly across the x-axis
    const ensemble = finalizeIllustrationPrompt(
      {
        prompt: '2girls, 1boy, plaza',
        negativePrompt: '',
        caption: '광장',
        characters: [
          { name: 'A', prompt: 'girl, standing', negativePrompt: '', position: 'auto' },
          { name: 'B', prompt: 'boy, standing', negativePrompt: '', position: 'auto' },
          { name: 'C', prompt: 'girl, waving', negativePrompt: '', position: 'auto' },
        ],
      },
      { mode: 'novelai', directingMode: 'ensemble' }
    );
    expect(ensemble.characters?.map((c) => c.position)).toEqual([
      { x: 0.2, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.8, y: 0.5 },
    ]);
  });

  test('preserves NovelAI Text: dialogue block at the absolute end of base and character prompts', () => {
    expect(
      composeFixedPrompt({
        body: '1girl, blue archive, speech bubble, text, korean text\nShe turns sharply toward the doorway.\nText: 잠깐만요!\n\n거기 서세요!',
        suffix: 'high complexity, 0.6::artist:sample ::, comic',
        novelaiSpacing: true,
      })
    ).toBe(
      '1girl, blue archive, speech bubble, text, korean text, high complexity, 0.6::artist:sample ::, comic\nShe turns sharply toward the doorway.\nText: 잠깐만요!\n\n거기 서세요!'
    );

    expect(
      composeFixedPrompt({
        body: '1girl, speech bubble, text, english text, text:Hello, world!',
        suffix: 'high complexity, artist:sample',
        novelaiSpacing: true,
      })
    ).toBe(
      '1girl, speech bubble, text, english text, high complexity, artist:sample\nText: Hello, world!'
    );
  });

  test('converts per-character and cross-character negatives to inline weights in Medium Effort while keeping lossless High Effort reroll', () => {
    const rawPrompt = {
      prompt: '2girls, tent interior, warm lantern light',
      negativePrompt: 'crowd',
      caption: '텐트 안의 두 사람',
      characters: [
        {
          name: 'Chihiro',
          prompt:
            'girl, chihiro (blue archive), dark blue hair, yellow eyes, white shirt\nLooking down softly.',
          negativePrompt: 'glasses',
          position: { x: 0.35, y: 0.5 },
        },
        {
          name: 'Hare',
          prompt:
            'girl, hare (blue archive), white hair, green eyes, hoodie, speech bubble, text, text:잠깐만',
          negativePrompt: '',
          position: { x: 0.65, y: 0.5 },
        },
      ],
    };

    const medium = finalizeIllustrationPrompt(rawPrompt, {
      mode: 'novelai',
      novelaiMediumEffort: true,
      directingMode: 'comic',
      fixedPositiveSuffix: 'high complexity',
    });
    expect(medium.characters?.[0]?.negativePrompt).toBe('');
    expect(medium.characters?.[0]?.prompt).toBe(
      'girl, chihiro (blue archive), dark blue hair, yellow eyes, white shirt, -1.2::glasses, white hair, green eyes ::\nLooking down softly.'
    );
    expect(medium.characters?.[1]?.negativePrompt).toBe('');
    expect(medium.characters?.[1]?.prompt).toBe(
      'girl, hare (blue archive), white hair, green eyes, hoodie, speech bubble, text, -1.2::dark blue hair, yellow eyes ::\nText: 잠깐만'
    );

    // Lossless reroll back to High Effort restores standard negativePrompt without inline bleed
    const backToHigh = finalizeIllustrationPrompt(medium, {
      mode: 'novelai',
      novelaiMediumEffort: false,
      fixedPositiveSuffix: 'high complexity',
    });
    expect(backToHigh.characters?.[0]?.prompt).not.toContain('-1.2::');
    expect(backToHigh.characters?.[0]?.negativePrompt).toBe('glasses, white hair, green eyes');
    expect(backToHigh.characters?.[1]?.negativePrompt).toBe('dark blue hair, yellow eyes');
  });

  test('injects cacheable novelaiRuntimeNote for Medium Effort and V4.5 and uses NovelAI Text: comic addendum', () => {
    const model = {
      id: 'm1',
      revision: 1,
      title: 'Claude',
      connectionId: 'c1',
      modelId: 'claude-sonnet-4-5',
      maxOutputTokens: 2048,
      temperature: null,
      connection: {
        id: 'c1',
        revision: 1,
        title: 'Anthropic',
        protocol: 'anthropic-messages-v1' as const,
        endpoint: 'https://api.anthropic.com',
        enabled: true,
        credential: { kind: 'env' as const, name: 'ANTHROPIC_API_KEY' },
        catalog: [],
        catalogError: null,
      },
    };
    const mediumReq = novelAIIllustrationPromptRequest(
      model,
      {
        text: 'Scene 1: "잠깐만요!"',
        styleGuidance: 'clean cel',
        negativeGuidance: 'lowres',
        directingMode: 'comic',
        novelaiTargetMode: 'v5-medium-effort',
        bot: 'Bot card',
        persona: null,
        allowSkip: false,
      },
      { temperature: null, maxOutputTokens: 1024 }
    );
    expect(mediumReq.stable.contract).toContain('Text: <verbatim short line>');
    expect(mediumReq.stable.contract).not.toContain('speech bubbles out of the illustration');
    const blocks = requestDataBlocks(mediumReq.input, 'illustration');
    expect(blocks[0]).toContain('novelaiRuntimeNote');
    expect(blocks[0]).toContain('nai-diffusion-5-full-medium');

    const v4Req = novelAIIllustrationPromptRequest(
      model,
      {
        text: 'Scene 1',
        styleGuidance: 'clean cel',
        negativeGuidance: 'lowres',
        novelaiTargetMode: 'v4',
        bot: 'Bot card',
        persona: null,
        allowSkip: false,
      },
      { temperature: null, maxOutputTokens: 1024 }
    );
    expect((v4Req.input.source as Record<string, unknown>).novelaiRuntimeNote).toContain(
      'NovelAI V4/V4.5 target model'
    );
  });

  test('simplifies ComfyUI composition and maps standard plus legacy workflow placeholders cleanly', () => {
    const flatFinal = finalizeIllustrationPrompt(
      { prompt: '1girl, rooftop, twilight', negativePrompt: 'blurry', caption: '옥상' },
      {
        mode: 'comfyui',
        fixedPositivePrefix: 'masterpiece, best quality',
        fixedPositiveSuffix: 'soft lighting',
        fixedNegative: 'worst quality',
      }
    );
    expect(flatFinal.prompt).toBe(
      'masterpiece, best quality, 1girl, rooftop, twilight, soft lighting'
    );
    expect(flatFinal.negativePrompt).toBe('worst quality, blurry');

    const workflow = parseComfyWorkflow(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_prompt}}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_neg}}' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_anima}}' } },
        '4': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_ilxl}}' } },
        '5': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_ilxl}}' } },
        '6': {
          class_type: 'EmptyLatentImage',
          inputs: { width: '{{width}}', height: '{{height}}' },
        },
        '7': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
        '8': { class_type: 'KSampler', inputs: { seed: '{{seed_2}}' } },
        '9': { class_type: 'LoadImage', inputs: { image: '{{ref_character}}' } },
        '10': { class_type: 'LoadImage', inputs: { image: '{{ref_style}}' } },
      })
    );
    const detected = detectComfyWorkflowPlaceholders(workflow);
    expect(detected.has('{{ref_character}}')).toBe(true);
    expect(detected.has('{{ref_style}}')).toBe(true);
    expect(detected.has('{{ref_outfit}}')).toBe(false);

    const filled = fillComfyWorkflow(workflow, {
      prompt: flatFinal.prompt,
      negativePrompt: flatFinal.negativePrompt,
      seed: 11,
      seed2: 22,
      width: 1216,
      height: 832,
      refCharacter: 'char.png',
      refStyle: 'style.png',
    });
    expect(filled['1'].inputs.text).toBe(flatFinal.prompt);
    expect(filled['2'].inputs.text).toBe(flatFinal.negativePrompt);
    expect(filled['3'].inputs.text).toBe(flatFinal.prompt);
    expect(filled['4'].inputs.text).toBe(flatFinal.prompt);
    expect(filled['5'].inputs.text).toBe(flatFinal.negativePrompt);
    expect(filled['6'].inputs).toEqual({ width: 1216, height: 832 });
    expect(filled['7'].inputs.seed).toBe(11);
    expect(filled['8'].inputs.seed).toBe(22);
    expect(filled['9'].inputs.image).toBe('char.png');
    expect(filled['10'].inputs.image).toBe('style.png');

    expect(() =>
      parseComfyWorkflow(
        JSON.stringify({ '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{natural}}' } } })
      )
    ).not.toThrow();
    expect(() =>
      parseComfyWorkflow(
        JSON.stringify({ '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{tags}}' } } })
      )
    ).not.toThrow();
  });

  test('extracts gender and 5-part outfit zones from profile extractor output', () => {
    const profiles = sanitizeExtractedIllustrationProfiles(
      JSON.stringify({
        profiles: [
          {
            name: 'Mira',
            gender: 'girl',
            appearance: 'silver hair, amber eyes',
            outfits: [
              {
                label: '교복',
                prompt: '',
                parts: {
                  top: 'navy blazer, white shirt',
                  bottom: 'grey pleated skirt',
                  feet: 'brown loafers',
                },
              },
            ],
          },
        ],
      })
    );
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      name: 'Mira',
      gender: 'girl',
      appearance: 'silver hair, amber eyes',
    });
    expect(profiles[0]!.outfits?.[0]).toMatchObject({
      label: '교복',
      prompt: 'navy blazer, white shirt, grey pleated skirt, brown loafers',
      parts: {
        top: 'navy blazer, white shirt',
        bottom: 'grey pleated skirt',
        feet: 'brown loafers',
      },
    });
  });
});

describe('illustration preset organization, ordering, folders and default removal', () => {
  const mkPreset = (
    id: string,
    title: string,
    generator: IllustrationPreset['generator']
  ): IllustrationPreset => ({
    ...emptyIllustrationPreset(title),
    id,
    revision: 1,
    generator,
  });

  test('normalizeIllustrationPresetPreferences upgrades legacy payloads and prunes orphan folder refs', () => {
    const legacy = normalizeIllustrationPresetPreferences({
      revision: 3,
      defaultPresetId: 'p1',
      botPresets: { b1: 'p1', b2: '' },
      chatPresets: { c1: 'p2' },
    });
    expect(legacy).toEqual({
      revision: 3,
      defaultPresetId: 'p1',
      botPresets: { b1: 'p1' },
      chatPresets: { c1: 'p2' },
      folders: [],
      presetFolders: {},
      presetOrder: [],
      pinnedPresetIds: [],
      hideBuiltinDefault: false,
    });

    const cleared = normalizeIllustrationPresetPreferences({
      revision: 4,
      defaultPresetId: '',
      hideBuiltinDefault: true,
      folders: [
        { id: 'f1', title: '  수채화  ' },
        { id: 'f1', title: 'duplicate' },
        { id: 'f2', title: '   ' },
      ],
      presetFolders: { p1: 'f1', p2: 'missing-folder' },
      presetOrder: ['p2', 'p1', 'p2', ''],
      pinnedPresetIds: ['p1', 'p1'],
    });
    expect(cleared.defaultPresetId).toBe('');
    expect(cleared.hideBuiltinDefault).toBe(true);
    expect(cleared.folders).toEqual([{ id: 'f1', title: '수채화' }]);
    expect(cleared.presetFolders).toEqual({ p1: 'f1' });
    expect(cleared.presetOrder).toEqual(['p2', 'p1']);
    expect(cleared.pinnedPresetIds).toEqual(['p1']);

    const hiddenBuiltinStale = normalizeIllustrationPresetPreferences({
      revision: 5,
      defaultPresetId: DEFAULT_ILLUSTRATION_PRESET_ID,
      botPresets: { b1: DEFAULT_ILLUSTRATION_PRESET_ID, b2: 'p1' },
      chatPresets: { c1: DEFAULT_ILLUSTRATION_PRESET_ID },
      folders: [{ id: 'f1', title: '화풍' }],
      presetFolders: { [DEFAULT_ILLUSTRATION_PRESET_ID]: 'f1', p1: 'f1' },
      presetOrder: [DEFAULT_ILLUSTRATION_PRESET_ID, 'p1'],
      pinnedPresetIds: [DEFAULT_ILLUSTRATION_PRESET_ID, 'p1'],
      hideBuiltinDefault: true,
    });
    expect(hiddenBuiltinStale.defaultPresetId).toBe('');
    expect(hiddenBuiltinStale.botPresets).toEqual({ b2: 'p1' });
    expect(hiddenBuiltinStale.chatPresets).toEqual({});
    expect(hiddenBuiltinStale.presetFolders).toEqual({ p1: 'f1' });
    expect(hiddenBuiltinStale.presetOrder).toEqual(['p1']);
    expect(hiddenBuiltinStale.pinnedPresetIds).toEqual(['p1']);
  });

  test('orderIllustrationPresets, reorderIllustrationPresetIds and neighborIllustrationPresetTarget preserve deterministic custom order', () => {
    const items = [
      mkPreset('a', 'Alpha', 'novelai'),
      mkPreset('b', 'Beta', 'comfyui'),
      mkPreset('c', 'Gamma', 'codex'),
      mkPreset('d', 'Delta', 'novelai'),
    ];
    const ordered = orderIllustrationPresets(items, {
      presetOrder: ['c', 'stale-id', 'a'],
      pinnedPresetIds: ['d'],
    });
    expect(ordered.map((item) => item.id)).toEqual(['c', 'a', 'b', 'd']);

    const pinnedFirst = orderIllustrationPresets(
      items,
      { presetOrder: ['c', 'a'], pinnedPresetIds: ['d'] },
      { pinnedFirst: true }
    );
    expect(pinnedFirst.map((item) => item.id)).toEqual(['d', 'c', 'a', 'b']);

    expect(reorderIllustrationPresetIds(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(reorderIllustrationPresetIds(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
    expect(reorderIllustrationPresetIds(['a', 'b', 'c'], 'missing', 'a')).toEqual(['a', 'b', 'c']);
    expect(neighborIllustrationPresetTarget(['a', 'b', 'c'], 'a', -1)).toBeUndefined();
    expect(neighborIllustrationPresetTarget(['a', 'b', 'c'], 'c', 1)).toBeUndefined();
    expect(neighborIllustrationPresetTarget(['a', 'b', 'c'], 'b', -1)).toBe('a');
    expect(neighborIllustrationPresetTarget(['a', 'b', 'c'], 'a', 1)).toBe('c');
    expect(neighborIllustrationPresetTarget(['a', 'b', 'c'], 'b', 1)).toBeNull();
  });

  test('resolveEffectiveIllustrationPreset respects cleared default and hidden builtin without silent fallback', () => {
    const nai = mkPreset('p-nai', 'NAI 화풍', 'novelai');
    const comfy = mkPreset('p-comfy', 'Comfy Anima', 'comfyui');
    const clearedCatalog = {
      presets: [nai, comfy],
      preferences: {
        ...defaultIllustrationPresetPreferences(),
        defaultPresetId: '',
        hideBuiltinDefault: true,
        botPresets: { b1: 'p-nai' },
        chatPresets: { c1: 'p-comfy' },
      },
    };
    expect(resolveEffectiveIllustrationPreset(clearedCatalog, {})).toEqual({
      preset: null,
      source: 'none',
    });
    expect(resolveEffectiveIllustrationPreset(clearedCatalog, { botId: 'b1' })).toEqual({
      preset: nai,
      source: 'bot',
    });
    expect(
      resolveEffectiveIllustrationPreset(clearedCatalog, { botId: 'b1', chatId: 'c1' })
    ).toEqual({
      preset: comfy,
      source: 'chat',
    });

    const visibleBuiltinCatalog = {
      presets: [BUILTIN_ILLUSTRATION_PRESET, nai],
      preferences: {
        ...defaultIllustrationPresetPreferences(),
        defaultPresetId: '',
        hideBuiltinDefault: false,
      },
    };
    expect(resolveEffectiveIllustrationPreset(visibleBuiltinCatalog, {})).toEqual({
      preset: null,
      source: 'none',
    });

    const fallbackCatalog = {
      presets: [BUILTIN_ILLUSTRATION_PRESET, nai],
      preferences: {
        ...defaultIllustrationPresetPreferences(),
        defaultPresetId: 'deleted-id',
        hideBuiltinDefault: false,
      },
    };
    expect(resolveEffectiveIllustrationPreset(fallbackCatalog, {})).toEqual({
      preset: BUILTIN_ILLUSTRATION_PRESET,
      source: 'fallback',
    });
    expect(DEFAULT_ILLUSTRATION_PRESET_ID).toBe(BUILTIN_ILLUSTRATION_PRESET.id);

    const tieredCatalog = {
      presets: [nai, comfy],
      preferences: {
        ...defaultIllustrationPresetPreferences(),
        defaultPresetId: 'p-nai',
        hideBuiltinDefault: true,
        botPresets: { b1: 'p-comfy' },
        chatPresets: { c1: 'p-nai' },
      },
    };
    expect(
      resolveInheritedIllustrationPreset(tieredCatalog, { botId: 'b1', chatId: 'c1' }, 'chat')
    ).toEqual({ preset: comfy, source: 'bot' });
    expect(
      resolveInheritedIllustrationPreset(tieredCatalog, { botId: 'b1', chatId: 'c1' }, 'bot')
    ).toEqual({ preset: nai, source: 'global' });
    expect(
      resolveInheritedIllustrationPreset(tieredCatalog, { botId: 'b1', chatId: 'c1' }, 'global')
    ).toEqual({ preset: null, source: 'none' });
  });
});

describe('Wave B crop, img2img encoding, and context integrity contracts', () => {
  test('validates and normalizes illustration crop rectangles', () => {
    expect(isValidIllustrationCropRect({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 })).toBe(true);
    expect(isValidIllustrationCropRect({ x: -0.1, y: 0, w: 0.5, h: 0.5 })).toBe(false);
    expect(isValidIllustrationCropRect({ x: 0.6, y: 0, w: 0.5, h: 0.5 })).toBe(false);
    expect(isValidIllustrationCropRect({ x: 0, y: 0, w: 0.005, h: 0.5 })).toBe(false);
    expect(isValidIllustrationCropRect({ x: 0, y: 0, w: 0.5, h: 0.5, extra: 1 })).toBe(false);
    expect(normalizeIllustrationCropRect({ x: 0.123456, y: 0.2, w: 0.5, h: 0.4 })).toEqual({
      x: 0.1235,
      y: 0.2,
      w: 0.5,
      h: 0.4,
    });
  });

  test('novelAIReferenceImage extracts the requested crop region before V5 bucket sizing', async () => {
    const leftRed = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 220, g: 20, b: 20 } },
    })
      .png()
      .toBuffer();
    const rightBlue = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 20, g: 40, b: 230 } },
    })
      .png()
      .toBuffer();
    const combined = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .composite([
        { input: leftRed, left: 0, top: 0 },
        { input: rightBlue, left: 100, top: 0 },
      ])
      .png()
      .toBuffer();

    const cropped = await novelAIReferenceImage(combined, 'nai-diffusion-5-full', {
      x: 0.55,
      y: 0.1,
      w: 0.4,
      h: 0.8,
    });
    const { data, info } = await sharp(cropped).raw().toBuffer({ resolveWithObject: true });
    const midIndex =
      (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    expect(data[midIndex + 2]).toBeGreaterThan(200);
    expect(data[midIndex]).toBeLessThan(60);
  });

  test('novelAIImageRequest and encodeNovelAIImageRequest encode img2img in JSON and V5 multipart', () => {
    const png = Buffer.from(PNG_BASE64, 'base64');
    const settings = {
      model: 'nai-diffusion-5-full',
      width: 832,
      height: 1216,
      steps: 28,
      scale: 5.2,
      cfgRescale: 0.3,
      sampler: 'k_euler_ancestral' as const,
      noiseSchedule: 'karras' as const,
      qualityToggle: true,
      ucPreset: 0 as const,
      varietyPlus: false,
      effort: 'high' as const,
      timeoutMs: 120_000,
    };

    const jsonPrompt = {
      prompt: '1girl, cafe',
      negativePrompt: 'blurry',
      imageToImage: { image: png, strength: 0.55, noise: 0.05 },
    };
    const jsonReq = novelAIImageRequest(settings, jsonPrompt, 12345, 54321);
    expect(jsonReq.action).toBe('img2img');
    expect(jsonReq.parameters.image).toBe(png.toString('base64'));
    expect(jsonReq.parameters.strength).toBe(0.55);
    expect(jsonReq.parameters.noise).toBe(0.05);

    const encodedJson = encodeNovelAIImageRequest(settings, jsonPrompt, 12345, 54321);
    expect(encodedJson.contentType).toBe('application/json');

    const withRefPrompt = {
      prompt: '1girl, cafe',
      negativePrompt: 'blurry',
      references: [{ image: png, type: 'outfit' as const, strength: 0.6, fidelity: 1 }],
      imageToImage: { image: png, strength: 0.35 },
    };
    const encodedMultipart = encodeNovelAIImageRequest(settings, withRefPrompt, 12345, 54321);
    expect(encodedMultipart.contentType).toContain('multipart/form-data');
    const bodyText = Buffer.from(encodedMultipart.body).toString('latin1');
    expect(bodyText).toContain('name="image"');
    expect(bodyText).toContain('name="director_ref_0"');
    expect(bodyText).toContain('"action":"img2img"');
    expect(bodyText).toContain('"image_cache_secret_key"');
    expect(bodyText).toContain('"base_caption":"costume"');
  });

  test('keeps adult fiction seal trailing across prompt contracts, directing modes, and appended notes', () => {
    for (const contract of [
      ILLUSTRATION_PROMPT_CONTRACT,
      NOVELAI_ILLUSTRATION_PROMPT_CONTRACT,
      CODEX_ILLUSTRATION_PROMPT_CONTRACT,
    ]) {
      expect(contract).toContain(ILLUSTRATION_CONTEXT_GUARD);
      expect(contract.endsWith(ILLUSTRATION_ADULT_FICTION_CONTEXT)).toBe(true);
    }
    expect(NOVELAI_ILLUSTRATION_PROMPT_CONTRACT).toContain('age-neutral gender tokens');
    expect(NOVELAI_ILLUSTRATION_PROMPT_CONTRACT).toContain('1.2::tags ::');
    expect(NOVELAI_ILLUSTRATION_PROMPT_CONTRACT).toContain('source#action');

    const withNote = appendIllustrationContractNote(
      NOVELAI_ILLUSTRATION_PROMPT_CONTRACT,
      'Catalog text fields are complete.'
    );
    expect(withNote).toContain('Catalog text fields are complete.');
    expect(withNote.endsWith(ILLUSTRATION_ADULT_FICTION_CONTEXT)).toBe(true);

    const model = {
      id: 'm1',
      revision: 1,
      title: 'Test Model',
      connectionId: 'c1',
      modelId: 'gemini-4-carbon',
      maxOutputTokens: 4096,
      temperature: null,
      connection: {
        id: 'c1',
        revision: 1,
        title: 'Vertex',
        protocol: 'vertex-gemini-v1' as const,
        endpoint:
          'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models',
        enabled: true,
        catalog: [],
        catalogError: null,
      },
    };
    const scene = {
      text: 'Scene text.',
      styleGuidance: '',
      negativeGuidance: '',
      directingMode: 'pov' as const,
      bot: null,
      persona: null,
      allowSkip: false,
    };
    const single = novelAIIllustrationPromptRequest(model, scene, {
      temperature: null,
      maxOutputTokens: 2048,
    });
    expect(single.stable.contract).toContain('DIRECTING MODE — POV');
    expect(single.stable.contract.endsWith(ILLUSTRATION_ADULT_FICTION_CONTEXT)).toBe(true);
    expect(single.input.controls.contentPolicy).toBe(ILLUSTRATION_ADULT_FICTION_CONTEXT);

    const sourceText = 'Paragraph one.\n\nParagraph two.';
    const source = {
      id: 's1',
      chatId: 'ch1',
      parentRevision: null,
      runId: 'r1',
      text: sourceText,
      hash: createHash('sha256').update(sourceText).digest('hex'),
    };
    const board = storyboardRequest(
      model,
      scene,
      source,
      { maxTargets: 2, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      { temperature: null, maxOutputTokens: 2048 }
    );
    expect(board.stable.contract).toContain(ILLUSTRATION_CONTEXT_GUARD);
    expect(board.stable.contract).toContain('at most 22');
    expect(board.stable.contract.endsWith(ILLUSTRATION_ADULT_FICTION_CONTEXT)).toBe(true);
    expect(board.input.controls.contentPolicy).toBe(ILLUSTRATION_ADULT_FICTION_CONTEXT);
    const boardBlocks = requestDataBlocks(board.input, 'illustration');
    expect(boardBlocks).toHaveLength(2);
    expect(boardBlocks[0]).not.toContain(ILLUSTRATION_ADULT_FICTION_CONTEXT);
    expect(boardBlocks[1]).toContain(ILLUSTRATION_ADULT_FICTION_CONTEXT);

    const v4Board = storyboardRequest(
      model,
      { ...scene, novelaiTargetMode: 'v4' },
      source,
      { maxTargets: 2, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      { temperature: null, maxOutputTokens: 2048 }
    );
    expect(v4Board.stable.contract).toContain('at most 6');
    expect(v4Board.stable.contract).not.toContain('at most 22');

    const placement = illustrationPlacementRequest(
      model,
      scene,
      source,
      source,
      {
        target: {
          mode: 'translation',
          textHash: source.hash,
          translationJobId: 'tj1',
          translationRevision: 1,
        },
        targetSetHash: 'th1',
        targets: [],
      },
      { temperature: null, maxOutputTokens: 1024 }
    );
    expect(placement.input.controls.contentPolicy).toBe(ILLUSTRATION_ADULT_FICTION_CONTEXT);
  });

  test('sanitizes illustration refusal reasons to safe enum codes only', () => {
    expect(sanitizeIllustrationRefusalReason('SAFETY')).toBe('SAFETY');
    expect(sanitizeIllustrationRefusalReason('  PROHIBITED_CONTENT  ')).toBe('PROHIBITED_CONTENT');
    expect(sanitizeIllustrationRefusalReason('Cannot generate prompt for this passage.')).toBe(
      undefined
    );
    expect(sanitizeIllustrationRefusalReason('')).toBe(undefined);
    expect(sanitizeIllustrationRefusalReason(null)).toBe(undefined);
  });
});
