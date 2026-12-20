import { createHash, randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi, onTestFinished } from 'vitest';
import { normalizeStoryUiOutput } from '../server/story/story-ui.js';
import { hasDynamicCbs } from '../core/dynamic-cbs.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { buildPrefixFingerprint, diffPrefixFingerprints } from '../core/prefix-fingerprint.js';
import { defaultProfile, type Attempt, type ModelSnapshot } from '../core/product.js';
import {
  NATIVE_HOST_CONTEXT_ID,
  NATIVE_STATIC_HOST_CONTEXT_ID,
} from '../core/provider-messages.js';
import { validateRequest } from '../core/provider-request.js';
import { CATALOG_READ_GUIDANCE } from '../core/read-access.js';
import { ISOLATED_DYNAMIC_LORE_ID } from '../core/risu-native-lore.js';
import { validateRisuPrompt } from '../core/risu-prompt.js';
import {
  buildTranslationContinuationInstruction,
  mergeTranslationContinuation,
  trimPartialTranslationForContinuation,
} from '../core/translation-continuation.js';
import { displayTranslationJob, latestStaleTranslation } from '../core/translation-display.js';
import { canContinueTranslation, canRejudgeTranslation } from '../core/translation-recovery.js';
import type { RunSnapshot } from '../core/types.js';
import { executeProvider, transportConnection, type ProviderRequest } from '../core/transport.js';
import { encodeVertex } from '../core/vertex-protocol.js';
import { encodeAnthropic } from '../core/anthropic-protocol.js';
import { encodeResponses } from '../core/openai-protocol.js';
import { encodeChat } from '../core/openai-chat-protocol.js';
import { createApp } from '../server/app.js';
import { continueTranslation, requestTranslation } from '../server/chat/source-editing.js';
import {
  chatGenerationDefaults,
  resolveRunSettings,
  saveChatGenerationDefaults,
} from '../server/chat/chat-generation-defaults.js';
import { Controls } from '../server/controls.js';
import { auxiliaryBridge } from '../server/execution/auxiliary-bridge.js';
import {
  pruneExpiredExecutionInputs,
  releaseCompletedRunInputs,
} from '../server/execution/execution-retention.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { ResponseStreamStore } from '../server/execution/response-stream.js';
import { attemptUsageDetails, chatTraceCalls } from '../server/execution/task-trace.js';
import {
  type AuxiliaryJobHooks,
  applyTranslationPartialContinuation,
  runAuxiliaryJob,
} from '../server/library/product-auxiliary.js';
import { compileSnapshotPrompt } from '../server/library/prompt-snapshot.js';
import {
  defaultPromptWorkspace,
  freezeCurrentPrompts,
} from '../server/library/prompt-workspace.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import type { TranslationPolicy } from '../core/translation-settings.js';
import { AttemptDetail } from '../web/features/providers/AttemptInspector.js';
import {
  sortDiagnosticsRoutes,
  type RouteMetric,
} from '../web/features/providers/SystemDiagnosticsSection.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore, completedSource } from './fixtures/story.js';
import { createTestDirectory } from './fixtures/test-directory.js';
import { loopbackProvider } from './fixtures/loopback-provider.js';
import { nativeContent } from './fixtures/native-content.js';
import { legacyPhemeRpTemplate } from './fixtures/legacy-pheme-risu.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function testApp(buildId: string) {
  const { directory, remove } = createTestDirectory('uimori-continuation-');
  onTestFinished(remove);
  const app = await createApp({
    dbPath: join(directory, 'story.sqlite'),
    buildId,
    instanceId: randomUUID(),
    testMode: true,
  });
  onTestFinished(() => app.close());
  await app.ready();
  return app;
}

function geminiSse(
  res: ServerResponse,
  chunks: {
    text?: string;
    thought?: string;
    finishReason?: string;
    usage?: Record<string, number>;
  }[],
  endNormally = true
) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let stepIndex = 0;
  let terminalReason: string | undefined;
  let usage: Record<string, number> | undefined;
  for (const chunk of chunks) {
    if (chunk.thought !== undefined) {
      res.write(
        `data: ${JSON.stringify({ event_type: 'step.start', index: stepIndex, step: { type: 'thought' } })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          event_type: 'step.delta',
          index: stepIndex,
          delta: { type: 'thought_summary', content: { type: 'text', text: chunk.thought } },
        })}\n\n`
      );
      res.write(`data: ${JSON.stringify({ event_type: 'step.stop', index: stepIndex })}\n\n`);
      stepIndex++;
    }
    if (chunk.text !== undefined) {
      res.write(
        `data: ${JSON.stringify({ event_type: 'step.start', index: stepIndex, step: { type: 'model_output' } })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          event_type: 'step.delta',
          index: stepIndex,
          delta: { type: 'text', text: chunk.text },
        })}\n\n`
      );
      res.write(`data: ${JSON.stringify({ event_type: 'step.stop', index: stepIndex })}\n\n`);
      stepIndex++;
    }
    if (chunk.finishReason) terminalReason = chunk.finishReason;
    if (chunk.usage) usage = chunk.usage;
  }
  const interactionUsage = usage
    ? {
        ...(usage.promptTokenCount !== undefined
          ? { total_input_tokens: usage.promptTokenCount }
          : {}),
        ...(usage.cachedContentTokenCount !== undefined
          ? { total_cached_tokens: usage.cachedContentTokenCount }
          : {}),
        ...(usage.candidatesTokenCount !== undefined
          ? { total_output_tokens: usage.candidatesTokenCount }
          : {}),
        ...(usage.thoughtsTokenCount !== undefined
          ? { total_thought_tokens: usage.thoughtsTokenCount }
          : {}),
      }
    : undefined;
  if (terminalReason === 'SAFETY') {
    res.write(
      `data: ${JSON.stringify({
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-safety',
          status: 'failed',
          errors: [{ code: 'safety', message: 'blocked' }],
          ...(interactionUsage ? { usage: interactionUsage } : {}),
        },
      })}\n\n`
    );
  } else if (terminalReason) {
    res.write(
      `data: ${JSON.stringify({
        event_type: 'interaction.completed',
        interaction: {
          id: 'int-complete',
          status: terminalReason === 'MAX_TOKENS' ? 'incomplete' : 'completed',
          ...(interactionUsage ? { usage: interactionUsage } : {}),
        },
      })}\n\n`
    );
  }
  if (endNormally) res.end();
  else res.end();
}

async function startGeminiLoopback(
  handler: (res: ServerResponse, body: string) => void
): Promise<string> {
  const provider = await loopbackProvider((request, response) => handler(response, request.body));
  onTestFinished(provider.close);
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== `${GEMINI_ENDPOINT}/interactions`)
        throw new Error(`Unexpected external request: ${url}`);
      return nativeFetch(provider.origin, init);
    })
  );
  return GEMINI_ENDPOINT;
}

