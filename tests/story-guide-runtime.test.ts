import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { defaultStoryGuideConfig, normalizeStoryGuideCards } from '../core/story-guide.js';
import { OUTLINE_CONTRACT } from '../core/outline.js';
import { nativeRisuFieldKey } from '../core/risu-native-execution.js';
import type { RunSnapshot } from '../core/types.js';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import { Store } from '../server/store.js';
import { readHelperChatContext } from '../server/helper/helper-context.js';
import { seedContextPlan } from '../server/story/context-planning.js';
import { buildMainProviderRequest, encodeMainPreview } from '../server/execution/main-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import {
  mergeStoryGuideCards,
  parseGeneratedCharacterCards,
} from '../server/story/story-guide-routes.js';
import { boundedWebSearch } from '../core/helper-web-search.js';
import {
  applyStoryGuide,
  prepareStoryGuide,
  resolveStoryGuideModel,
  StoryGuideCancelledError,
  truncateStoryGuideBrief,
  type StoryGuideHooks,
} from '../server/story/story-guide-runtime.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { nativeContent } from './fixtures/native-content.js';
import { refreshNativeSnapshot } from './fixtures/native-snapshot.js';
import { createFixtureChat } from './fixtures/chat.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const sse = (...events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
const completed = (text = '원작 참고: 모델 지식·원문 미확인.\n현재 이야기: 재회를 기다려요.') =>
  sse(
    { type: 'text_delta', delta: text },
    { type: 'usage', inputTokens: 11, outputTokens: 7, costUsd: 0.01 },
    { type: 'done', reason: 'stop' }
  );

async function snapshot() {
  const history = ['ORIGINAL_OLD_SCENE', 'ORIGINAL_RECENT_SCENE'].map((text, index) => ({
    revision: `source-${index}`,
    text,
    contentHash: hash(text),
  }));
  const profile = defaultProfile('guide-chat');
  const model = {
    id: 'main-model',
    revision: 1,
    title: 'Synthetic guide model',
    modelId: 'synthetic-main',
    connectionId: 'connection',
    inputTokenLimit: 8192,
    maxOutputTokens: 4096,
    temperature: null,
    connection: {
      id: 'connection',
      revision: 1,
      title: 'Synthetic fixture',
      protocol: 'fixture-sse-v1' as const,
      endpoint: 'http://127.0.0.1:44999/turn',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
  const source: RunSnapshot = {
    chatId: profile.chatId,
    parentRevision: history.at(-1)!.revision,
    settingsRevision: 1,
    settings: { maxCalls: 6 },
    request: '정체를 숨긴 채 재회하는 장면',
    history,
    resources: [],
    logicalHistory: history.flatMap((entry) => [
      {
        id: `request:${entry.revision}`,
        role: 'user' as const,
        text: `USER_${entry.revision}`,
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
    ]),
    storyGuide: {
      revision: 1,
      config: {
        ...defaultStoryGuideConfig(),
        enabled: true,
        work: '가상의 원작',
        position: '2화까지',
      },
    },
    profile: {
      ...profile,
      models: { main: model },
      contextModel: model,
      promptPresets: {
        main: {
          id: 'prompt',
          revision: 1,
          title: 'Synthetic',
          role: 'main',
          program: nativePrompt('WRITER_STYLE_DO_NOT_COPY_TO_GUIDE'),
        },
      },
    },
  };
  const prepared = seedContextPlan(await prepareNativeRisuRun(source));
  prepared.contextPlan!.status = 'ready';
  return prepared;
}

function observed(overrides: Partial<StoryGuideHooks> = {}) {
  const wires: WireRecord[] = [];
  const results: ProviderResult[] = [];
  const hooks: StoryGuideHooks = {
    signal: new AbortController().signal,
    resolveCredential: () => 'synthetic-guide-credential',
    authorize: (connection) => connection,
    onAttemptStart: (wire) => {
      wires.push(structuredClone(wire));
      return `guide-attempt-${wires.length}`;
    },
    onAttemptFinish: (_id, result) => {
      results.push(structuredClone(result));
    },
    ...overrides,
  };
  return { hooks, wires, results };
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => completed());
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function searchedSnapshot(
  protocol: 'openai-responses-v1' | 'anthropic-messages-v1' = 'openai-responses-v1'
) {
  const source = await snapshot();
  source.storyGuide!.config.webSearch = true;
  source.profile!.models.main!.connection.protocol = protocol;
  source.profile!.models.main!.connection.credentialRef = 'SYNTHETIC_GUIDE_KEY';
  source.profile!.models.main!.connection.endpoint =
    protocol === 'openai-responses-v1'
      ? 'https://api.openai.com/v1'
      : 'https://api.anthropic.com/v1';
  return source;
}
const responsesGuide = (searched = true, cited = true) =>
  sse({
    type: 'response.completed',
    response: {
      id: 'guide-response',
      status: 'completed',
      usage: { input_tokens: 12, output_tokens: 9 },
      output: [
        ...(searched
          ? [
              {
                type: 'web_search_call',
                id: 'search-1',
                status: 'completed',
                action: { type: 'search', query: 'public work edition' },
              },
            ]
          : []),
        {
          type: 'message',
          id: 'message-1',
          status: 'completed',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: '장면에 필요한 설정. [모델이 쓴 링크](https://invented.example/)',
              annotations: cited
                ? [
                    {
                      type: 'url_citation',
                      url: 'https://example.com/official',
                      title: 'Official edition',
                    },
                  ]
                : [],
            },
          ],
        },
      ],
    },
  });
const anthropicGuide = (pause: boolean) => {
  const content = pause
    ? [
        {
          type: 'server_tool_use',
          id: 'search-1',
          name: 'web_search',
          input: { query: 'public work edition' },
        },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'search-1',
          content: [
            {
              type: 'web_search_result',
              url: 'https://example.com/official',
              title: 'Official edition',
              encrypted_content: 'exact-provider-source',
            },
          ],
        },
      ]
    : [{ type: 'text', text: '확인한 설정으로 장면을 제안해요.' }];
  return sse(
    {
      type: 'message_start',
      message: {
        type: 'message',
        id: 'guide-message',
        role: 'assistant',
        content: [],
        stop_reason: null,
      },
    },
    ...content.flatMap((content_block, index) => [
      { type: 'content_block_start', index, content_block },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: pause ? 'pause_turn' : 'end_turn' } },
    { type: 'message_stop' }
  );
};

