import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { DEFAULT_LORE_CONTEXT } from '../core/lore-context.js';
import { defaultProfile, type ModelSnapshot } from '../core/product.js';
import { executeTool } from '../core/writer-tools.js';
import type { RunSnapshot } from '../core/types.js';
import { buildMainProviderRequest } from '../server/execution/main-request.js';
import { prepareNativeRisuRun } from '../server/risu/risu-native-run.js';
import {
  ContextPlanError,
  planInputContext,
  planInputContextWithMeasurement,
  seedContextPlan,
  withContextProjection,
} from '../server/story/context-planning.js';
import { nativePrompt } from './fixtures/native-prompt.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function makeMainModel(inputTokenLimit: number): ModelSnapshot {
  return {
    id: 'm-window',
    revision: 1,
    title: 'Window Test Model',
    connectionId: 'c-window',
    modelId: 'gemini-4-neon',
    inputTokenLimit,
    maxOutputTokens: 2048,
    temperature: null,
    connection: {
      id: 'c-window',
      revision: 1,
      title: 'Window Test Conn',
      protocol: 'google-gemini-v1',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      credentialRef: 'TEST_KEY',
      enabled: true,
      catalog: [],
      catalogError: null,
    },
  };
}

async function makeSnapshot(options: {
  inputTokenLimit: number;
  scenes: string[];
  contractText?: string;
}): Promise<RunSnapshot> {
  const model = makeMainModel(options.inputTokenLimit);
  const profile = defaultProfile('chat-sliding-window');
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
    profile: {
      ...profile,
      models: { main: model },
      promptPresets: {
        main: {
          id: 'preset-window',
          revision: 1,
          title: 'Window Prompt',
          role: 'main',
          program: nativePrompt(options.contractText ?? 'Write Korean literary prose.'),
        },
      },
    },
  });
  return seedContextPlan(prepared, model);
}

describe('synchronous $0 sliding-window planInputContext', () => {
  test('keeps full verbatim history when within inputTokenLimit with zero model calls', async () => {
    const snap = await makeSnapshot({
      inputTokenLimit: 32_768,
      scenes: ['첫 번째 장면 본문입니다.', '두 번째 장면 본문입니다.'],
    });
    const planned = planInputContext(snap);
    expect(planned.contextPlan?.status).toBe('ready');
    expect(planned.contextPlan?.compacted).toEqual([]);
    expect(planned.contextPlan?.recentSourceRevisions).toEqual(['s-1', 's-2']);
    expect(planned.contextPlan?.summary).toBeNull();
    expect(planned.contextPlan?.usage.modelCalls).toBe(0);
  });

  test('slides older prefix out of prompt when history exceeds inputTokenLimit while keeping story.read retrieval intact', async () => {
    const longScenes = Array.from(
      { length: 8 },
      (_, idx) =>
        `SCENE_MARKER_${idx + 1} ` + '안개 낀 항구와 등대 계단의 묘사 문장입니다. '.repeat(220)
    );
    const snap = await makeSnapshot({
      inputTokenLimit: 8_192,
      scenes: longScenes,
    });
    const planned = planInputContext(snap);
    expect(planned.contextPlan?.status).toBe('ready');
    expect(planned.contextPlan?.summary).toBeNull();
    expect(planned.contextPlan?.usage.modelCalls).toBe(0);
    expect(planned.contextPlan!.compacted.length).toBeGreaterThan(0);
    expect(planned.contextPlan!.compacted.length).toBeLessThan(longScenes.length);
    expect(planned.contextPlan!.recentSourceRevisions).toContain('s-8');
    expect(planned.contextPlan!.estimatedInputTokens).toBeLessThanOrEqual(8_192);

    const built = buildMainProviderRequest(planned);
    const wireText = JSON.stringify(built.request);
    expect(wireText).not.toContain('SCENE_MARKER_1');
    expect(wireText).toContain('SCENE_MARKER_8');
    expect(built.request.stable.tools.some((t) => t.name === 'story.read')).toBe(true);

    const readOld = executeTool(planned, {
      callId: 'read-1',
      name: 'story.read',
      args: { sceneNumber: 1 },
    });
    expect(readOld.denied).toBe(false);
    expect(JSON.stringify(readOld.result)).toContain('SCENE_MARKER_1');
    expect((readOld.result as { source?: { revision?: string } }).source?.revision).toBe('s-1');
  });

  test('throws CONTEXT_FIXED_INPUT_TOO_LARGE when fixed instructions alone exceed inputTokenLimit', async () => {
    const snap = await makeSnapshot({
      inputTokenLimit: 8_192,
      scenes: ['짧은 장면'],
      contractText: '고정 헌법 문장입니다. '.repeat(2_500),
    });
    let thrown: unknown;
    try {
      planInputContext(snap);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ContextPlanError);
    expect((thrown as ContextPlanError).code).toBe('CONTEXT_FIXED_INPUT_TOO_LARGE');
    expect((thrown as ContextPlanError).plan.status).toBe('failed');
  });

  test('preserves promptCompilation on unchanged projection and reuses measurement in planInputContextWithMeasurement', async () => {
    const snap = await makeSnapshot({
      inputTokenLimit: 32_768,
      scenes: ['첫 장면입니다.', '둘째 장면입니다.'],
    });
    const withLore: RunSnapshot = {
      ...snap,
      loreContext: {
        version: 1,
        policy: { ...DEFAULT_LORE_CONTEXT },
        canonHash: sha('canon'),
        dependencies: [],
        entries: [
          {
            id: 'lore-1',
            revision: 1,
            hash: sha('항구 설정'),
            title: '항구',
            start: 0,
            end: 5,
            text: '항구 설정',
            origin: {
              sourceRevision: 's-1',
              sourceHash: sha('첫 장면입니다.'),
              runId: 'r-1',
              callId: 'c-1',
            },
            lastUsed: 's-1',
          },
        ],
        stats: {
          droppedEntries: 0,
          retainedEntries: 1,
          retainedChars: 5,
          retainedTokens: 3,
          appendedChars: 0,
          reasons: [],
        },
      },
    };
    const planned = planInputContextWithMeasurement(withLore);
    expect(planned.built).toBeDefined();
    expect(planned.measured).toBeDefined();
    expect(planned.snapshot.promptCompilation).toBeDefined();
    expect(planned.measured!.estimatedInputTokens).toBe(
      planned.snapshot.contextPlan!.estimatedInputTokens
    );

    const sameProjection = withContextProjection(planned.snapshot, [], null);
    expect(sameProjection.promptCompilation).toBe(planned.snapshot.promptCompilation);

    const changedProjection = withContextProjection(
      planned.snapshot,
      [{ revision: 's-1', hash: sha('첫 장면입니다.') }],
      null
    );
    expect(changedProjection.promptCompilation).toBeUndefined();
  });
});
