import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  CONTEXT_ESTIMATOR,
  estimateContextInput,
  estimateImageTokens,
} from '../core/context-budget.js';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { ProviderContractError } from '../core/provider-errors.js';
import { countTextTokens } from '../core/text-tokens.js';
import type { RunSnapshot } from '../core/types.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import { modelWorkspace, updateModelWorkspace } from '../server/library/prompt-workspace.js';
import { Store } from '../server/store.js';
import {
  fitFixedLoreContext,
  measureMainContext,
  planInputContext,
  seedContextPlan,
  trimSelectedLoreToBudget,
  withContextProjection,
} from '../server/story/context-planning.js';
import { nativePrompt } from './fixtures/native-prompt.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function makeMainModel(inputTokenLimit: number): ModelSnapshot {
  return {
    id: 'm-struct',
    revision: 1,
    title: 'Structural Test Model',
    connectionId: 'c-struct',
    modelId: 'gpt-4o-mini',
    inputTokenLimit,
    maxOutputTokens: 2048,
    temperature: null,
    connection: {
      id: 'c-struct',
      revision: 1,
      title: 'Structural Test Conn',
      protocol: 'openai-chat-v1',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: 'TEST_KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

async function makeLoreSnapshot(options: {
  inputTokenLimit: number;
  scenes: string[];
  loreEntries: Array<{
    id: string;
    title: string;
    text: string;
    lastUsed: string;
    retention?: 'selection';
  }>;
}): Promise<RunSnapshot> {
  const model = makeMainModel(options.inputTokenLimit);
  const profile = defaultProfile('chat-lore-trim');
  const history = options.scenes.map((text, idx) => ({
    revision: `s-${idx + 1}`,
    text,
    contentHash: sha(text),
  }));
  const logicalHistory = history.flatMap((entry, idx) => [
    {
      id: `request:${entry.revision}`,
      role: 'user' as const,
      text: `Request ${idx + 1}`,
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

  const prepared = await prepareNativeRisuRun({
    chatId: profile.chatId,
    parentRevision: history.at(-1)?.revision ?? null,
    settingsRevision: 1,
    settings: { maxCalls: 8 },
    request: '다음 장면을 이어 써 주세요.',
    history,
    logicalHistory,
    resources: [],
    loreContext: {
      version: 1,
      policy: DEFAULT_LORE_CONTEXT,
      canonHash: sha('canon'),
      dependencies: [],
      entries: options.loreEntries.map((entry) => ({
        id: entry.id,
        revision: 1,
        title: entry.title,
        text: entry.text,
        hash: sha(entry.text),
        start: 0,
        end: entry.text.length,
        lastUsed: entry.lastUsed,
        origin: {
          sourceRevision: entry.lastUsed,
          sourceHash: sha(entry.lastUsed),
          runId: 'run-1',
          callId: `call-${entry.id}`,
        },
        ...(entry.retention ? { retention: entry.retention } : {}),
      })),
      stats: {
        appendedChars: 0,
        droppedEntries: 0,
        retainedEntries: options.loreEntries.length,
        retainedChars: options.loreEntries.reduce((sum, entry) => sum + entry.text.length, 0),
        retainedTokens: options.loreEntries.reduce(
          (sum, entry) => sum + countTextTokens(entry.text),
          0
        ),
        reasons: [],
      },
    },
    profile: {
      ...profile,
      models: { main: model },
      promptPresets: {
        main: {
          id: 'preset-lore',
          revision: 1,
          title: 'Lore Prompt',
          role: 'main',
          program: nativePrompt('Write Korean literary prose.'),
        },
      },
    },
  });
  return withContextProjection(seedContextPlan(prepared, model), [], null);
}

describe('structural per-node estimateContextInput', () => {
  test('preserves plannedImageMetadata replacement, estimateImageTokens, safety margin, and conservative counts', () => {
    const imageHash = 'a'.repeat(64);
    const payload = {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'You are a careful novelist.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '안개 낀 항구에서 등대를 바라보는 장면을 써 주세요.' },
            {
              type: 'image_url',
              image_url: {
                url: `uimori-image://${imageHash}/1024/768`,
                detail: 'auto',
              },
            },
          ],
        },
      ],
    };

    const budget = { inputTokenLimit: 32_768, estimator: CONTEXT_ESTIMATOR };
    const result = estimateContextInput(payload, budget);
    const expectedImageTokens = estimateImageTokens(1024, 768);

    expect(result.imageCount).toBe(1);
    expect(result.imageTokens).toBe(expectedImageTokens);
    expect(result.imageEstimate).toBe('conservative-dimensions-v1');
    expect(result.totalTokens).toBe(result.textTokens + result.imageTokens);

    // Conservative safety: structural estimate must never undercount flat JSON tokenization.
    const flatSerialized = JSON.stringify(payload, (_key, item: unknown) => {
      if (
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as { type?: unknown }).type === 'image_url'
      ) {
        return { type: 'image', width: 1024, height: 768 };
      }
      return item;
    });
    const flatTextTokens = Math.ceil((countTextTokens(flatSerialized) * 11) / 10);
    expect(result.textTokens).toBeGreaterThanOrEqual(flatTextTokens);
  });

  test('rejects cyclic references, unserializable top-level values, BigInt, and throwing toJSON with INVALID_CONTEXT_INPUT', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;

    for (const invalid of [
      cyclic,
      undefined,
      () => 'fn',
      Symbol('s'),
      { n: 1n },
      {
        toJSON() {
          throw new Error('boom');
        },
      },
      {
        toJSON() {
          return undefined;
        },
      },
    ]) {
      expect(() => estimateContextInput(invalid)).toThrow(ProviderContractError);
      try {
        estimateContextInput(invalid);
      } catch (error) {
        expect((error as ProviderContractError).code).toBe('INVALID_CONTEXT_INPUT');
      }
    }

    // Shared non-cyclic DAG references remain valid (matches JSON.stringify).
    const shared = { text: 'reused leaf' };
    expect(estimateContextInput({ first: shared, second: shared }).totalTokens).toBeGreaterThan(0);
  });

  test('prefix edits reuse cached message chunks instead of re-tokenizing unchanged messages', async () => {
    const messages = Array.from({ length: 40 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `MSG_${idx}_UNIQUE_${'등대 계단 위로 차가운 해무가 밀려온다. '.repeat(20)}`,
    }));
    const basePayload = {
      model: 'gpt-4o-mini',
      instructions: 'System constitution v1.',
      messages,
    };
    const editedPayload = {
      model: 'gpt-4o-mini',
      instructions: 'System constitution v1 with 17ch edit!',
      messages,
    };

    let tokenizerCalls = 0;
    try {
      vi.resetModules();
      const actualLocal = await import('../core/local-tokenizers.js');
      vi.doMock('../core/local-tokenizers.js', () => ({
        ...actualLocal,
        localTokenizer: (profile: Parameters<typeof actualLocal.localTokenizer>[0]) => {
          const real = actualLocal.localTokenizer(profile);
          return {
            info: real.info,
            count: (text: string) => {
              tokenizerCalls++;
              return real.count(text);
            },
          };
        },
      }));
      const { estimateContextInput: mockedEstimate } = await import('../core/context-budget.js');

      mockedEstimate(basePayload);
      const callsAfterWarmup = tokenizerCalls;
      expect(callsAfterWarmup).toBeGreaterThan(messages.length);

      tokenizerCalls = 0;
      mockedEstimate(editedPayload);
      // Only the edited `instructions` node should miss tokenPieces; all 40 unchanged messages hit cache.
      expect(tokenizerCalls).toBe(1);
    } finally {
      vi.doUnmock('../core/local-tokenizers.js');
      vi.resetModules();
    }
  });
});