test('searched guides persist native provenance without inline URLs, refresh run briefs, and reuse matching preview briefs', async () => {
  vi.mocked(fetch).mockImplementation(async () => responsesGuide());
  const source = await searchedSnapshot();
  const log = observed();
  const first = await prepareStoryGuide(source, log.hooks, { reserveCalls: 1 });
  expect(first.error).toBeNull();
  expect(first.brief?.text).not.toContain('https://example.com/official');
  expect(first.brief?.webSearch).toEqual({
    performed: true,
    sources: [{ url: 'https://example.com/official', title: 'Official edition' }],
    queries: ['public work edition'],
  });
  const second = await prepareStoryGuide(source, log.hooks, {
    reserveCalls: 1,
    cachedBrief: first.brief,
  });
  expect(second.cached).toBe(false);
  expect(second.usage.modelCalls).toBe(1);
  expect(log.wires).toHaveLength(2);
  expect(JSON.stringify(log.wires[0].body)).toContain('never quote private');

  const previewed = await prepareStoryGuide(source, log.hooks, {
    reserveCalls: 1,
    origin: 'preview',
    allowPreviewReuse: false,
  });
  expect(previewed.brief?.origin).toBe('preview');
  const reused = await prepareStoryGuide(source, log.hooks, {
    reserveCalls: 1,
    runId: 'run-after-preview',
    cachedBrief: previewed.brief,
  });
  expect(reused.cached).toBe(true);
  expect(reused.usage.modelCalls).toBe(0);
  expect(reused.brief).toMatchObject({
    origin: 'run',
    runId: 'run-after-preview',
    webSearch: {
      performed: true,
      sources: [{ url: 'https://example.com/official', title: 'Official edition' }],
    },
  });
});

test('searched guides reject unsupported connections but preserve valid briefs when search is skipped or returns no sources', async () => {
  const unsupported = await snapshot();
  unsupported.storyGuide!.config.webSearch = true;
  expect(await prepareStoryGuide(unsupported, observed().hooks)).toMatchObject({
    brief: null,
    error: 'STORY_GUIDE_WEB_SEARCH_UNSUPPORTED',
    usage: { modelCalls: 0 },
  });
  expect(fetch).not.toHaveBeenCalled();
  const source = await searchedSnapshot();
  for (const [searched, cited] of [
    [false, false],
    [true, false],
  ] as const) {
    vi.mocked(fetch).mockImplementation(async () => responsesGuide(searched, cited));
    const result = await prepareStoryGuide(source, observed().hooks);
    expect(result.error).toBeNull();
    expect(result.brief?.text).toContain('장면에 필요한 설정.');
    expect(result.brief?.webSearch).toMatchObject({
      performed: searched,
      sources: [],
    });
  }
});

