import { createHash } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { AnthropicDecoder, encodeAnthropic } from '../core/anthropic-protocol.js';
import { splitSource } from '../core/auxiliary.js';
import { buildCodexTurn } from '../core/codex-protocol.js';
import { estimateImageTokens } from '../core/context-budget.js';
import { parseIllustrationPlan } from '../core/illustration.js';
import { ILLUSTRATION_MAX_PER_SOURCE } from '../core/illustration-cuts.js';
import {
  deterministicIllustrationPlacement,
  parseStoryboard,
} from '../core/illustration-storyboard.js';
import { fillComfyWorkflow, parseComfyWorkflow } from '../core/illustration-workflow.js';
import { ChatDecoder, encodeChat } from '../core/openai-chat-protocol.js';
import { encodeResponses, ResponsesDecoder } from '../core/openai-protocol.js';
import { validateProviderEndpoint } from '../core/product.js';
import { assertProviderFileSupport, providerFilePart } from '../core/provider-file-reference.js';
import { materializeProviderFiles } from '../core/provider-files.js';
import { fileInputSupported, type RequestFile } from '../core/request-files.js';
import {
  executeProvider,
  type ProviderConnection,
  type ProviderRequest,
} from '../core/transport.js';
import type { Source } from '../core/types.js';
import { encodeVertex, VertexDecoder } from '../core/vertex-protocol.js';

function baseRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    role: 'main',
    modelId: 'synthetic-model',
    stable: { contract: 'Write prose.', tools: [] },
    input: { task: 'Continue the scene.', controls: {} },
    ...overrides,
  };
}

