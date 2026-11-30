import { describe, expect, test } from 'vitest';
import {
  applyNovelAICanonAndNegatives,
  compileAnimaText,
  compileComfyPromptBundle,
  compileIlxlText,
  compileOutfitForFraming,
  compileStructuredCut,
  detectComfyWorkflowPlaceholders,
  detectImageMime,
  effectiveCharacterAppearance,
  excerptScene,
  fillComfyWorkflow,
  finalizeIllustrationPrompt,
  fixNovelAIEmphasisSpacing,
  illustrationPromptRequest,
  ILLUSTRATION_EXCERPT_TOKENS,
  IllustrationError,
  isRetryableIllustrationCode,
  parseCodexIllustrationCaption,
  parseComfyWorkflow,
  parseIllustrationPlan,
  pruneHiddenAppearanceTraits,
  randomComfySeed,
  splitPromptSegments,
} from '../core/illustration.js';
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

  test('effectiveCharacterAppearance combines fixed appearance with active outfit slot', () => {
    expect(
      effectiveCharacterAppearance({
        appearance: 'silver hair, blue eyes',
        outfits: [
          { id: 'school', label: '교복', prompt: 'navy blazer, white shirt' },
          { id: 'casual', label: '사복', prompt: 'cream knit sweater' },
        ],
        activeOutfitId: 'casual',
      })
    ).toBe('silver hair, blue eyes; active outfit (사복): cream knit sweater');

    expect(
      effectiveCharacterAppearance({
        appearance: 'silver hair, blue eyes',
        outfits: [{ id: 'school', label: '교복', prompt: 'navy blazer' }],
      })
    ).toBe('silver hair, blue eyes');
  });

  test('applyNovelAICanonAndNegatives injects missing canon tags and cross-character hair/eye negatives without polluting base_caption', () => {
    const result = applyNovelAICanonAndNegatives(
      {
        prompt: '2girls, cafe, warm light',
        negativePrompt: 'blurry',
        caption: '두 사람이 마주 앉았다.',
        characters: [
          {
            prompt: 'girl, mira, silver hair, red eyes, smiling',
            negativePrompt: '',
            position: { x: 0.3, y: 0.5 },
          },
          {
            prompt: 'girl, ara, black hair, golden eyes, reading',
            negativePrompt: 'red eyes',
            position: { x: 0.7, y: 0.5 },
          },
        ],
      },
      [{ name: 'Mira', appearance: 'silver hair, red scarf' }]
    );

    expect(result.prompt).toBe('2girls, cafe, warm light');
    expect(result.characters?.[0]?.prompt).toContain('red scarf');
    expect(result.characters?.[0]?.negativePrompt).toContain('black hair');
    expect(result.characters?.[0]?.negativePrompt).toContain('golden eyes');
    expect(result.characters?.[1]?.negativePrompt).toBe('red eyes, silver hair');
  });

  test('applyNovelAICanonAndNegatives extracts hyphenated and prose-modified V5 hair/eye colors without self-negating shared base hues', () => {
    const result = applyNovelAICanonAndNegatives({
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

describe('structured illustration compiler, framing pruning and syntax guards', () => {
  const schoolOutfit = {
    prompt: 'beret, blazer, skirt, socks, loafers',
    parts: {
      head: 'cream beret',
      top: 'navy blazer, white blouse',
      bottom: 'pleated skirt',
      legs: 'black thighhighs',
      feet: 'brown loafers',
    },
  };

  test('prunes and weights 5-part outfits according to camera framing', () => {
    expect(compileOutfitForFraming(schoolOutfit, 'portrait', 'novelai')).toBe(
      'cream beret, navy blazer, white blouse'
    );
    expect(compileOutfitForFraming(schoolOutfit, 'upper_body', 'novelai')).toBe(
      'cream beret, navy blazer, white blouse, 0.5::pleated skirt ::'
    );
    expect(compileOutfitForFraming(schoolOutfit, 'cowboy_shot', 'novelai')).toBe(
      'cream beret, navy blazer, white blouse, pleated skirt, 0.8::black thighhighs ::'
    );
    expect(compileOutfitForFraming(schoolOutfit, 'lower_body', 'comfyui')).toBe(
      'pleated skirt, black thighhighs, brown loafers'
    );
    expect(compileOutfitForFraming(schoolOutfit, 'full_body', 'novelai')).toBe(
      'cream beret, navy blazer, white blouse, pleated skirt, black thighhighs, brown loafers'
    );
  });

  test('prunes unseen face/eye traits when facing away unless looking back, and drops head traits on lower_body', () => {
    const traits = 'long silver hair, amber eyes, gentle smile, slender';
    expect(pruneHiddenAppearanceTraits(traits, 'upper_body', 'back', ['standing'])).toBe(
      'long silver hair, slender'
    );
    expect(
      pruneHiddenAppearanceTraits(traits, 'upper_body', 'back', ['looking over shoulder'])
    ).toBe(traits);
    expect(pruneHiddenAppearanceTraits(traits, 'lower_body', 'front')).toBe('slender');
    expect(
      pruneHiddenAppearanceTraits(
        '1.15::long silver hair, amber eyes ::, slender',
        'upper_body',
        'back'
      )
    ).toBe('1.15::long silver hair ::, slender');
  });

  test('guards fixedPositiveSuffix against face/head bleed on no-humans, back-facing, and lower-body cuts', () => {
    const faceSuffix =
      '1.1::expressive anime eyes, refined eyelashes, minimal nose line, clean facial proportions, subtle depth of field ::';

    const swordCut = compileStructuredCut(
      {
        scene: {
          subjectCount: 'no humans',
          camera: ['macro close-up'],
          objects: ['sword', 'velvet cloth'],
        },
      },
      'lowres',
      {
        mode: 'novelai',
        fixedPositivePrefix: 'ultra complexity, year 2025',
        fixedPositiveSuffix: faceSuffix,
      }
    );
    expect(swordCut.prompt).not.toContain('eyes');
    expect(swordCut.prompt).not.toContain('eyelashes');
    expect(swordCut.prompt).not.toContain('nose');
    expect(swordCut.prompt).not.toContain('facial');
    expect(swordCut.prompt).toContain('1.1::subtle depth of field ::');

    const backCut = compileStructuredCut(
      {
        framing: 'upper_body',
        scene: { subjectCount: '1girl, solo', environment: ['night balcony'] },
        characters: [{ name: 'Mira', subject: 'girl', facing: 'back', pose: ['standing'] }],
      },
      'lowres',
      {
        mode: 'novelai',
        fixedPositiveSuffix: faceSuffix,
      }
    );
    expect(backCut.prompt).not.toContain('eyelashes');
    expect(backCut.prompt).not.toContain('nose');
    expect(backCut.prompt).toContain('1.1::subtle depth of field ::');

    const frontCut = compileStructuredCut(
      {
        framing: 'upper_body',
        scene: { subjectCount: '1girl, solo', environment: ['sunlit balcony'] },
        characters: [{ name: 'Mira', subject: 'girl', facing: 'front', pose: ['standing'] }],
      },
      'lowres',
      {
        mode: 'novelai',
        fixedPositiveSuffix: faceSuffix,
      }
    );
    expect(frontCut.prompt).toContain('expressive anime eyes');
    expect(frontCut.prompt).toContain('refined eyelashes');
  });

  test('fixes NovelAI numeric emphasis spacing and balances unclosed blocks without splitting internal commas', () => {
    expect(fixNovelAIEmphasisSpacing('1.3::warm light, rain::')).toBe('1.3::warm light, rain::');
    expect(fixNovelAIEmphasisSpacing('1.3::2025::')).toBe('1.3::2025 ::');
    expect(fixNovelAIEmphasisSpacing('1.2::glowing lantern, night')).toBe(
      '1.2::glowing lantern, night ::'
    );
  });

  test('compiles structured ComfyUI cuts cleanly without Codex JSON leakage and respects width/height placeholders', () => {
    const compiled = compileStructuredCut(
      {
        aspect: 'landscape',
        framing: 'upper_body',
        scene: {
          subjectCount: '1girl, solo',
          environment: ['rooftop', 'twilight'],
          prose: 'Violet evening light frames the skyline behind her.',
        },
        characters: [
          {
            name: 'Mira',
            framing: 'portrait',
            pose: ['standing'],
            expression: ['soft smile'],
            prose: 'She holds a small notebook near her chest.',
          },
        ],
      },
      'blurry',
      {
        mode: 'comfyui',
        characterProfiles: [
          {
            name: 'Mira',
            gender: 'girl',
            appearance: 'silver hair, amber eyes',
            outfits: [{ id: 'school', label: '교복', ...schoolOutfit }],
            activeOutfitId: 'school',
          },
        ],
        visualCanon: [{ name: 'Mira', appearance: 'silver hair, hair ribbon' }],
        fixedPositivePrefix: 'masterpiece, best quality, score_7, safe',
        fixedNegative: 'worst quality, score_1',
        aspectMode: 'auto',
        allowedAspects: ['portrait', 'landscape'],
      }
    );

    expect(compiled.aspect).toBe('landscape');
    expect(compiled.prompt).toContain('masterpiece, best quality, score_7, safe');
    expect(compiled.prompt).toContain('navy blazer, white blouse');
    expect(compiled.prompt).not.toContain('pleated skirt');
    expect(compiled.prompt).not.toContain('Shared character identity');
    expect(compiled.negativePrompt).toBe('worst quality, score_1, blurry');

    const flatFinal = finalizeIllustrationPrompt(
      { prompt: '1girl, rooftop', negativePrompt: 'blurry', caption: '옥상' },
      {
        mode: 'comfyui',
        visualCanon: [{ name: 'Mira', appearance: 'silver hair' }],
        fixedPositivePrefix: 'masterpiece',
        fixedNegative: 'worst quality',
      }
    );
    expect(flatFinal.prompt).toBe('masterpiece, 1girl, rooftop');
    expect(flatFinal.prompt).not.toContain('Shared character identity');
    expect(flatFinal.negativePrompt).toBe('worst quality, blurry');

    const wf = parseComfyWorkflow(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
        '2': {
          class_type: 'EmptyLatentImage',
          inputs: { width: '{{width}}', height: '{{height}}' },
        },
        '3': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
      })
    );
    const filled = fillComfyWorkflow(wf, {
      prompt: 'test',
      negativePrompt: '',
      seed: 9,
      width: 1216,
      height: 832,
    });
    expect(filled['2'].inputs).toEqual({ width: 1216, height: 832 });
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

  test('compiles Anima, ILXL, and dual-stage Anima+ILXL prompt bundles deterministically', () => {
    const anima = compileAnimaText(
      'artist:hiten_ke, score_7, score_8_up, 1.3::long_silver_hair::, -1::hat::, 0::blur::, {golden_eyes}, alice (blue archive), already \\(escaped\\), source#hug, target#hug, mutual#hold_hands, ^_^, long silver hair\n\nWarm lantern light spills across the quiet pier.'
    );
    expect(anima).toContain('@hiten ke');
    expect(anima).toContain('score_7, score_8_up');
    expect(anima).toContain('long silver hair');
    expect(anima).toContain('golden eyes');
    expect(anima).toContain('alice \\(blue archive\\)');
    expect(anima).toContain('already \\(escaped\\)');
    expect(anima).toContain('hug');
    expect(anima).toContain('hold hands');
    expect(anima).toContain('^_^');
    expect(anima).not.toContain('hat');
    expect(anima).not.toContain('blur');
    expect(anima).not.toContain('source#');
    expect(anima).not.toContain('target#');
    expect(anima).not.toContain('mutual#');
    expect(anima).toContain('\n\nWarm lantern light spills across the quiet pier.');

    const ilxl = compileIlxlText(
      '@hiten (hitenkei), 1.6::gentle smile::, (masterpiece:1.15), -1::hat::, source#hug, target#hug, Warm lantern light spills gently across the river tonight.'
    );
    expect(ilxl).toContain('artist:hiten \\(hitenkei\\)');
    expect(ilxl).toContain('(gentle smile:1.3)');
    expect(ilxl).toContain('(masterpiece:1.15)');
    expect(ilxl).toContain('hug');
    expect(ilxl).not.toContain('hat');
    expect(ilxl).not.toContain('target#');
    expect(ilxl).not.toContain('Warm lantern light');

    const structuredPlan = parseIllustrationPlan(
      JSON.stringify({
        aspect: 'landscape',
        framing: 'upper_body',
        scene: {
          subjectCount: '1girl',
          camera: ['from side'],
          environment: ['cafe', 'warm lighting'],
          prose: 'Warm lamp light spills across the wooden counter.',
        },
        characters: [
          {
            name: 'Mira',
            subject: 'girl',
            appearance: 'long_silver_hair, amber_eyes',
            pose: ['holding cup'],
            expression: ['gentle smile'],
            prose: 'She lifts the ceramic mug slowly.',
          },
        ],
        negativePrompt: 'lowres, -1::extra::',
        caption: '카페에서 미라가 컵을 들었다.',
      }),
      false
    );
    if (structuredPlan.kind !== 'generate') throw new Error('expected generate');
    const finalized = finalizeIllustrationPrompt(structuredPlan.prompt, {
      mode: 'comfyui',
      fixedPositivePrefix: 'masterpiece, score_7, safe, artist:sample_art',
      fixedNegative: 'worst quality, score_1',
      aspectMode: 'auto',
      allowedAspects: ['portrait', 'landscape'],
    });
    const bundle = compileComfyPromptBundle({
      codec: 'anima-ilxl',
      prompt: finalized,
      fixedPositivePrefix: 'masterpiece, score_7, safe, artist:sample_art',
      fixedNegative: 'worst quality, score_1',
      ilxlPositivePrefix: 'masterpiece, best quality, newest, artist:ilxl_art',
      ilxlNegative: 'lowres, bad anatomy, text',
    });
    expect(bundle.prompt).toBe(bundle.promptAnima);
    expect(bundle.promptAnima).toContain('@sample art');
    expect(bundle.promptAnima).toContain('score_7');
    expect(bundle.promptAnima).toContain('long silver hair');
    expect(bundle.promptAnima).toContain('Warm lamp light spills across the wooden counter.');
    expect(bundle.promptIlxl).toContain('artist:ilxl_art');
    expect(bundle.promptIlxl).not.toContain('@sample art');
    expect(bundle.promptIlxl).not.toContain('sample_art');
    expect(bundle.promptIlxl).not.toContain('Warm lamp light');
    expect(bundle.promptIlxl).not.toContain('ceramic mug slowly');
    expect(bundle.negativeIlxl).toContain('bad anatomy');
    expect(bundle.negativeIlxl).not.toContain('score_1');
  });

  test('supports risu_prompt, two-stage Anima+ILXL, seed_2, and reference placeholders in ComfyUI workflows', () => {
    const risuWorkflow = parseComfyWorkflow(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_prompt}}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{risu_neg}}' } },
      })
    );
    const filledRisu = fillComfyWorkflow(risuWorkflow, {
      prompt: 'raw',
      promptAnima: 'masterpiece, @foo, 1girl',
      negativePrompt: 'worst quality',
      seed: 123,
    });
    expect(filledRisu['1'].inputs.text).toBe('masterpiece, @foo, 1girl');
    expect(filledRisu['2'].inputs.text).toBe('worst quality');

    const twoStage = parseComfyWorkflow(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_anima}}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt_ilxl}}' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_ilxl}}' } },
        '4': { class_type: 'KSampler', inputs: { seed: '{{seed}}' } },
        '5': { class_type: 'KSampler', inputs: { seed: '{{seed_2}}' } },
        '6': { class_type: 'LoadImage', inputs: { image: '{{ref_character}}' } },
        '7': { class_type: 'LoadImage', inputs: { image: '{{ref_style}}' } },
      })
    );
    const detected = detectComfyWorkflowPlaceholders(twoStage);
    expect(detected.has('{{ref_character}}')).toBe(true);
    expect(detected.has('{{ref_style}}')).toBe(true);
    expect(detected.has('{{ref_outfit}}')).toBe(false);
    const filledTwoStage = fillComfyWorkflow(twoStage, {
      prompt: 'anima text',
      promptAnima: 'anima text',
      promptIlxl: 'ilxl tags',
      negativePrompt: 'anima neg',
      negativeIlxl: 'ilxl neg',
      seed: 11,
      seed2: 22,
      refCharacter: 'char.png',
      refStyle: 'style.png',
    });
    expect(filledTwoStage['1'].inputs.text).toBe('anima text');
    expect(filledTwoStage['2'].inputs.text).toBe('ilxl tags');
    expect(filledTwoStage['3'].inputs.text).toBe('ilxl neg');
    expect(filledTwoStage['4'].inputs.seed).toBe(11);
    expect(filledTwoStage['5'].inputs.seed).toBe(22);
    expect(filledTwoStage['6'].inputs.image).toBe('char.png');
    expect(filledTwoStage['7'].inputs.image).toBe('style.png');
  });

  test('applies POV, ensemble, and comic directing modes deterministically in compileStructuredCut', () => {
    const povCompiled = compileStructuredCut(
      {
        framing: 'upper_body',
        scene: { subjectCount: '1girl', camera: ['eye level'], environment: ['cafe'] },
        characters: [
          {
            name: 'Mira',
            subject: 'girl',
            pose: ['leaning in'],
            expression: ['warm smile'],
            interactions: ['target#hold hands'],
            position: { x: 0.5, y: 0.5 },
          },
          {
            name: 'Jaeyeon',
            subject: 'boy',
            appearance: 'black hair, dark eyes',
            pose: ['reaching out'],
            expression: ['smiling'],
            interactions: ['source#hold hands'],
            position: { x: 0.25, y: 0.5 },
          },
        ],
      },
      '',
      {
        mode: 'novelai',
        directingMode: 'pov',
        personaName: 'Jaeyeon',
        characterProfiles: [
          { name: 'Mira', gender: 'girl', appearance: 'silver hair, red eyes' },
          {
            name: 'Jaeyeon',
            gender: 'boy',
            appearance: 'black hair, brown eyes',
            outfits: [{ id: 'coat', label: '코트', prompt: 'black coat, scarf' }],
            activeOutfitId: 'coat',
          },
        ],
      }
    );
    expect(povCompiled.prompt).toContain('pov');
    expect(povCompiled.characters).toHaveLength(2);
    expect(povCompiled.characters![1]!.prompt).toContain('pov hands');
    expect(povCompiled.characters![1]!.prompt).toContain('source#hold hands');
    expect(povCompiled.characters![1]!.prompt).not.toContain('black hair');
    expect(povCompiled.characters![1]!.prompt).not.toContain('brown eyes');
    expect(povCompiled.characters![1]!.prompt).not.toContain('black coat');
    expect(povCompiled.characters![1]!.position).toBe('auto');

    // Ensemble distributes unpositioned characters evenly across x-axis
    const ensemble = compileStructuredCut(
      {
        framing: 'full_body',
        scene: { subjectCount: '2girls, 1boy', environment: ['plaza'] },
        characters: [
          { name: 'A', subject: 'girl', pose: ['standing'] },
          { name: 'B', subject: 'boy', pose: ['standing'] },
          { name: 'C', subject: 'girl', pose: ['waving'] },
        ],
      },
      '',
      { mode: 'novelai', directingMode: 'ensemble' }
    );
    expect(ensemble.characters?.map((c) => c.position)).toEqual([
      { x: 0.2, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.8, y: 0.5 },
    ]);

    // Comic injects comic tag when absent
    const comic = compileStructuredCut(
      {
        framing: 'upper_body',
        scene: { subjectCount: '1girl', environment: ['classroom'] },
        characters: [{ name: 'Mira', subject: 'girl', expression: ['surprised'] }],
      },
      '',
      { mode: 'novelai', directingMode: 'comic' }
    );
    expect(comic.prompt).toContain('comic');
  });

  test('handles nested NAI emphasis, ComfyUI artist weights, kaomoji, POV subjectCount, and idempotent ComfyUI bundles', () => {
    // Nested NAI :: emphasis + balanced ComfyUI weights + unbalanced kaomoji :(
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

    // Anima preserves explicit ComfyUI (tag:weight) while escaping inner literal parens
    const anima = compileAnimaText(
      '(@mx2j:1.1), (@morikura en:1.2), (@ask_(askzy):1.1), nagisa (blue archive), 1.3::silver hair ::'
    );
    expect(anima).toBe(
      '(@mx2j:1.1), (@morikura en:1.2), (@ask \\(askzy\\):1.1), nagisa \\(blue archive\\), silver hair'
    );

    // ILXL preserves multi-tag weights and nested parens inside artist weights
    const ilxl = compileIlxlText(
      '(masterpiece, best quality:1.15), (@hiten (hitenkei):1.2), score_9'
    );
    expect(ilxl).toBe(
      '(masterpiece, best quality:1.15), (artist:hiten \\(hitenkei\\):1.2), score_9'
    );

    // ComfyUI bundle does not duplicate fixedPositiveSuffix across paragraphs, strips fixedPositivePrefix for ILXL even with whitespace differences, and is idempotent
    const structuredPlan = parseIllustrationPlan(
      JSON.stringify({
        framing: 'upper_body',
        scene: { subjectCount: '1girl', environment: ['cafe'] },
        characters: [{ name: 'Mira', subject: 'girl', appearance: 'silver_hair' }],
        negativePrompt: 'extra fingers',
        caption: '카페의 미라.',
      }),
      false
    );
    if (structuredPlan.kind !== 'generate') throw new Error('expected generate');
    const finalized = finalizeIllustrationPrompt(structuredPlan.prompt, {
      mode: 'comfyui',
      fixedPositivePrefix: 'masterpiece,  score_7, artist:anima_one,',
      fixedPositiveSuffix: 'soft rim lighting',
      fixedNegative: 'worst quality, score_1',
    });
    const bundle = compileComfyPromptBundle({
      codec: 'anima-ilxl',
      prompt: finalized,
      fixedPositivePrefix: 'masterpiece,  score_7, artist:anima_one,',
      fixedPositiveSuffix: 'soft rim lighting',
      fixedNegative: 'worst quality, score_1',
      ilxlPositivePrefix: 'masterpiece, best quality, artist:ilxl_two',
      ilxlNegative: 'lowres, bad anatomy',
    });
    expect(bundle.promptAnima.match(/soft rim lighting/gu)).toHaveLength(1);
    expect(bundle.promptAnima).toContain('@anima one');
    expect(bundle.promptIlxl).toContain('artist:ilxl_two');
    expect(bundle.promptIlxl).not.toContain('score_7');
    expect(bundle.promptIlxl).not.toContain('anima');
    expect(bundle.promptIlxl.match(/soft rim lighting/gu)).toHaveLength(1);
    expect(bundle.negativeIlxl).toContain('bad anatomy');
    expect(bundle.negativeIlxl).toContain('extra fingers');
    expect(bundle.negativeIlxl).not.toContain('score_1');
    // Idempotency on retry
    const secondPass = compileComfyPromptBundle({
      codec: 'anima-ilxl',
      prompt: {
        ...finalized,
        prompt: bundle.prompt,
        negativePrompt: bundle.negativePrompt,
      },
      fixedPositivePrefix: 'masterpiece,  score_7, artist:anima_one,',
      fixedPositiveSuffix: 'soft rim lighting',
      fixedNegative: 'worst quality, score_1',
      ilxlPositivePrefix: 'masterpiece, best quality, artist:ilxl_two',
      ilxlNegative: 'lowres, bad anatomy',
    });
    expect(secondPass.promptAnima).toBe(bundle.promptAnima);
    expect(compileIlxlText(bundle.promptIlxl)).toBe(bundle.promptIlxl);

    // POV strips decorated persona name ("재연 (주인공)" <-> "재연") and updates subjectCount (1girl, 1boy -> 1girl)
    const povReroll = compileStructuredCut(
      {
        framing: 'upper_body',
        scene: { subjectCount: '1girl, 1boy', environment: ['rooftop'] },
        characters: [
          { name: '세라', subject: 'girl', expression: ['gentle smile'] },
          { name: '재연', subject: 'boy', appearance: 'black hair', pose: ['standing'] },
        ],
      },
      '',
      {
        mode: 'novelai',
        directingMode: 'pov',
        personaName: '재연 (주인공)',
      }
    );
    expect(povReroll.prompt).toContain('pov');
    expect(povReroll.prompt).toContain('1girl');
    expect(povReroll.prompt).not.toContain('1boy');
    expect(povReroll.characters).toHaveLength(1);

    // Facing-away structured cut does not get unpruned visualCanon eyes re-injected by finalizeIllustrationPrompt
    const facingAwayPlan = parseIllustrationPlan(
      JSON.stringify({
        framing: 'upper_body',
        scene: { subjectCount: '1girl', environment: ['balcony'] },
        characters: [{ name: 'Mira', subject: 'girl', facing: 'back', pose: ['Mira standing'] }],
        negativePrompt: 'blurry',
        caption: '뒤돌아선 미라.',
      }),
      false,
      { novelai: true }
    );
    if (facingAwayPlan.kind !== 'generate') throw new Error('expected generate');
    const finalizedAway = finalizeIllustrationPrompt(facingAwayPlan.prompt, {
      mode: 'novelai',
      visualCanon: [{ name: 'Mira', appearance: 'silver hair, blue eyes, gentle smile' }],
    });
    expect(finalizedAway.characters?.[0]?.prompt).toContain('silver hair');
    expect(finalizedAway.characters?.[0]?.prompt).not.toContain('blue eyes');
    expect(finalizedAway.characters?.[0]?.prompt).not.toContain('gentle smile');

    // Natural/tags standalone workflow placeholders are accepted by parseComfyWorkflow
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
});