test('Anthropic guide search pauses preserve actual source receipts within the shared call reservation', async () => {
  const source = await searchedSnapshot('anthropic-messages-v1');
  vi.mocked(fetch)
    .mockImplementationOnce(async () => anthropicGuide(true))
    .mockImplementationOnce(async () => anthropicGuide(false));
  const log = observed();
  const result = await prepareStoryGuide(source, log.hooks, { reserveCalls: 1 });
  expect(result).toMatchObject({
    error: null,
    usage: { modelCalls: 2 },
    brief: {
      webSearch: {
        performed: true,
        sources: [{ url: 'https://example.com/official', title: 'Official edition' }],
      },
    },
  });
  expect(JSON.stringify(log.wires[1].body)).toContain('exact-provider-source');
  expect(JSON.stringify(log.wires[1].body)).not.toContain('"type":"tool_result"');
  source.settings.maxCalls = 2;
  vi.mocked(fetch).mockImplementation(async () => anthropicGuide(true));
  expect(await prepareStoryGuide(source, observed().hooks, { reserveCalls: 1 })).toMatchObject({
    brief: null,
    error: 'STORY_GUIDE_CALL_BUDGET_EXHAUSTED',
    usage: { modelCalls: 1 },
  });
});

test('guide consumes prepared logical history and one summary, ignores prior advice, and caches only identical effective inputs', async () => {
  const source = await snapshot();
  source.contextPlan!.compacted = [
    { revision: source.history[0].revision, hash: source.history[0].contentHash! },
  ];
  source.contextPlan!.recentSourceRevisions = [source.history[1].revision];
  source.contextPlan!.summary = 'DERIVED_OLD_SUMMARY';
  source.nativeRisuExecution!.request = 'NATIVE_CURRENT_REQUEST';
  source.nativeRisuExecution!.history.at(-1)!.text = 'NATIVE_RECENT_SCENE';
  source.storyGuide!.brief = {
    fingerprint: 'old',
    text: 'OLD_GUIDE_NOT_SOURCE',
    createdAt: '2026-10-15T00:00:00Z',
    parentRevision: null,
    configRevision: 1,
    modelTitle: 'old',
  };
  const log = observed();
  const first = await prepareStoryGuide(source, log.hooks, { runId: 'first', reserveCalls: 1 });
  expect(first).toMatchObject({
    error: null,
    cached: false,
    usage: { modelCalls: 1, inputTokens: 11, outputTokens: 7, costUsd: 0.01 },
  });
  expect(first.brief).toMatchObject({
    runId: 'first',
    parentRevision: 'source-1',
    configRevision: 1,
  });
  const wire = JSON.stringify(log.wires[0].body);
  expect(log.wires[0].body).toMatchObject({ generation: { maxOutputTokens: 4096 } });
  expect(wire).toContain('NATIVE_CURRENT_REQUEST');
  expect(wire).toContain('NATIVE_RECENT_SCENE');
  expect(wire.match(/DERIVED_OLD_SUMMARY/gu)).toHaveLength(1);
  for (const absent of [
    'ORIGINAL_OLD_SCENE',
    'ORIGINAL_RECENT_SCENE',
    'OLD_GUIDE_NOT_SOURCE',
    'WRITER_STYLE_DO_NOT_COPY_TO_GUIDE',
  ])
    expect(wire).not.toContain(absent);

  const repeated = structuredClone(source);
  repeated.request = 'Raw request changed but the consumed native request is identical';
  repeated.executionClock = { iso: '2026-10-16T00:00:00Z', unix: 1 };
  const cached = await prepareStoryGuide(repeated, log.hooks, {
    cachedBrief: first.brief,
    runId: 'second',
    reserveCalls: 1,
  });
  expect(cached).toMatchObject({
    cached: true,
    usage: { modelCalls: 0 },
    brief: { runId: 'second' },
  });
  expect(log.wires).toHaveLength(1);
  repeated.nativeRisuExecution!.history.at(-1)!.text = 'NATIVE_CORRECTED_SCENE';
  const changed = await prepareStoryGuide(repeated, log.hooks, {
    cachedBrief: first.brief,
    reserveCalls: 1,
  });
  expect(changed.cached).toBe(false);
  expect(changed.brief!.fingerprint).not.toBe(first.brief!.fingerprint);
  expect(log.wires).toHaveLength(2);
});