describe('Wave D — illustration, context budget, provider & SSE liberation', () => {
  test('raises per-source cut limit to 30, supports NovelAI V5 22 characters, and fills ComfyUI multi-ref/img2img', () => {
    expect(ILLUSTRATION_MAX_PER_SOURCE).toBe(30);
    const tenChars = Array.from({ length: 10 }, (_, index) => ({
      prompt: `char_${index}`,
      negativePrompt: '',
      position: 'auto' as const,
    }));
    const reply = JSON.stringify({
      prompt: 'grand hall, wide shot',
      negativePrompt: 'blurry',
      caption: 'group scene',
      characters: tenChars,
    });
    const v5 = parseIllustrationPlan(reply, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-5-full',
    });
    expect(v5.kind === 'generate' && v5.prompt.characters).toHaveLength(10);
    const v45 = parseIllustrationPlan(reply, false, {
      novelai: true,
      novelaiModel: 'nai-diffusion-4-5-full',
    });
    expect(v45.kind === 'generate' && v45.prompt.characters).toHaveLength(6);

    const workflow = parseComfyWorkflow(
      JSON.stringify({
        '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}' } },
        '3': { class_type: 'LoadImage', inputs: { image: '{{ref_character_1}}' } },
        '4': { class_type: 'LoadImage', inputs: { image: '{{ref_character_2}}' } },
        '5': { class_type: 'LoadImage', inputs: { image: '{{init_image}}' } },
        '6': { class_type: 'KSampler', inputs: { seed: '{{seed}}', denoise: '{{denoise}}' } },
      })
    );
    const filled = fillComfyWorkflow(workflow, {
      prompt: 'rainy alley',
      negativePrompt: 'lowres',
      seed: 42,
      refCharacters: ['hero.png', 'rival.png'],
      initImage: 'base.png',
      denoise: 0.65,
    }) as Record<string, { inputs: Record<string, unknown> }>;
    expect(filled['3'].inputs.image).toBe('hero.png');
    expect(filled['4'].inputs.image).toBe('rival.png');
    expect(filled['5'].inputs.image).toBe('base.png');
    expect(filled['6'].inputs.denoise).toBe(0.65);
  });

  test('parses tolerant storyboards and aligns translation placements deterministically', () => {
    const sourceText = [
      '비가 쏟아지는 부두 끝에서 아린이 우산을 접었다.',
      '등대 불빛이 젖은 돌바닥 위로 길게 번졌다.',
      '먼 항구에서 기적 소리가 두 번 울렸다.',
    ].join('\n\n');
    const source: Source = {
      id: 'src-1',
      chatId: 'chat-1',
      runId: 'run-1',
      parentRevision: '0',
      text: sourceText,
      hash: createHash('sha256').update(sourceText).digest('hex'),
    };
    const blocks = splitSource(source);
    const rawStoryboard = JSON.stringify({
      visualCanon: [
        { name: 'Arin', appearance: 'blue coat' },
        { name: 'arin', appearance: 'duplicate overridden' },
      ],
      heroIndex: 99,
      targets: [
        {
          startAnchor: blocks[2].anchor,
          endAnchor: blocks[2].anchor,
          endExcerpt: '두 번 울렸다.',
          focus: 'harbor horn',
          visualBrief: 'distant foghorn over dark water',
          prompt: {
            prompt: 'harbor night, foghorn',
            caption: '항구의 기적 소리',
          },
        },
        {
          startAnchor: blocks[0].anchor,
          endAnchor: blocks[0].anchor,
          endExcerpt: '우산을 접었다.',
          focus: 'folding umbrella',
          visualBrief: 'Arin folding umbrella at pier',
          prompt: {
            prompt: 'pier rain, folding umbrella',
            caption: '비 오는 부두',
          },
        },
      ],
    });
    const parsed = parseStoryboard(rawStoryboard, blocks, 5, 'comfyui', false);
    expect(parsed.visualCanon).toHaveLength(1);
    expect(parsed.targets).toHaveLength(2);
    expect(parsed.targets[0].endAnchor).toBe(blocks[0].anchor);
    expect(parsed.targets[1].endAnchor).toBe(blocks[2].anchor);
    expect(parsed.targets[0].prompt?.negativePrompt).toBe('');
    expect(parsed.heroIndex).toBe(1);

    const translationText = [
      'At the end of the rain-soaked pier, Arin folded her umbrella.',
      'The lighthouse beam stretched across the wet cobblestones.',
      'A foghorn echoed twice from the distant harbor.',
    ].join('\n\n');
    const translation: Source = {
      ...source,
      text: translationText,
      hash: createHash('sha256').update(translationText).digest('hex'),
    };
    const exact = deterministicIllustrationPlacement(source, translation, [
      { id: 't1', startAnchor: blocks[0].anchor, endAnchor: blocks[0].anchor, focus: 'first' },
      { id: 't2', startAnchor: blocks[2].anchor, endAnchor: blocks[2].anchor, focus: 'third' },
    ]);
    expect(exact.confidence).toBe('exact');
    const transBlocks = splitSource(translation);
    expect(exact.afterByTarget).toEqual({
      t1: transBlocks[0].anchor,
      t2: transBlocks[2].anchor,
    });

    const mergedTranslationText =
      'At the end of the rain-soaked pier, Arin folded her umbrella as the lighthouse beam stretched across wet cobblestones.\n\nA foghorn echoed twice from the distant harbor.';
    const mergedTranslation: Source = {
      ...source,
      text: mergedTranslationText,
      hash: createHash('sha256').update(mergedTranslationText).digest('hex'),
    };
    const ratio = deterministicIllustrationPlacement(source, mergedTranslation, [
      { id: 't1', startAnchor: blocks[0].anchor, endAnchor: blocks[0].anchor, focus: 'first' },
      { id: 't2', startAnchor: blocks[2].anchor, endAnchor: blocks[2].anchor, focus: 'third' },
    ]);
    expect(ratio.confidence).toBe('ratio');
    const mergedBlocks = splitSource(mergedTranslation);
    expect(ratio.afterByTarget.t1).toBe(mergedBlocks[0].anchor);
    expect(ratio.afterByTarget.t2).toBe(mergedBlocks[1].anchor);
  });

  test('estimates image tokens with realistic tile budget', () => {
    expect(estimateImageTokens(512, 512)).toBeLessThan(600);
    expect(estimateImageTokens(1024, 1024)).toBeLessThan(1600);
    expect(estimateImageTokens(2048, 2048)).toBe(2048);
    expect(estimateImageTokens(4096, 4096)).toBe(2048);
  });

  test('opens providerOptions, topP/stopSequences/temperature, and custom Gemini endpoint/model IDs', () => {
    const chat = baseRequest({
      generation: {
        maxOutputTokens: 512,
        temperature: 0.7,
        topP: 0.9,
        stopSequences: ['END'],
      },
      providerOptions: { min_p: 0.05, model: 'blocked-override' },
    });
    const chatBody = encodeChat(chat, 'openai-chat-v1').body as Record<string, unknown>;
    expect(chatBody.top_p).toBe(0.9);
    expect(chatBody.stop).toEqual(['END']);
    expect(chatBody.min_p).toBe(0.05);
    expect(chatBody.model).toBe('synthetic-model');

    const responses = baseRequest({ providerOptions: { truncation: 'auto', stream: false } });
    const responsesBody = encodeResponses(responses).body as Record<string, unknown>;
    expect(responsesBody.truncation).toBe('auto');
    expect(responsesBody.stream).toBe(true);

    const claudeDisabled = baseRequest({
      modelId: 'claude-sonnet-4-5',
      generation: {
        maxOutputTokens: 1024,
        temperature: 0.6,
        topP: 0.95,
        thinkingMode: 'disabled',
      },
      providerOptions: { metadata: { user_id: 'writer' }, messages: [] },
    });
    const claudeDisabledBody = encodeAnthropic(claudeDisabled).body as Record<string, unknown>;
    expect(claudeDisabledBody.temperature).toBe(0.6);
    expect(claudeDisabledBody.top_p).toBe(0.95);
    expect(claudeDisabledBody.metadata).toEqual({ user_id: 'writer' });
    expect(Array.isArray(claudeDisabledBody.messages)).toBe(true);
    expect((claudeDisabledBody.messages as unknown[]).length).toBeGreaterThan(0);

    const claudeAdaptive = baseRequest({
      modelId: 'claude-fable-5-2',
      generation: {
        maxOutputTokens: 1024,
        temperature: 0.6,
        topP: 0.95,
        thinkingMode: 'adaptive',
      },
    });
    const claudeAdaptiveBody = encodeAnthropic(claudeAdaptive).body as Record<string, unknown>;
    expect(claudeAdaptiveBody).not.toHaveProperty('temperature');
    expect(claudeAdaptiveBody).not.toHaveProperty('top_p');

    const vertexBody = encodeVertex(
      baseRequest({
        modelId: 'gemma-3-27b-it',
        providerOptions: { labels: { env: 'personal' }, contents: [] },
      }),
      'google-gemini-v1'
    ).body as Record<string, unknown>;
    expect(vertexBody.labels).toEqual({ env: 'personal' });
    expect((vertexBody.contents as unknown[]).length).toBeGreaterThan(0);

    expect(
      validateProviderEndpoint('google-gemini-v1', 'https://proxy.example.com/gemini/v1beta/')
    ).toBe('https://proxy.example.com/gemini/v1beta');
    expect(validateProviderEndpoint('google-gemini-v1', '')).toBe(
      'https://generativelanguage.googleapis.com/v1beta'
    );
  });

  test('applies Postel tolerance across Chat, Responses, Anthropic, and Vertex SSE decoders', () => {
    const chatReq = encodeChat(baseRequest(), 'openai-chat-v1');
    const chatDecoder = new ChatDecoder(chatReq.context);
    chatDecoder.accept({ id: 'c1', choices: [] });
    chatDecoder.accept({ id: 'c1', choices: [{ index: 0, delta: { content: '안녕' } }] });
    chatDecoder.accept({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'eos' }] });
    chatDecoder.accept({ id: 'c1', choices: [{ index: 0, delta: {} }] });
    chatDecoder.accept('[DONE]');
    expect(chatDecoder.finish()).toMatchObject({ status: 'completed', text: '안녕' });

    const respReq = encodeResponses(baseRequest());
    const respDecoder = new ResponsesDecoder(respReq.context);
    respDecoder.accept({ type: 'response.future_vendor_heartbeat', response: { id: 'r1' } });
    respDecoder.accept({
      type: 'response.completed',
      response: {
        id: 'r1',
        status: 'completed',
        output: [
          {
            id: 'msg-1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '완료' }],
          },
        ],
      },
    });
    expect(respDecoder.finish()).toMatchObject({ status: 'completed', text: '완료' });

    const anthReq = encodeAnthropic(baseRequest());
    const anthDecoder = new AnthropicDecoder(anthReq.context);
    anthDecoder.accept({
      type: 'message_start',
      message: {
        id: 'm1',
        type: 'message',
        role: 'assistant',
        content: [],
        stop_reason: null,
        stop_sequence: null,
      },
    });
    anthDecoder.accept({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    anthDecoder.accept({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: '본문' },
    });
    anthDecoder.accept({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'future_vendor_delta', extra: 1 },
    });
    anthDecoder.accept({ type: 'content_block_stop', index: 0 });
    anthDecoder.accept({ type: 'message_delta', delta: { stop_reason: 'future_clean_stop' } });
    anthDecoder.accept({ type: 'message_stop' });
    expect(anthDecoder.finish()).toMatchObject({ status: 'completed', text: '본문' });

    const vertReq = encodeVertex(baseRequest({ modelId: 'gemini-2.5-pro' }), 'google-gemini-v1');
    const vertDecoder = new VertexDecoder(vertReq.context);
    vertDecoder.accept({ candidates: [] });
    vertDecoder.accept({
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '이야기' }] } }],
    });
    vertDecoder.accept({
      candidates: [{ index: 0, finishReason: 'FUTURE_CLEAN_FINISH' }],
    });
    expect(vertDecoder.finish()).toMatchObject({ status: 'completed', text: '이야기' });
  });

  test('inlines UTF-8 text files across Chat, DeepSeek, and Codex and fixes exact byte-limit boundary', async () => {
    const content = Buffer.from('메모 내용입니다.', 'utf-8');
    const file: RequestFile = {
      hash: createHash('sha256').update(content).digest('hex'),
      name: 'notes.md',
      mime: 'text/plain',
      bytes: content.byteLength,
      kind: 'text',
      tokenEstimate: 10,
    };
    expect(fileInputSupported('openai-chat-v1', 'gpt-4o', file)).toBe(true);
    expect(fileInputSupported('deepseek-chat-v1', 'deepseek-v4-pro', file)).toBe(true);
    expect(fileInputSupported('codex-app-server-v1', 'gpt-5-codex', file)).toBe(true);

    const exactLimitFile: RequestFile = {
      ...file,
      bytes: 50_000_000,
    };
    const promptWithExact = {
      prompt: {
        compilerVersion: 'risu-native-prompt-2' as const,
        values: {},
        cachePlan: [],
        messages: [
          {
            id: 'u1',
            role: 'user' as const,
            content: [{ type: 'file' as const, file: exactLimitFile }],
            completion: 'complete' as const,
            provenance: { blockId: 'u1', origin: 'current' as const },
          },
        ],
      },
      modelId: 'gpt-4o',
    };
    expect(() => assertProviderFileSupport(promptWithExact, 'openai-chat-v1')).not.toThrow();

    const deepseekPromptReq = baseRequest({
      modelId: 'deepseek-v4-pro',
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        values: {},
        cachePlan: [],
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: [
              { type: 'text', text: '참고 파일:' },
              { type: 'file', file },
            ],
            completion: 'complete',
            provenance: { blockId: 'u1', origin: 'current' },
          },
        ],
      },
    });
    const deepseekEncoded = encodeChat(deepseekPromptReq, 'deepseek-chat-v1');
    const materializedDeepSeek = (await materializeProviderFiles(
      deepseekEncoded.body,
      deepseekPromptReq,
      { resolveFile: async () => ({ mime: file.mime, base64: content.toString('base64') }) },
      'deepseek-chat-v1'
    )) as { messages: Array<{ role: string; content: unknown }> };
    const userMsg = materializedDeepSeek.messages.find((msg) => msg.role === 'user');
    expect(typeof userMsg?.content).toBe('string');
    expect(userMsg?.content).toContain('<file name="notes.md">\n메모 내용입니다.\n</file>');

    const codexPromptReq = baseRequest({
      modelId: 'gpt-5-codex',
      prompt: {
        compilerVersion: 'risu-native-prompt-2',
        values: {},
        cachePlan: [{ blockId: 'c1', afterMessageId: 'u1', policy: 'require' }],
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: [
              { type: 'text', text: '참고 파일:' },
              { type: 'file', file },
            ],
            completion: 'complete',
            provenance: { blockId: 'u1', origin: 'current' },
          },
          {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'text', text: '서론:' }],
            completion: 'prefill',
            provenance: { blockId: 'a1', origin: 'prompt' },
          },
        ],
      },
    });
    const codexTurn = buildCodexTurn(codexPromptReq);
    const materializedCodex = (await materializeProviderFiles(
      codexTurn.input,
      codexPromptReq,
      { resolveFile: async () => ({ mime: file.mime, base64: content.toString('base64') }) },
      'codex-app-server-v1'
    )) as Array<{ type: string; text?: string }>;
    expect(
      materializedCodex.some((part) =>
        part.text?.includes('<file name="notes.md">\n메모 내용입니다.\n</file>')
      )
    ).toBe(true);
    expect(providerFilePart(file, 'codex-app-server-v1')).toMatchObject({ type: 'text' });
  });

  test('retries zero-text 429/503 responses with exponential backoff when enabled, and never retries Flex', async () => {
    const sseBody = [
      'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"성공"}}]}\n\n',
      'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      attempts++;
      if (attempts === 1)
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      if (attempts === 2) return new Response('unavailable', { status: 503 });
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    try {
      const connection: ProviderConnection = {
        id: 'conn-1',
        protocol: 'openai-chat-v1',
        endpoint: 'https://api.example.com/v1',
        credentialRef: 'TEST_KEY',
      };
      const recovered = await executeProvider(connection, baseRequest(), {
        signal: new AbortController().signal,
        resolveCredential: () => 'secret-token',
        transientRetries: 2,
        transientRetryBaseMs: 5,
      });
      expect(recovered.status).toBe('completed');
      expect(recovered.text).toBe('성공');
      expect(attempts).toBe(3);

      attempts = 0;
      const flexResult = await executeProvider(
        connection,
        baseRequest({
          generation: { maxOutputTokens: 256, temperature: null, serviceTier: 'flex' },
        }),
        {
          signal: new AbortController().signal,
          resolveCredential: () => 'secret-token',
          transientRetries: 2,
          transientRetryBaseMs: 5,
        }
      );
      expect(flexResult.status).toBe('error');
      expect(flexResult.error?.code).toBe('HTTP_429');
      expect(attempts).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
