import { createHash } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { projectStoryUiText } from '#story-ui';
import {
  activeContextRevisions,
  projectedLogicalHistory,
  selectLogicalHistory,
} from '../core/context-projection.js';
import type { ContextPlan } from '../core/context-plan.js';
import { defaultProfile } from '../core/product.js';
import { buildMainInput } from '../core/writer-tools.js';
import type { PromptHistoryMessage } from '../core/risu-prompt.js';
import type { RunSnapshot } from '../core/types.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function withProjectStoryUiSpy(
  run: (deps: {
    buildMainInput: typeof buildMainInput;
    selectLogicalHistory: typeof selectLogicalHistory;
    projectedTexts: string[];
  }) => void
) {
  const projectedTexts: string[] = [];
  vi.resetModules();
  vi.doMock('#story-ui', async () => {
    const actual = await vi.importActual<typeof import('#story-ui')>('#story-ui');
    return {
      ...actual,
      projectStoryUiText: (text: string, mode?: 'text' | 'expression') => {
        projectedTexts.push(text);
        return actual.projectStoryUiText(text, mode);
      },
    };
  });
  try {
    const [providerMod, projectionMod] = await Promise.all([
      import('../core/writer-tools.js'),
      import('../core/context-projection.js'),
    ]);
    run({
      buildMainInput: providerMod.buildMainInput,
      selectLogicalHistory: projectionMod.selectLogicalHistory,
      projectedTexts,
    });
  } finally {
    vi.doUnmock('#story-ui');
    vi.resetModules();
  }
}

function sceneText(index: number): string {
  return [
    `SCENE_${index}_PROSE 안개 낀 항구에서 ${index}번째 장면이 이어졌다.`,
    `<story-ui style="modern" pin="status-${index}">`,
    `  <Frame title="관제실 ${index}" subtitle="구역 ${index}">`,
    `    <Notice tone="caution" title="경보 ${index}">장면 ${index} 상태 보고</Notice>`,
    `    <Row>`,
    `      <Stat label="동기화" value="${(index * 7) % 100}%" />`,
    `      <Gauge label="체력" value="${50 + (index % 50)}" max="100" />`,
    `    </Row>`,
    `  </Frame>`,
    `</story-ui>`,
  ].join('\n');
}

function makeContextPlan(
  history: RunSnapshot['history'],
  status: ContextPlan['status'],
  windowSize: number,
  summary: string | null = status === 'pending' ? null : 'Earlier scenes summarized.'
): ContextPlan {
  const split = Math.max(0, history.length - windowSize);
  const compacted = history.slice(0, split).map((entry) => ({
    revision: entry.revision,
    hash: entry.contentHash ?? sha(entry.text),
  }));
  const recentSourceRevisions = history.slice(split).map((entry) => entry.revision);
  return {
    version: 1,
    status,
    budget: {
      inputTokenLimit: 32_768,
      estimator: 'o200k_base-v1',
    },
    dependencyKey: 'dep-test',
    estimatedInputTokens: 4_000,
    compacted,
    recentSourceRevisions,
    summary,
    summaryCalls: status === 'ready' ? 1 : 0,
    usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0, costUsd: null },
    error: status === 'failed' ? 'CONTEXT_COMPACTION_FAILED' : null,
  };
}