test('guide serializes prepared character examples with their identities and source, plus current author direction and outline', async () => {
  const source = await snapshot();
  const bot = nativeContent(
    {
      name: 'Keeper',
      description: 'CARD_CANON_NOTES',
      mes_example: '{{user}}: May I enter?\n{{char}}: RENDERED_VOICE_{{? 1+1}} to {{user}}',
    },
    { id: 'guide-bot', revision: 2 }
  );
  const persona = nativeContent(
    { name: 'Visitor', description: 'USER_OC_NOTES' },
    { id: 'guide-persona' },
    'persona'
  );
  const botRef = { id: bot.id, revision: bot.revision, role: 'bot' as const };
  source.profile!.packages = [bot, persona];
  source.profile!.packageAttachments = [
    botRef,
    { id: persona.id, revision: persona.revision, role: 'persona' },
  ];
  source.profile!.authorNote = 'CHAT_AUTHOR_NOTE_ONLY: Wait for the visitor to ask.';
  source.outline = {
    version: 1,
    path: [
      {
        id: 'episode',
        level: 'episode',
        title: 'Reunion',
        intent: 'Do not reveal the sibling yet.',
        fixed: true,
        revision: 1,
      },
    ],
    children: [],
    written: [],
    hash: 'selected-plan',
  };
  await refreshNativeSnapshot(source);
  const log = observed();
  const first = await prepareStoryGuide(source, log.hooks);
  expect(first.error).toBeNull();
  const bodyText = String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body);
  const body = JSON.parse(bodyText);
  const examples = body.input.source.characterExamples;
  expect(examples).toEqual({
    source: {
      sourceRole: 'bot',
      sourceName: 'Keeper',
      contentId: bot.id,
      revision: 2,
      field: 'mes_example',
    },
    names: { char: 'Keeper', user: 'Visitor' },
    messages: [
      { role: 'user', text: 'May I enter?' },
      { role: 'assistant', text: 'RENDERED_VOICE_2 to Visitor' },
    ],
  });
  expect(bodyText.match(/RENDERED_VOICE_2/gu)).toHaveLength(1);
  expect(bodyText).not.toContain('RENDERED_VOICE_{{');
  expect(bodyText).not.toContain('WRITER_STYLE_DO_NOT_COPY_TO_GUIDE');
  expect(JSON.stringify(body.input.source.history)).not.toContain('RENDERED_VOICE');
  expect(body.input.source.risuAuthorNote).toEqual({
    kind: 'risu-author-note',
    source: { chatId: source.chatId },
    text: source.profile!.authorNote,
  });
  expect(body.input.source.notes).toEqual([]);
  expect(body.input.source.outline).toEqual(source.outline);
  expect(body.stable.contract).toContain(OUTLINE_CONTRACT);

  const writer = buildMainProviderRequest(source);
  const writerBody = JSON.stringify(
    encodeMainPreview(writer.request, writer.snapshot.profile!.models.main!).body
  );
  expect(writerBody).toContain('RENDERED_VOICE_2 to Visitor');
  expect(writerBody).not.toContain('RENDERED_VOICE_{{');

  const same = await prepareStoryGuide(source, log.hooks, { cachedBrief: first.brief });
  expect(same.cached).toBe(true);
  expect(log.wires).toHaveLength(1);
  source.nativeRisuExecution!.fields[nativeRisuFieldKey(botRef)]['example:1'] =
    'CHANGED_PREPARED_VOICE';
  const changed = await prepareStoryGuide(source, log.hooks, { cachedBrief: first.brief });
  expect(changed.cached).toBe(false);
  expect(changed.brief!.fingerprint).not.toBe(first.brief!.fingerprint);
  expect(String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body)).toContain('CHANGED_PREPARED_VOICE');
});

test('disabled automatic guide is a no-op and writer calls remain reserved', async () => {
  const source = await snapshot();
  source.storyGuide!.config.enabled = false;
  const log = observed();
  expect(await prepareStoryGuide(source, log.hooks)).toMatchObject({
    brief: null,
    error: null,
    usage: { modelCalls: 0 },
  });
  expect(log.wires).toHaveLength(0);
  source.storyGuide!.config.enabled = true;
  source.settings.maxCalls = 2;
  const exhausted = await prepareStoryGuide(
    source,
    { ...log.hooks, initialUsage: { modelCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 } },
    { reserveCalls: 1 }
  );
  expect(exhausted).toMatchObject({
    brief: null,
    error: 'STORY_GUIDE_CALL_BUDGET_EXHAUSTED',
    usage: { modelCalls: 0 },
  });
  expect(log.wires).toHaveLength(0);
});

test('cancellation after the provider settles propagates with its accounted usage', async () => {
  const source = await snapshot();
  const controller = new AbortController();
  const log = observed({
    signal: controller.signal,
    onAttemptFinish: () => {
      controller.abort();
    },
  });
  const error = await prepareStoryGuide(source, log.hooks).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(StoryGuideCancelledError);
  expect(error).toMatchObject({
    usage: { modelCalls: 1, inputTokens: 11, outputTokens: 7, costUsd: 0.01 },
  });
});