describe('binary lore trimming equivalence', () => {
  test('fitFixedLoreContext binary search drops the exact same entries and stats as sequential trimming in O(log K) measurements', async () => {
    const scenes = Array.from({ length: 12 }, (_, idx) => `장면 ${idx + 1} 본문입니다.`);
    const loreEntries = [
      {
        id: 'lore-pinned-sel',
        title: '선택 유지 로어',
        text: '선택으로 고정된 로어 항목입니다. '.repeat(40),
        lastUsed: 's-1',
        retention: 'selection' as const,
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `lore-fixed-${idx + 1}`,
        title: `고정 로어 ${idx + 1}`,
        text:
          `LORE_${idx + 1} ` + '항구 도시의 오래된 규약과 등대지기 일지 기록입니다. '.repeat(45),
        // Intentionally non-monotonic lastUsed with ties to test exact oldest + tie-break order.
        lastUsed: `s-${((idx * 3) % 8) + 1}`,
      })),
    ];

    const snap = await makeLoreSnapshot({
      inputTokenLimit: 8_192,
      scenes,
      loreEntries,
    });

    // Compute sequential 1-by-1 reference result.
    const sequential = structuredClone(snap);
    delete sequential.promptCompilation;
    const seqLore = sequential.loreContext!;
    const ancestry = sequential.history.map((s) => s.revision);
    const limit = sequential.contextPlan!.budget.inputTokenLimit;
    expect(measureMainContext(snap).estimatedInputTokens).toBeGreaterThan(limit * 0.85);
    do {
      let oldest = seqLore.entries.findIndex((entry) => entry.retention !== 'selection');
      if (oldest < 0) break;
      for (let index = oldest + 1; index < seqLore.entries.length; index++) {
        if (
          seqLore.entries[index]!.retention !== 'selection' &&
          ancestry.indexOf(seqLore.entries[index]!.lastUsed) <
            ancestry.indexOf(seqLore.entries[oldest]!.lastUsed)
        ) {
          oldest = index;
        }
      }
      seqLore.entries.splice(oldest, 1);
      seqLore.stats.droppedEntries++;
      seqLore.stats.retainedEntries = seqLore.entries.length;
      seqLore.stats.retainedChars = seqLore.entries.reduce((sum, e) => sum + e.text.length, 0);
      seqLore.stats.retainedTokens = seqLore.entries.reduce(
        (sum, e) => sum + countTextTokens(e.text),
        0
      );
      if (!seqLore.stats.reasons.includes('overall-context-budget')) {
        seqLore.stats.reasons.push('overall-context-budget');
      }
    } while (
      seqLore.entries.length &&
      measureMainContext(sequential).estimatedInputTokens > limit * 0.75
    );

    const binaryResult = fitFixedLoreContext(snap);

    expect(binaryResult.loreContext!.entries.map((e) => e.id)).toEqual(
      seqLore.entries.map((e) => e.id)
    );
    expect(binaryResult.loreContext!.stats).toEqual(seqLore.stats);
    expect(binaryResult.loreContext!.stats.droppedEntries).toBeGreaterThan(1);
    expect(binaryResult.loreContext!.entries.some((e) => e.id === 'lore-pinned-sel')).toBe(true);
  });

  test('trimSelectedLoreToBudget drops exact same selected entries and omitted reasons as sequential popping', async () => {
    const scenes = ['첫 번째 장면입니다.', '두 번째 장면입니다.'];
    const baseSnap = await makeLoreSnapshot({
      inputTokenLimit: 8_192,
      scenes,
      loreEntries: [],
    });
    const loreItemsA = Array.from({ length: 5 }, (_, idx) => ({
      id: `pkg-a-lore-${idx + 1}`,
      title: `선택 로어 A${idx + 1}`,
      description: `선택 로어 A${idx + 1}`,
      text:
        `SELECTED_LORE_A_${idx + 1} ` +
        '북쪽 해안의 옛 성채와 항해 기록에 대한 상세 설정입니다. '.repeat(85),
      loading: 'discoverable' as const,
      relatedIds: [],
    }));
    const loreItemsB = Array.from({ length: 5 }, (_, idx) => ({
      id: `pkg-b-lore-${idx + 1}`,
      title: `선택 로어 B${idx + 1}`,
      description: `선택 로어 B${idx + 1}`,
      text:
        `SELECTED_LORE_B_${idx + 1} ` + '남쪽 등대와 안개 항로의 고대 규약 기록입니다. '.repeat(85),
      loading: 'discoverable' as const,
      relatedIds: [],
    }));
    const keyA = 'lore-pkg-a@1:module';
    const keyB = 'lore-pkg-b@1:module';
    const withSelection: RunSnapshot = {
      ...baseSnap,
      profile: {
        ...baseSnap.profile!,
        packages: [
          {
            version: 2,
            id: 'lore-pkg-a',
            revision: 1,
            title: 'Lore Pack A',
            description: '',
            lore: loreItemsA,
          },
          {
            version: 2,
            id: 'lore-pkg-b',
            revision: 1,
            title: 'Lore Pack B',
            description: '',
            lore: loreItemsB,
          },
        ],
        packageAttachments: [
          { id: 'lore-pkg-a', revision: 1, role: 'module' },
          { id: 'lore-pkg-b', revision: 1, role: 'module' },
        ],
      },
      loreSelection: {
        version: 1,
        entries: [
          {
            key: keyA,
            inputHash: sha('sel-a'),
            budget: 8000,
            selected: loreItemsA.map((r) => r.id),
            omitted: [],
            coverage: { total: 5, evaluated: 5 },
            judgment: {
              threshold: 0.5,
              maxSelectedTokens: 8000,
              selectedTokens: 5000,
              scores: [],
            },
          },
          {
            key: keyB,
            inputHash: sha('sel-b'),
            budget: 8000,
            selected: loreItemsB.map((r) => r.id),
            omitted: [],
            coverage: { total: 5, evaluated: 5 },
            judgment: {
              threshold: 0.5,
              maxSelectedTokens: 8000,
              selectedTokens: 5000,
              scores: [],
            },
          },
        ],
      },
    };
    delete withSelection.promptCompilation;

    const receiptTokens = (candidate: RunSnapshot, key: string) => {
      const entry = candidate.loreSelection?.entries.find((e) => e.key === key);
      return (entry?.selected.length ?? 0) * 100;
    };

    // Sequential reference
    const seqSnap = structuredClone(withSelection);
    let seqMeasured = measureMainContext(seqSnap);
    const limit = seqSnap.contextPlan!.budget.inputTokenLimit;
    expect(seqMeasured.estimatedInputTokens).toBeGreaterThan(limit);
    while (seqMeasured.estimatedInputTokens > limit) {
      const entry = seqSnap.loreSelection!.entries.findLast((item) => item.selected.length);
      if (!entry) throw new Error('CONTEXT_FIXED_INPUT_TOO_LARGE');
      const removed = entry.selected.pop()!;
      entry.omitted.push({ id: removed, reason: 'budget' });
      if (entry.judgment) entry.judgment.selectedTokens = receiptTokens(seqSnap, entry.key);
      delete seqSnap.promptCompilation;
      seqMeasured = measureMainContext(seqSnap);
    }

    const binMeasured = trimSelectedLoreToBudget(structuredClone(withSelection), receiptTokens);

    expect(binMeasured.estimatedInputTokens).toBe(seqMeasured.estimatedInputTokens);
    expect(binMeasured.snapshot.loreSelection!.entries).toEqual(seqSnap.loreSelection!.entries);
  });
});