function geminiModelSnapshot(
  endpoint = GEMINI_ENDPOINT,
  modelId = 'gemini-4-argon'
): ModelSnapshot {
  return {
    id: 'model-gemini',
    revision: 1,
    title: 'Gemini 4 Argon',
    connectionId: 'conn-gemini',
    modelId,
    maxOutputTokens: 16384,
    temperature: null,
    enabled: true,
    connection: {
      id: 'conn-gemini',
      revision: 1,
      title: 'Local Gemini',
      protocol: 'google-gemini-v1',
      endpoint,
      credentialRef: 'GEMINI_TEST_KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

import { legacyPhemeNovelTemplate } from './fixtures/legacy-pheme-risu.js';

function legacyPhemeNovelProgram() {
  const template = legacyPhemeNovelTemplate();
  const legacy = structuredClone(template.program);
  const blocks = legacy.nativeRisuPreset.preset.promptTemplate as Record<string, unknown>[];
  for (const block of blocks) {
    if (block.id === 'pheme-v3-previous-context-slot') block.rangeEnd = -2;
    if (block.id === 'pheme-v3-current-input-slot') block.rangeStart = -2;
  }
  return {
    title: template.title,
    program: validateRisuPrompt(legacy),
    values: template.values,
  };
}

function largeRisuBotFixture() {
  const bot = nativeContent({
    name: 'Selene',
    description: 'Ancient lighthouse keeper. '.repeat(80),
    character_book: {
      entries: [
        {
          name: 'Static World Canon',
          content: 'The Grand Harbor operates under tidal law. '.repeat(90),
          constant: true,
        },
        {
          name: 'Static Character Profile',
          content: 'Selene remembers {{char}} and {{user}} from the northern spire. '.repeat(40),
          constant: true,
        },
        {
          name: 'Dynamic State Block',
          content:
            'Current day: {{getvar::day}}, affection: {{getvar::affection}}, turn: {{chat_index}}.',
          constant: true,
        },
        {
          name: 'Positional Reverse Depth Note',
          content: '@@reverse_depth 2\n@@role system\nTrack the shifting harbor fog.',
          constant: true,
        },
        {
          name: 'Positional Depth Assistant Note',
          content: '@@depth 1\n@@role assistant\n(Internal harbor mood check)',
          constant: true,
        },
        {
          name: 'Positional Lore Top Note',
          content: '@@lore\n@@role user\nAlways respect tide bells.',
          constant: true,
        },
        {
          name: 'Positional End Note',
          content: '@@end\n@@role user\nKeep prose vivid.',
          constant: true,
        },
      ],
    },
  });
  return bot;
}

describe('dynamic CBS classification', () => {
  test('distinguishes static identity/comment/pure CBS from dynamic chat-var, turn, time, and RNG CBS', () => {
    expect(hasDynamicCbs('Plain lore text without macros.')).toBe(false);
    expect(hasDynamicCbs('Hello {{char}} and {{user}} {{img::portrait}}.')).toBe(false);
    expect(hasDynamicCbs('Comment {{// {{getvar::day}}}} stays static.')).toBe(false);
    expect(hasDynamicCbs('{{#pure}}{{getvar::day}}{{/pure}}')).toBe(false);

    expect(hasDynamicCbs('Day {{getvar::day}}')).toBe(true);
    expect(hasDynamicCbs('{{#when::var::mood}}Happy{{/when}}')).toBe(true);
    expect(hasDynamicCbs('{{#when::var::day::and::1}}Active{{/when}}')).toBe(true);
    expect(hasDynamicCbs('{{#when::toggle::adult::and::1}}Static{{/when}}')).toBe(false);
    expect(hasDynamicCbs('Score {{? $hp + 1}}')).toBe(true);
    expect(hasDynamicCbs('Turn {{chat_index}}')).toBe(true);
    expect(hasDynamicCbs('Prev {{lastmessage}}')).toBe(true);
    expect(hasDynamicCbs('Roll {{roll::1d20}}')).toBe(true);
    expect(hasDynamicCbs('Now {{isodate}}')).toBe(true);
  });
});

describe('consecutive turn prompt cache prefix stability (Policy A1)', () => {
  async function compileTurn(options: {
    turn: 1 | 2;
    request: string;
    day: string;
    affection: string;
    settings?: Partial<RunSnapshot['settings']>;
    discoverableResources?: RunSnapshot['resources'];
    loreContextEntries?: NonNullable<RunSnapshot['loreContext']>['entries'];
  }) {
    const bot = largeRisuBotFixture();
    const legacy = legacyPhemeNovelProgram();
    const workspace = defaultPromptWorkspace();
    workspace.main = legacy;
    const chapter1 = 'Chapter one unfolds across the wet stone quay. '.repeat(120);
    const chapter2 = 'Chapter two deepens the silence inside the lantern room. '.repeat(120);
    const history =
      options.turn === 1
        ? [{ revision: 'scene-1', text: chapter1, contentHash: sha(chapter1) }]
        : [
            { revision: 'scene-1', text: chapter1, contentHash: sha(chapter1) },
            { revision: 'scene-2', text: chapter2, contentHash: sha(chapter2) },
          ];
    const logicalHistory =
      options.turn === 1
        ? [
            {
              id: 'request:scene-1',
              role: 'user' as const,
              text: 'Begin at the quay.',
              sourceRevision: 'scene-1',
            },
            {
              id: 'source:scene-1',
              role: 'assistant' as const,
              text: chapter1,
              sourceRevision: 'scene-1',
            },
          ]
        : [
            {
              id: 'request:scene-1',
              role: 'user' as const,
              text: 'Begin at the quay.',
              sourceRevision: 'scene-1',
            },
            {
              id: 'source:scene-1',
              role: 'assistant' as const,
              text: chapter1,
              sourceRevision: 'scene-1',
            },
            {
              id: 'request:scene-2',
              role: 'user' as const,
              text: 'Climb to the lantern room.',
              sourceRevision: 'scene-2',
            },
            {
              id: 'source:scene-2',
              role: 'assistant' as const,
              text: chapter2,
              sourceRevision: 'scene-2',
            },
          ];
    const profile = {
      ...defaultProfile('cache-chat'),
      models: { main: geminiModelSnapshot() },
      packages: [bot],
      packageAttachments: [{ id: bot.id, revision: bot.revision, role: 'bot' as const }],
      variableState: {
        revision: options.turn,
        values: { day: options.day, affection: options.affection },
      },
      ...freezeCurrentPrompts(workspace),
    };
    const snapshot: RunSnapshot = {
      chatId: 'cache-chat',
      parentRevision: options.turn === 1 ? 'scene-1' : 'scene-2',
      settingsRevision: 1,
      settings: { maxCalls: 8, ...options.settings },
      request: options.request,
      history,
      logicalHistory,
      resources: options.discoverableResources ?? [],
      ...(options.loreContextEntries
        ? {
            loreContext: {
              version: 1,
              policy: profile.loreContext ?? DEFAULT_LORE_CONTEXT,
              canonHash: sha('canon'),
              dependencies: [],
              entries: options.loreContextEntries,
              stats: {
                retainedChars: options.loreContextEntries.reduce((s, e) => s + e.text.length, 0),
                retainedTokens: 100,
                retainedEntries: options.loreContextEntries.length,
                appendedChars: 0,
                droppedEntries: 0,
                reasons: [],
              },
            },
          }
        : {}),
      profile,
    };
    const prepared = await prepareNativeRisuRun(snapshot);
    const compiled = compileSnapshotPrompt(prepared);
    const built = buildMainProviderRequest(compiled);
    const encoded = encodeVertex(built.request, 'google-gemini-v1', {
      executionMode: 'realtime',
    });
    const fp = buildPrefixFingerprint(
      'google-gemini-v1',
      built.request.modelId,
      encoded.body,
      built.request
    )!;
    return { compiled, request: built.request, body: encoded.body, fingerprint: fp };
  }

  test('preserves static + prior-chapter prefix across consecutive turns with legacy 0..-2 preset, dynamic CBS lore, and positional lore', async () => {
    const turn1 = await compileTurn({
      turn: 1,
      request: 'Climb to the lantern room.',
      day: '1',
      affection: '10',
    });
    const turn2 = await compileTurn({
      turn: 2,
      request: 'Light the oil wick.',
      day: '2',
      affection: '25',
    });

    const diff = diffPrefixFingerprints(turn1.fingerprint, turn2.fingerprint);
    expect(diff.matchedBytes / diff.previousBytes).toBeGreaterThan(0.85);
    expect(diff.divergedKind).not.toBe('system');
    expect(diff.divergedKind).not.toBe('tools');
    expect(diff.divergedKey).not.toMatch(/^contents\[0\]/u);
    expect(diff.divergedKey).not.toMatch(/^contents\[3\]/u);

    const msgs = turn1.compiled.promptCompilation!.messages;
    const currentIdx = msgs.findIndex((m) => m.provenance.origin === 'current');
    const hostIdx = msgs.findIndex((m) => m.id === NATIVE_HOST_CONTEXT_ID);
    const dynamicIdx = msgs.findIndex((m) => m.id === ISOLATED_DYNAMIC_LORE_ID);
    const reverseDepthIdx = msgs.findIndex((m) =>
      m.content.some((p) => p.type === 'text' && p.text.includes('Track the shifting harbor fog.'))
    );
    const depthAssistIdx = msgs.findIndex((m) =>
      m.content.some((p) => p.type === 'text' && p.text.includes('Internal harbor mood check'))
    );
    const topLoreIdx = msgs.findIndex((m) =>
      m.content.some((p) => p.type === 'text' && p.text.includes('Always respect tide bells.'))
    );
    const endIdx = msgs.findIndex((m) =>
      m.content.some((p) => p.type === 'text' && p.text.includes('Keep prose vivid.'))
    );

    expect(dynamicIdx).toBeGreaterThan(hostIdx);
    expect(dynamicIdx).toBeLessThan(currentIdx);
    expect(reverseDepthIdx).toBeGreaterThan(hostIdx);
    expect(reverseDepthIdx).toBeLessThan(currentIdx);
    expect(depthAssistIdx).toBeGreaterThan(reverseDepthIdx);
    expect(depthAssistIdx).toBeLessThan(currentIdx);
    expect(topLoreIdx).toBeGreaterThan(hostIdx);
    expect(topLoreIdx).toBeLessThan(currentIdx);
    expect(endIdx).toBeGreaterThan(currentIdx);

    const anthropicReq = { ...turn1.request, modelId: 'claude-opus-5-5' };
    expect(() => encodeAnthropic(anthropicReq)).not.toThrow();

    const unoptimized1 = await compileTurn({
      turn: 1,
      request: 'Climb to the lantern room.',
      day: '1',
      affection: '10',
      settings: { promptCacheOptimizePrompt: false, promptCacheIsolateDynamicLore: false },
    });
    const unoptimized2 = await compileTurn({
      turn: 2,
      request: 'Light the oil wick.',
      day: '2',
      affection: '25',
      settings: { promptCacheOptimizePrompt: false, promptCacheIsolateDynamicLore: false },
    });
    const unoptimizedDiff = diffPrefixFingerprints(
      unoptimized1.fingerprint,
      unoptimized2.fingerprint
    );
    expect(unoptimizedDiff.matchedBytes).toBeLessThan(diff.matchedBytes);
  });

  test('puts matching unread lore after the stable catalog, without sending its body', async () => {
    const match = {
      id: 'cache:bot:lore:lantern-tower',
      chatId: 'cache-chat',
      revision: 1,
      kind: 'lore' as const,
      title: '은빛등대',
      description: '은빛등대의 역사',
      text: 'Other entry',
    };
    const options = {
      turn: 1 as const,
      day: '1',
      affection: '10',
      discoverableResources: [
        { ...match, id: 'already-listed' },
        ...Array.from({ length: 320 }, (_, i) => ({
          ...match,
          id: `reef-${i}`,
          title: '산호초',
          description: '해류와 산호 군락',
        })),
        { ...match, id: 'foreign', chatId: 'another-chat' },
        { ...match, id: 'writing-guide', kind: 'skill' as const },
        { ...match, id: 'retained' },
        { ...match, text: 'PRIVATE_TOWER_BACKSTORY' },
      ],
      loreContextEntries: [
        {
          id: 'retained',
          revision: 1,
          hash: sha(match.text),
          title: match.title,
          start: 0,
          end: match.text.length,
          text: match.text,
          origin: {
            sourceRevision: 'scene-1',
            sourceHash: sha('scene-1'),
            runId: 'run-1',
            callId: 'read',
          },
          lastUsed: 'scene-1',
        },
      ],
    };
    const plain = await compileTurn({ ...options, request: 'Explore the lore of cloud cities.' });
    const related = await compileTurn({ ...options, request: '은빛등대의 불빛을 따라간다.' });
    expect(plain.request.input).not.toHaveProperty('matchingReferences');
    expect(related.request.stable).toEqual(plain.request.stable);
    expect(related.request.input.catalog).toEqual(plain.request.input.catalog);
    expect(related.request.input.matchingReferences).toEqual([
      { id: match.id, title: match.title },
    ]);
    const host = (request: ProviderRequest) => {
      const block = request.prompt!.messages.find((m) => m.id === NATIVE_HOST_CONTEXT_ID)!
        .content[0];
      if (block.type !== 'text') throw new Error('Expected host text');
      return block.text;
    };
    expect(host(related.request).startsWith(host(plain.request).slice(0, -1))).toBe(true);
    expect(JSON.stringify(related.body)).not.toContain('PRIVATE_TOWER_BACKSTORY');
    expect(JSON.stringify(related.body)).toContain(match.id);
    expect(JSON.stringify(plain.body)).not.toContain(match.id);
    const exact = await compileTurn({ ...options, request: match.id });
    expect(exact.request.input.matchingReferences).toEqual(
      related.request.input.matchingReferences
    );
    const many = await compileTurn({ ...options, request: '산호초' });
    expect(many.request.input.matchingReferences).toHaveLength(3);
  });

  test('stabilizes catalog order on same_parent request edits and keeps read tools/guidance stable after reading discoverable lore', async () => {
    const resources: RunSnapshot['resources'] = [
      {
        id: 'lore-alpha',
        chatId: 'cache-chat',
        revision: 1,
        kind: 'lore',
        title: 'Alpha Harbor',
        description: 'Tide schedules and lighthouse bells.',
        text: 'Detailed alpha harbor schedules.',
        loading: 'discoverable',
      },
      {
        id: 'lore-beta',
        chatId: 'cache-chat',
        revision: 1,
        kind: 'lore',
        title: 'Beta Storm',
        description: 'Winter squalls and fog horns.',
        text: 'Detailed winter squall protocol.',
        loading: 'discoverable',
      },
    ];

    const runA = await compileTurn({
      turn: 1,
      request: 'Check the winter squall and fog horns.',
      day: '1',
      affection: '10',
      discoverableResources: resources,
    });
    const runB = await compileTurn({
      turn: 1,
      request: 'Check the tide schedules and lighthouse bells.',
      day: '1',
      affection: '10',
      discoverableResources: resources,
    });

    const hostA = runA.request.prompt!.messages.find((m) => m.id === NATIVE_HOST_CONTEXT_ID)!;
    const hostB = runB.request.prompt!.messages.find((m) => m.id === NATIVE_HOST_CONTEXT_ID)!;
    expect(hostA.content).toEqual(hostB.content);

    const unoptA = await compileTurn({
      turn: 1,
      request: 'Check the winter squall and fog horns.',
      day: '1',
      affection: '10',
      discoverableResources: resources,
      settings: { promptCacheOptimizePrompt: false },
    });
    const unoptB = await compileTurn({
      turn: 1,
      request: 'Check the tide schedules and lighthouse bells.',
      day: '1',
      affection: '10',
      discoverableResources: resources,
      settings: { promptCacheOptimizePrompt: false },
    });
    const unoptHostA = unoptA.request.prompt!.messages.find(
      (m) => m.id === NATIVE_HOST_CONTEXT_ID
    )!;
    const unoptHostB = unoptB.request.prompt!.messages.find(
      (m) => m.id === NATIVE_HOST_CONTEXT_ID
    )!;
    expect(unoptHostA.content).not.toEqual(unoptHostB.content);

    const retainedAll: NonNullable<RunSnapshot['loreContext']>['entries'] = resources.map(
      (item) => ({
        id: item.id,
        revision: item.revision,
        hash: sha(item.text),
        title: item.title,
        start: 0,
        end: item.text.length,
        text: item.text,
        origin: {
          sourceRevision: 'scene-1',
          sourceHash: sha('scene-1'),
          runId: 'run-1',
          callId: `read-${item.id}`,
        },
        lastUsed: 'scene-1',
      })
    );
    const afterAllRead = await compileTurn({
      turn: 2,
      request: 'Continue after reading all entries.',
      day: '1',
      affection: '10',
      discoverableResources: resources,
      loreContextEntries: retainedAll,
    });
    expect(afterAllRead.request.stable.tools.map((t) => t.name)).toEqual([
      'knowledge.search',
      'knowledge.read',
    ]);
    expect(afterAllRead.request.stable.contract).toContain(CATALOG_READ_GUIDANCE);
    expect(afterAllRead.request.stable.contract).toBe(runA.request.stable.contract);
  });

  test('hoists static host context (imagePlacement, risuSourceGuide, storyUi.catalogId) into the leading static cache anchor across Gemini, Anthropic, and OpenAI Responses', async () => {
    const characters = ['hina', 'hoshino', 'shiroko', 'mika', 'aris', 'yuuka'];
    const expressions = [
      'smile',
      'blush',
      'angry',
      'surprised',
      'sad',
      'thinking',
      'worry',
      'wink',
      'shy',
      'proud',
      'happy',
      'serious',
      'tired',
      'flustered',
      'laugh',
      'calm',
      'focused',
      'sleepy',
      'confused',
      'determined',
    ];
    const imageDefs = characters.flatMap((ch) =>
      expressions.map((expr) => {
        const name = `${ch}_${expr}`;
        return { id: `img-${name}`, name };
      })
    );
    const bot = nativeContent(
      {
        name: 'Kivotos Academy',
        description: 'A vast academy city with expressive character assets. '.repeat(25),
        character_book: {
          entries: [
            {
              name: 'Academy Districts',
              content: 'Trinity, Gehenna, Abydos, and Millennium share central transit. '.repeat(
                30
              ),
              constant: true,
            },
          ],
        },
      },
      {
        id: 'kivotos-bot',
        revision: 1,
        images: imageDefs.map((img) => ({
          id: img.id,
          title: img.name,
          description: '',
          blobHash: sha(img.id),
          mime: 'image/webp' as const,
          allowedUse: 'inline' as const,
        })),
      }
    );
    bot.nativeRisu.assets = imageDefs.map((img) => ({
      name: img.name,
      uri: `assets/${img.name}.webp`,
      imageId: img.id,
    }));

    const pheme = legacyPhemeRpTemplate();
    const resources: RunSnapshot['resources'] = [
      {
        id: 'lore-abydos',
        chatId: 'static-host-chat',
        revision: 1,
        kind: 'lore',
        title: 'Abydos Desert',
        description: 'Sandstorms and foreclosed district records.',
        text: 'Long detailed history of Abydos.',
        loading: 'discoverable',
      },
      {
        id: 'lore-trinity',
        chatId: 'static-host-chat',
        revision: 1,
        kind: 'lore',
        title: 'Trinity Tea Party',
        description: 'Council seating and faction charters.',
        text: 'Long detailed charter of Trinity.',
        loading: 'discoverable',
      },
    ];
    const scene1 = 'Morning sunlight spills across the Schale office windows. '.repeat(35);

    const buildForTurn = async (options: {
      pacing: string;
      storyGuideText?: string;
      themeChoices?: RunSnapshot['storyUiThemeChoices'];
      readLoreId?: string;
      request: string;
    }) => {
      const workspace = defaultPromptWorkspace();
      workspace.main = {
        title: pheme.title,
        program: structuredClone(pheme.program),
        values: { ...pheme.values, pheme_pacing: options.pacing },
      };
      const profile = {
        ...defaultProfile('static-host-chat'),
        models: { main: geminiModelSnapshot() },
        packages: [bot],
        packageAttachments: [{ id: bot.id, revision: bot.revision, role: 'bot' as const }],
        ...freezeCurrentPrompts(workspace),
      };
      const snapshot: RunSnapshot = {
        chatId: 'static-host-chat',
        parentRevision: options.readLoreId ? 'scene-2' : 'scene-1',
        settingsRevision: 1,
        settings: { maxCalls: 8, storyUi: true },
        ...(options.themeChoices ? { storyUiThemeChoices: options.themeChoices } : {}),
        ...(options.storyGuideText
          ? {
              storyGuide: {
                revision: 1,
                config: {
                  enabled: true,
                  work: 'Blue Archive',
                  reference: '',
                  position: '',
                  followCanon: false,
                  webSearch: false,
                },
                brief: {
                  fingerprint: sha(options.storyGuideText),
                  text: options.storyGuideText,
                  createdAt: '2026-12-14T00:00:00Z',
                  parentRevision: 'scene-1',
                  configRevision: 1,
                  modelTitle: 'Gemini 4 Argon',
                },
              },
            }
          : {}),
        request: options.request,
        history: [{ revision: 'scene-1', text: scene1, contentHash: sha(scene1) }],
        logicalHistory: [
          {
            id: 'req:1',
            role: 'user',
            text: 'Open the morning briefing.',
            sourceRevision: 'scene-1',
          },
          { id: 'src:1', role: 'assistant', text: scene1, sourceRevision: 'scene-1' },
        ],
        resources,
        ...(options.readLoreId
          ? {
              loreContext: {
                version: 1,
                policy: profile.loreContext ?? DEFAULT_LORE_CONTEXT,
                canonHash: sha('canon'),
                dependencies: [],
                entries: [
                  {
                    id: options.readLoreId,
                    revision: 1,
                    hash: sha('Long detailed history of Abydos.'),
                    title: 'Abydos Desert',
                    start: 0,
                    end: 32,
                    text: 'Long detailed history of Abydos.',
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
                  retainedChars: 32,
                  retainedTokens: 10,
                  retainedEntries: 1,
                  appendedChars: 0,
                  droppedEntries: 0,
                  reasons: [],
                },
              },
            }
          : {}),
        profile,
      };
      const prepared = await prepareNativeRisuRun(snapshot);
      const compiled = compileSnapshotPrompt(prepared, undefined, undefined, {
        compilerVersion: 'risu-native-prompt-2',
      });
      const built = buildMainProviderRequest(compiled);
      const geminiEncoded = encodeVertex(built.request, 'google-gemini-v1', {
        executionMode: 'realtime',
      });
      const anthropicReq: ProviderRequest = {
        ...built.request,
        modelId: 'claude-opus-5-5',
        generation: { ...built.request.generation!, cacheMode: 'explicit' },
      };
      const anthropicEncoded = encodeAnthropic(anthropicReq);
      const responsesReq: ProviderRequest = {
        ...built.request,
        modelId: 'gpt-5.4',
        generation: { ...built.request.generation!, cacheMode: 'explicit' },
      };
      const responsesEncoded = encodeResponses(responsesReq);
      return {
        compiled,
        request: built.request,
        gemini: {
          body: geminiEncoded.body as Record<string, any>,
          fp: buildPrefixFingerprint(
            'google-gemini-v1',
            built.request.modelId,
            geminiEncoded.body,
            built.request
          )!,
        },
        anthropic: {
          body: anthropicEncoded.body as Record<string, any>,
          fp: buildPrefixFingerprint(
            'anthropic-messages-v1',
            anthropicReq.modelId,
            anthropicEncoded.body,
            anthropicReq
          )!,
        },
        responses: {
          body: responsesEncoded.body as Record<string, any>,
          fp: buildPrefixFingerprint(
            'openai-responses-v1',
            responsesReq.modelId,
            responsesEncoded.body,
            responsesReq
          )!,
        },
      };
    };

    const turnA = await buildForTurn({
      pacing: '1',
      request: 'Check the first schedule item.',
    });
    const turnB = await buildForTurn({
      pacing: '2',
      storyGuideText: 'Updated mid-chat brief for Abydos chapter.',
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
      readLoreId: 'lore-abydos',
      request: 'Head out toward the Abydos station.',
    });

    const msgsA = turnA.request.prompt!.messages;
    const staticIdxA = msgsA.findIndex((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID);
    const dynamicIdxA = msgsA.findIndex((m) => m.id === NATIVE_HOST_CONTEXT_ID);
    const firstNonSystemIdxA = msgsA.findIndex((m) => m.role !== 'system');
    expect(staticIdxA).toBeGreaterThan(0);
    expect(staticIdxA).toBe(firstNonSystemIdxA - 1);
    expect(msgsA[staticIdxA].role).toBe('system');
    expect(dynamicIdxA).toBeGreaterThan(staticIdxA);

    const staticTextA = (msgsA[staticIdxA].content[0] as { type: 'text'; text: string }).text;
    const dynamicTextA = (msgsA[dynamicIdxA].content[0] as { type: 'text'; text: string }).text;
    const staticJsonA = JSON.parse(staticTextA.slice(staticTextA.indexOf('{')));
    const dynamicJsonA = JSON.parse(dynamicTextA.slice(dynamicTextA.indexOf('{')));
    expect(staticJsonA).toHaveProperty('risuSourceGuide');
    expect(staticJsonA).toHaveProperty('imagePlacement.factoredNames.appSyntax');
    expect(staticJsonA).toHaveProperty('storyUi.catalogId');
    expect(staticJsonA).not.toHaveProperty('catalog');
    expect(staticJsonA).not.toHaveProperty('parentRevision');
    expect(dynamicJsonA.source).not.toHaveProperty('risuSourceGuide');
    expect(dynamicJsonA.source).not.toHaveProperty('imagePlacement');
    // When only catalogId was present in storyUi, dynamic source omits empty storyUi.
    expect(dynamicJsonA.source).not.toHaveProperty('storyUi');
    expect(dynamicJsonA.catalog.map((item: { id: string }) => item.id)).toEqual([
      'lore-abydos',
      'lore-trinity',
    ]);

    const msgsB = turnB.request.prompt!.messages;
    const staticTextB = (
      msgsB.find((m) => m.id === NATIVE_STATIC_HOST_CONTEXT_ID)!.content[0] as {
        type: 'text';
        text: string;
      }
    ).text;
    const dynamicTextB = (
      msgsB.find((m) => m.id === NATIVE_HOST_CONTEXT_ID)!.content[0] as {
        type: 'text';
        text: string;
      }
    ).text;
    const dynamicJsonB = JSON.parse(dynamicTextB.slice(dynamicTextB.indexOf('{')));
    expect(staticTextB).toBe(staticTextA);
    expect(dynamicJsonB.source.storyUi).toEqual({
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
    });
    expect(dynamicJsonB.source.storyGuide.text).toContain('Updated mid-chat brief');
    expect(dynamicJsonB.catalog.map((item: { id: string }) => item.id)).toEqual(['lore-trinity']);

    // Phēmē Anchor #2 (risu-block-11) advances onto native.host-context.static while Anchor #1 and #3 stay put.
    const cachePlanA = turnA.request.prompt!.cachePlan;
    expect(cachePlanA.find((a) => a.blockId === 'risu-block-9')?.afterMessageId).toBe(
      'risu-block-8'
    );
    expect(cachePlanA.find((a) => a.blockId === 'risu-block-11')?.afterMessageId).toBe(
      NATIVE_STATIC_HOST_CONTEXT_ID
    );
    expect(cachePlanA.find((a) => a.blockId === 'risu-block-14')?.afterMessageId).not.toBe(
      NATIVE_STATIC_HOST_CONTEXT_ID
    );

    // Gemini: large imagePlacement tree lives inside system_instruction and survives tail toggle/catalog mutations.
    expect(turnA.gemini.body.system_instruction).toContain('hoshino');
    expect(JSON.stringify(turnA.gemini.body.input)).not.toContain('imagePlacement');
    const geminiDiff = diffPrefixFingerprints(turnA.gemini.fp, turnB.gemini.fp);
    expect(geminiDiff.divergedKind).not.toBe('system');
    expect(geminiDiff.divergedKind).not.toBe('tools');
    expect(geminiDiff.matchedBytes).toBeGreaterThan(
      Buffer.byteLength(turnA.gemini.body.system_instruction)
    );

    // Anthropic: explicit cache_control breakpoint sits directly on native.host-context.static in system[].
    const anthStaticBlock = (turnA.anthropic.body.system as Record<string, any>[]).find(
      (part) => typeof part.text === 'string' && part.text.startsWith('Static host context')
    );
    expect(anthStaticBlock?.cache_control).toEqual({ type: 'ephemeral' });
    const anthStaticFpIndex = turnA.anthropic.fp.blocks.findIndex(
      (b) => b.blockId === NATIVE_STATIC_HOST_CONTEXT_ID
    );
    expect(anthStaticFpIndex).toBeGreaterThan(0);
    const anthDiff = diffPrefixFingerprints(turnA.anthropic.fp, turnB.anthropic.fp);
    expect(anthDiff.divergedAtIndex).toBeGreaterThan(anthStaticFpIndex);

    // OpenAI Responses: explicit prompt_cache_breakpoint sits directly on native.host-context.static in input[].
    const respStaticMsg = (turnA.responses.body.input as Record<string, any>[]).find(
      (msg) =>
        msg.role === 'system' &&
        Array.isArray(msg.content) &&
        msg.content[0]?.text?.startsWith('Static host context')
    );
    expect(respStaticMsg?.content[0]?.prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    const respStaticFpIndex = turnA.responses.fp.blocks.findIndex(
      (b) => b.blockId === NATIVE_STATIC_HOST_CONTEXT_ID
    );
    expect(respStaticFpIndex).toBeGreaterThan(0);
    const respDiff = diffPrefixFingerprints(turnA.responses.fp, turnB.responses.fp);
    expect(respDiff.divergedAtIndex).toBeGreaterThan(respStaticFpIndex);
  });
});

describe('prefix fingerprint, latency X-Ray, retention, and /api/diagnostics/metrics', () => {
  test('never leaks prompt prose, drafts, or credentials into prefixFingerprint and detects divergence accurately across protocols', () => {
    const secretProse = 'CANARY_PRIVATE_MANUSCRIPT_PROSE_999';
    const secretKey = 'AIzaSyCANARY_PRIVATE_API_KEY_777';
    const baseReq = {
      role: 'main' as const,
      modelId: 'gemini-4-argon',
      stable: { contract: 'System contract', tools: [] },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: secretProse, controls: {}, source: { draft: secretKey } },
    };
    const v1 = encodeVertex(baseReq, 'google-gemini-v1', { executionMode: 'realtime' }).body;
    const fp1 = buildPrefixFingerprint('google-gemini-v1', 'gemini-4-argon', v1, baseReq)!;
    const serialized = JSON.stringify(fp1);
    expect(serialized).not.toContain(secretProse);
    expect(serialized).not.toContain(secretKey);

    const v2 = encodeVertex(
      { ...baseReq, stable: { contract: 'Changed system contract', tools: [] } },
      'google-gemini-v1',
      { executionMode: 'realtime' }
    ).body;
    const fp2 = buildPrefixFingerprint('google-gemini-v1', 'gemini-4-argon', v2, baseReq)!;
    expect(diffPrefixFingerprints(fp1, fp2)).toMatchObject({
      reason: 'system-changed',
      divergedAtIndex: 0,
      divergedKind: 'system',
    });

    const respBody = encodeResponses({ ...baseReq, modelId: 'gpt-5' }).body;
    const chatBody = encodeChat({ ...baseReq, modelId: 'gpt-4o' }, 'openai-chat-v1').body;
    const anthBody = encodeAnthropic({ ...baseReq, modelId: 'claude-opus-5-5' }).body;
    expect(
      buildPrefixFingerprint('openai-responses-v1', 'gpt-5', respBody)?.blocks.length
    ).toBeGreaterThan(0);
    expect(
      buildPrefixFingerprint('openai-chat-v1', 'gpt-4o', chatBody)?.blocks.length
    ).toBeGreaterThan(0);
    expect(
      buildPrefixFingerprint('anthropic-messages-v1', 'claude-opus-5-5', anthBody)?.blocks.length
    ).toBeGreaterThan(0);
  });

  test('records Gemini timing + prefixFingerprint, retains prefixFingerprint after body strip, and computes startGapMs/idleGapMs/diff in chatTraceCalls', async () => {
    const endpoint = await startGeminiLoopback((res) => {
      geminiSse(res, [
        { thought: 'Thinking quietly...' },
        {
          text: 'The lantern flared to life.',
          finishReason: 'STOP',
          usage: {
            promptTokenCount: 12000,
            cachedContentTokenCount: 9600,
            candidatesTokenCount: 120,
            thoughtsTokenCount: 80,
          },
        },
      ]);
    });

    const wires: import('../core/transport.js').WireRecord[] = [];
    const req1 = {
      role: 'main' as const,
      modelId: 'gemini-4-argon',
      thoughtSummary: true as const,
      stable: { contract: 'Base system instructions.', tools: [] },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: 'Turn 1', controls: {}, source: {} },
    };
    const req2 = {
      ...req1,
      input: { task: 'Turn 2', controls: {}, source: {} },
    };

    const res1 = await executeProvider(
      transportConnection(geminiModelSnapshot(endpoint).connection),
      req1,
      {
        signal: new AbortController().signal,
        resolveCredential: () => 'test-secret-token',
        onWire: (wire) => {
          wires.push(wire);
        },
      }
    );
    const res2 = await executeProvider(
      transportConnection(geminiModelSnapshot(endpoint).connection),
      req2,
      {
        signal: new AbortController().signal,
        resolveCredential: () => 'test-secret-token',
        onWire: (wire) => {
          wires.push(wire);
        },
      }
    );

    expect(res1.status).toBe('completed');
    expect(res1.timing?.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(res1.timing?.firstThoughtMs).toBeGreaterThanOrEqual(0);
    expect(res1.timing?.streamMs).toBeGreaterThanOrEqual(0);
    expect(wires[0]!.prefixFingerprint?.blocks.length).toBeGreaterThan(0);
    expect(JSON.stringify(wires[0]!.prefixFingerprint)).not.toContain('test-secret-token');

    const store = createTestStore();
    const chat = createFixtureChat(store, 'X-Ray Chat');
    const src1 = completedSource(store, chat.id, 'First scene');
    const src2 = completedSource(store, chat.id, 'Second scene');

    const att1 = store.product.startAttempt(chat.id, src1.runId, null, wires[0]!);
    store.product.finishAttempt(att1, res1);
    const att2 = store.product.startAttempt(chat.id, src2.runId, null, wires[1]!);
    store.product.finishAttempt(att2, res2);

    store.db
      .prepare(
        "UPDATE attempts SET started_at=?, response=json_set(response,'$.executionDiagnostic.finishedAt',?) WHERE id=?"
      )
      .run('2026-12-04T06:00:00.000Z', '2026-12-04T06:00:30.000Z', att1);
    store.db
      .prepare(
        "UPDATE attempts SET started_at=?, response=json_set(response,'$.executionDiagnostic.finishedAt',?) WHERE id=?"
      )
      .run('2026-12-04T06:01:15.000Z', '2026-12-04T06:01:40.000Z', att2);

    releaseCompletedRunInputs(store.db, src1.runId);
    releaseCompletedRunInputs(store.db, src2.runId);

    const strippedRow = store.db.prepare('SELECT request FROM attempts WHERE id=?').get(att1) as {
      request: string;
    };
    const strippedReq = JSON.parse(strippedRow.request);
    expect(strippedReq.detailsOmitted).toBe(true);
    expect(strippedReq.body).toBeUndefined();
    expect(strippedReq.prefixFingerprint?.version).toBe(1);

    const trace = chatTraceCalls(store, chat.id);
    expect(trace).toHaveLength(2);
    expect(trace[0]!.firstTextMs).not.toBeNull();
    expect(trace[0]!.firstThoughtMs).not.toBeNull();
    expect(trace[0]!.streamMs).not.toBeNull();
    expect(trace[0]!.cachedInputTokens).toBe(9600);
    expect(trace[0]!.reasoningTokens).toBe(80);
    expect(
      attemptUsageDetails('vertex-gemini-v1', {
        promptTokenCount: 1000,
        cachedContentTokenCount: 400,
        thoughtsTokenCount: 42,
      })
    ).toMatchObject({ cachedInputTokens: 400, reasoningTokens: 42 });
    expect(trace[1]!.prefixXray).toMatchObject({
      previousAttemptId: att1,
      previousSameRun: false,
      startGapMs: 75_000,
      idleGapMs: 45_000,
      diff: {
        reason: 'content-changed',
        divergedKind: 'part',
      },
    });
  });

  test('/api/diagnostics/metrics reports route latency and SQL percentiles', async () => {
    const app = await testApp('metrics-test');

    const chatsRes = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(chatsRes.statusCode).toBe(200);
    const metricsRes = await app.inject({ method: 'GET', url: '/api/diagnostics/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    const payload = metricsRes.json() as {
      capacity: number;
      samples: number;
      routes: {
        method: string;
        route: string;
        count: number;
        sqlStatements: { p50: number | null };
      }[];
    };
    expect(payload.capacity).toBe(4096);
    expect(payload.samples).toBeGreaterThanOrEqual(1);
    expect(payload.routes.some((r) => r.method === 'GET' && r.route === '/api/chats')).toBe(true);
  });
});

describe('translation AUXILIARY_PROVIDER_PARTIAL manual continuation (Policy A3)', () => {
  function translationFixture(
    endpoint: string,
    title: string,
    policy: Partial<TranslationPolicy> = {}
  ) {
    const store = createTestStore();

    const connection = store.product.connection({
      title: 'Local Gemini',
      protocol: 'google-gemini-v1',
      endpoint,
      apiKey: 'test-key',
      enabled: true,
    });
    const model = store.product.model({
      title: 'Gemini Translator',
      connectionId: connection.id,
      modelId: 'gemini-4-argon',
      maxOutputTokens: 16384,
      temperature: null,
      enabled: true,
    });
    const workspace = store.db.prepare('SELECT body FROM prompt_workspace WHERE id=1').get() as {
      body: string;
    };
    const parsedWs = JSON.parse(workspace.body);
    parsedWs.modelRoutes.translation = { id: model.id };
    parsedWs.translationPolicy = {
      ...parsedWs.translationPolicy,
      ...policy,
      judgment: { threshold: 0.9, enabled: false },
    };
    store.db.prepare('UPDATE prompt_workspace SET body=? WHERE id=1').run(JSON.stringify(parsedWs));

    const chat = createFixtureChat(store, title);
    const bridge = auxiliaryBridge(store, new Controls(), new AbortController().signal);
    const makeHooks = (): AuxiliaryJobHooks => ({
      signal: new AbortController().signal,
      resolveCredential: () => 'test-key',
      authorize: (conn) => store.product.authorize(conn),
      onAttemptStart: (wire) => store.product.startAttempt(chat.id, null, null, wire),
      onAttemptFinish: (id, result) => store.product.finishAttempt(id, result),
    });
    return { store, chat, bridge, makeHooks };
  }

  test('trims truncated Story UI markers, incomplete ruby tags, and lone surrogates, and deduplicates overlap on stitch', () => {
    const truncatedUi = '밤 열한 시의 항구.\n\n<UIMORI_UI_TRANSLATION_0>["상태 준';
    const trimmedUi = trimPartialTranslationForContinuation(truncatedUi, 'UIMORI_UI_TRANSLATION');
    expect(trimmedUi).toEqual({ text: '밤 열한 시의 항구.', cutAt: 'marker' });

    const truncatedCloseTag = '앞 문장.</UIMORI_UI_TRANSLATION_0';
    expect(
      trimPartialTranslationForContinuation(truncatedCloseTag, 'UIMORI_UI_TRANSLATION')
    ).toEqual({ text: '앞 문장.', cutAt: 'marker' });

    const truncatedRuby = '그녀는 <ruby>harbor<rt>항구';
    expect(trimPartialTranslationForContinuation(truncatedRuby).text).toBe('그녀는');

    const loneSurrogate = '조용한 밤이었다.\uD83D';
    expect(trimPartialTranslationForContinuation(loneSurrogate).text).toBe('조용한 밤이었다.');

    const stitched = mergeTranslationContinuation(
      '달빛이 항구 돌바닥에 조용히 내려앉았다.',
      '달빛이 항구 돌바닥에 조용히 내려앉았다. 미라는 부두 끝에서 배를 기다렸다.',
      'sentence'
    );
    expect(stitched).toBe(
      '달빛이 항구 돌바닥에 조용히 내려앉았다. 미라는 부두 끝에서 배를 기다렸다.'
    );

    const instruction = buildTranslationContinuationInstruction('UIMORI_UI_TRANSLATION');
    expect(instruction).toContain('UIMORI_UI_TRANSLATION_N');
  });

  test('continues interrupted Hermēneía + Story UI translation with byte-identical contents[0] cache prefix and cumulative multi-interruption recovery', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    let callNumber = 0;
    const endpoint = await startGeminiLoopback((res, body) => {
      callNumber++;
      capturedBodies.push(JSON.parse(body) as Record<string, unknown>);
      if (callNumber === 1) {
        geminiSse(res, [
          {
            text: '밤 열한 시의 항구였다.\n\n<UIMORI_UI_TRANSLATION_0>["상태',
            finishReason: 'MAX_TOKENS',
          },
        ]);
        return;
      }
      if (callNumber === 2) {
        geminiSse(res, [
          {
            text: '<UIMORI_UI_TRANSLATION_0>["상태 준비됨","모모톡"]</UIMORI_UI_TRANSLATION_0>\n\n등대 불빛이 한 번 깜빡였',
            finishReason: 'MAX_TOKENS',
          },
        ]);
        return;
      }
      geminiSse(res, [
        {
          text: '등대 불빛이 한 번 깜빡였다. 마침내 첫 배가 들어왔다.',
          finishReason: 'STOP',
        },
      ]);
    });

    const { store, chat, bridge, makeHooks } = translationFixture(endpoint, 'Continuation Chat');
    const uiBlock = normalizeStoryUiOutput(
      '<story-ui>\n  <Frame title="MomoTalk"><Text>Status Ready</Text></Frame>\n</story-ui>'
    );
    const sourceText = `It was eleven at the harbor.\n\n${uiBlock}\n\nThe lighthouse blinked once. At last the first ship arrived.`;
    const source = completedSource(store, chat.id, sourceText);

    const job1 = requestTranslation(store, source.id, true);
    const outcome1 = await runAuxiliaryJob(bridge, job1.id, 'worker-1', makeHooks());
    expect(outcome1).toMatchObject({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: {
        partial: true,
        partialText: '밤 열한 시의 항구였다.\n\n<UIMORI_UI_TRANSLATION_0>["상태',
      },
    });
    expect(callNumber).toBe(1);

    const failedJob1 = store.job(job1.id);
    expect(canContinueTranslation(failedJob1)).toBe(true);
    expect(canRejudgeTranslation(failedJob1)).toBe(false);
    expect(displayTranslationJob(source, failedJob1)).toBeUndefined();
    expect(latestStaleTranslation(source, [failedJob1])).toBeUndefined();

    const job2 = continueTranslation(store, job1.id);
    expect(job2.id).not.toBe(job1.id);
    expect(job2.revision).toBe((failedJob1.revision ?? 1) + 1);
    expect(continueTranslation(store, job1.id).id).toBe(job2.id);
    expect(store.job(job1.id).status).toBe('failed');

    const outcome2 = await runAuxiliaryJob(bridge, job2.id, 'worker-2', makeHooks());
    expect(outcome2).toMatchObject({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: { partial: true },
    });
    expect(outcome2?.result?.partialText).toContain('밤 열한 시의 항구였다.');
    expect(outcome2?.result?.partialText).toContain('<UIMORI_UI_TRANSLATION_0>');
    expect(callNumber).toBe(2);

    const body1 = capturedBodies[0] as { system_instruction: unknown; input: unknown[] };
    const body2 = capturedBodies[1] as { system_instruction: unknown; input: unknown[] };
    expect(body2.system_instruction).toEqual(body1.system_instruction);
    expect(body2.input[0]).toEqual(body1.input[0]);
    expect(body2.input).toHaveLength(3);
    expect((body2.input[1] as { type: string; content: { text: string }[] }).type).toBe(
      'model_output'
    );
    expect((body2.input[1] as { content: { text: string }[] }).content[0]!.text).toBe(
      '밤 열한 시의 항구였다.'
    );

    expect(() => continueTranslation(store, job1.id)).not.toThrow();
    const job3 = continueTranslation(store, job2.id);
    const outcome3 = await runAuxiliaryJob(bridge, job3.id, 'worker-3', makeHooks());
    expect(outcome3).toMatchObject({ status: 'completed', error: null });
    expect(outcome3?.result?.text).toContain('밤 열한 시의 항구였다.');
    expect(outcome3?.result?.text).toContain('모모톡');
    expect(outcome3?.result?.text).toContain('<story-ui>');
    expect(outcome3?.result?.text).toContain('마침내 첫 배가 들어왔다.');
    expect(outcome3?.result?.text).not.toContain('UIMORI_UI_TRANSLATION');

    const completedInput = JSON.parse(
      String(
        (store.db.prepare('SELECT input FROM jobs WHERE id=?').get(job3.id) as { input: string })
          .input
      )
    );
    expect(completedInput.partialContinuation).toBeUndefined();

    expect(() => continueTranslation(store, job3.id)).toThrow(
      'Translation continuation unavailable'
    );
  });

  test('POST /api/jobs/:jobId/continue is idempotent, enforces 409 on edited sources, and chat cache settings round-trip', async () => {
    const app = await testApp('continue-http-test');

    const chat = createFixtureChat(app.store, 'Route Continuation Chat');
    const source = completedSource(app.store, chat.id, 'Original source text.');
    const time = new Date().toISOString();
    const jobId = randomUUID();
    app.store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',1,1,?,'AUXILIARY_PROVIDER_PARTIAL',?,?)"
      )
      .run(
        jobId,
        chat.id,
        source.id,
        source.hash,
        JSON.stringify({ translationPolicy: { judgment: { enabled: false } } }),
        time,
        time
      );
    app.store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
      .run(
        jobId,
        JSON.stringify({
          mock: false,
          sourceRevision: source.id,
          sourceHash: source.hash,
          partial: true,
          partialText: '저장된 부분 번역',
        }),
        time
      );

    const first = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/continue` });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/continue` });
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);

    app.store.editSource(source.id, { text: 'Edited source text.', expectedRevision: 0 });
    const staleJobId = randomUUID();
    app.store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','failed',3,1,?,'AUXILIARY_PROVIDER_PARTIAL',?,?)"
      )
      .run(
        staleJobId,
        chat.id,
        source.id,
        source.hash,
        JSON.stringify({ translationPolicy: { judgment: { enabled: false } } }),
        time,
        time
      );
    app.store.db
      .prepare('INSERT INTO job_results(job_id,generation,result,created_at) VALUES(?,1,?,?)')
      .run(
        staleJobId,
        JSON.stringify({
          mock: false,
          sourceRevision: source.id,
          sourceHash: source.hash,
          partial: true,
          partialText: '오래된 부분 번역',
        }),
        time
      );
    const staleRes = await app.inject({ method: 'POST', url: `/api/jobs/${staleJobId}/continue` });
    expect(staleRes.statusCode).toBe(409);

    const settingsRes = await app.inject({
      method: 'PATCH',
      url: `/api/chats/${chat.id}/settings`,
      payload: {
        expectedSettingsRevision: chat.settingsRevision,
        maxCalls: chat.settings.maxCalls,
        promptCacheOptimizePrompt: false,
        promptCacheIsolateDynamicLore: false,
      },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.json().settings).toMatchObject({
      promptCacheOptimizePrompt: false,
      promptCacheIsolateDynamicLore: false,
    });

    const largeInput = Array.from({ length: 140 }, (_, i) => ({
      type: i % 2 === 0 ? 'user_input' : 'model_output',
      content: [{ type: 'text', text: `Turn ${i}` }],
    }));
    const overflowFp = buildPrefixFingerprint('google-gemini-v1', 'gemini-4-argon', {
      input: largeInput,
    })!;
    expect(overflowFp.blocks).toHaveLength(128);
    expect(overflowFp.blocks.at(-1)!.kind).toBe('overflow');
    const overflowFp2 = buildPrefixFingerprint('google-gemini-v1', 'gemini-4-argon', {
      input: [
        ...largeInput.slice(0, 139),
        { type: 'model_output', content: [{ type: 'text', text: 'Turn 139 modified' }] },
      ],
    })!;
    expect(diffPrefixFingerprints(overflowFp, overflowFp2)).toMatchObject({
      divergedAtIndex: 127,
      divergedKind: 'overflow',
    });
  });

  test('protects completed Story UI markers and ruby spans from sentence trimming and preserves complete trailing markers', () => {
    const withCompletedUiAndUnfinishedTail =
      '긴 도입부 문장입니다. '.repeat(20) +
      '<UIMORI_UI_TRANSLATION_0>["첫 문장입니다. 둘째 문장입니다."]</UIMORI_UI_TRANSLATION_0> 그리고 이어지는 미완성';
    const trimmed = trimPartialTranslationForContinuation(
      withCompletedUiAndUnfinishedTail,
      'UIMORI_UI_TRANSLATION'
    );
    expect(trimmed.text).not.toMatch(
      /<UIMORI_UI_TRANSLATION_0>(?![\s\S]*<\/UIMORI_UI_TRANSLATION_0>)/u
    );
    expect(trimmed.text).toContain('</UIMORI_UI_TRANSLATION_0>');

    const endsRightAfterMarker =
      '첫 문단입니다.\n\n<UIMORI_UI_TRANSLATION_0>["완료된 패널"]</UIMORI_UI_TRANSLATION_0>';
    expect(
      trimPartialTranslationForContinuation(endsRightAfterMarker, 'UIMORI_UI_TRANSLATION')
    ).toEqual({ text: endsRightAfterMarker, cutAt: 'marker' });

    const withCompletedRubyAndUnfinishedTail =
      '긴 서사입니다. '.repeat(25) +
      '<ruby>Dr. Smith<rt>닥터 스미스</rt></ruby> 그리고 아직 끝나지 않은';
    const trimmedRuby = trimPartialTranslationForContinuation(withCompletedRubyAndUnfinishedTail);
    expect(trimmedRuby.text).not.toMatch(/<ruby>(?![\s\S]*<\/ruby>)/u);

    const strayLt = '그녀는 조용히 10 <';
    const trimmedLt = trimPartialTranslationForContinuation(strayLt, 'UIMORI_UI_TRANSLATION');
    expect(trimmedLt.text).toBe('그녀는 조용히 10');
    expect(trimmedLt.cutAt).not.toBe('marker');
  });

  test('preserves partialText across non-partial continuation failures (HTTP 429) and scrubs expired $.partialContinuation during retention', async () => {
    let callNumber = 0;
    const endpoint = await startGeminiLoopback((res) => {
      callNumber++;
      if (callNumber === 1) {
        geminiSse(res, [{ text: '첫 번째 문단이었다.\n\n미완성', finishReason: 'MAX_TOKENS' }]);
        return;
      }
      if (callNumber === 2) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      geminiSse(res, [{ text: '두 번째 문단이 완성되었다.', finishReason: 'STOP' }]);
    });

    const { store, chat, bridge, makeHooks } = translationFixture(
      endpoint,
      '429 Continuation Chat'
    );
    const source = completedSource(store, chat.id, 'First paragraph.\n\nSecond paragraph.');

    const job1 = requestTranslation(store, source.id, true);
    const out1 = await runAuxiliaryJob(bridge, job1.id, 'w1', makeHooks());
    expect(out1?.error).toBe('AUXILIARY_PROVIDER_PARTIAL');

    const job2 = continueTranslation(store, job1.id);
    const out2 = await runAuxiliaryJob(bridge, job2.id, 'w2', makeHooks());
    expect(out2?.status).toBe('failed');
    expect(out2?.error).toBe('AUXILIARY_PROVIDER_HTTP_429');
    expect(callNumber).toBe(2);
    expect(out2?.result).toMatchObject({
      partial: true,
      partialText: '첫 번째 문단이었다.\n\n미완성',
    });
    expect(canContinueTranslation(store.job(job2.id))).toBe(true);

    const job3 = continueTranslation(store, job2.id);
    const out3 = await runAuxiliaryJob(bridge, job3.id, 'w3', makeHooks());
    expect(out3?.status).toBe('completed');
    expect(out3?.result?.text).toBe('첫 번째 문단이었다.\n\n두 번째 문단이 완성되었다.');

    // Verify pruneExpiredExecutionInputs scrubs $.partialContinuation even when it is the ONLY removable key
    const expiredId = randomUUID();
    const oldTime = '2020-01-01T00:00:00.000Z';
    store.db
      .prepare(
        "INSERT INTO jobs(id,chat_id,source_revision,source_hash,kind,status,revision,generation,input,error,created_at,updated_at) VALUES(?,?,?,?,'translation','cancelled',9,1,?,'Job cancelled',?,?)"
      )
      .run(
        expiredId,
        chat.id,
        source.id,
        source.hash,
        JSON.stringify({
          partialContinuation: {
            text: 'SECRET_CONTINUATION_PROSE',
            sourceHash: source.hash,
            fromJobId: job1.id,
          },
        }),
        oldTime,
        oldTime
      );
    const report = pruneExpiredExecutionInputs(store.db);
    expect(report.jobs).toBeGreaterThanOrEqual(1);
    const scrubbed = JSON.parse(
      String(
        (store.db.prepare('SELECT input FROM jobs WHERE id=?').get(expiredId) as { input: string })
          .input
      )
    );
    expect(scrubbed.partialContinuation).toBeUndefined();
  });

  test('maps prefixFingerprint blockIds accurately across OpenAI Chat, Responses (incl. gpt-6.2 + bootstrap), Anthropic (bootstrap), and Gemini (bootstrap)', () => {
    const promptReq = {
      role: 'main' as const,
      modelId: 'gpt-4o',
      stable: {
        contract: 'Contract rules.',
        tools: [
          {
            name: 'knowledge.read',
            description: 'Read lore',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      },
      generation: { maxOutputTokens: 1024, temperature: null },
      input: { task: 'Write next', controls: {}, source: {} },
      bootstrap: [
        {
          callId: 'boot-1',
          name: 'knowledge.read',
          args: {},
          result: { ok: true },
          denied: false,
        },
      ],
      prompt: {
        compilerVersion: 'risu-native-prompt-2' as const,
        messages: [
          {
            id: 'sys-1',
            role: 'system' as const,
            content: [{ type: 'text' as const, text: 'System block' }],
            completion: 'complete' as const,
            provenance: { blockId: 'risu-block-1', origin: 'prompt' as const },
          },
          {
            id: 'usr-1',
            role: 'user' as const,
            content: [{ type: 'text' as const, text: 'User turn' }],
            completion: 'complete' as const,
            provenance: { blockId: 'risu-block-2', origin: 'current' as const },
          },
        ],
        cachePlan: [],
        values: {},
      },
    };

    const chatEncoded = encodeChat(promptReq, 'openai-chat-v1').body;
    const chatFp = buildPrefixFingerprint('openai-chat-v1', 'gpt-4o', chatEncoded, promptReq)!;
    expect(chatFp.blocks.map((b) => [b.key, b.blockId])).toEqual([
      ['tools', 'tools'],
      ['messages[0]', 'system.instructions'],
      ['messages[1]', 'bootstrap.call'],
      ['messages[2]', 'bootstrap.result'],
      ['messages[3]', 'risu-block-1'],
      ['messages[4]', 'risu-block-2'],
    ]);

    const geminiReq = { ...promptReq, modelId: 'gemini-4-argon' };
    const geminiEncoded = encodeVertex(geminiReq, 'google-gemini-v1', {
      executionMode: 'realtime',
    }).body;
    const geminiFp = buildPrefixFingerprint(
      'google-gemini-v1',
      'gemini-4-argon',
      geminiEncoded,
      geminiReq
    )!;
    expect(
      geminiFp.blocks
        .filter((b) => b.kind === 'message' || b.kind === 'part')
        .map((b) => [b.key, b.blockId])
    ).toEqual([
      ['input[0]', 'bootstrap.call'],
      ['input[1]', 'bootstrap.result'],
      ['input[2].content[0]', 'risu-block-2'],
    ]);

    const anthReq = { ...promptReq, modelId: 'claude-opus-5-5' };
    const anthEncoded = encodeAnthropic(anthReq).body;
    const anthFp = buildPrefixFingerprint(
      'anthropic-messages-v1',
      'claude-opus-5-5',
      anthEncoded,
      anthReq
    )!;
    expect(anthFp.blocks.filter((b) => b.kind === 'part').map((b) => [b.key, b.blockId])).toEqual([
      ['messages[0].content[0]', 'bootstrap.call'],
      ['messages[1].content[0]', 'bootstrap.result'],
      ['messages[2].content[0]', 'risu-block-2'],
    ]);

    const respReq = { ...promptReq, modelId: 'gpt-6.2' };
    const respEncoded = encodeResponses(respReq).body;
    const respFp = buildPrefixFingerprint('openai-responses-v1', 'gpt-6.2', respEncoded, respReq)!;
    expect(respFp.blocks.map((b) => [b.key, b.blockId])).toEqual([
      ['tools', 'tools'],
      ['input[0]', 'developer.instructions'],
      ['input[1]', 'bootstrap.call'],
      ['input[2]', 'bootstrap.result'],
      ['input[3]', 'risu-block-1'],
      ['input[4]', 'risu-block-2'],
    ]);
  });

  test('global Policy A1 opt-out resolves through resolveRunSettings and scene command runs while per-chat true overrides it', async () => {
    const store = createTestStore();

    const defaults = chatGenerationDefaults(store.db);
    expect(defaults.promptCacheOptimizePrompt).toBe(true);
    expect(defaults.promptCacheIsolateDynamicLore).toBe(true);

    saveChatGenerationDefaults(store, {
      ...defaults,
      promptCacheOptimizePrompt: false,
      promptCacheIsolateDynamicLore: false,
      expectedRevision: defaults.revision,
    });

    expect(resolveRunSettings(store.db, { maxCalls: 8 })).toMatchObject({
      promptCacheOptimizePrompt: false,
      promptCacheIsolateDynamicLore: false,
    });
    expect(
      resolveRunSettings(store.db, {
        maxCalls: 8,
        promptCacheOptimizePrompt: true,
        promptCacheIsolateDynamicLore: false,
      })
    ).toMatchObject({
      promptCacheOptimizePrompt: true,
      promptCacheIsolateDynamicLore: false,
    });
  });

  test('applies partialTranslation and continuation task on non-prompt (!base.prompt) JSON translation requests across protocols', () => {
    const base: ProviderRequest = {
      role: 'translation',
      modelId: 'gemini-4-argon',
      stable: { contract: 'Translate cleanly.', tools: [] },
      generation: { maxOutputTokens: 4096, temperature: null },
      input: {
        task: 'Translate the entire source into Korean. Return only translated text.',
        controls: { instructionRevision: 'default-translation-1' },
        source: {
          sourceRevision: 'src-1',
          sourceHash: sha('First paragraph.\n\nSecond paragraph.'),
          text: 'First paragraph.\n\nSecond paragraph.',
          outputSchema: {},
        },
        results: [],
      },
    };
    const jsonInstruction = buildTranslationContinuationInstruction(
      'UIMORI_UI_TRANSLATION',
      'json'
    );
    expect(jsonInstruction).toContain('source.partialTranslation');
    expect(jsonInstruction).toContain('source.text');
    expect(jsonInstruction).toContain('UIMORI_UI_TRANSLATION_N');
    expect(jsonInstruction).not.toContain('<Sample_Text>');

    const continued = applyTranslationPartialContinuation(base, {
      text: '첫 번째 문단이었다.',
      instruction: buildTranslationContinuationInstruction('UIMORI_UI_TRANSLATION'),
      jsonInstruction,
    });

    expect(continued.prompt).toBeUndefined();
    expect(continued.input.task).toBe(jsonInstruction);
    expect(continued.input.source).toMatchObject({
      sourceRevision: 'src-1',
      text: 'First paragraph.\n\nSecond paragraph.',
      partialTranslation: '첫 번째 문단이었다.',
    });
    expect((base.input.source as Record<string, unknown>).partialTranslation).toBeUndefined();
    expect(base.input.task).toBe(
      'Translate the entire source into Korean. Return only translated text.'
    );

    expect(() => validateRequest(continued)).not.toThrow();
    const vertexWire = JSON.stringify(
      encodeVertex(continued, 'google-gemini-v1', { executionMode: 'realtime' }).body
    );
    expect(vertexWire).toContain('partialTranslation');
    expect(vertexWire).toContain('첫 번째 문단이었다.');
    expect(vertexWire).toContain('source.partialTranslation');

    expect(JSON.stringify(encodeResponses({ ...continued, modelId: 'gpt-5' }).body)).toContain(
      'partialTranslation'
    );
    expect(
      JSON.stringify(encodeChat({ ...continued, modelId: 'gpt-4o' }, 'openai-chat-v1').body)
    ).toContain('partialTranslation');
    expect(
      JSON.stringify(encodeAnthropic({ ...continued, modelId: 'claude-opus-5-5' }).body)
    ).toContain('partialTranslation');

    const withNonObjectSource = applyTranslationPartialContinuation(
      { ...base, input: { ...base.input, source: undefined } },
      { text: '부분 번역', instruction: 'Continue.', jsonInstruction }
    );
    expect(withNonObjectSource.input.source).toEqual({ partialTranslation: '부분 번역' });
  });

  test('streams continuation with valid ResponseStreamStore offsets, avoids duplicate streamPrefix after tool calls, and clears candidateText across provider refusal retries', async () => {
    let mode: 'partial' | 'tool-then-continue' | 'text-tool-then-continue' | 'refuse-then-partial' =
      'partial';
    let step = 0;
    const endpoint = await startGeminiLoopback((res) => {
      step++;
      if (mode === 'partial') {
        geminiSse(res, [{ text: '첫 문단이었다.\n\n잘린 끝', finishReason: 'MAX_TOKENS' }]);
        return;
      }
      if (mode === 'tool-then-continue') {
        if (step === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              event_type: 'step.start',
              index: 0,
              step: { type: 'function_call', id: 'tc-1', name: 'story.search', arguments: {} },
            })}\n\n`
          );
          res.write(`data: ${JSON.stringify({ event_type: 'step.stop', index: 0 })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              event_type: 'interaction.completed',
              interaction: { id: 'int-tc-1', status: 'requires_action' },
            })}\n\n`
          );
          res.end();
          return;
        }
        geminiSse(res, [{ text: '두 번째 문단이 이어졌다.', finishReason: 'STOP' }]);
        return;
      }
      if (mode === 'text-tool-then-continue') {
        if (step === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output' } })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              event_type: 'step.delta',
              index: 0,
              delta: { type: 'text', text: '확인 중…' },
            })}\n\n`
          );
          res.write(`data: ${JSON.stringify({ event_type: 'step.stop', index: 0 })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              event_type: 'step.start',
              index: 1,
              step: { type: 'function_call', id: 'tc-2', name: 'story.search', arguments: {} },
            })}\n\n`
          );
          res.write(`data: ${JSON.stringify({ event_type: 'step.stop', index: 1 })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              event_type: 'interaction.completed',
              interaction: { id: 'int-tc-2', status: 'requires_action' },
            })}\n\n`
          );
          res.end();
          return;
        }
        geminiSse(res, [{ text: '둘째 문단 완료.', finishReason: 'STOP' }]);
        return;
      }
      if (step === 1) {
        geminiSse(res, [{ finishReason: 'SAFETY' }]);
        return;
      }
      geminiSse(res, [{ text: '거절 재시도 후 부분 출력', finishReason: 'MAX_TOKENS' }]);
    });

    const { store, chat, bridge, makeHooks } = translationFixture(
      endpoint,
      'Stream & Tool Continuation Chat',
      { maxRetries: 1, retryProviderRefusal: true }
    );
    completedSource(store, chat.id, 'Scene 1 older context for story.search.');
    completedSource(store, chat.id, 'Scene 2 prior context.');
    completedSource(store, chat.id, 'Scene 3 prior context.');
    const source = completedSource(store, chat.id, 'First paragraph.\n\nSecond paragraph.');

    const streams = new ResponseStreamStore(store);
    const runWithStream = async (jobId: string, owner: string) => {
      const hooks = makeHooks();
      const observedChunks: { attemptId: string; segment: number; offset: number; text: string }[] =
        [];
      const writer = streams.createWriter({
        taskKind: 'translation',
        taskId: jobId,
        chatId: chat.id,
        signal: hooks.signal,
      });
      const outcome = await runAuxiliaryJob(bridge, jobId, owner, {
        ...hooks,
        openResponseStream: () => ({
          progress: (progress) => {
            observedChunks.push(progress);
            writer.progress(progress);
          },
          finish: (status) => writer.finish(status),
        }),
      });
      writer.flush();
      const page = streams.read('translation', jobId);
      return { outcome, observedChunks, page };
    };

    const job1 = requestTranslation(store, source.id, true);
    const first = await runWithStream(job1.id, 'w1');
    expect(first.outcome?.error).toBe('AUXILIARY_PROVIDER_PARTIAL');

    // Case A: Tool call (no preamble text) -> opaqueState follow-up streams prefix ONCE with valid offsets
    mode = 'tool-then-continue';
    step = 0;
    const job2 = continueTranslation(store, job1.id);
    const second = await runWithStream(job2.id, 'w2');
    expect(second.outcome).toMatchObject({ status: 'completed', error: null });
    expect(second.outcome?.result?.text).toBe('첫 문단이었다.\n\n두 번째 문단이 이어졌다.');
    expect(step).toBe(2);
    const prefixCountA = second.observedChunks.filter((c) =>
      c.text.includes('첫 문단이었다.')
    ).length;
    expect(prefixCountA).toBe(1);
    expect(second.observedChunks[0]?.offset).toBe('첫 문단이었다.'.length);
    expect(second.observedChunks[1]?.offset).toBe(
      '첫 문단이었다.'.length + '두 번째 문단이 이어졌다.'.length
    );

    // Case B: Tool call WITH preamble text -> opaqueState follow-up does NOT re-emit streamPrefix
    const source2 = completedSource(store, chat.id, 'Another first.\n\nAnother second.');
    mode = 'partial';
    step = 0;
    const job3 = requestTranslation(store, source2.id, true);
    await runWithStream(job3.id, 'w3');
    mode = 'text-tool-then-continue';
    step = 0;
    const job4 = continueTranslation(store, job3.id);
    const fourth = await runWithStream(job4.id, 'w4');
    expect(fourth.outcome).toMatchObject({ status: 'completed', error: null });
    expect(step).toBe(2);
    const prefixCountB = fourth.observedChunks.filter((c) =>
      c.text.includes('첫 문단이었다.')
    ).length;
    expect(prefixCountB).toBe(1);

    // Case C: AUXILIARY_PROVIDER_REFUSED retry resets candidateText and preserves merged partialText
    const source3 = completedSource(store, chat.id, 'Third first.\n\nThird second.');
    mode = 'partial';
    step = 0;
    const job5 = requestTranslation(store, source3.id, true);
    await runWithStream(job5.id, 'w5');
    mode = 'refuse-then-partial';
    step = 0;
    const job6 = continueTranslation(store, job5.id);
    const sixth = await runWithStream(job6.id, 'w6');
    expect(step).toBe(2);
    expect(sixth.outcome).toMatchObject({
      status: 'failed',
      error: 'AUXILIARY_PROVIDER_PARTIAL',
      result: {
        partial: true,
        partialText: '첫 문단이었다.\n\n거절 재시도 후 부분 출력',
      },
    });
  });

  test('AttemptXray shows low provider cache notice only when prefix matches and reported cache hit is under 20%', () => {
    const baseFingerprint = buildPrefixFingerprint('google-gemini-v1', 'gemini-4-argon', {
      system_instruction: 'System prompt',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'Hello' }] }],
    })!;
    const makeAttempt = (
      inputTokens: number | null,
      cachedContentTokenCount?: number
    ): Attempt => ({
      id: 'att-xray',
      runId: 'run-1',
      jobId: null,
      role: 'main',
      connectionId: 'conn-1',
      modelId: 'gemini-4-argon',
      status: 'completed',
      inputTokens,
      outputTokens: 120,
      costUsd: null,
      rawUsage:
        cachedContentTokenCount === undefined
          ? null
          : { promptTokenCount: inputTokens ?? 0, cachedContentTokenCount },
      priceRevision: null,
      error: null,
      request: { protocol: 'google-gemini-v1', prefixFingerprint: baseFingerprint },
      response: null,
    });
    const matchedDiff = {
      reason: 'appended' as const,
      matchedBlocks: 2,
      previousBlocks: 2,
      currentBlocks: 3,
      matchedBytes: 48_000,
      previousBytes: 48_000,
      currentBytes: 50_000,
      matchRatio: 0.96,
      divergedAtIndex: 2,
      divergedKey: 'contents[1].part[0]',
      divergedKind: 'part' as const,
      divergedBlockId: 'current-input',
      divergedRole: 'user',
      previousKey: null,
      previousBlockId: null,
      previousHash: null,
      currentHash: 'abcdef0123456789',
    };
    const lowCacheNotice =
      '프롬프트 프리픽스는 일치하지만 프로바이더 캐시 적중이 낮아요. 직전 시작 간격(암묵적 캐시 TTL) 경과나 프로바이더 레플리카 분산 때문일 수 있어요.';

    const htmlLowCache = renderToStaticMarkup(
      createElement(AttemptDetail, {
        attempt: makeAttempt(50_000, 1_000),
        label: '본문',
        xray: {
          previousAttemptId: 'att-prev',
          previousSameRun: false,
          startGapMs: 190_000,
          idleGapMs: 170_000,
          diff: matchedDiff,
        },
      })
    );
    expect(htmlLowCache).toContain(lowCacheNotice);
    expect(htmlLowCache).toContain('data-cell="hash"');
    expect(htmlLowCache).toContain('data-label="블록 해시"');

    const htmlHealthyCache = renderToStaticMarkup(
      createElement(AttemptDetail, {
        attempt: makeAttempt(50_000, 42_000),
        label: '본문',
        xray: {
          previousAttemptId: 'att-prev',
          previousSameRun: false,
          startGapMs: 30_000,
          idleGapMs: 15_000,
          diff: matchedDiff,
        },
      })
    );
    expect(htmlHealthyCache).not.toContain(lowCacheNotice);

    const htmlBoundary20Percent = renderToStaticMarkup(
      createElement(AttemptDetail, {
        attempt: makeAttempt(50_000, 10_000),
        label: '본문',
        xray: {
          previousAttemptId: 'att-prev',
          previousSameRun: false,
          startGapMs: 30_000,
          idleGapMs: 15_000,
          diff: matchedDiff,
        },
      })
    );
    expect(htmlBoundary20Percent).not.toContain(lowCacheNotice);

    const htmlDiverged = renderToStaticMarkup(
      createElement(AttemptDetail, {
        attempt: makeAttempt(50_000, 0),
        label: '본문',
        xray: {
          previousAttemptId: 'att-prev',
          previousSameRun: false,
          startGapMs: 30_000,
          idleGapMs: 15_000,
          diff: {
            ...matchedDiff,
            reason: 'content-changed',
            matchedBytes: 4_000,
            matchRatio: 0.08,
          },
        },
      })
    );
    expect(htmlDiverged).not.toContain(lowCacheNotice);

    const htmlUnreportedCache = renderToStaticMarkup(
      createElement(AttemptDetail, {
        attempt: makeAttempt(50_000),
        label: '본문',
        cachedInputTokens: null,
        xray: {
          previousAttemptId: 'att-prev',
          previousSameRun: false,
          startGapMs: 30_000,
          idleGapMs: 15_000,
          diff: matchedDiff,
        },
      })
    );
    expect(htmlUnreportedCache).not.toContain(lowCacheNotice);
  });

  test('sortDiagnosticsRoutes sorts by count, p95 duration, SQL p95 time, and errors with stable null handling', () => {
    const routes: RouteMetric[] = [
      {
        method: 'GET',
        route: '/api/fast-frequent',
        count: 50,
        notModified: 10,
        errors: 0,
        durationMs: { p50: 1, p95: 3, max: 5 },
        responseBytes: { total: 1000, p50: 20, p95: 30, max: 40 },
        sqlStatements: { p50: 1, p95: 2, max: 2 },
        sqlMs: { p50: 0.2, p95: 0.5, max: 1 },
      },
      {
        method: 'POST',
        route: '/api/slow-p95',
        count: 5,
        notModified: 0,
        errors: 1,
        durationMs: { p50: 40, p95: 210, max: 300 },
        responseBytes: { total: 5000, p50: 1000, p95: 1500, max: 2000 },
        sqlStatements: { p50: 3, p95: 5, max: 6 },
        sqlMs: { p50: 2, p95: 4, max: 5 },
      },
      {
        method: 'GET',
        route: '/api/heavy-sql',
        count: 10,
        notModified: 0,
        errors: 0,
        durationMs: { p50: 20, p95: 80, max: 90 },
        responseBytes: { total: 8000, p50: 800, p95: 1200, max: 1500 },
        sqlStatements: { p50: 12, p95: 25, max: 30 },
        sqlMs: { p50: 15, p95: 48, max: 60 },
      },
      {
        method: 'POST',
        route: '/api/error-prone',
        count: 4,
        notModified: 0,
        errors: 3,
        durationMs: { p50: null, p95: null, max: null },
        responseBytes: { total: 200, p50: 50, p95: 50, max: 50 },
        sqlStatements: { p50: null, p95: null, max: null },
        sqlMs: { p50: null, p95: null, max: null },
      },
    ];

    expect(sortDiagnosticsRoutes(routes, 'count').map((r) => r.route)).toEqual([
      '/api/fast-frequent',
      '/api/heavy-sql',
      '/api/slow-p95',
      '/api/error-prone',
    ]);
    expect(sortDiagnosticsRoutes(routes, 'p95').map((r) => r.route)).toEqual([
      '/api/slow-p95',
      '/api/heavy-sql',
      '/api/fast-frequent',
      '/api/error-prone',
    ]);
    expect(sortDiagnosticsRoutes(routes, 'sqlMs').map((r) => r.route)).toEqual([
      '/api/heavy-sql',
      '/api/slow-p95',
      '/api/fast-frequent',
      '/api/error-prone',
    ]);
    expect(sortDiagnosticsRoutes(routes, 'errors').map((r) => r.route)).toEqual([
      '/api/error-prone',
      '/api/slow-p95',
      '/api/heavy-sql',
      '/api/fast-frequent',
    ]);
    expect(routes[0]!.route).toBe('/api/fast-frequent');
  });
});