test('failed or oversized guide removes stale advice; admitted guide reaches the measured writer body', async () => {
  const source = await snapshot();
  const log = observed();
  const result = await prepareStoryGuide(source, log.hooks);
  const applied = applyStoryGuide(source, result);
  const built = buildMainProviderRequest(applied);
  const body = encodeMainPreview(built.request, applied.profile!.models.main!).body;
  expect(JSON.stringify(body)).toContain(result.brief!.text.replaceAll('\n', '\\n'));
  expect(applied.contextPlan!.estimatedInputTokens).toBeLessThanOrEqual(8192);
  const failed = applyStoryGuide(applied, {
    ...result,
    brief: null,
    error: 'STORY_GUIDE_PROVIDER_FAILED',
  });
  expect(failed.storyGuide!.brief).toBeUndefined();
  expect(failed.storyGuide!.error).toBe('STORY_GUIDE_PROVIDER_FAILED');
  expect(JSON.stringify(buildMainProviderRequest(failed).request)).not.toContain(
    result.brief!.text
  );
  const oversized = applyStoryGuide(source, {
    ...result,
    brief: { ...result.brief!, text: 'oversized guide '.repeat(10_000) },
  });
  expect(oversized.storyGuide!.error).toBeUndefined();
  expect(oversized.storyGuide!.brief!.text.length).toBeGreaterThan(200);
  expect(oversized.storyGuide!.brief!.text.length).toBeLessThan(
    'oversized guide '.repeat(10_000).length
  );
  expect(oversized.contextPlan!.estimatedInputTokens).toBeLessThanOrEqual(8192);

  const tightSource: RunSnapshot = {
    ...source,
    contextPlan: {
      ...source.contextPlan!,
      budget: {
        ...source.contextPlan!.budget,
        inputTokenLimit: applied.contextPlan!.estimatedInputTokens!,
      },
    },
  };
  const noHeadroom = applyStoryGuide(tightSource, {
    ...result,
    brief: { ...result.brief!, text: 'oversized guide '.repeat(10_000) },
  });
  expect(noHeadroom.storyGuide).toMatchObject({ error: 'STORY_GUIDE_WRITER_CONTEXT_TOO_LARGE' });
  expect(noHeadroom.storyGuide!.brief).toBeUndefined();
});