describe('pass reuse in inspectNextRequest and runMain', () => {
  test('inspectNextRequest executes one buildMainProviderRequest and one measureProviderRequest on an in-budget snapshot with fixed lore', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'uimori-pass-reuse-'));
    const dbPath = join(tempDir, 'test.sqlite');
    const store = new Store(dbPath);
    let buildCalls = 0;
    let measureCalls = 0;
    try {
      const conn = store.product.connection({
        title: 'Test Gemini',
        protocol: 'google-gemini-v1',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
        credentialRef: 'TEST_KEY',
        enabled: true,
      });
      const model = store.product.model({
        title: 'Test Model',
        connectionId: conn.id,
        modelId: 'gemini-4-neon',
        inputTokenLimit: 32_768,
        maxOutputTokens: 2048,
        temperature: null,
      });
      const ws = modelWorkspace(store);
      updateModelWorkspace(store, {
        expectedRevision: ws.revision,
        routes: { ...ws.routes, main: { id: model.id } },
        translationPolicy: ws.translationPolicy,
      });
      const bot = store.product.content({
        kind: 'bot',
        title: '패스 재사용 봇',
        description: '',
        text: '테스트 전제',
        loading: 'pinned',
        relatedIds: [],
      });
      const chat = store.createChat('패스 재사용 테스트', { botId: bot.id });

      vi.resetModules();
      const actualMainReq = await import('../server/execution/main-request.js');
      vi.doMock('../server/execution/main-request.js', () => ({
        ...actualMainReq,
        buildMainProviderRequest: (
          ...args: Parameters<typeof actualMainReq.buildMainProviderRequest>
        ) => {
          buildCalls++;
          return actualMainReq.buildMainProviderRequest(...args);
        },
        measureProviderRequest: (
          ...args: Parameters<typeof actualMainReq.measureProviderRequest>
        ) => {
          measureCalls++;
          return actualMainReq.measureProviderRequest(...args);
        },
      }));

      const { inspectNextRequest } = await import('../server/execution/request-preview.js');
      const { preview } = await inspectNextRequest(store, chat.id, '다음 장면을 이어 써 주세요.');

      expect(preview.error).toBeNull();
      expect(preview.tokens.estimatedInputTokens).toBeGreaterThan(0);
      expect(buildCalls).toBe(1);
      expect(measureCalls).toBe(1);

      // Also verify planInputContextWithMeasurement on an in-budget snapshot with fixed loreContext entries.
      buildCalls = 0;
      measureCalls = 0;
      const fixedLoreSnap = await makeLoreSnapshot({
        inputTokenLimit: 32_768,
        scenes: ['첫 번째 장면입니다.', '두 번째 장면입니다.'],
        loreEntries: [
          {
            id: 'fixed-lore-1',
            title: '항구 규약',
            text: '항구 도시는 안개가 자욱하며 매달 보름에 등대를 점검한다.',
            lastUsed: 's-1',
          },
        ],
      });
      const { planInputContextWithMeasurement } = await import(
        '../server/story/context-planning.js'
      );
      const planned = planInputContextWithMeasurement(fixedLoreSnap);
      expect(planned.built).toBeDefined();
      expect(planned.measured).toBeDefined();
      expect(buildCalls).toBe(1);
      expect(measureCalls).toBe(1);
    } finally {
      vi.doUnmock('../server/execution/main-request.js');
      vi.resetModules();
      store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('runMain onWire reuses measured initial token count when unmodified and falls back when prepareRequest mutates request', async () => {
    const snap = await makeLoreSnapshot({
      inputTokenLimit: 32_768,
      scenes: ['첫 번째 장면입니다.', '두 번째 장면입니다.'],
      loreEntries: [],
    });
    const planned = planInputContext(snap);
    const expectedTokens = planned.contextPlan!.estimatedInputTokens!;
    expect(expectedTokens).toBeGreaterThan(0);

    const wireBodySentinel = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'wire-body-sentinel' }],
    };
    let wireBodyEstimateCalls = 0;
    try {
      vi.resetModules();
      const actualBudget = await import('../core/context-budget.js');
      vi.doMock('../core/context-budget.js', () => ({
        ...actualBudget,
        estimateContextTokens: (...args: Parameters<typeof actualBudget.estimateContextTokens>) => {
          if (args[0] === wireBodySentinel) wireBodyEstimateCalls++;
          return actualBudget.estimateContextTokens(...args);
        },
      }));
      vi.doMock('../core/transport.js', async () => {
        const actual =
          await vi.importActual<typeof import('../core/transport.js')>('../core/transport.js');
        return {
          ...actual,
          executeProvider: async (
            _conn: unknown,
            request: { role: string; modelId: string },
            options: { onWire?: (wire: unknown) => Promise<void> }
          ) => {
            await options.onWire?.({
              connectionId: 'c-struct',
              protocol: 'openai-chat-v1',
              role: request.role,
              modelId: request.modelId,
              method: 'POST',
              url: 'https://api.openai.com/v1/chat/completions',
              headers: {},
              body: wireBodySentinel,
            });
            return {
              status: 'completed',
              text: '완료된 장면입니다.',
              toolCalls: [],
              usage: { modelCalls: 1, inputTokens: 100, outputTokens: 20, costUsd: 0 },
              error: null,
            };
          },
        };
      });

      const { runMain } = await import('../server/execution/model-runner.js');
      const recordedContexts: Array<{ estimatedInputTokens?: number }> = [];
      const makeHooks = (withPrepare: boolean) => ({
        signal: new AbortController().signal,
        authorize: async (conn: NonNullable<typeof planned.profile>['models']['main']) => conn,
        resolveCredential: async () => 'TEST_KEY',
        onInput: async () => {},
        onAttemptStart: async (attempt: { requestContext?: { estimatedInputTokens?: number } }) => {
          if (attempt.requestContext) recordedContexts.push(attempt.requestContext);
          return 'attempt-1';
        },
        onAttemptFinish: async () => {},
        onToolEvent: async () => {},
        onDelta: () => {},
        ...(withPrepare
          ? {
              prepareRequest: async <T>(req: T) => req,
            }
          : {}),
      });

      wireBodyEstimateCalls = 0;
      const unmodified = await runMain(planned, makeHooks(false) as never);
      expect(unmodified.status).toBe('completed');
      expect(wireBodyEstimateCalls).toBe(0);
      expect(recordedContexts[0]?.estimatedInputTokens).toBe(expectedTokens);

      wireBodyEstimateCalls = 0;
      const mutated = await runMain(planned, makeHooks(true) as never);
      expect(mutated.status).toBe('completed');
      expect(wireBodyEstimateCalls).toBe(1);
    } finally {
      vi.doUnmock('../core/context-budget.js');
      vi.doUnmock('../core/transport.js');
      vi.resetModules();
    }
  });
});
