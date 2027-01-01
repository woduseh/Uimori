import { DEFAULT_ILLUSTRATION_MAX_PER_SOURCE, ILLUSTRATION_MAX_PER_SOURCE } from '#contracts';
import { createSourceIllustrationsInput } from '#contracts/operations';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  defaultIllustrationSettings,
  illustrationPromptContinuationRequest,
  parseContinuedIllustrationPlan,
  parsePartialIllustrationPrompt,
  type Illustration,
  type IllustrationSettings,
} from '../core/illustration.js';
import { countUsedIllustrationSlots } from '../core/illustration-cuts.js';
import {
  decodePartialJsonString,
  scanPartialJsonArray,
  scanPartialJsonObject,
  trimPartialTagPrompt,
} from '../core/illustration-json.js';
import {
  mergeStoryboardParts,
  parsePartialStoryboard,
  parseStoryboard,
  storyboardRequest,
} from '../core/illustration-storyboard.js';
import { splitSource } from '../core/source-blocks.js';
import { lowEffortGenerationFromModel } from '../core/model-capabilities.js';
import { sha256Hex } from '../core/sha256.js';
import { encodeVertex, VertexDecoder } from '../core/vertex-protocol.js';
import { runIllustrationJob } from '../server/illustration/illustration-runner.js';
import {
  illustrationJob,
  illustrationsForChat,
  reserveIllustrationPlan,
  reserveSelectedIllustrations,
} from '../server/illustration/illustrations.js';
import {
  illustrationSettingsView,
  NOVELAI_CREDENTIAL_ID,
  updateIllustrationSettings,
} from '../server/illustration/illustration-settings.js';
import { deleteLibraryItem } from '../server/library/library-deletion.js';
import { HELPER_ILLUSTRATION_MOMENTS_MAX } from '../server/helper/helper-illustration-generation.js';
import { modelInUse } from '../server/helper/helper-model-in-use.js';
import { NOVELAI_ORIGIN } from '../server/illustration/novelai-client.js';
import { CredentialStore } from '../server/providers/credentials.js';
import { writeRisuZip } from '../server/risu/risu-export-codec.js';
import type { Json } from '../core/transport.js';
import {
  fixtureIllustrationPreset,
  fixtureSettings,
  PNG_BASE64,
  reserveIllustration,
  setIllustrationPromptModel,
} from './fixtures/illustration.js';
import { loopbackProvider, writeSse } from './fixtures/loopback-provider.js';
import { chatWithSource, completedSource, createTestStore } from './fixtures/story.js';
import { onTestFinished } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
});

const PNG = Buffer.from(PNG_BASE64, 'base64');

function fakeNovelAIResponse(): Response {
  return new Response(new Uint8Array(writeRisuZip(new Map([['image_0.png', PNG]]))), {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  });
}

function mockNovelAI() {
  const calls: Array<{ prompt: string; characters?: unknown[] }> = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(NOVELAI_ORIGIN)) return original(input, init);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    calls.push({
      prompt: String(body.input ?? ''),
      characters: body.parameters?.v4_prompt?.caption?.char_captions,
    });
    return fakeNovelAIResponse();
  });
  return calls;
}

async function scriptedPromptModel(
  store: ReturnType<typeof createTestStore>,
  handler: (body: any, callIndex: number) => Array<Record<string, unknown>>
) {
  const requests: any[] = [];
  const provider = await loopbackProvider(async (request, response) => {
    const parsed = JSON.parse(request.body);
    const index = requests.length;
    requests.push(parsed);
    await writeSse(response, handler(parsed, index) as Json[]);
  });
  onTestFinished(provider.close);
  const connection = store.product.connection({
    title: 'Scripted prompt model',
    protocol: 'fixture-sse-v1',
    endpoint: provider.endpoint,
    enabled: true,
  });
  const model = store.product.model({
    title: 'Gemini Carbon Fixture',
    connectionId: connection.id,
    modelId: 'fixture-gemini-carbon',
    maxOutputTokens: 8192,
    temperature: null,
  });
  return { provider, model, requests };
}

function chatWithStory(store: ReturnType<typeof createTestStore>, text: string) {
  const { chat } = chatWithSource(store);
  return { chat, source: completedSource(store, chat.id, text) };
}

function novelAISettings(
  store: ReturnType<typeof createTestStore>,
  modelId: string
): IllustrationSettings {
  setIllustrationPromptModel(store, modelId);
  return {
    ...fixtureSettings({ maxAutoRetries: 0 }),
    generator: undefined,
    novelai: {
      ...defaultIllustrationSettings().novelai,
    },
  };
}

function runnerHooks(store: ReturnType<typeof createTestStore>) {
  return {
    signal: new AbortController().signal,
    authorize: (connection: any) => connection,
    onAttemptStart: (wire: any) =>
      store.attempts.start(null, null, null, {
        ...wire,
        role: 'illustration',
      }),
    onAttemptFinish: (id: string, result: any) => {
      store.attempts.finish(id, result);
    },
    resolveNovelAIToken: () => 'pst-synthetic',
    resolveJevCredential: () => 'ts-jev-synthetic',
  };
}

describe('illustration partial JSON scanner', () => {
  test('scans completed fields and truncated tails across escapes, fences, numbers, and arrays', () => {
    const raw =
      '```json\n{"heroIndex":1,"visualCanon":[{"name":"Mira","appearance":"red coat\\n\\"scar\\""}],"targets":[{"a":1},{"a":2,"note":"cut off \\u00';
    const scan = scanPartialJsonObject(raw);
    expect(scan.complete).toBe(false);
    expect(scan.fields.heroIndex).toBe(1);
    expect(scan.fields.visualCanon).toEqual([{ name: 'Mira', appearance: 'red coat\n"scar"' }]);
    expect(scan.truncated?.key).toBe('targets');

    const arr = scanPartialJsonArray(scan.truncated!.raw);
    expect(arr.complete).toBe(false);
    expect(arr.items).toEqual([{ a: 1 }]);
    expect(arr.truncatedRaw).toContain('"a":2');

    const tail = scanPartialJsonObject(arr.truncatedRaw!);
    expect(tail.fields).toEqual({ a: 2 });
    expect(tail.truncated?.key).toBe('note');
    expect(decodePartialJsonString(tail.truncated!.raw)).toBe('cut off ');

    const numAtEof = scanPartialJsonObject('{"heroIndex":12');
    expect(numAtEof.fields.heroIndex).toBeUndefined();
    expect(numAtEof.truncated).toEqual({ key: 'heroIndex', raw: '12' });
  });

  test('trims truncated tag lists and dangling NovelAI emphasis weights cleanly', () => {
    expect(trimPartialTagPrompt('girl, pale skin, flushed cheeks, mutual#interloc')).toBe(
      'girl, pale skin, flushed cheeks'
    );
    expect(trimPartialTagPrompt('girl, pale skin, 1.2::glowing eyes')).toBe('girl, pale skin');
    expect(trimPartialTagPrompt('girl, warm lighting, ')).toBe('girl, warm lighting');
    expect(decodePartialJsonString('"hello \\"world\\" \\uD83D')).toBe('hello "world" ');
  });
});