test('prefers fast auxiliary model and serves cached character cards with 0 paid model calls', async () => {
  const makeModel = (
    id: string,
    title: string,
    protocol: ModelSnapshot['connection']['protocol'] = 'fixture-sse-v1'
  ): ModelSnapshot => ({
    id,
    revision: 1,
    title,
    connectionId: `conn-${id}`,
    modelId: `model-${id}`,
    maxOutputTokens: 2048,
    temperature: 0.7,
    connection: {
      id: `conn-${id}`,
      revision: 1,
      title: `Conn ${title}`,
      protocol,
      endpoint: 'https://example.invalid',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  });
  const mainModel = makeModel('main', 'Main Pro', 'google-gemini-v1');
  const scriptModel = makeModel('script', 'Flash Fast', 'fixture-sse-v1');
  const contextModel = makeModel('ctx', 'Context Mini', 'google-gemini-v1');

  const snapshotBase: RunSnapshot = {
    chatId: 'chat-1',
    parentRevision: null,
    settingsRevision: 1,
    settings: { maxCalls: 4 },
    request: '선도부장이 복도에서 선생님에게 말을 건다.',
    history: [],
    resources: [],
    profile: {
      chatId: 'chat-1',
      revision: 1,
      image: false,
      routes: { main: null, translation: null },
      models: { main: mainModel },
      scriptModel,
      contextModel,
    },
    storyGuide: {
      revision: 1,
      config: {
        ...defaultStoryGuideConfig(),
        enabled: true,
        work: '블루 아카이브',
        followCanon: false,
        webSearch: false,
      },
      cards: normalizeStoryGuideCards([
        {
          name: '히나',
          aliases: ['선도부장'],
          speechRegister: '차분한 반말',
          catchphrases: ['선생님, 잠깐만'],
          relationships: '선생님 신뢰',
          coreTraits: '성실함',
        },
      ]),
    },
  };

  expect(resolveStoryGuideModel(snapshotBase)?.id).toBe('script');
  const webSearchSnapshot: RunSnapshot = {
    ...snapshotBase,
    storyGuide: {
      ...snapshotBase.storyGuide!,
      config: { ...snapshotBase.storyGuide!.config, webSearch: true },
    },
  };
  expect(resolveStoryGuideModel(webSearchSnapshot)?.id).toBe('ctx');

  let providerCalls = 0;
  const result = await prepareStoryGuide(snapshotBase, {
    signal: new AbortController().signal,
    authorize: async () => {
      providerCalls++;
      throw new Error('Should not call provider on cached character card hit');
    },
    resolveCredential: async () => undefined,
    onAttemptStart: async () => {
      providerCalls++;
      return 'att-1';
    },
    onAttemptFinish: async () => undefined,
  });
  expect(providerCalls).toBe(0);
  expect(result.error).toBeNull();
  expect(result.cached).toBe(true);
  expect(result.usage.modelCalls).toBe(0);
  expect(result.brief?.text).toContain('히나');
  expect(result.brief?.text).toContain('차분한 반말');
});

test('merging generated character cards preserves existing card ids and non-destructively merges when preserveExisting is set', () => {
  const parsed = parseGeneratedCharacterCards(
    '```json\n{"cards":[{"name":"호시노","aliases":["아저씨"],"speechRegister":"느긋한 반말, 으헤~","catchphrases":["으헤~"],"relationships":"대책위원회 선배","coreTraits":"동료를 지킴"},{"name":"마나미","aliases":["예술평의회 회장"],"speechRegister":"정중한 경어체","catchphrases":[],"relationships":"와일드헌트 학생회장","coreTraits":"심미안"}]}\n```'
  );
  expect(parsed).toHaveLength(2);
  const existing = normalizeStoryGuideCards([
    { id: 'orig-hina', name: '히나', speechRegister: '차분함' },
    {
      id: 'orig-hoshino',
      name: '호시노',
      aliases: ['선배'],
      speechRegister: '직접 다듬은 말투',
      catchphrases: ['졸려~'],
      relationships: '',
      coreTraits: '직접 적은 성격',
    },
  ]);
  const overwritten = mergeStoryGuideCards(existing, parsed);
  expect(overwritten).toHaveLength(3);
  expect(overwritten.find((card) => card.name === '호시노')?.id).toBe('orig-hoshino');
  expect(overwritten.find((card) => card.name === '호시노')?.speechRegister).toContain('으헤');

  const preserved = mergeStoryGuideCards(existing, parsed, { preserveExisting: true });
  expect(preserved).toHaveLength(3);
  const hoshino = preserved.find((card) => card.name === '호시노');
  expect(hoshino?.id).toBe('orig-hoshino');
  expect(hoshino?.speechRegister).toBe('직접 다듬은 말투');
  expect(hoshino?.relationships).toBe('대책위원회 선배');
  expect(hoshino?.coreTraits).toBe('직접 적은 성격');
  expect(hoshino?.aliases).toEqual(['선배', '아저씨']);
  expect(hoshino?.catchphrases).toEqual(['졸려~', '으헤~']);
  expect(preserved.find((card) => card.name === '마나미')?.speechRegister).toBe('정중한 경어체');
});

test('Gemini story-guide wraps web.search alongside local read tools, caps sub-calls, and strips inline redirect URLs', async () => {
  const source = await snapshot();
  const geminiConnection = {
    ...source.profile!.models.main!.connection,
    protocol: 'google-gemini-v1' as const,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'SYNTHETIC_GEMINI_KEY',
  };
  const geminiModel = {
    ...source.profile!.models.main!,
    modelId: 'gemini-4-flash',
    connection: geminiConnection,
  };
  source.profile!.models.main = geminiModel;
  source.profile!.contextModel = geminiModel;
  source.settings.maxCalls = 10;
  source.storyGuide!.config.webSearch = true;
  source.resources = [
    {
      id: 'lore-1',
      chatId: source.chatId,
      revision: 1,
      kind: 'lore',
      title: '와일드헌트 분기 메모',
      description: '현재 분기 설정',
      text: 'PRIVATE_LORE_SECRET_DO_NOT_SEARCH: 마나미와 선생님은 전시실에서 만났다.',
    },
  ];

  const geminiSse = (...payloads: unknown[]) =>
    new Response(payloads.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });

  let callIndex = 0;
  vi.mocked(fetch).mockImplementation(async () => {
    callIndex++;
    if (callIndex === 1) {
      return geminiSse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-search-1',
                    name: 'web.search',
                    args: { query: 'ブルーアーカイブ 麗マナミ プロフィール' },
                  },
                },
                {
                  functionCall: {
                    id: 'fc-read-1',
                    name: 'knowledge.read',
                    args: { id: 'lore-1' },
                  },
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 },
      });
    }
    if (callIndex === 2) {
      return geminiSse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: '우루와시 마나미는 와일드헌트 예술학원 3학년 예술평의회 회장이다.' }],
            },
            finishReason: 'STOP',
            groundingMetadata: {
              webSearchQueries: ['ブルーアーカイブ 麗マナミ'],
              groundingChunks: [
                {
                  web: {
                    uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/VERY_LONG_REDIRECT_TOKEN',
                    title: 'nicovideo.jp',
                  },
                },
              ],
              groundingSupports: [
                {
                  segment: {
                    text: '우루와시 마나미는 와일드헌트 예술학원 3학년 예술평의회 회장이다.',
                  },
                  groundingChunkIndices: [0],
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 25, totalTokenCount: 55 },
      });
    }
    return geminiSse({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              {
                text: '1. 원작 정보\n- 우루와시 마나미: 와일드헌트 3학년 회장.\n\n2. 현재 분기\n- 전시실에서 만남.',
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 40, totalTokenCount: 120 },
    });
  });

  const log = observed();
  const result = await prepareStoryGuide(source, log.hooks);
  expect(result.error).toBeNull();
  expect(result.usage.modelCalls).toBe(3);
  expect(result.brief?.text).toContain('우루와시 마나미');
  expect(result.brief?.text).not.toContain('vertexaisearch');
  expect(result.brief?.webSearch).toEqual({
    performed: true,
    sources: [
      {
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/VERY_LONG_REDIRECT_TOKEN',
        title: 'nicovideo.jp',
      },
    ],
    queries: ['ブルーアーカイブ 麗マナミ', 'ブルーアーカイブ 麗マナミ プロフィール'],
  });
  const firstWire = JSON.stringify(log.wires[0].body);
  expect(firstWire).toContain('web.search');
  expect(firstWire).toContain('knowledge.read');
  const searchSubWire = JSON.stringify(log.wires[1].body);
  expect(searchSubWire).toContain('googleSearch');
  expect(searchSubWire).toContain('ブルーアーカイブ 麗マナミ プロフィール');
  expect(searchSubWire).not.toContain('PRIVATE_LORE_SECRET_DO_NOT_SEARCH');
});