function makeSnapshot(options: {
  sceneCount: number;
  windowSize: number;
  planStatus?: ContextPlan['status'];
  summary?: string | null;
  storyUi?: boolean;
  promptCacheOptimizePrompt?: boolean;
  disableSceneIndices?: number[];
  disableRequestIndices?: number[];
  includeUnanchoredGreeting?: boolean;
}): RunSnapshot {
  const profile = defaultProfile('chat-window-filter');
  const disabledScenes = new Set(options.disableSceneIndices ?? []);
  const disabledRequests = new Set(options.disableRequestIndices ?? []);

  const history: RunSnapshot['history'] = Array.from({ length: options.sceneCount }, (_, idx) => {
    const n = idx + 1;
    const text = sceneText(n);
    const hasControls = disabledScenes.has(n) || disabledRequests.has(n);
    return {
      revision: `s-${n}`,
      text,
      contentHash: sha(text),
      ...(hasControls
        ? {
            sceneContext: {
              requestText: null,
              sceneEnabled: !disabledScenes.has(n),
              requestEnabled: !disabledRequests.has(n),
              revision: 1,
            },
          }
        : {}),
    };
  });

  const logicalHistory: PromptHistoryMessage[] = [
    ...(options.includeUnanchoredGreeting
      ? [
          {
            id: 'greeting:0',
            role: 'assistant' as const,
            text: 'GREETING_UNANCHORED\n<story-ui><Frame title="입장"><Notice>환영합니다.</Notice></Frame></story-ui>',
          },
        ]
      : []),
    ...history.flatMap((entry, idx) => [
      {
        id: `request:${entry.revision}`,
        role: 'user' as const,
        text: `REQUEST_${idx + 1} 다음 전개 요청`,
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
  ];

  const contextPlan = options.planStatus
    ? makeContextPlan(history, options.planStatus, options.windowSize, options.summary)
    : undefined;

  return {
    chatId: profile.chatId,
    parentRevision: history.at(-1)?.revision ?? null,
    settingsRevision: 1,
    settings: {
      maxCalls: 8,
      storyUi: options.storyUi ?? false,
      promptCacheOptimizePrompt: options.promptCacheOptimizePrompt ?? false,
    },
    request: '다음 장면을 이어 써 주세요.',
    history,
    logicalHistory,
    resources: [
      {
        id: 'lore-harbor',
        chatId: profile.chatId,
        revision: 1,
        kind: 'lore',
        title: '안개 항구',
        description: '안개 항구 설정',
        text: '안개 낀 항구와 등대에 관한 설정 자료입니다.',
      },
    ],
    profile: {
      ...profile,
      models: {},
    },
    ...(contextPlan ? { contextPlan } : {}),
  };
}

/**
 * Reference implementation matching the pre-optimization behavior:
 * projects all scenes/messages first and filters by contextPlan afterward.
 */
function referenceBuildHistory(snapshot: RunSnapshot) {
  const projected = snapshot.history
    .filter((entry) => entry.sceneContext?.sceneEnabled !== false)
    .map(({ revision, text, contentHash }) => ({
      revision,
      text: projectStoryUiText(text),
      contentHash: contentHash ?? sha(text),
    }));
  if (!snapshot.contextPlan) return projected;
  const kept = new Set(snapshot.contextPlan.recentSourceRevisions);
  return projected.filter((entry) => kept.has(entry.revision));
}

function referenceProjectedLogicalHistory(
  snapshot: RunSnapshot,
  sourceHistory: readonly { revision: string; text: string; contentHash?: string }[],
  storyUi: 'text' | 'expression'
) {
  const inputHistoryIds = new Set(sourceHistory.map((entry) => entry.revision));
  const controls = new Map(
    snapshot.history.filter((entry) => entry.sceneContext).map((entry) => [entry.revision, entry])
  );
  const selected = (snapshot.logicalHistory ?? [])
    .filter((message) => {
      if (!message.sourceRevision) return true;
      const source = controls.get(message.sourceRevision);
      if (
        source &&
        (source.sceneContext?.sceneEnabled === false ||
          (message.role === 'user' && source.sceneContext?.requestEnabled === false))
      )
        return false;
      return Boolean(snapshot.contextPlan) || inputHistoryIds.has(message.sourceRevision);
    })
    .map((message) => ({
      ...message,
      text: projectStoryUiText(message.text, storyUi),
    }));
  return projectedLogicalHistory(snapshot, selected);
}

describe('activeContextRevisions and pre-projection window filtering', () => {
  test('activeContextRevisions returns undefined without contextPlan and Set of recentSourceRevisions with contextPlan', () => {
    const noPlan = makeSnapshot({ sceneCount: 5, windowSize: 2 });
    expect(activeContextRevisions(noPlan)).toBeUndefined();

    const withPlan = makeSnapshot({ sceneCount: 5, windowSize: 2, planStatus: 'ready' });
    expect(activeContextRevisions(withPlan)).toEqual(new Set(['s-4', 's-5']));
  });

  test.each<{
    label: string;
    planStatus: ContextPlan['status'] | undefined;
    mode: 'text' | 'expression';
    promptCacheOptimizePrompt: boolean;
  }>([
    {
      label: 'absent plan / text',
      planStatus: undefined,
      mode: 'text',
      promptCacheOptimizePrompt: false,
    },
    {
      label: 'absent plan / expression',
      planStatus: undefined,
      mode: 'expression',
      promptCacheOptimizePrompt: true,
    },
    {
      label: 'ready plan / text',
      planStatus: 'ready',
      mode: 'text',
      promptCacheOptimizePrompt: false,
    },
    {
      label: 'ready plan / expression',
      planStatus: 'ready',
      mode: 'expression',
      promptCacheOptimizePrompt: true,
    },
    {
      label: 'pending plan / text',
      planStatus: 'pending',
      mode: 'text',
      promptCacheOptimizePrompt: false,
    },
    {
      label: 'pending plan / expression',
      planStatus: 'pending',
      mode: 'expression',
      promptCacheOptimizePrompt: true,
    },
    {
      label: 'failed plan / text',
      planStatus: 'failed',
      mode: 'text',
      promptCacheOptimizePrompt: false,
    },
    {
      label: 'failed plan / expression',
      planStatus: 'failed',
      mode: 'expression',
      promptCacheOptimizePrompt: true,
    },
  ])(
    'produces byte-identical history and projected logicalHistory ($label)',
    ({ planStatus, mode, promptCacheOptimizePrompt }) => {
      const snapshot = makeSnapshot({
        sceneCount: 16,
        windowSize: 4,
        planStatus,
        storyUi: mode === 'expression',
        promptCacheOptimizePrompt,
        disableSceneIndices: [2, 14],
        disableRequestIndices: [3, 15],
        includeUnanchoredGreeting: true,
      });

      const expectedHistory = referenceBuildHistory(snapshot);
      const expectedLogical = referenceProjectedLogicalHistory(snapshot, expectedHistory, mode);

      const input = buildMainInput(snapshot);
      const selected = selectLogicalHistory(snapshot, input.history, mode);
      const actualLogical = projectedLogicalHistory(snapshot, selected);

      expect(JSON.stringify(input.history)).toBe(JSON.stringify(expectedHistory));
      expect(JSON.stringify(actualLogical)).toBe(JSON.stringify(expectedLogical));

      if (planStatus === 'ready' || planStatus === 'failed') {
        expect(input.contextSummary?.text).toBe('Earlier scenes summarized.');
      } else {
        expect(input.contextSummary).toBeUndefined();
      }
    }
  );

  test('does not call projectStoryUiText on compacted revisions outside recentSourceRevisions (N=100, W=10)', async () => {
    const N = 100;
    const W = 10;
    const compactedMarkers = Array.from({ length: N - W }, (_, idx) => `SCENE_${idx + 1}_PROSE`);
    const compactedRequestMarkers = Array.from(
      { length: N - W },
      (_, idx) => `REQUEST_${idx + 1} `
    );

    await withProjectStoryUiSpy(
      ({
        buildMainInput: spiedBuildMainInput,
        selectLogicalHistory: spiedSelect,
        projectedTexts,
      }) => {
        for (const status of ['ready', 'failed'] as const) {
          const snapshot = makeSnapshot({
            sceneCount: N,
            windowSize: W,
            planStatus: status,
            promptCacheOptimizePrompt: false,
          });

          projectedTexts.length = 0;
          const input = spiedBuildMainInput(snapshot);
          expect(input.history).toHaveLength(W);

          // 10 scenes in input.history + 20 messages (10 user + 10 assistant) in non-stable catalog ranking
          expect(projectedTexts).toHaveLength(W + W * 2);
          for (const text of projectedTexts) {
            expect(compactedMarkers.some((marker) => text.includes(marker))).toBe(false);
            expect(compactedRequestMarkers.some((marker) => text.includes(marker))).toBe(false);
          }

          projectedTexts.length = 0;
          const logical = spiedSelect(snapshot, input.history, 'expression');
          expect(logical).toHaveLength(W * 2);

          expect(projectedTexts).toHaveLength(W * 2);
          for (const text of projectedTexts) {
            expect(compactedMarkers.some((marker) => text.includes(marker))).toBe(false);
            expect(compactedRequestMarkers.some((marker) => text.includes(marker))).toBe(false);
          }
        }
      }
    );
  });

  test('still projects all candidate logical messages when contextPlan.status === pending', async () => {
    const snapshot = makeSnapshot({
      sceneCount: 15,
      windowSize: 5,
      planStatus: 'pending',
      promptCacheOptimizePrompt: true,
    });

    await withProjectStoryUiSpy(
      ({
        buildMainInput: spiedBuildMainInput,
        selectLogicalHistory: spiedSelect,
        projectedTexts,
      }) => {
        projectedTexts.length = 0;
        const input = spiedBuildMainInput(snapshot);
        expect(input.history).toHaveLength(5);
        expect(projectedTexts).toHaveLength(5);

        projectedTexts.length = 0;
        const logical = spiedSelect(snapshot, input.history, 'text');
        expect(logical).toHaveLength(30);
        expect(projectedTexts).toHaveLength(30);
      }
    );
  });

  test('still runs validateSourceHistory on compacted scenes outside recentSourceRevisions', () => {
    const corruptedHashSnap = makeSnapshot({
      sceneCount: 20,
      windowSize: 5,
      planStatus: 'ready',
    });
    corruptedHashSnap.history[0] = {
      ...corruptedHashSnap.history[0]!,
      contentHash: '0'.repeat(64),
    };
    expect(() => buildMainInput(corruptedHashSnap)).toThrowError('STORY_SOURCE_HASH_MISMATCH');

    const duplicateRevSnap = makeSnapshot({
      sceneCount: 20,
      windowSize: 5,
      planStatus: 'ready',
    });
    duplicateRevSnap.history[1] = {
      ...duplicateRevSnap.history[1]!,
      revision: duplicateRevSnap.history[0]!.revision,
    };
    expect(() => buildMainInput(duplicateRevSnap)).toThrowError('STORY_INVALID_HISTORY');
  });
});