describe('storyboard and single-cut partial recovery parsers', () => {
  const sampleText = [
    'Paragraph zero opens the midnight kitchen with warm amber light over the wooden table.',
    'Paragraph one lingers over strawberry shortcake and a playful glance across the table.',
    'Paragraph two shifts into the dim bedroom illuminated by the paper-shaded bedside lamp.',
    'Paragraph three closes on quiet closeness and soft breathing in the amber half-light.',
    'Paragraph four moves to pale dawn light filtering through the winter window curtains.',
  ].join('\n\n');

  test('salvages completed targets and a promptless trailing target from a Vertex midstream SAFETY truncation', () => {
    const blocks = splitSource({
      id: 'src-1',
      chatId: 'chat-1',
      text: sampleText,
      hash: sha256Hex(sampleText),
    });
    const truncatedJson = [
      '{"heroIndex":1,"visualCanon":[{"name":"So-ah","appearance":"glossy black hime-cut hair, ruby eyes"}],',
      '"targets":[',
      '{"startAnchor":"s0","endAnchor":"s1","focus":"Kitchen shortcake moment","visualBrief":"Warm amber kitchen table scene","prompt":{"aspect":"portrait","basePrompt":"2girls, medium shot, warm dimly lit kitchen","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, cardigan"},{"name":"Kano","prompt":"girl, long black hair, yukata"}],"caption":"A quiet midnight moment over shortcake."}},',
      '{"startAnchor":"s2","endAnchor":"s2","focus":"Bedroom lamplight scene","visualBrief":"Warm bedside lamplight in quiet bedroom","prompt":{"aspect":"portrait","basePrompt":"2girls, cowboy shot, dim bedroom lamplight","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, flushed cheeks"},{"name":"Kano","prompt":"girl, long black hair, warm gaze"}],"caption":"Soft amber shadows across the pillows."}},',
      '{"startAnchor":"s3","endAnchor":"s3","focus":"Close breathing on the pillows","visualBrief":"Horizontal close-up in amber half-light with foreheads nearly touching","prompt":{"aspect":"landscape","basePrompt":"2girls, close-up, warm bedroom","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, glossy black hime cut, flushed cheeks, mutual#interlocked',
    ].join('');

    // Verify exact Vertex Interactions SSE midstream SAFETY stream preservation end-to-end.
    const encoded = encodeVertex(
      {
        role: 'illustration',
        modelId: 'gemini-4-carbon',
        stable: { contract: 'Return JSON', tools: [] },
        input: { task: 'Plan', controls: { purpose: 'illustration-plan' } },
      },
      'vertex-gemini-v1',
      { executionMode: 'realtime' }
    );
    const decoder = new VertexDecoder(encoded.context);
    decoder.accept({ event_type: 'interaction.created', interaction: { status: 'in_progress' } });
    decoder.accept({ event_type: 'step.start', index: 0, step: { type: 'model_output' } });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text: truncatedJson.slice(0, 400) },
    });
    decoder.accept({
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text: truncatedJson.slice(400) },
    });
    decoder.accept({ event_type: 'error', error: { code: 'SAFETY', message: 'Blocked' } });
    const providerResult = decoder.finish();
    expect(providerResult.status).toBe('refused');
    expect(providerResult.refusal).toBe('SAFETY');
    expect(providerResult.text).toBe(truncatedJson);

    const partial = parsePartialStoryboard(
      providerResult.text,
      blocks,
      5,
      'novelai',
      [],
      undefined,
      {
        novelaiModel: 'nai-diffusion-5-full',
      }
    );
    expect(partial.completedPromptCount).toBe(2);
    expect(partial.targets).toHaveLength(3);
    expect(partial.heroIndex).toBe(1);
    expect(partial.visualCanon).toEqual([
      { name: 'So-ah', appearance: 'glossy black hime-cut hair, ruby eyes' },
    ]);
    expect(partial.targets[0]?.prompt?.prompt).toContain('warm dimly lit kitchen');
    expect(partial.targets[1]?.prompt?.prompt).toContain('dim bedroom lamplight');
    expect(partial.targets[2]).toMatchObject({
      startAnchor: blocks[3]!.anchor,
      endAnchor: blocks[3]!.anchor,
      focus: 'Close breathing on the pillows',
      visualBrief: 'Horizontal close-up in amber half-light with foreheads nearly touching',
    });
    expect(partial.targets[2]?.prompt).toBeUndefined();
    expect(partial.interruptedTarget).toEqual(partial.targets[2]);

    const merged = mergeStoryboardParts(
      blocks,
      5,
      [],
      [
        {
          targets: partial.targets,
          heroIndex: partial.heroIndex,
          visualCanon: partial.visualCanon,
        },
        {
          targets: [
            {
              startAnchor: blocks[4]!.anchor,
              endAnchor: blocks[4]!.anchor,
              focus: 'Dawn window light',
              visualBrief: 'Pale dawn light across winter curtains',
            },
          ],
          heroIndex: 0,
          visualCanon: [{ name: 'Kano', appearance: 'long straight black hair, dark brown eyes' }],
        },
      ]
    );
    expect(merged.targets).toHaveLength(4);
    expect(merged.heroIndex).toBe(1);
    expect(merged.visualCanon).toHaveLength(2);
  });

  test('parsePartialIllustrationPrompt distinguishes directly usable caption cutoffs from incomplete multi-character prompts', () => {
    const captionCutoff =
      '{"aspect":"portrait","basePrompt":"2girls, warm kitchen","negativePrompt":"text, watermark","characters":[{"name":"A","prompt":"girl, cardigan"},{"name":"B","prompt":"girl, yukata"}],"caption":"Quiet midnight tea';
    const usable = parsePartialIllustrationPrompt(captionCutoff, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
      fallbackCaption: 'Fallback focus',
    });
    expect(usable.kind).toBe('usable');
    if (usable.kind === 'usable') {
      expect(usable.captionFallback).toBe(true);
      expect(usable.prompt.caption).toBe('Quiet midnight tea');
      expect(usable.prompt.characters).toHaveLength(2);
    }

    const beforeCharsCutoff =
      '{"aspect":"portrait","basePrompt":"2girls, warm kitchen","negativePrompt":"text, watermark"';
    const missingChars = parsePartialIllustrationPrompt(beforeCharsCutoff, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
    });
    expect(missingChars.kind).toBe('partial');

    const midCharCutoff =
      '{"aspect":"landscape","basePrompt":"2girls, warm bedroom","negativePrompt":"text, watermark","characters":[{"name":"A","prompt":"girl, cardigan"},{"name":"B","prompt":"girl, yukata, pale skin, mutual#interloc';
    const midChar = parsePartialIllustrationPrompt(midCharCutoff, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
    });
    expect(midChar.kind).toBe('partial');
    if (midChar.kind === 'partial') {
      expect(midChar.partialPrompt.basePrompt).toBe('2girls, warm bedroom');
      expect(midChar.partialPrompt.characters).toEqual([{ name: 'A', prompt: 'girl, cardigan' }]);
      expect(midChar.partialPrompt.incompleteCharacter).toEqual({
        name: 'B',
        promptPrefix: 'girl, yukata, pale skin',
      });
    }

    const midCharRefused = parsePartialIllustrationPrompt(midCharCutoff, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
      omitTruncatedText: true,
    });
    expect(midCharRefused.kind).toBe('partial');
    if (midCharRefused.kind === 'partial') {
      expect(midCharRefused.partialPrompt.basePrompt).toBe('2girls, warm bedroom');
      expect(midCharRefused.partialPrompt.characters).toEqual([
        { name: 'A', prompt: 'girl, cardigan' },
      ]);
      expect(midCharRefused.partialPrompt.incompleteCharacter).toEqual({ name: 'B' });
    }

    const aspectOnlyRefused = parsePartialIllustrationPrompt(
      '{"aspect":"portrait","basePrompt":"2girls, triggering_cut_off',
      false,
      { novelai: true, novelaiModel: 'nai-diffusion-5-full', omitTruncatedText: true }
    );
    expect(aspectOnlyRefused).toEqual({ kind: 'none' });

    // Trailing character whose prompt is already complete (cut off only inside optional negativePrompt or position)
    // is promoted directly and makes the prompt immediately usable once expected character count is satisfied.
    const trailingCharOptionalCutoff =
      '{"aspect":"portrait","basePrompt":"2girls, cowboy shot, warm kitchen","negativePrompt":"text, watermark","characters":[{"name":"A","prompt":"girl, cardigan","negativePrompt":"hat"},{"name":"B","prompt":"girl, yukata, subtle flush","negativePrompt":"ponytail, hair ribb';
    const promotedUsable = parsePartialIllustrationPrompt(trailingCharOptionalCutoff, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
      fallbackCaption: 'Warm kitchen moment',
      omitTruncatedText: true,
    });
    expect(promotedUsable.kind).toBe('usable');
    if (promotedUsable.kind === 'usable') {
      expect(promotedUsable.captionFallback).toBe(true);
      expect(promotedUsable.prompt.caption).toBe('Warm kitchen moment');
      expect(promotedUsable.prompt.characters).toHaveLength(2);
      expect(promotedUsable.prompt.characters?.[1]?.prompt).toBe('girl, yukata, subtle flush');
    }

    // Delta continuation returning ONLY the missing character merges cleanly with partialPrompt.characters.
    const deltaMerged = parseContinuedIllustrationPlan(
      '{"characters":[{"name":"B","prompt":"girl, yukata, pale skin"}],"caption":"Warm bedroom closeness."}',
      midCharRefused.kind === 'partial' ? midCharRefused.partialPrompt : {},
      false,
      { novelai: true, novelaiModel: 'nai-diffusion-5-full' }
    );
    expect(deltaMerged.kind).toBe('generate');
    if (deltaMerged.kind === 'generate') {
      expect(deltaMerged.prompt.prompt).toBe('2girls, warm bedroom');
      expect(deltaMerged.prompt.characters).toHaveLength(2);
      expect(deltaMerged.prompt.characters?.[0]?.name).toBe('A');
      expect(deltaMerged.prompt.characters?.[1]?.name).toBe('B');
      expect(deltaMerged.prompt.caption).toBe('Warm bedroom closeness.');
    }

    // Interrupted delta continuation (cut off inside optional position of B) also merges with basePartial -> usable.
    const interruptedDelta = parsePartialIllustrationPrompt(
      '{"characters":[{"name":"B","prompt":"girl, yukata, gentle gaze","position":{"x":0.',
      false,
      {
        novelai: true,
        novelaiModel: 'nai-diffusion-5-full',
        fallbackCaption: 'Bedroom closeness',
        basePartial: midCharRefused.kind === 'partial' ? midCharRefused.partialPrompt : {},
      }
    );
    expect(interruptedDelta.kind).toBe('usable');
    if (interruptedDelta.kind === 'usable') {
      expect(interruptedDelta.prompt.characters).toHaveLength(2);
      expect(interruptedDelta.prompt.characters?.[0]?.name).toBe('A');
      expect(interruptedDelta.prompt.characters?.[1]?.name).toBe('B');
      expect(interruptedDelta.prompt.caption).toBe('Bedroom closeness');
    }

    const mergedPlan = parseContinuedIllustrationPlan(
      '{"characters":[{"name":"A","prompt":"girl, cardigan"},{"name":"B","prompt":"girl, yukata, pale skin"}],"caption":"Warm bedroom closeness."}',
      midChar.kind === 'partial' ? midChar.partialPrompt : {},
      false,
      { novelai: true, novelaiModel: 'nai-diffusion-5-full' }
    );
    expect(mergedPlan.kind).toBe('generate');
    if (mergedPlan.kind === 'generate') {
      expect(mergedPlan.prompt.prompt).toBe('2girls, warm bedroom');
      expect(mergedPlan.prompt.characters).toHaveLength(2);
      expect(mergedPlan.prompt.caption).toBe('Warm bedroom closeness.');
    }
  });

  test('storyboardRequest with omitPrompts omits prompt-syntax fields and parseStoryboard accepts promptless targets when allowed', () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, sampleText);
    const model = store.product.model({
      title: 'Test model',
      connectionId: store.product.connection({
        title: 'Conn',
        protocol: 'fixture-sse-v1',
        endpoint: 'http://127.0.0.1:1',
        enabled: true,
      }).id,
      modelId: 'fixture-model',
      maxOutputTokens: 4096,
      temperature: null,
    });
    const snapshot = store.product.modelSnapshot(model.id, 'illustration');
    const req = storyboardRequest(
      snapshot,
      {
        text: source.text,
        styleGuidance: 'painterly',
        negativeGuidance: 'blurry',
        bot: null,
        persona: null,
        allowSkip: true,
      },
      source,
      {
        maxTargets: 3,
        existingTargets: [],
        generator: 'novelai',
        promptMode: 'novelai',
        omitPrompts: true,
      },
      undefined
    );
    expect(req.stable.contract).not.toContain('NovelAI Diffusion V5 hybrid syntax');
    expect(req.stable.contract).toContain('do NOT write image prompts in this step');
    expect((req.input.source as Record<string, unknown>).negativeGuidance).toBeUndefined();

    const blocks = splitSource(source);
    const parsed = parseStoryboard(
      JSON.stringify({
        heroIndex: 0,
        targets: [
          {
            startAnchor: 's0',
            endAnchor: 's1',
            focus: 'Kitchen table',
            visualBrief: 'Amber kitchen table at midnight',
          },
        ],
      }),
      blocks,
      3,
      'novelai',
      true,
      [],
      undefined,
      0,
      { allowPromptless: true }
    );
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.targets[0]?.prompt).toBeUndefined();
    expect(() =>
      parseStoryboard(
        JSON.stringify({
          heroIndex: 0,
          targets: [
            {
              startAnchor: 's0',
              endAnchor: 's1',
              focus: 'Kitchen table',
              visualBrief: 'Amber kitchen table at midnight',
            },
          ],
        }),
        blocks,
        3,
        'novelai',
        true
      )
    ).toThrow('ILLUSTRATION_STORYBOARD_INVALID');
  });

  test('illustrationPromptContinuationRequest preserves stable contract and supplies partialPrompt', () => {
    const original = {
      role: 'illustration' as const,
      modelId: 'gemini-4-carbon',
      stable: { contract: 'STATIC CONTRACT', tools: [] },
      input: {
        task: 'Write the illustration prompt JSON for this scene.',
        controls: { purpose: 'illustration-prompt' },
        source: { scene: 'excerpt' },
      },
    };
    const cont = illustrationPromptContinuationRequest(
      original,
      { basePrompt: '2girls, kitchen' },
      {
        refused: true,
        generation: lowEffortGenerationFromModel(
          {
            modelId: 'gemini-4-carbon',
            maxOutputTokens: 8192,
            temperature: null,
            thinkingLevel: 'MEDIUM',
          },
          'vertex-gemini-v1'
        ),
      }
    );
    expect(cont.stable).toEqual(original.stable);
    expect(cont.generation?.thinkingLevel).toBe('LOW');
    expect((cont.input.source as Record<string, unknown>).partialPrompt).toEqual({
      basePrompt: '2girls, kitchen',
    });
    expect(cont.input.task).toContain('source.partialPrompt');
  });
});