test('boundedWebSearch caps oversized metadata safely and truncateStoryGuideBrief cuts on clean boundaries', () => {
  const manySources = Array.from({ length: 45 }, (_, idx) => ({
    url: `https://example.com/page-${idx}`,
    title: `Source ${idx}`,
  }));
  const manyQueries = Array.from({ length: 22 }, (_, idx) => `query-${idx}`);
  const bounded = boundedWebSearch({
    performed: true,
    sources: manySources,
    queries: manyQueries,
  });
  expect(bounded.performed).toBe(true);
  expect(bounded.sources).toHaveLength(32);
  expect(bounded.queries).toHaveLength(16);

  const paragraphs = Array.from(
    { length: 20 },
    (_, idx) => `문단 ${idx + 1}: 캐릭터 말투와 원작 설정 핵심 정리 내용입니다.`
  ).join('\n\n');
  const truncated = truncateStoryGuideBrief(paragraphs, 80);
  expect(truncated.endsWith('\n\n…')).toBe(true);
  expect(truncated).not.toMatch(/문단 \d+:\s*…$/u);
});

test('Gemini web.search tool deduplicates queries, runs sub-calls in parallel, caps sub-calls at 8, and uses 16384 output budget', async () => {
  const source = await snapshot();
  const geminiConnection = {
    ...source.profile!.models.main!.connection,
    protocol: 'google-gemini-v1' as const,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'SYNTHETIC_GEMINI_KEY',
  };
  const geminiModel = {
    ...source.profile!.models.main!,
    modelId: 'gemini-4-flash',
    connection: geminiConnection,
  };
  source.profile!.models.main = geminiModel;
  source.profile!.contextModel = geminiModel;
  source.settings.maxCalls = 14;
  source.storyGuide!.config.webSearch = true;
  source.storyGuide!.cards = normalizeStoryGuideCards([
    { name: '기존 카드', speechRegister: '반말' },
  ]);

  const geminiSse = (...payloads: unknown[]) =>
    new Response(payloads.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });

  let callIndex = 0;
  let activeSubcalls = 0;
  let maxConcurrentSubcalls = 0;
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    callIndex++;
    if (callIndex === 1) {
      return geminiSse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'fc-search-1',
                    name: 'web.search',
                    args: { query: 'Query 1' },
                  },
                },
                {
                  functionCall: {
                    id: 'fc-search-dup',
                    name: 'web.search',
                    args: { query: 'query 1' },
                  },
                },
                ...Array.from({ length: 8 }, (_, idx) => ({
                  functionCall: {
                    id: `fc-search-${idx + 2}`,
                    name: 'web.search',
                    args: { query: `Query ${idx + 2}` },
                  },
                })),
              ],
            },
            finishReason: 'STOP',
          },
        ],
      });
    }
    const rawBody = String(init?.body ?? '');
    if (rawBody.includes('"googleSearch"')) {
      activeSubcalls++;
      maxConcurrentSubcalls = Math.max(maxConcurrentSubcalls, activeSubcalls);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeSubcalls--;
      const match = /Query (\d+)/u.exec(rawBody);
      const n = match?.[1] ?? '0';
      return geminiSse({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: `검색 결과 ${n}` }] },
            finishReason: 'STOP',
            groundingMetadata: {
              webSearchQueries: [`Query ${n}`],
              groundingChunks: [
                {
                  web: {
                    uri: `https://example.com/result-${n}`,
                    title: `Result ${n}`,
                  },
                },
              ],
            },
          },
        ],
      });
    }
    return geminiSse({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: '예산 내 검색 결과로 정리한 브리프입니다.' }] },
          finishReason: 'STOP',
        },
      ],
    });
  });

  const log = observed();
  const result = await prepareStoryGuide(source, log.hooks);
  expect(result.error).toBeNull();
  expect(result.usage.modelCalls).toBe(10);
  expect(maxConcurrentSubcalls).toBeGreaterThanOrEqual(2);
  expect(result.brief?.webSearch?.sources).toHaveLength(8);
  expect(JSON.stringify(log.wires.at(-1)?.body)).toContain('Search budget reached');
  const subWire = log.wires.find((wire) => JSON.stringify(wire.body).includes('googleSearch'));
  expect(subWire?.body).toMatchObject({ generationConfig: { maxOutputTokens: 16384 } });
});

