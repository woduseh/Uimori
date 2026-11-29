import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { defaultStoryGuideConfig, normalizeStoryGuideCards } from '../core/story-guide.js';
import { OUTLINE_CONTRACT } from '../core/outline.js';
import { nativeRisuFieldKey } from '../core/risu-native-execution.js';
import type { RunSnapshot } from '../core/types.js';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import { seedContextPlan } from '../server/story/context-planning.js';
import { buildMainProviderRequest, encodeMainPreview } from '../server/execution/main-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import {
  mergeStoryGuideCards,
  parseGeneratedCharacterCards,
} from '../server/story/story-guide-routes.js';
import {
  applyStoryGuide,
  prepareStoryGuide,
  resolveStoryGuideModel,
  StoryGuideCancelledError,
  type StoryGuideHooks,
} from '../server/story/story-guide-runtime.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { nativeContent } from './fixtures/native-content.js';
import { refreshNativeSnapshot } from './fixtures/native-snapshot.js';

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

test('searched guides persist native provenance and always search again instead of reusing a cached brief', async () => {
  vi.mocked(fetch).mockImplementation(async () => responsesGuide());
  const source = await searchedSnapshot();
  const log = observed();
  const first = await prepareStoryGuide(source, log.hooks, { reserveCalls: 1 });
  expect(first.error).toBeNull();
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
  expect(JSON.stringify(log.wires[0].body)).toContain('never quote private manuscript');
});

test('searched guides reject unsupported connections, fabricated links and searches without returned sources', async () => {
  const unsupported = await snapshot();
  unsupported.storyGuide!.config.webSearch = true;
  expect(await prepareStoryGuide(unsupported, observed().hooks)).toMatchObject({
    brief: null,
    error: 'STORY_GUIDE_WEB_SEARCH_UNSUPPORTED',
    usage: { modelCalls: 0 },
  });
  expect(fetch).not.toHaveBeenCalled();
  const source = await searchedSnapshot();
  for (const [searched, cited, error] of [
    [false, false, 'STORY_GUIDE_WEB_SEARCH_NOT_PERFORMED'],
    [true, false, 'STORY_GUIDE_WEB_SEARCH_NO_SOURCES'],
  ] as const) {
    vi.mocked(fetch).mockImplementation(async () => responsesGuide(searched, cited));
    expect(await prepareStoryGuide(source, observed().hooks)).toMatchObject({ brief: null, error });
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
  expect(oversized.storyGuide).toMatchObject({ error: 'STORY_GUIDE_WRITER_CONTEXT_TOO_LARGE' });
  expect(oversized.storyGuide!.brief).toBeUndefined();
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

test('merging generated character cards preserves existing card ids', () => {
  const parsed = parseGeneratedCharacterCards(
    '```json\n{"cards":[{"name":"호시노","aliases":["아저씨"],"speechRegister":"느긋한 반말, 으헤~","catchphrases":["으헤~"],"relationships":"대책위원회 선배","coreTraits":"동료를 지킴"}]}\n```'
  );
  expect(parsed).toHaveLength(1);
  const existing = normalizeStoryGuideCards([
    { id: 'orig-hina', name: '히나', speechRegister: '차분함' },
    { id: 'orig-hoshino', name: '호시노', speechRegister: '구버전' },
  ]);
  const merged = mergeStoryGuideCards(existing, parsed);
  expect(merged).toHaveLength(2);
  expect(merged.find((card) => card.name === '호시노')?.id).toBe('orig-hoshino');
  expect(merged.find((card) => card.name === '호시노')?.speechRegister).toContain('으헤');
});