describe('illustration runner midstream SAFETY salvage and continuation', () => {
  const multiParagraphStory = [
    'At 2 AM in the warm amber kitchen, So-ah sits on the wooden dining table beside strawberry shortcake.',
    'Kano stands close in a loose indigo yukata, glasses low on her nose, watching So-ah with surprised warmth.',
    'In the dim bedroom bathed in bedside lamplight, the two share a quiet embrace against white pillows.',
    'Their foreheads rest together as soft shadows stretch across the rumpled bedsheets.',
    'Outside the double window, winter frost glints faintly over the quiet Tsukiji street before dawn.',
  ].join('\n\n');

  test('salvages completed + truncated cuts from plan SAFETY refusal, continues remaining cuts lightweight, and renders isolated per-cut prompts', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiCalls = mockNovelAI();

    const truncatedPlan = [
      '{"heroIndex":0,"visualCanon":[{"name":"So-ah","appearance":"black hime-cut hair, ruby eyes"}],',
      '"targets":[',
      '{"startAnchor":"s0","endAnchor":"s1","focus":"Midnight kitchen shortcake","visualBrief":"So-ah and Kano at the amber-lit wooden dining table","prompt":{"aspect":"portrait","basePrompt":"2girls, medium shot, warm dimly lit kitchen","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, cardigan"},{"name":"Kano","prompt":"girl, long black hair, yukata"}],"caption":"Midnight shortcake in the kitchen."}},',
      '{"startAnchor":"s2","endAnchor":"s2","focus":"Warm bedroom embrace","visualBrief":"Warm bedside lamplight embrace on white pillows","prompt":{"aspect":"portrait","basePrompt":"2girls, warm dimly lit bedroom, bedside lamp","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, blushing"},{"name":"Kano","prompt":"girl, long black hair, gentle gaze"}],"caption":"Quiet embrace in amber lamplight."}},',
      '{"startAnchor":"s3","endAnchor":"s3","focus":"Foreheads resting together","visualBrief":"Close horizontal shot of foreheads resting together in warm shadows","prompt":{"aspect":"landscape","basePrompt":"2girls, close-up, warm bedroom shadows","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, flushed cheeks, mutual#interloc',
    ].join('');

    const { model, requests } = await scriptedPromptModel(store, (body, idx) => {
      if (idx === 0) {
        return [
          { type: 'text_delta', delta: truncatedPlan },
          { type: 'refusal', message: 'SAFETY' },
          { type: 'done', reason: 'refusal' },
        ];
      }
      if (idx === 1) {
        // Lightweight moments-only continuation for the remaining 1 slot
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              heroIndex: 0,
              targets: [
                {
                  startAnchor: 's4',
                  endAnchor: 's4',
                  focus: 'Winter frost outside the window',
                  visualBrief: 'Quiet Tsukiji street with winter frost at dawn, no people',
                },
              ],
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
      // Per-cut render prompt calls for cut #3 and cut #4
      const sceneJson = JSON.parse(String(body.input.source.scene));
      return [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            aspect: 'landscape',
            basePrompt: `isolated prompt for ${sceneJson.focus}`,
            negativePrompt: 'text, watermark',
            caption: `Isolated caption: ${sceneJson.focus}`,
          }),
        },
        { type: 'done', reason: 'stop' },
      ];
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', {
      settings: novelAISettings(store, model.id),
      maxTargets: 4,
    });
    const planOutcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(planOutcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(requests).toHaveLength(2);
    expect(requests[1].input.source.maxTargets).toBe(1);
    expect(requests[1].input.source.existingTargets).toHaveLength(3);
    expect(requests[1].stable.contract).toContain('do NOT write image prompts in this step');

    const completedPlan = illustrationJob(store, planJob.id);
    expect(completedPlan.diagnostic?.refusalReason).toBeUndefined();
    expect(completedPlan.diagnostic?.partialRecovery).toEqual({
      reason: 'SAFETY',
      salvagedTargets: 3,
      continuedTargets: 1,
      splitFallback: true,
    });

    const childRenders = illustrationsForChat(store, chat.id).filter(
      (item) => item.task === 'render'
    );
    expect(childRenders).toHaveLength(4);
    for (const renderJob of childRenders) {
      const outcome = await runIllustrationJob(store, renderJob.id, 'worker', runnerHooks(store));
      expect(outcome).toEqual({ status: 'completed', code: null, images: 1 });
    }
    // Only cuts #3 and #4 needed per-cut prompt LLM calls; cuts #1 and #2 reused salvaged prompts directly.
    expect(requests).toHaveLength(4);
    expect(naiCalls).toHaveLength(4);
    expect(
      naiCalls.some((c) => c.prompt.includes('isolated prompt for Foreheads resting together'))
    ).toBe(true);
    expect(
      naiCalls.some((c) => c.prompt.includes('isolated prompt for Winter frost outside the window'))
    ).toBe(true);
  });

  test('keeps salvaged cuts even when the continuation call is also refused by SAFETY', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const truncatedPlan =
      '{"heroIndex":0,"targets":[{"startAnchor":"s0","endAnchor":"s1","focus":"Kitchen shortcake","visualBrief":"Warm kitchen table","prompt":{"aspect":"portrait","basePrompt":"2girls, warm kitchen","negativePrompt":"text","caption":"Kitchen tea."}},{"startAnchor":"s2","endAnchor":"s2","focus":"Bedroom lamp","visualBrief":"Bedside lamplight","prompt":{"basePrompt":"2girls, bed';

    const { model, requests } = await scriptedPromptModel(store, (_body, idx) => {
      if (idx === 0) {
        return [
          { type: 'text_delta', delta: truncatedPlan },
          { type: 'refusal', message: 'SAFETY' },
          { type: 'done', reason: 'refusal' },
        ];
      }
      return [
        { type: 'refusal', message: 'SAFETY' },
        { type: 'done', reason: 'refusal' },
      ];
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', {
      settings: novelAISettings(store, model.id),
      maxTargets: 5,
    });
    const outcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(requests).toHaveLength(2);
    const renders = illustrationsForChat(store, chat.id).filter((item) => item.task === 'render');
    expect(renders).toHaveLength(2);
  });

  test('falls back once to moments-only plan when monolithic plan hits SAFETY with zero output, and stops if fallback also refuses', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const { model: recoverModel, requests: recoverRequests } = await scriptedPromptModel(
      store,
      (_body, idx) => {
        if (idx === 0) {
          return [
            { type: 'refusal', message: 'SAFETY' },
            { type: 'done', reason: 'refusal' },
          ];
        }
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              heroIndex: 0,
              targets: [
                {
                  startAnchor: 's0',
                  endAnchor: 's1',
                  focus: 'Kitchen table',
                  visualBrief: 'Amber kitchen at 2 AM',
                },
              ],
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
    );

    const recoverJob = reserveIllustrationPlan(store, source, 'manual', {
      settings: novelAISettings(store, recoverModel.id),
      maxTargets: 3,
    });
    const recoverOutcome = await runIllustrationJob(
      store,
      recoverJob.id,
      'worker',
      runnerHooks(store)
    );
    expect(recoverOutcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(recoverRequests).toHaveLength(2);
    expect(recoverRequests[1].stable.contract).toContain('do NOT write image prompts in this step');
    expect(
      illustrationsForChat(store, chat.id).filter((item) => item.task === 'render')
    ).toHaveLength(1);

    // If BOTH monolithic plan and split fallback refuse, stop after 2 calls with SAFETY diagnostic.
    const store2 = createTestStore();
    const { source: source2 } = chatWithStory(store2, multiParagraphStory);
    fixtureIllustrationPreset(store2, { generator: 'novelai' });
    new CredentialStore(store2.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const { model: doubleRefusalModel, requests: doubleRequests } = await scriptedPromptModel(
      store2,
      () => [
        { type: 'refusal', message: 'SAFETY' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const failJob = reserveIllustrationPlan(store2, source2, 'manual', {
      settings: novelAISettings(store2, doubleRefusalModel.id),
      maxTargets: 3,
    });
    const failOutcome = await runIllustrationJob(store2, failJob.id, 'worker', runnerHooks(store2));
    expect(failOutcome).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_PROMPT_REFUSED',
      images: 0,
    });
    expect(doubleRequests).toHaveLength(2);
    expect(illustrationJob(store2, failJob.id).diagnostic?.refusalReason).toBe('SAFETY');
  });

  test('does not retry on input-level PROHIBITED_CONTENT refusal in plan', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const { model, requests } = await scriptedPromptModel(store, () => [
      { type: 'refusal', message: 'PROHIBITED_CONTENT' },
      { type: 'done', reason: 'refusal' },
    ]);
    const job = reserveIllustrationPlan(store, source, 'manual', {
      settings: novelAISettings(store, model.id),
      maxTargets: 4,
    });
    const outcome = await runIllustrationJob(store, job.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'failed', code: 'ILLUSTRATION_PROMPT_REFUSED', images: 0 });
    expect(requests).toHaveLength(1);
    expect(illustrationJob(store, job.id).diagnostic?.refusalReason).toBe('PROHIBITED_CONTENT');
  });

  test('salvages completed prompts and splits remaining selectedMoments without extra plan calls', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    const blocks = splitSource(source);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const truncatedSelected =
      '{"heroIndex":0,"targets":[{"id":"m0","visualBrief":"Kitchen tea","prompt":{"aspect":"portrait","basePrompt":"2girls, kitchen","negativePrompt":"text","caption":"Kitchen tea."}},{"id":"m1","visualBrief":"Bedroom lamp","prompt":{"basePrompt":"2girls, bed';
    const { model, requests } = await scriptedPromptModel(store, () => [
      { type: 'text_delta', delta: truncatedSelected },
      { type: 'refusal', message: 'SAFETY' },
      { type: 'done', reason: 'refusal' },
    ]);

    const job = reserveIllustrationPlan(store, source, 'manual', {
      settings: novelAISettings(store, model.id),
      selectedMoments: [
        { startAnchor: blocks[0]!.anchor, endAnchor: blocks[1]!.anchor, focus: 'Kitchen' },
        { startAnchor: blocks[2]!.anchor, endAnchor: blocks[2]!.anchor, focus: 'Bedroom' },
        { startAnchor: blocks[4]!.anchor, endAnchor: blocks[4]!.anchor, focus: 'Dawn window' },
      ],
    });
    const outcome = await runIllustrationJob(store, job.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(requests).toHaveLength(1);
    const renders = illustrationsForChat(store, chat.id).filter((item) => item.task === 'render');
    expect(renders).toHaveLength(3);
    expect(illustrationJob(store, renders[0]!.id).input.target?.prompt?.prompt).toBe(
      '2girls, kitchen'
    );
    expect(illustrationJob(store, renders[1]!.id).input.target?.prompt).toBeUndefined();
    expect(illustrationJob(store, renders[2]!.id).input.target?.prompt).toBeUndefined();
  });

  test('recovers single-cut render prompts both via direct caption salvage and bounded midstream continuation', async () => {
    // Sub-case A: cut off mid-caption -> direct salvage with 0 extra LLM calls
    const storeA = createTestStore();
    const { source: sourceA } = chatWithStory(storeA, multiParagraphStory);
    fixtureIllustrationPreset(storeA, { generator: 'novelai' });
    new CredentialStore(storeA.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiA = mockNovelAI();
    const { model: modelA, requests: reqsA } = await scriptedPromptModel(storeA, () => [
      {
        type: 'text_delta',
        delta:
          '{"aspect":"portrait","basePrompt":"2girls, warm kitchen","negativePrompt":"text","characters":[{"name":"A","prompt":"girl, cardigan"},{"name":"B","prompt":"girl, yukata"}],"caption":"Warm midnight',
      },
      { type: 'refusal', message: 'SAFETY' },
      { type: 'done', reason: 'refusal' },
    ]);
    const renderA = reserveIllustration(storeA, sourceA, 'manual', {
      settings: novelAISettings(storeA, modelA.id),
    });
    const outcomeA = await runIllustrationJob(storeA, renderA.id, 'worker', runnerHooks(storeA));
    expect(outcomeA).toEqual({ status: 'completed', code: null, images: 1 });
    expect(reqsA).toHaveLength(1);
    expect(naiA).toHaveLength(1);
    expect(illustrationJob(storeA, renderA.id).diagnostic?.partialRecovery).toEqual({
      reason: 'SAFETY',
      captionFallback: true,
    });

    // Sub-case B: cut off mid-character-2 -> 1 continuation call with partialPrompt succeeds
    vi.restoreAllMocks();
    const storeB = createTestStore();
    const { source: sourceB } = chatWithStory(storeB, multiParagraphStory);
    fixtureIllustrationPreset(storeB, { generator: 'novelai' });
    new CredentialStore(storeB.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiB = mockNovelAI();
    const { model: modelB, requests: reqsB } = await scriptedPromptModel(storeB, (_body, idx) => {
      if (idx === 0) {
        return [
          {
            type: 'text_delta',
            delta:
              '{"aspect":"landscape","basePrompt":"2girls, warm bedroom","negativePrompt":"text, watermark","characters":[{"name":"So-ah","prompt":"girl, black hime cut, warm blush"},{"name":"Kano","prompt":"girl, long black hair, warm gaze, mutual#interloc',
          },
          { type: 'refusal', message: 'SAFETY' },
          { type: 'done', reason: 'refusal' },
        ];
      }
      return [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            aspect: 'landscape',
            basePrompt: '2girls, warm bedroom',
            negativePrompt: 'text, watermark',
            characters: [
              { name: 'So-ah', prompt: 'girl, black hime cut, warm blush' },
              { name: 'Kano', prompt: 'girl, long black hair, warm gaze, holding hands' },
            ],
            caption: 'Quiet warmth in the amber bedroom.',
          }),
        },
        { type: 'done', reason: 'stop' },
      ];
    });
    const renderB = reserveIllustration(storeB, sourceB, 'manual', {
      settings: novelAISettings(storeB, modelB.id),
    });
    const outcomeB = await runIllustrationJob(storeB, renderB.id, 'worker', runnerHooks(storeB));
    expect(outcomeB).toEqual({ status: 'completed', code: null, images: 1 });
    expect(reqsB).toHaveLength(2);
    expect(reqsB[1].stable.tools).toEqual([]);
    expect(reqsB[1].input.source.partialPrompt).toEqual({
      aspect: 'landscape',
      basePrompt: '2girls, warm bedroom',
      negativePrompt: 'text, watermark',
      characters: [{ name: 'So-ah', prompt: 'girl, black hime cut, warm blush' }],
      incompleteCharacter: { name: 'Kano' },
    });
    expect(naiB).toHaveLength(1);
    expect(illustrationJob(storeB, renderB.id).diagnostic?.partialRecovery).toEqual({
      reason: 'SAFETY',
      promptContinued: true,
    });
  });

  test('lowEffortGenerationFromModel steps down thinking/reasoning effort only where supported', () => {
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'gemini-4-carbon',
          maxOutputTokens: 8192,
          temperature: null,
          thinkingLevel: 'MEDIUM',
        },
        'vertex-gemini-v1'
      ).thinkingLevel
    ).toBe('LOW');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'gemini-4-neon',
          maxOutputTokens: 8192,
          temperature: null,
          thinkingLevel: 'HIGH',
        },
        'vertex-gemini-v1'
      ).thinkingLevel
    ).toBe('LOW');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'gemini-4-carbon',
          maxOutputTokens: 8192,
          temperature: null,
          thinkingLevel: 'MINIMAL',
        },
        'vertex-gemini-v1'
      ).thinkingLevel
    ).toBe('MINIMAL');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'deepseek-flash',
          maxOutputTokens: 8192,
          temperature: 0.7,
          reasoningEffort: 'high',
        },
        'deepseek-chat-v1'
      ).reasoningEffort
    ).toBe('low');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'deepseek-flash',
          maxOutputTokens: 8192,
          temperature: 0.7,
          reasoningEffort: 'none',
        },
        'deepseek-chat-v1'
      ).reasoningEffort
    ).toBe('none');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'claude-fable-5-2',
          maxOutputTokens: 8192,
          temperature: null,
          outputEffort: 'high',
        },
        'anthropic-messages-v1'
      ).outputEffort
    ).toBe('low');
    expect(
      lowEffortGenerationFromModel(
        {
          modelId: 'fixture-model',
          maxOutputTokens: 4096,
          temperature: null,
        },
        'fixture-sse-v1'
      )
    ).toEqual({ maxOutputTokens: 4096, temperature: null });
  });

  test('routes omitPrompts split continuation to storyboardFallbackModel, protects it from deletion, and keeps primary promptModel for child renders', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiCalls = mockNovelAI();

    const { model: primaryModel, requests: primaryRequests } = await scriptedPromptModel(
      store,
      (_body, idx) => {
        if (idx === 0) {
          // Initial plan refuses at 0 targets -> triggers 0-cut omitPrompts split fallback
          return [
            { type: 'text_delta', delta: '{"heroIndex":0,"targets":[{"startAnchor":"s0"' },
            { type: 'refusal', message: 'SAFETY' },
            { type: 'done', reason: 'refusal' },
          ];
        }
        // Child render prompt runs on primaryModel (NOT fallbackModel)
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              aspect: 'portrait',
              basePrompt: '2girls, warm midnight kitchen',
              negativePrompt: 'text, watermark',
              characters: [
                { name: 'So-ah', prompt: 'girl, black hime cut, cardigan' },
                { name: 'Kano', prompt: 'girl, long black hair, yukata' },
              ],
              caption: 'Midnight shortcake.',
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
    );

    const { model: fallbackModel, requests: fallbackRequests } = await scriptedPromptModel(
      store,
      () => [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            heroIndex: 0,
            targets: [
              {
                startAnchor: 's0',
                endAnchor: 's1',
                focus: 'Kitchen shortcake',
                visualBrief: 'Two girls at the amber-lit dining table',
              },
            ],
          }),
        },
        { type: 'done', reason: 'stop' },
      ]
    );

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      storyboardFallbackModel: { id: fallbackModel.id },
    });
    expect(illustrationSettingsView(store).storyboardFallbackModel).toEqual({
      id: fallbackModel.id,
    });
    expect(modelInUse(store, fallbackModel.id)).toContain('illustration settings');

    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    expect(illustrationJob(store, planJob.id).input.storyboardFallbackModel?.id).toBe(
      fallbackModel.id
    );

    const planOutcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(planOutcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
    expect(fallbackRequests[0].stable.tools).toEqual([]);
    expect(illustrationJob(store, planJob.id).diagnostic?.partialRecovery).toEqual({
      reason: 'SAFETY',
      salvagedTargets: 0,
      continuedTargets: 1,
      splitFallback: true,
      fallbackModel: fallbackModel.modelId,
    });

    const renders = illustrationsForChat(store, chat.id).filter((item) => item.task === 'render');
    expect(renders).toHaveLength(1);
    const childInput = illustrationJob(store, renders[0]!.id).input;
    expect(childInput.storyboardFallbackModel).toBeUndefined();
    expect(childInput.novelai?.promptModel.id).toBe(primaryModel.id);

    const renderOutcome = await runIllustrationJob(
      store,
      renders[0]!.id,
      'worker',
      runnerHooks(store)
    );
    expect(renderOutcome).toEqual({ status: 'completed', code: null, images: 1 });
    expect(primaryRequests).toHaveLength(2);
    expect(fallbackRequests).toHaveLength(1);
    expect(naiCalls).toHaveLength(1);
  });

  test('drops disabled storyboardFallbackModel gracefully during plan reservation instead of blocking normal plans', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const { model: primaryModel } = await scriptedPromptModel(store, () => [
      { type: 'done', reason: 'stop' },
    ]);
    const { model: fallbackModel } = await scriptedPromptModel(store, () => [
      { type: 'done', reason: 'stop' },
    ]);

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      storyboardFallbackModel: { id: fallbackModel.id },
    });

    // Disable fallback model later -> plan reservation still succeeds and falls back to primary model
    store.product.model(
      {
        title: fallbackModel.title,
        connectionId: fallbackModel.connectionId,
        modelId: fallbackModel.modelId,
        maxOutputTokens: fallbackModel.maxOutputTokens,
        temperature: fallbackModel.temperature,
        enabled: false,
        expectedRevision: fallbackModel.revision,
      },
      fallbackModel.id
    );
    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    expect(illustrationJob(store, planJob.id).input.storyboardFallbackModel).toBeUndefined();
  });

  test('falls back to refusalFallbackModel on PROHIBITED_CONTENT during storyboard planning and propagates it to child renders', async () => {
    const store = createTestStore();
    const { chat, source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    mockNovelAI();

    const { model: primaryModel, requests: primaryRequests } = await scriptedPromptModel(
      store,
      () => [
        { type: 'refusal', message: 'PROHIBITED_CONTENT' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const { model: refusalFallback, requests: fallbackRequests } = await scriptedPromptModel(
      store,
      () => [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            heroIndex: 0,
            targets: [
              {
                startAnchor: 's0',
                endAnchor: 's1',
                focus: 'Kitchen shortcake',
                visualBrief: 'Two girls at the amber-lit dining table',
                prompt: {
                  aspect: 'portrait',
                  basePrompt: '2girls, warm midnight kitchen, shortcake on table',
                  negativePrompt: 'text, watermark',
                  characters: [
                    { name: 'So-ah', prompt: 'girl, black hime cut, cardigan' },
                    { name: 'Kano', prompt: 'girl, long black hair, yukata' },
                  ],
                  caption: 'Midnight shortcake.',
                },
              },
            ],
          }),
        },
        { type: 'done', reason: 'stop' },
      ]
    );

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      refusalFallbackModel: { id: refusalFallback.id },
    });
    expect(illustrationSettingsView(store).refusalFallbackModel).toEqual({
      id: refusalFallback.id,
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    expect(illustrationJob(store, planJob.id).input.refusalFallbackModel?.id).toBe(
      refusalFallback.id
    );

    const outcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
    expect(illustrationJob(store, planJob.id).diagnostic?.refusalReason).toBeUndefined();
    expect(illustrationJob(store, planJob.id).diagnostic?.partialRecovery).toEqual({
      reason: 'PROHIBITED_CONTENT',
      refusalFallback: true,
      fallbackModel: refusalFallback.modelId,
    });

    const renders = illustrationsForChat(store, chat.id).filter((item) => item.task === 'render');
    expect(renders).toHaveLength(1);
    const childInput = illustrationJob(store, renders[0]!.id).input;
    expect(childInput.refusalFallbackModel?.id).toBe(refusalFallback.id);
    expect(childInput.target?.prompt?.prompt).toContain('warm midnight kitchen');
  });

  test('avoids routing fallback split recovery back to an input-blocked primary model when storyboardFallbackModel matches primary', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const { model: primaryModel, requests: primaryRequests } = await scriptedPromptModel(
      store,
      () => [
        { type: 'refusal', message: 'PROHIBITED_CONTENT' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const { model: refusalFallback, requests: fallbackRequests } = await scriptedPromptModel(
      store,
      (_body, idx) => {
        if (idx === 0) {
          return [
            {
              type: 'text_delta',
              delta:
                '{"heroIndex":0,"targets":[{"startAnchor":"s0","endAnchor":"s1","focus":"Kitchen shortcake","visualBrief":"Two girls at the table","prompt":{"aspect":"portrait","basePrompt":"2girls, midnight kitchen","negativePrompt":"text","caption":"Midnight shortcake."}},{"startAnchor":"s2"',
            },
            { type: 'refusal', message: 'SAFETY' },
            { type: 'done', reason: 'refusal' },
          ];
        }
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              heroIndex: 0,
              targets: [
                {
                  startAnchor: 's2',
                  endAnchor: 's3',
                  focus: 'Balcony rain',
                  visualBrief: 'Rain tapping on glass balcony doors',
                },
              ],
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
    );

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      refusalFallbackModel: { id: refusalFallback.id },
      // Deliberately mirrors a setup where storyboardFallbackModel equals the blocked primary model.
      storyboardFallbackModel: { id: primaryModel.id },
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    const outcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'completed', code: null, images: 0 });
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(2);
    expect(illustrationJob(store, planJob.id).diagnostic?.partialRecovery).toEqual({
      reason: 'SAFETY',
      salvagedTargets: 1,
      continuedTargets: 1,
      splitFallback: true,
      refusalFallback: true,
      fallbackModel: refusalFallback.modelId,
    });
  });

  test('falls back to refusalFallbackModel on prompt-stage refusal using its own connection', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiCalls = mockNovelAI();

    const { model: primaryModel, requests: primaryRequests } = await scriptedPromptModel(
      store,
      () => [
        { type: 'refusal', message: 'PROHIBITED_CONTENT' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const { model: refusalFallback, requests: fallbackRequests } = await scriptedPromptModel(
      store,
      () => [
        {
          type: 'text_delta',
          delta: JSON.stringify({
            aspect: 'portrait',
            basePrompt: '2girls, amber kitchen, warm tea',
            negativePrompt: 'text, watermark',
            characters: [{ name: 'So-ah', prompt: 'girl, black hime cut, cardigan' }],
            caption: 'Warm midnight tea.',
          }),
        },
        { type: 'done', reason: 'stop' },
      ]
    );

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      refusalFallbackModel: { id: refusalFallback.id },
    });

    const blocks = splitSource(source);
    const [renderJob] = reserveSelectedIllustrations(store, source, [
      {
        startAnchor: blocks[0]!.anchor,
        endAnchor: blocks[1]!.anchor,
        focus: 'Midnight tea',
      },
    ]);
    expect(illustrationJob(store, renderJob!.id).input.refusalFallbackModel?.id).toBe(
      refusalFallback.id
    );

    const outcome = await runIllustrationJob(store, renderJob!.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({ status: 'completed', code: null, images: 1 });
    expect(primaryRequests).toHaveLength(1);
    expect(fallbackRequests).toHaveLength(1);
    expect(naiCalls).toHaveLength(1);
    expect(illustrationJob(store, renderJob!.id).diagnostic?.partialRecovery).toEqual({
      reason: 'PROHIBITED_CONTENT',
      refusalFallback: true,
      fallbackModel: refusalFallback.modelId,
    });
  });

  test('skips duplicate call when refusalFallbackModel matches primary model, drops disabled fallback, and clears it on model deletion', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const { model: primaryModel, requests: primaryRequests } = await scriptedPromptModel(
      store,
      () => [
        { type: 'refusal', message: 'PROHIBITED_CONTENT' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const { model: fallbackModel } = await scriptedPromptModel(store, () => [
      { type: 'done', reason: 'stop' },
    ]);

    setIllustrationPromptModel(store, primaryModel.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      refusalFallbackModel: { id: primaryModel.id },
    });

    const sameModelPlan = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    const sameOutcome = await runIllustrationJob(
      store,
      sameModelPlan.id,
      'worker',
      runnerHooks(store)
    );
    expect(sameOutcome).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_PROMPT_REFUSED',
      images: 0,
    });
    expect(primaryRequests).toHaveLength(1);

    // Switch to a distinct fallback model, then disable it -> reservation succeeds without it.
    const nextSettings = illustrationSettingsView(store);
    const {
      revision: rev2,
      novelaiTokenConfigured: _t2,
      promptModel: _p2,
      ...rest2
    } = nextSettings;
    updateIllustrationSettings(store, {
      ...rest2,
      expectedRevision: rev2,
      refusalFallbackModel: { id: fallbackModel.id },
    });
    const disabled = store.product.model(
      {
        title: fallbackModel.title,
        connectionId: fallbackModel.connectionId,
        modelId: fallbackModel.modelId,
        maxOutputTokens: fallbackModel.maxOutputTokens,
        temperature: fallbackModel.temperature,
        enabled: false,
        expectedRevision: fallbackModel.revision,
      },
      fallbackModel.id
    );
    const planAfterDisable = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    expect(illustrationJob(store, planAfterDisable.id).input.refusalFallbackModel).toBeUndefined();

    // Deleting the model clears illustration_settings.refusalFallbackModel automatically.
    expect(modelInUse(store, fallbackModel.id)).toBeNull();
    deleteLibraryItem(store, 'model', fallbackModel.id, { expectedRevision: disabled.revision });
    expect(illustrationSettingsView(store).refusalFallbackModel).toBeNull();
  });

  test('does not re-send split storyboard recovery to an already-refused split model B when refusal fallback C also fails', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');

    const { model: modelA, requests: aRequests } = await scriptedPromptModel(store, () => [
      { type: 'text_delta', delta: '{"heroIndex":0,"targets":[' },
      { type: 'refusal', message: 'SAFETY' },
      { type: 'done', reason: 'refusal' },
    ]);
    const { model: modelB, requests: bRequests } = await scriptedPromptModel(store, () => [
      { type: 'refusal', message: 'PROHIBITED_CONTENT' },
      { type: 'done', reason: 'refusal' },
    ]);
    const { model: modelC, requests: cRequests } = await scriptedPromptModel(store, () => [
      { type: 'text_delta', delta: '{"heroIndex":0,"targets":[' },
      { type: 'refusal', message: 'SAFETY' },
      { type: 'done', reason: 'refusal' },
    ]);

    setIllustrationPromptModel(store, modelA.id);
    const currentSettings = illustrationSettingsView(store);
    const { revision, novelaiTokenConfigured: _tok, promptModel: _pm, ...rest } = currentSettings;
    updateIllustrationSettings(store, {
      ...rest,
      expectedRevision: revision,
      maxAutoRetries: 0,
      storyboardFallbackModel: { id: modelB.id },
      refusalFallbackModel: { id: modelC.id },
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 2 });
    const outcome = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(outcome).toEqual({
      status: 'failed',
      code: 'ILLUSTRATION_PROMPT_REFUSED',
      images: 0,
    });
    expect(aRequests).toHaveLength(1);
    // Split model B was already refused with PROHIBITED_CONTENT and must NEVER be re-sent during C's recovery.
    expect(bRequests).toHaveLength(1);
    expect(cRequests.length).toBeGreaterThanOrEqual(1);
  });

  test('auto-retry after A refusal -> B parse failure resumes from refusal fallback B without re-calling refused primary A (storyboard and single-cut prompt)', async () => {
    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    fixtureIllustrationPreset(store, { generator: 'novelai' });
    new CredentialStore(store.db).set(NOVELAI_CREDENTIAL_ID, 'pst-synthetic');
    const naiCalls = mockNovelAI();

    // Storyboard plan: A refuses -> B returns invalid JSON on attempt 1 (auto-requeued) -> attempt 2 skips A and succeeds on B.
    const { model: planPrimaryA, requests: planARequests } = await scriptedPromptModel(
      store,
      () => [
        { type: 'refusal', message: 'PROHIBITED_CONTENT' },
        { type: 'done', reason: 'refusal' },
      ]
    );
    const { model: planFallbackB, requests: planBRequests } = await scriptedPromptModel(
      store,
      (_body, idx) => {
        if (idx === 0) {
          return [
            { type: 'text_delta', delta: 'not valid json at all' },
            { type: 'done', reason: 'stop' },
          ];
        }
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              heroIndex: 0,
              targets: [
                {
                  startAnchor: 's0',
                  endAnchor: 's1',
                  focus: 'Kitchen table tea',
                  visualBrief: 'Warm amber kitchen table scene',
                  prompt: {
                    aspect: 'portrait',
                    basePrompt: '2girls, warm kitchen table',
                    negativePrompt: 'text, watermark',
                    characters: [{ name: 'So-ah', prompt: 'girl, black hime cut, cardigan' }],
                    caption: 'Warm tea over the table.',
                  },
                },
              ],
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
    );

    setIllustrationPromptModel(store, planPrimaryA.id);
    const s1 = illustrationSettingsView(store);
    const { revision: r1, novelaiTokenConfigured: _t1, promptModel: _p1, ...rest1 } = s1;
    updateIllustrationSettings(store, {
      ...rest1,
      expectedRevision: r1,
      maxAutoRetries: 1,
      refusalFallbackModel: { id: planFallbackB.id },
    });

    const planJob = reserveIllustrationPlan(store, source, 'manual', { maxTargets: 1 });
    const planAttempt1 = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(planAttempt1).toEqual({
      status: 'requeued',
      code: 'ILLUSTRATION_STORYBOARD_INVALID',
      images: 0,
    });
    expect(planARequests).toHaveLength(1);
    expect(planBRequests).toHaveLength(1);

    const planAttempt2 = await runIllustrationJob(store, planJob.id, 'worker', runnerHooks(store));
    expect(planAttempt2).toEqual({ status: 'completed', code: null, images: 0 });
    expect(planARequests).toHaveLength(1);
    expect(planBRequests).toHaveLength(2);
    expect(illustrationJob(store, planJob.id).diagnostic?.partialRecovery).toEqual({
      reason: 'PROHIBITED_CONTENT',
      refusalFallback: true,
      fallbackModel: planFallbackB.modelId,
    });

    // Single-cut prompt: A refuses -> B returns invalid JSON on attempt 1 -> attempt 2 skips A and succeeds on B.
    const { model: cutPrimaryA, requests: cutARequests } = await scriptedPromptModel(store, () => [
      { type: 'refusal', message: 'PROHIBITED_CONTENT' },
      { type: 'done', reason: 'refusal' },
    ]);
    const { model: cutFallbackB, requests: cutBRequests } = await scriptedPromptModel(
      store,
      (_body, idx) => {
        if (idx === 0) {
          return [
            { type: 'text_delta', delta: '{broken-json' },
            { type: 'done', reason: 'stop' },
          ];
        }
        return [
          {
            type: 'text_delta',
            delta: JSON.stringify({
              aspect: 'portrait',
              basePrompt: '2girls, amber kitchen, warm tea',
              negativePrompt: 'text, watermark',
              characters: [{ name: 'So-ah', prompt: 'girl, black hime cut, cardigan' }],
              caption: 'Warm midnight tea.',
            }),
          },
          { type: 'done', reason: 'stop' },
        ];
      }
    );

    setIllustrationPromptModel(store, cutPrimaryA.id);
    const s2 = illustrationSettingsView(store);
    const { revision: r2, novelaiTokenConfigured: _t2, promptModel: _p2, ...rest2 } = s2;
    updateIllustrationSettings(store, {
      ...rest2,
      expectedRevision: r2,
      maxAutoRetries: 1,
      refusalFallbackModel: { id: cutFallbackB.id },
    });

    const blocks = splitSource(source);
    const [renderJob] = reserveSelectedIllustrations(store, source, [
      {
        startAnchor: blocks[2]!.anchor,
        endAnchor: blocks[3]!.anchor,
        focus: 'Balcony rain',
      },
    ]);
    const renderAttempt1 = await runIllustrationJob(
      store,
      renderJob!.id,
      'worker',
      runnerHooks(store)
    );
    expect(renderAttempt1).toEqual({
      status: 'requeued',
      code: 'ILLUSTRATION_PROMPT_INVALID',
      images: 0,
    });
    expect(cutARequests).toHaveLength(1);
    expect(cutBRequests).toHaveLength(1);

    const renderAttempt2 = await runIllustrationJob(
      store,
      renderJob!.id,
      'worker',
      runnerHooks(store)
    );
    expect(renderAttempt2).toEqual({ status: 'completed', code: null, images: 1 });
    expect(cutARequests).toHaveLength(1);
    expect(cutBRequests).toHaveLength(2);
    expect(naiCalls).toHaveLength(1);
    expect(illustrationJob(store, renderJob!.id).diagnostic?.partialRecovery).toEqual({
      reason: 'PROHIBITED_CONTENT',
      refusalFallback: true,
      fallbackModel: cutFallbackB.modelId,
    });
  });

  test('unifies illustration cut limits across contracts, helper generation, storyboard countGuidance, and slot counting', () => {
    expect(ILLUSTRATION_MAX_PER_SOURCE).toBe(30);
    expect(DEFAULT_ILLUSTRATION_MAX_PER_SOURCE).toBe(10);
    expect(HELPER_ILLUSTRATION_MOMENTS_MAX).toBe(ILLUSTRATION_MAX_PER_SOURCE);
    expect(
      createSourceIllustrationsInput.safeParse({
        id: 'source-1',
        maxTargets: ILLUSTRATION_MAX_PER_SOURCE,
      }).success
    ).toBe(true);
    expect(
      createSourceIllustrationsInput.safeParse({
        id: 'source-1',
        maxTargets: ILLUSTRATION_MAX_PER_SOURCE + 1,
      }).success
    ).toBe(false);

    const store = createTestStore();
    const { source } = chatWithStory(store, multiParagraphStory);
    const model = store.product.model({
      title: 'Test model',
      connectionId: store.product.connection({
        title: 'Conn',
        protocol: 'fixture-sse-v1',
        endpoint: 'http://127.0.0.1:1',
        enabled: true,
      }).id,
      modelId: 'fixture-model',
      maxOutputTokens: 4096,
      temperature: null,
    });
    const snapshot = store.product.modelSnapshot(model.id, 'illustration');
    const baseScene = {
      text: source.text,
      styleGuidance: 'painterly',
      negativeGuidance: '',
      bot: null,
      persona: null,
      allowSkip: false,
    };
    const manualMulti = storyboardRequest(
      snapshot,
      baseScene,
      source,
      { maxTargets: 10, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      undefined
    );
    const manualSingle = storyboardRequest(
      snapshot,
      baseScene,
      source,
      { maxTargets: 1, existingTargets: [], generator: 'novelai', promptMode: 'novelai' },
      undefined
    );
    const automaticAuto = storyboardRequest(
      snapshot,
      { ...baseScene, allowSkip: true },
      source,
      {
        maxTargets: 10,
        minTargets: 1,
        existingTargets: [],
        generator: 'novelai',
        promptMode: 'novelai',
      },
      undefined
    );
    expect((manualMulti.input.source as Record<string, unknown>).countGuidance).toContain(
      'use the budget meaningfully'
    );
    expect((manualSingle.input.source as Record<string, unknown>).countGuidance).toContain(
      'Choose 1 strong visual moment'
    );
    expect((automaticAuto.input.source as Record<string, unknown>).countGuidance).toContain(
      'between minTargets and maxTargets'
    );

    const makeItem = (overrides: Partial<Illustration>): Illustration => ({
      id: 'job-1',
      task: 'render',
      chatId: 'chat-1',
      sourceRevision: source.id,
      sourceHash: source.hash,
      origin: 'manual',
      generator: 'fixture',
      status: 'completed',
      attempt: 1,
      maxAutoRetries: 1,
      error: null,
      images: [
        {
          id: 'img-1',
          url: '/api/illustration-images/img-1',
          mime: 'image/png',
          hash: 'a'.repeat(64),
          position: 0,
          caption: 'cut',
        },
      ],
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      ...overrides,
    });
    expect(
      countUsedIllustrationSlots(
        [
          makeItem({
            id: 'cut-1-old',
            target: { id: 't1', order: 0, startAnchor: 's0', endAnchor: 's0', focus: 'a' },
          }),
          makeItem({
            id: 'cut-1-retry',
            status: 'running',
            images: [],
            target: { id: 't1', order: 0, startAnchor: 's0', endAnchor: 's0', focus: 'a' },
          }),
          makeItem({
            id: 'cut-2-queued',
            status: 'queued',
            images: [],
            target: { id: 't2', order: 1, startAnchor: 's1', endAnchor: 's1', focus: 'b' },
          }),
          makeItem({ id: 'cut-3-failed', status: 'failed', images: [] }),
          makeItem({ id: 'cut-4-stale', sourceHash: 'b'.repeat(64) }),
          makeItem({ id: 'cut-5-unplaced', unplacedMoment: { focus: 'x', visualBrief: 'x' } }),
          makeItem({ id: 'plan-1', task: 'plan', status: 'running', images: [] }),
        ],
        source.hash
      )
    ).toBe(2);
  });
});