test('Gemini cold-start story-guide without local read tools or cached cards uses single-shot native search without inline URLs', async () => {
  const source = await snapshot();
  const geminiConnection = {
    ...source.profile!.models.main!.connection,
    protocol: 'google-gemini-v1' as const,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'SYNTHETIC_GEMINI_KEY',
  };
  const geminiModel = {
    ...source.profile!.models.main!,
    modelId: 'gemini-4-flash',
    connection: geminiConnection,
  };
  source.profile!.models.main = geminiModel;
  source.profile!.contextModel = geminiModel;
  source.settings.maxCalls = 10;
  source.storyGuide!.config.webSearch = true;
  source.resources = [];
  source.storyGuide!.cards = [];

  vi.mocked(fetch).mockImplementationOnce(
    async () =>
      new Response(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: '단일 네이티브 검색으로 정리한 브리프.' }],
              },
              finishReason: 'STOP',
              groundingMetadata: {
                webSearchQueries: ['ブルーアーカイブ 麗マナミ'],
                groundingChunks: [
                  {
                    web: {
                      uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/COLD_START',
                      title: 'gamewith.jp',
                    },
                  },
                ],
                groundingSupports: [
                  {
                    segment: { text: '단일 네이티브 검색으로 정리한 브리프.' },
                    groundingChunkIndices: [0],
                  },
                ],
              },
            },
          ],
        })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      )
  );

  const log = observed();
  const result = await prepareStoryGuide(source, log.hooks);
  expect(result.error).toBeNull();
  expect(result.usage.modelCalls).toBe(1);
  expect(result.brief?.text).toBe('단일 네이티브 검색으로 정리한 브리프.');
  expect(result.brief?.webSearch?.sources).toEqual([
    {
      url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/COLD_START',
      title: 'gamewith.jp',
    },
  ]);
  expect(JSON.stringify(log.wires[0].body)).toContain('"googleSearch"');
  expect(JSON.stringify(log.wires[0].body)).not.toContain('"web.search"');
});

test('parseGeneratedCharacterCards prefers fenced json block even when surrounding prose contains braces', () => {
  const raw =
    '참고로 {원작 설정}을 바탕으로 아래 카드를 작성했습니다.\n```json\n{"cards":[{"name":"마나미","aliases":[],"speechRegister":"정중한 경어체","catchphrases":[],"relationships":"회장","coreTraits":"심미안"}]}\n```\n추가 메모 {끝}.';
  const cards = parseGeneratedCharacterCards(raw);
  expect(cards).toHaveLength(1);
  expect(cards[0].name).toBe('마나미');
});

test('StoryGuideStore exposes preview briefs for current head, clears them cleanly, and surfaces brief in helper context', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-story-guide-'));
  const store = new Store(join(dir, 'uimori.sqlite'));
  try {
    const chat = createFixtureChat(store, '원작 참고 테스트');
    const updated = store.storyGuide.update(chat.id, {
      expectedRevision: 0,
      config: {
        ...defaultStoryGuideConfig(),
        enabled: true,
        work: '블루 아카이브',
        webSearch: true,
      },
    });
    const detailAfterPreview = store.storyGuide.savePreviewBrief(chat.id, {
      fingerprint: 'fp-preview',
      text: '우루와시 마나미 미리 생성 브리프',
      createdAt: new Date().toISOString(),
      parentRevision: chat.headRevision,
      configRevision: updated.revision,
      origin: 'preview',
      modelTitle: 'Gemini 4 Flash',
      webSearch: {
        performed: true,
        sources: [{ url: 'https://example.com/manami', title: 'nicovideo.jp' }],
      },
    });
    expect(detailAfterPreview.brief?.origin).toBe('preview');
    expect(detailAfterPreview.brief?.text).toContain('우루와시 마나미');

    const helperContext = readHelperChatContext(store, chat.id, { sections: ['storyGuide'] });
    expect(helperContext.storyGuide?.brief?.text).toContain('우루와시 마나미');

    const cleared = store.storyGuide.clearPreviewBrief(chat.id);
    expect(cleared.brief).toBeNull();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
