import { refreshNativeSnapshot } from './fixtures/native-snapshot.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { nativePrompt } from './fixtures/native-prompt.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { createFixtureChat } from './fixtures/chat.js';
import { completedSource } from './fixtures/story.js';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import type { RunSnapshot } from '../core/types.js';
import type { ContextPlan } from '../core/context-plan.js';
import type { ProviderResult, WireRecord } from '../core/transport.js';
import { validateProviderPrompt, type PromptHistoryMessage } from '../core/risu-prompt.js';
import { contextBudgetForModel, estimateContextTokens } from '../core/context-budget.js';
import {
  ContextCompactionError,
  prepareInputContext,
  type ContextCompactionHooks,
} from '../server/story/context-compaction.js';
import {
  measureMainContext,
  seedContextPlan,
  validateContextPlan,
  withContextProjection,
} from '../server/story/context-planning.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { ProviderContractError } from '../core/provider-errors.js';
import { AppError } from '../server/app-errors.js';
import { contextFailureCode } from '../server/story/context-failure.js';
import { HttpError } from '../server/request-validation.js';

const emptyUsage = { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const origin = 'http://127.0.0.1:44999';
const paragraph = '비 오는 항구에서 미라는 약속을 기억해요. 진실인지 아직 알 수 없어요.\n';
const oldScenes = () =>
  Array.from({ length: 6 }, (_, index) => `장면 ${index}.\n${paragraph.repeat(70)}`);
const fixedPrompt = 'FIXED_INSTRUCTIONS: Preserve user agency. Character beliefs are uncertain.';
const currentRequest = 'CURRENT_USER_INPUT: 지금 장면에서 제 반응을 대신 정하지 마세요.';
const model = (id = 'main-model'): ModelSnapshot => ({
  id,
  revision: 1,
  title: id,
  modelId: `fixture-${id}`,
  connectionId: `connection-${id}`,
  inputTokenLimit: 8192,
  maxOutputTokens: 8192,
  temperature: null,
  connection: {
    id: `connection-${id}`,
    revision: 1,
    title: 'Synthetic loopback only',
    protocol: 'fixture-sse-v1',
    endpoint: `${origin}/turn`,
    enabled: true,
    catalog: [],
    catalogError: null,
  },
});
async function snapshot(texts: string[] = []): Promise<RunSnapshot> {
  const target = model();
  const history = texts.map((text, index) => ({
    revision: `source-${index}`,
    text,
    contentHash: hash(text),
  }));
  return seedContextPlan(
    await prepareNativeRisuRun({
      chatId: 'synthetic-compaction-chat',
      parentRevision: history.at(-1)?.revision ?? null,
      settingsRevision: 1,
      settings: { maxCalls: 16 },
      request: currentRequest,
      history,
      resources: [],
      logicalHistory: history.flatMap((source) => [
        {
          id: `user:${source.revision}`,
          role: 'user' as const,
          text: `USER_WISH_${source.revision}: 미라의 선택을 존중해 주세요.`,
          sourceRevision: source.revision,
          sourceHash: source.contentHash,
        },
        {
          id: `assistant:${source.revision}`,
          role: 'assistant' as const,
          text: source.text,
          sourceRevision: source.revision,
          sourceHash: source.contentHash,
        },
      ]),
      profile: {
        ...defaultProfile('synthetic-compaction-chat'),
        models: { main: target },
        contextModel: target,
        routes: { main: { id: target.id }, translation: null },
        promptPresets: {
          main: {
            id: 'synthetic-fixed-prompt',
            revision: 1,
            title: 'Synthetic fixed prompt',
            role: 'main',
            program: nativePrompt(fixedPrompt, {
              promptTemplate: [
                { type: 'plain', role: 'system', text: fixedPrompt },
                { type: 'chat', rangeStart: 0, rangeEnd: 'end' },
              ],
            }),
          },
        },
      },
    })
  );
}
const sse = (...events: unknown[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
const completed = (text: string, costUsd: number | null = null) =>
  sse(
    { type: 'text_delta', delta: text },
    { type: 'usage', inputTokens: 11, outputTokens: 7, costUsd },
    { type: 'opaque_state', state: 'OPAQUE_SUMMARY_CANARY' },
    { type: 'done', reason: 'stop' }
  );

type SummaryPayload = {
  previousSummary: string | null;
  sceneScope: { chatId: string; headRevision: string | null; headHash: string | null };
  fragments: {
    sourceRevision: string;
    sourceHash: string;
    sourceSceneNumber: number;
    messageId: string;
    role: string;
    offsetUtf16: number;
    totalUtf16: number;
    text: string;
  }[];
};
function observed(overrides: Partial<ContextCompactionHooks> = {}) {
  const progress: ContextPlan[] = [],
    wires: WireRecord[] = [],
    results: ProviderResult[] = [],
    events: string[] = [];
  const hooks: ContextCompactionHooks = {
    signal: new AbortController().signal,

    onInput: () => {},
    onToolEvent: () => {},
    authorize: (connection) => connection,
    onAttemptStart: (wire) => {
      events.push('start');
      wires.push(structuredClone(wire));
      return `attempt-${wires.length}`;
    },
    onAttemptFinish: (_id, result) => {
      events.push('finish');
      results.push(structuredClone(result));
    },
    onProgress: (plan) => {
      progress.push(structuredClone(plan));
    },
    ...overrides,
  };
  return { hooks, progress, wires, results, events };
}
function respondWithMergedSummary(log: ReturnType<typeof observed>) {
  const payloads: SummaryPayload[] = [];
  vi.mocked(fetch).mockImplementation(async (_url, options) => {
    expect(log.events.at(-1)).toBe('start');
    log.events.push('send');
    const wire = JSON.parse(String(options?.body));
    expect(wire.role).toBe('context');
    expect(wire.stable.tools).toEqual([]);
    expect(wire).not.toHaveProperty('opaqueState');
    expect(wire).not.toHaveProperty('contextBudget');
    expect(wire.generation.maxOutputTokens).toBe(8192);
    expect(estimateContextTokens(wire)).toBeLessThanOrEqual(8192);
    const source = wire.input.source as SummaryPayload;
    for (const fragment of source.fragments)
      expect(fragment.sourceSceneNumber).toBe(
        Number(fragment.sourceRevision.split('-').at(-1)) + 1
      );
    payloads.push(source);
    return completed(
      `${source.previousSummary ?? '미라가 약속을 기억하지만 진실은 불확실해요.'}\n추가 요약 ${payloads.length}. 사용자 의사를 보존해요.`
    );
  });
  return payloads;
}
async function failure(promise: ReturnType<typeof prepareInputContext>) {
  try {
    await promise;
    throw new Error('Expected compaction failure');
  } catch (error) {
    expect(error).toBeInstanceOf(ContextCompactionError);
    return error as ContextCompactionError;
  }
}
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Unexpected provider access in synthetic compaction tests')
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
test('only successful actual compaction resets admitted lore; a fitting no-op retains it', async () => {
  const attachLore = (input: RunSnapshot) => ({
    ...input,
    loreContext: {
      version: 1 as const,
      policy: DEFAULT_LORE_CONTEXT,
      canonHash: 'canon',
      dependencies: [],
      entries: [
        {
          id: 'fact',
          revision: 1,
          hash: hash('STICKY_FACT'),
          title: 'Fact',
          start: 0,
          end: 11,
          text: 'STICKY_FACT',
          retention: 'selection' as const,
          origin: {
            sourceRevision: 'source-0',
            sourceHash: input.history[0].contentHash!,
            runId: 'old-run',
            callId: 'lore-selection',
          },
          lastUsed: 'source-0',
        },
      ],
      stats: {
        retainedChars: 11,
        retainedTokens: 4,
        retainedEntries: 1,
        appendedChars: 0,
        droppedEntries: 0,
        reasons: [],
      },
    },
  });
  const small = attachLore(await snapshot(['A short scene.']));
  const noop = await prepareInputContext(small, observed().hooks);
  expect(noop.usage.modelCalls).toBe(0);
  expect(noop.snapshot.loreContext!.entries).toEqual(small.loreContext.entries);
  const large = attachLore(await snapshot(oldScenes()));
  const log = observed();
  respondWithMergedSummary(log);
  const compacted = await prepareInputContext(large, log.hooks);
  expect(compacted.usage.modelCalls).toBeGreaterThan(0);
  expect(compacted.snapshot.contextPlan!.compacted.length).toBeGreaterThan(0);
  expect(compacted.snapshot.loreContext!.entries).toEqual([]);
  expect(compacted.snapshot.loreContext!.stats.reasons).toContain('context-compacted');
  expect(large.loreContext.entries).toHaveLength(1);
});

describe('input context projection and durable summary calls', () => {
  test('a one-call writer can publish a multi-call automatic summary and reports both stages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-summary-budget-'));
    const app = await createApp({
      dbPath: join(dir, 'test.sqlite'),
      buildId: 'summary-budget',
      testMode: true,
    });
    try {
      const { store } = app;
      const chat = createFixtureChat(store, 'Summary budget');
      for (const text of oldScenes()) completedSource(store, chat.id, text);
      const connection = store.product.connection({
        title: 'Synthetic',
        protocol: 'fixture-sse-v1',
        endpoint: `${origin}/turn`,
        enabled: true,
      });
      const preset = store.product.model({
        title: 'Summary fixture',
        connectionId: connection.id,
        modelId: 'synthetic-summary',
        inputTokenLimit: 8192,
        maxOutputTokens: 2048,
        temperature: null,
      });
      const current = modelWorkspace(store);
      updateModelWorkspace(store, {
        expectedRevision: current.revision,
        routes: { main: { id: preset.id }, translation: null },
        contextModel: { id: preset.id },
        translationPolicy: current.translationPolicy,
      });
      const calls: string[] = [];
      vi.mocked(fetch).mockImplementation(async (_url, init) => {
        const { role } = JSON.parse(String(init?.body));
        calls.push(role);
        return completed(role === 'main' ? '미라는 항구로 돌아갔다.' : '항구에서 한 약속.');
      });
      const configured = store.settings(chat.id, chat.settingsRevision, {
        ...chat.settings,
        maxCalls: 1,
        autoTranslate: false,
      });
      const response = await app.inject({
        method: 'POST',
        url: `/api/chats/${chat.id}/runs`,
        payload: {
          request: currentRequest,
          expectedRevision: configured.headRevision,
          expectedSettingsRevision: configured.settingsRevision,
          idempotencyKey: 'summary-budget',
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const { id } = response.json();
      await vi.waitFor(() => expect(store.run(id).status).not.toMatch(/^(queued|running)$/u), {
        timeout: 5_000,
      });
      const run = store.run(id);
      const summaries = calls.filter((role) => role === 'context').length;
      expect(summaries).toBeGreaterThan(1);
      expect(summaries).toBeLessThanOrEqual(10);
      expect(run.error).toBeNull();
      expect(run.status).toBe('completed');
      expect(store.context.current(chat.id).checkpoint).toMatchObject({
        origin: 'automatic',
        plan: { summaryCalls: summaries },
      });
      expect(run.snapshot.settings.maxCalls).toBe(1);
      expect(calls.filter((role) => role === 'main')).toHaveLength(1);
      expect(run.usage.modelCalls).toBe(calls.length);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('manual summaries keep the configured limit and automatic summaries use their own ceiling', async () => {
    const source = await snapshot();
    const plan = source.contextPlan!;
    source.settings.maxCalls = 1;
    plan.summaryCalls = plan.usage.modelCalls = 2;
    expect(() => validateContextPlan(source, 'manual')).toThrow('INVALID_CONTEXT_SUMMARY');
    plan.summaryCalls = plan.usage.modelCalls = 11;
    expect(() => validateContextPlan(source, 'automatic')).toThrow('INVALID_CONTEXT_SUMMARY');
    source.settings.maxCalls = 11;
    expect(() => validateContextPlan(source, 'automatic')).not.toThrow();
  });

  test.each([
    { freeTokens: 128, summaryTokens: 20, fits: true },
    { freeTokens: 128, summaryTokens: 129, fits: false },
  ])(
    '$freeTokens tokens of summary headroom still require the actual $summaryTokens-token summary to pass final input admission',
    async ({ freeTokens, summaryTokens, fits }) => {
      const source = await snapshot(['원문 하나.', '원문 둘.', '원문 셋.']),
        original = structuredClone(source),
        log = observed({
          measureInput: (projected) => ({
            snapshot: projected,
            estimatedInputTokens:
              8192 * 0.85 -
              freeTokens +
              projected.contextPlan!.recentSourceRevisions.length * 500 +
              (projected.contextPlan!.summary ? summaryTokens : 0),
          }),
        });
      vi.mocked(fetch).mockImplementation(async () => completed('SYNTHETIC_COMPLETE_SUMMARY'));
      if (fits) {
        const result = await prepareInputContext(source, log.hooks);
        expect(result.snapshot.contextPlan!.status).toBe('ready');
        expect(result.snapshot.contextPlan!.estimatedInputTokens).toBeLessThanOrEqual(8192 * 0.85);
      } else {
        const error = await failure(prepareInputContext(source, log.hooks));
        expect(error.code).toBe('CONTEXT_FIXED_INPUT_TOO_LARGE');
        expect(error.plan.estimatedInputTokens).toBeGreaterThan(8192 * 0.85);
      }
      expect(log.wires.length).toBeGreaterThan(0);
      for (const wire of log.wires)
        expect(wire.body).toMatchObject({
          generation: { maxOutputTokens: 8192 },
          input: { controls: { targetSummaryTokens: freeTokens } },
        });
      expect(source).toEqual(original);
    }
  );

  test('summarizes older Korean exchanges with user wishes intact and keeps the latest exchanges that fit', async () => {
    const scenes = Array.from(
      { length: 6 },
      (_, index) => `장면 ${index}.\n${paragraph.repeat(index < 4 ? 70 : 50)}`
    );
    const source = await snapshot(scenes),
      original = structuredClone(source),
      log = observed(),
      payloads = respondWithMergedSummary(log);
    expect(
      measureMainContext(withContextProjection(source, [], null)).estimatedInputTokens
    ).toBeGreaterThan(8192 * 0.85);
    const result = await prepareInputContext(source, log.hooks),
      plan = result.snapshot.contextPlan!;
    expect(plan.status).toBe('ready');
    expect(plan.estimatedInputTokens).toBeLessThanOrEqual(8192 * 0.75);
    expect(plan.compacted.length).toBeGreaterThan(0);
    expect(plan.recentSourceRevisions).toEqual(expect.arrayContaining(['source-4', 'source-5']));
    const fragments = payloads.flatMap((payload) => payload.fragments);
    for (const ref of plan.compacted) {
      const messages = original.logicalHistory!.filter(
        (message) => message.sourceRevision === ref.revision
      );
      for (const message of messages)
        expect(
          fragments
            .filter((part) => part.messageId === message.id)
            .map((part) => part.text)
            .join('')
        ).toBe(message.text);
      expect(ref.hash).toBe(
        hash(original.history.find((item) => item.revision === ref.revision)!.text)
      );
    }
    const request = buildMainProviderRequest(result.snapshot).request,
      rendered = request
        .prompt!.messages.flatMap((message) =>
          message.content.map((part) => (part as { type: 'text'; text: string }).text)
        )
        .join('\n');
    expect(rendered).toContain(fixedPrompt);
    expect(rendered).toContain(currentRequest);
    expect(rendered).toContain(`"text":${JSON.stringify(plan.summary)}`);
    for (const ref of plan.compacted)
      expect(rendered).not.toContain(
        original.history.find((item) => item.revision === ref.revision)!.text
      );
    expect(result.usage).toEqual({
      modelCalls: payloads.length,
      inputTokens: 11 * payloads.length,
      outputTokens: 7 * payloads.length,
      costUsd: null,
    });
    expect(log.results).toHaveLength(payloads.length);
    expect(log.results.every((result) => result.opaqueState === null)).toBe(true);
    expect(log.wires.every((wire) => wire.role === 'context')).toBe(true);
    expect(source).toEqual(original);
    expect(result.snapshot.history).toEqual(original.history);
    expect(result.snapshot.logicalHistory).toEqual(original.logicalHistory);
    expect(() => validateContextPlan(result.snapshot, 'automatic')).not.toThrow();
  });

  test('a completed ancestor summary is reused without charging its earlier calls and is merged whole when new exchanges require more space', async () => {
    const first = await snapshot(oldScenes()),
      initial = observed();
    respondWithMergedSummary(initial);
    const previous = (await prepareInputContext(first, initial.hooks)).snapshot.contextPlan!;
    vi.mocked(fetch).mockClear();
    const reuse = observed();
    const reused = await prepareInputContext(await snapshot(oldScenes()), reuse.hooks, previous);
    expect(reused.usage.modelCalls).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(reused.snapshot.contextPlan!.summary).toBe(previous.summary);
    const expanded = await snapshot([...oldScenes(), ...oldScenes().slice(0, 4)]),
      log = observed(),
      payloads = respondWithMergedSummary(log);
    const merged = await prepareInputContext(expanded, log.hooks, previous);
    expect(payloads[0].previousSummary).toBe(previous.summary);
    expect(merged.snapshot.contextPlan!.summary).toContain(previous.summary);
    expect(
      payloads
        .flatMap((payload) => payload.fragments)
        .some((part) => previous.compacted.some((ref) => ref.revision === part.sourceRevision))
    ).toBe(false);
    expect(merged.usage.modelCalls).toBe(payloads.length);
    expect(merged.snapshot.contextPlan!.compacted.slice(0, previous.compacted.length)).toEqual(
      previous.compacted
    );
    for (let i = 1; i < payloads.length; i++)
      expect(payloads[i].previousSummary).toContain(
        payloads[i - 1].previousSummary ?? '미라가 약속'
      );
  });

  test('one large source is split on UTF-16 boundaries and becomes compacted only after all user and assistant fragments succeed', async () => {
    const text = `LARGE_SOURCE_START\n${'🌙 미라가 천천히 항구의 진실을 살펴봐요.\n'.repeat(1500)}LARGE_SOURCE_END`;
    const source = await snapshot([text]),
      log = observed(),
      payloads = respondWithMergedSummary(log);
    const result = await prepareInputContext(source, log.hooks),
      parts = payloads.flatMap((payload) => payload.fragments);
    expect(payloads.length).toBeGreaterThan(2);
    expect(result.snapshot.contextPlan!.compacted).toEqual([
      { revision: 'source-0', hash: hash(text) },
    ]);
    expect(result.snapshot.contextPlan!.recentSourceRevisions).toEqual([]);
    for (const message of source.logicalHistory!) {
      const fragments = parts.filter((part) => part.messageId === message.id);
      let offset = 0;
      for (const part of fragments) {
        expect(part.offsetUtf16).toBe(offset);
        expect(part.totalUtf16).toBe(message.text.length);
        expect(part.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
        offset += part.text.length;
      }
      expect(fragments.map((part) => part.text).join('')).toBe(message.text);
    }
    for (const plan of log.progress.filter(
      (plan) => plan.summaryCalls > 0 && plan.summaryCalls < payloads.length
    ))
      expect(plan).toMatchObject({ compacted: [], summary: null });
    expect(log.wires.every((wire) => wire.role === 'context')).toBe(true);
    expect(source.history[0].text).toBe(text);
  });

  test('an explicitly authored start can be compacted as one assistant message without inventing a user turn or leaking its host discriminator', async () => {
    const text = `AUTHORED_START\n${paragraph.repeat(450)}`,
      source = await snapshot([text]);
    const authored: PromptHistoryMessage = {
      ...source.logicalHistory![1],
      runId: 'authored-start-run',
      sourceKind: 'authored-start',
    };
    source.logicalHistory = [authored];
    await refreshNativeSnapshot(source);
    const original = structuredClone(source),
      log = observed(),
      payloads = respondWithMergedSummary(log);
    const initial = measureMainContext(withContextProjection(source, [], null)).snapshot;
    const request = buildMainProviderRequest(initial).request;
    const message = request.prompt!.messages.find(
      (item) => item.provenance.sourceRevision === 'source-0'
    )!;
    expect(message.role).toBe('assistant');
    expect(message.provenance).toEqual({
      blockId: 'risu-block-2',
      origin: 'history',
      sourceRevision: 'source-0',
      sourceHash: hash(text),
      runId: 'authored-start-run',
      sourceMessageId: authored.id,
    });
    expect(() => validateProviderPrompt(request.prompt)).not.toThrow();
    expect(JSON.stringify(request)).not.toContain('sourceKind');
    const result = await prepareInputContext(source, log.hooks),
      fragments = payloads.flatMap((payload) => payload.fragments);
    expect(result.snapshot.contextPlan).toMatchObject({
      status: 'ready',
      compacted: [{ revision: 'source-0', hash: hash(text) }],
    });
    expect(payloads.length).toBeGreaterThan(0);
    expect(
      fragments.every((part) => part.role === 'assistant' && part.messageId === authored.id)
    ).toBe(true);
    expect(fragments.map((part) => part.text).join('')).toBe(text);
    expect(result.snapshot.logicalHistory).toEqual([authored]);
    expect(source).toEqual(original);
    expect(JSON.stringify(log.wires)).not.toContain('sourceKind');
  });

  test.each([
    [
      'partial',
      () => sse({ type: 'text_delta', delta: 'Unfinished summary' }),
      'CONTEXT_COMPACTION_EOF',
    ],
    [
      'error',
      () => new Response('PRIVATE_ERROR_BODY', { status: 503 }),
      'CONTEXT_COMPACTION_PROVIDER_ERROR',
    ],
    [
      'tool call',
      () =>
        sse(
          { type: 'tool_delta', index: 0, id: 'bad', name: 'story.read', argumentsDelta: '{}' },
          { type: 'done', reason: 'tool_calls' }
        ),
      'CONTEXT_COMPACTION_UNEXPECTED_TOOLS',
    ],
  ] as const)(
    '%s is terminal, retains uncertainty and cannot start main or silently drop source text',
    async (_label, response, code) => {
      const source = await snapshot(oldScenes()),
        log = observed();
      vi.mocked(fetch).mockResolvedValueOnce(response());
      const error = await failure(prepareInputContext(source, log.hooks));
      expect(error.code).toBe(code);
      expect(error.usage).toEqual({
        modelCalls: 1,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      });
      expect(error.plan).toMatchObject({
        status: 'failed',
        compacted: [],
        summary: null,
        summaryCalls: 1,
        error: code,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(log.wires.map((wire) => wire.role)).toEqual(['context']);
      expect(log.results).toHaveLength(1);
      expect(JSON.stringify(error.plan)).not.toContain('PRIVATE_ERROR_BODY');
      expect(log.progress.at(-1)).toEqual(error.plan);
      expect(source.contextPlan!.status).toBe('pending');
    }
  );

  test('partial failure after a successful large-source fragment never marks the source or the staged summary reusable', async () => {
    const source = await snapshot([paragraph.repeat(1200)]),
      log = observed();
    vi.mocked(fetch)
      .mockResolvedValueOnce(completed('PARTIAL_SOURCE_SUMMARY'))
      .mockResolvedValueOnce(sse({ type: 'text_delta', delta: 'Unfinished' }));
    const error = await failure(prepareInputContext(source, log.hooks));
    expect(error.code).toBe('CONTEXT_COMPACTION_EOF');
    expect(error.plan).toMatchObject({ compacted: [], summary: null, summaryCalls: 2 });
    expect(error.usage).toEqual({
      modelCalls: 2,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((log.wires[1].body as any).input.source.previousSummary).toBe('PARTIAL_SOURCE_SUMMARY');
    expect(source.history[0].text).toBe(paragraph.repeat(1200));
  });

  test('cancellation before or at durable attempt start makes no send, retains the admitted attempt, and never exposes the abort reason', async () => {
    const controller = new AbortController();
    controller.abort('SENSITIVE_ABORT_REASON');
    const before = observed({ signal: controller.signal });
    expect(
      await failure(prepareInputContext(await snapshot(oldScenes()), before.hooks))
    ).toMatchObject({
      code: 'CANCELLED',
      usage: { modelCalls: 0 },
    });
    expect(fetch).not.toHaveBeenCalled();
    const during = new AbortController(),
      log = observed({ signal: during.signal });
    const start = log.hooks.onAttemptStart;
    log.hooks.onAttemptStart = async (wire) => {
      const id = await start(wire);
      during.abort('SENSITIVE_ABORT_REASON');
      return id;
    };
    const error = await failure(prepareInputContext(await snapshot(oldScenes()), log.hooks));
    expect(error.code).toBe('CANCELLED');
    expect(error.usage.modelCalls).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(log.results).toHaveLength(1);
    expect(JSON.stringify({ plan: error.plan, results: log.results })).not.toContain(
      'SENSITIVE_ABORT_REASON'
    );
    const saving = new AbortController(),
      checkpoint = observed({
        signal: saving.signal,
        onProgress: () => {
          saving.abort('PRIVATE_SAVE_ABORT');
        },
      });
    expect(
      await failure(prepareInputContext(await snapshot(['짧은 장면.']), checkpoint.hooks))
    ).toMatchObject({ code: 'CANCELLED', usage: { modelCalls: 0 } });
  });

  test('one main call remains reserved and a fixed input that cannot fit fails before any summary provider request', async () => {
    const source = await snapshot(oldScenes());
    source.settings.maxCalls = 1;
    const budget = observed();
    expect(await failure(prepareInputContext(source, budget.hooks))).toMatchObject({
      code: 'CONTEXT_COMPACTION_CALL_LIMIT',
      usage: { modelCalls: 0 },
    });
    const fixed = await snapshot([]);
    fixed.request = paragraph.repeat(1500);
    await refreshNativeSnapshot(fixed);
    const log = observed();
    const error = await failure(prepareInputContext(fixed, log.hooks));
    expect(error.code).toBe('CONTEXT_FIXED_INPUT_TOO_LARGE');
    expect(error.usage.modelCalls).toBe(0);
    expect(
      error.plan.estimatedInputTokens === null || Number.isFinite(error.plan.estimatedInputTokens)
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    const unmeasurable = observed({
      measureInput: (value) => ({ snapshot: value, estimatedInputTokens: Infinity }),
    });
    expect(
      await failure(prepareInputContext(await snapshot([]), unmeasurable.hooks))
    ).toMatchObject({
      code: 'CONTEXT_FIXED_INPUT_TOO_LARGE',
      plan: { estimatedInputTokens: null },
    });
    const invalid = observed({
      measureInput: () => {
        throw new Error('PROMPT_PREFILL_UNSUPPORTED:block=main:index=0:protocol=p:model=m');
      },
    });
    expect(await failure(prepareInputContext(await snapshot([]), invalid.hooks))).toMatchObject({
      code: 'PROMPT_PREFILL_UNSUPPORTED',
      usage: { modelCalls: 0 },
    });
  });

  test('the frozen memory model is preferred and known accounting is accumulated without modifying either model', async () => {
    let source = await snapshot(oldScenes());
    const memory: ModelSnapshot = { ...model('memory-model'), tokenizer: 'openai-cl100k' };
    source.profile!.models.main!.tokenizer = 'openai-o200k';
    source.story = {
      canonHash: 'canon',
      notes: [],
    };
    source.profile!.contextModel = memory;
    source = seedContextPlan(source);
    const original = structuredClone(source),
      log = observed();
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      const wire = JSON.parse(String(options?.body));
      expect(wire.modelId).toBe(memory.modelId);
      expect(estimateContextTokens(wire, contextBudgetForModel(memory))).toBeLessThanOrEqual(
        memory.inputTokenLimit! * 0.85
      );
      return completed('미라는 약속을 기억하고 진실은 미확인 상태예요.', 0.02);
    });
    const result = await prepareInputContext(source, log.hooks);
    expect(result.usage.modelCalls).toBeGreaterThan(0);
    expect(result.usage.costUsd).toBeCloseTo(result.usage.modelCalls * 0.02);
    expect(source).toEqual(original);
    expect(
      log.wires.every(
        (wire) => wire.modelId === memory.modelId && wire.connectionId === memory.connectionId
      )
    ).toBe(true);
  });

  test.each(['manual', 'automatic'] as const)(
    '%s compaction covers the original prefix but sends only enabled messages with their original scene numbers',
    async (reason) => {
      const source = await snapshot([
        'HIDDEN_FIRST',
        'ONLY_ASSISTANT',
        'HIDDEN_MIDDLE',
        'BOTH',
        'recent',
        'HIDDEN_TAIL',
        'latest',
      ]);
      for (const [index, entry] of source.history.entries()) {
        if ([0, 1, 2, 5].includes(index))
          entry.sceneContext = {
            revision: 1,
            sceneEnabled: index === 1,
            requestEnabled: index !== 1,
            requestText: null,
          };
      }
      source.logicalHistory = source.logicalHistory!.filter(
        (message) =>
          ['source-3', 'source-4', 'source-6'].includes(message.sourceRevision!) ||
          (message.sourceRevision === 'source-1' && message.role === 'assistant')
      );
      await refreshNativeSnapshot(source);
      const seeded = seedContextPlan(source);
      const log = observed({
        reason,
        measureInput: (value) => ({
          snapshot: value,
          estimatedInputTokens:
            reason === 'automatic' && value.contextPlan!.recentSourceRevisions.includes('source-3')
              ? 8000
              : 1500,
        }),
      });
      const payloads = respondWithMergedSummary(log);
      const prepared = await prepareInputContext(seeded, log.hooks);
      expect(
        payloads.flatMap((p) => p.fragments.map((f) => [f.sourceSceneNumber, f.role]))
      ).toEqual([
        [2, 'assistant'],
        [4, 'user'],
        [4, 'assistant'],
      ]);
      expect(JSON.stringify(payloads)).not.toContain('HIDDEN');
      const plan = prepared.snapshot.contextPlan!;
      expect(plan.compacted.map((ref) => ref.revision)).toEqual([
        'source-0',
        'source-1',
        'source-2',
        'source-3',
      ]);
      expect(plan.recentSourceRevisions).toEqual(['source-4', 'source-5', 'source-6']);
      validateContextPlan(prepared.snapshot, reason);
      const reused = await prepareInputContext(seeded, log.hooks, plan);
      expect(reused.usage.modelCalls).toBe(0);
      expect(reused.snapshot.history).toEqual(source.history);
    }
  );

  test('native actions can append assistant-only scenes and grouped inputs without inventing a user turn', async () => {
    const source = await snapshot(['ADDED', 'BUNDLED', 'recent', 'latest']);
    const [, first, second, reply, ...rest] = source.logicalHistory!;
    source.logicalHistory = [
      { ...first, id: 'native:source-0:0' },
      { ...second, id: 'native:source-1:0', text: 'FIRST' },
      { ...second, id: 'native:source-1:1', text: 'SECOND' },
      { ...reply, id: 'native:source-1:2' },
      ...rest,
    ];
    await refreshNativeSnapshot(source);
    const log = observed({ reason: 'manual' });
    const payloads = respondWithMergedSummary(log);
    await prepareInputContext(seedContextPlan(source), log.hooks);
    expect(payloads.flatMap((p) => p.fragments.map((f) => f.text))).toEqual([
      'ADDED',
      'FIRST',
      'SECOND',
      'BUNDLED',
    ]);
  });

  test('manual compaction with no visible messages makes no summary request', async () => {
    const source = await snapshot(oldScenes());
    for (const entry of source.history)
      entry.sceneContext = {
        revision: 1,
        sceneEnabled: false,
        requestEnabled: true,
        requestText: null,
      };
    source.logicalHistory = [];
    await refreshNativeSnapshot(source);
    const result = await prepareInputContext(
      seedContextPlan(source),
      observed({ reason: 'manual' }).hooks
    );
    expect(result.snapshot.contextPlan).toMatchObject({
      compacted: [],
      summary: null,
      summaryCalls: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('hash corruption, missing logical roles, revoked authority, and failed attempt persistence stop before transmission', async () => {
    const poisoned = await snapshot(oldScenes());
    poisoned.history[0].contentHash = 'b'.repeat(64);
    expect(await failure(prepareInputContext(poisoned, observed().hooks))).toMatchObject({
      code: 'CONTEXT_SOURCE_HASH_MISMATCH',
      usage: { modelCalls: 0 },
    });
    const missing = await snapshot(oldScenes());
    missing.logicalHistory = missing.logicalHistory!.filter((message) => message.role !== 'user');
    await refreshNativeSnapshot(missing);
    expect(await failure(prepareInputContext(missing, observed().hooks))).toMatchObject({
      code: 'CONTEXT_LOGICAL_PAIR_MISSING',
      usage: { modelCalls: 0 },
    });
    expect(
      await failure(
        prepareInputContext(
          await snapshot(oldScenes()),
          observed({ authorize: (connection) => ({ ...connection, enabled: false }) }).hooks
        )
      )
    ).toMatchObject({ code: 'CONNECTION_NOT_AUTHORIZED', usage: { modelCalls: 0 } });
    const unsaved = observed({
      onAttemptStart: () => {
        throw new Error('SENSITIVE_STORAGE_ERROR');
      },
    });
    expect(
      await failure(prepareInputContext(await snapshot(oldScenes()), unsaved.hooks))
    ).toMatchObject({
      code: 'CONTEXT_ATTEMPT_START_FAILED',
      usage: { modelCalls: 0 },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(unsaved.results).toEqual([]);
  });

  test.each([
    [new Error('SQLITE_BUSY: database is locked at /private/path'), 'CONTEXT_COMPACTION_FAILED'],
    [new ProviderContractError('INVALID_CONTEXT_INPUT'), 'CONTEXT_COMPACTION_FAILED'],
    [new ProviderContractError('IMAGE_INPUT_UNSUPPORTED_MODEL'), 'IMAGE_INPUT_UNSUPPORTED_MODEL'],
    [
      new ProviderContractError(
        'PROMPT_MID_SYSTEM_UNSUPPORTED:block=main:index=3:protocol=vertex-gemini-v1:model=m'
      ),
      'PROMPT_MID_SYSTEM_UNSUPPORTED',
    ],
  ])('a failure is stored as a code the web words, never its text', async (cause, code) => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const log = observed({
      measureInput: () => {
        throw cause;
      },
    });
    const error = await failure(prepareInputContext(await snapshot(oldScenes()), log.hooks));
    expect(error.code).toBe(code);
    expect(error.plan.error).toBe(code);
    expect(log.progress.at(-1)?.error).toBe(code);
  });
});

test('a context job failure folds to the generic code unless the web has a message for it', () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const plan = { error: 'CONTEXT_COMPACTION_TIMEOUT' } as ContextPlan;
  expect(
    contextFailureCode(new ContextCompactionError('CONTEXT_COMPACTION_TIMEOUT', emptyUsage, plan))
  ).toBe('CONTEXT_COMPACTION_TIMEOUT');
  expect(contextFailureCode(new AppError(409, 'MODEL_REQUIRED', { role: 'context' }))).toBe(
    'MODEL_REQUIRED:context'
  );
  expect(contextFailureCode(new HttpError(409, 'CONTEXT_INPUT_MISSING'))).toBe(
    'CONTEXT_INPUT_MISSING'
  );
  expect(contextFailureCode(new Error('MODEL_REQUIRED:context'))).toBe('MODEL_REQUIRED:context');
  expect(contextFailureCode(new AppError(403, 'PROVIDER_CONNECTION_UNAVAILABLE'))).toBe(
    'CONNECTION_NOT_AUTHORIZED'
  );
  expect(stderr).not.toHaveBeenCalled();
  expect(
    contextFailureCode(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))
  ).toBe('CONTEXT_COMPACTION_FAILED');
  expect(stderr).toHaveBeenLastCalledWith(
    expect.stringMatching(/^CONTEXT_FAILURE_FOLDED CONTEXT_COMPACTION_FAILED Error\(SQLITE_BUSY\)/u)
  );
  expect(new HttpError(409, 'CONTEXT_CHECKPOINT_MISSING')).toSatisfy(
    (cause) => contextFailureCode(cause) === 'CONTEXT_COMPACTION_FAILED'
  );
  expect(String(stderr.mock.calls)).not.toContain('database is locked');
});

test('manual compaction fits one source prefix without rebuilding the writer input for every scene', async () => {
  const source = await snapshot(
    Array.from(
      { length: 160 },
      (_, index) => `Scene ${index}: Mira keeps the promise unresolved, not completed.`
    )
  );
  source.profile!.contextModel = { ...model('summary-model'), inputTokenLimit: 65536 };
  let measurements = 0;
  const log = observed({
    reason: 'manual',
    measureInput: (projected) => {
      measurements++;
      return measureMainContext(projected);
    },
  });
  const fragments: SummaryPayload['fragments'][] = [];
  vi.mocked(fetch).mockImplementation(async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    fragments.push(request.input.source.fragments);
    return completed('Mira keeps her promise unresolved. [scene 1]');
  });
  const result = await prepareInputContext(source, log.hooks);
  expect(result.usage.modelCalls).toBe(1);
  expect(result.snapshot.contextPlan!.compacted).toHaveLength(158);
  expect(result.snapshot.contextPlan!.recentSourceRevisions).toEqual(['source-158', 'source-159']);
  expect(
    fragments
      .flat()
      .filter((fragment) => fragment.role === 'assistant')
      .map((fragment) => fragment.sourceRevision)
  ).toEqual(source.history.slice(0, 158).map((item) => item.revision));
  expect(result.snapshot.history).toEqual(source.history);
  expect(measurements).toBeLessThanOrEqual(4);
});
