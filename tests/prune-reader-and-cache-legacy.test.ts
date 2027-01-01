import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { normalizeChatSettings } from '../core/chat-settings.js';
import type { ReaderRun } from '../core/types.js';
import { SceneReceipt } from '../web/features/reader/SceneUsage.js';
import { LoreContextPolicyEditor } from '../web/features/story/LoreContextPolicyEditor.js';
import { RunNotices } from '../web/features/story/run-task-widgets.js';

describe('PR 4 reader & cache legacy pruning regressions', () => {
  test('normalizeChatSettings accepts and ignores legacy promptCache keys for 1.x compatibility', () => {
    const normalized = normalizeChatSettings({
      maxCalls: 8,
      botAssets: true,
      promptCacheOptimizePrompt: false,
      promptCacheIsolateDynamicLore: false,
    });
    expect(normalized).toEqual({ maxCalls: 8, botAssets: true });
    expect('promptCacheOptimizePrompt' in normalized).toBe(false);
    expect('promptCacheIsolateDynamicLore' in normalized).toBe(false);

    // Even malformed legacy values do not reject old DB rows or backups.
    const lenient = normalizeChatSettings({
      maxCalls: 4,
      promptCacheOptimizePrompt: 'off' as unknown as boolean,
      promptCacheIsolateDynamicLore: 0 as unknown as boolean,
    });
    expect(lenient).toEqual({ maxCalls: 4 });
  });

  test('SceneReceipt reports sliding-window story.read compaction accurately and reads legacy telemetry safely', () => {
    const client = new QueryClient();
    const modernHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SceneReceipt, {
          usage: {
            inputTokens: 10000,
            outputTokens: 500,
            context: {
              estimatedInputTokens: 10000,
              inputTokenLimit: 128000,
            },
            receipt: {
              version: 1,
              model: { modelId: 'm1', title: 'Test Model' },
              prompt: { id: 'p1', revision: 1, title: 'Phēmē' },
              persona: null,
              summary: { status: 'absent', coveredSources: 0 },
            },
          },
          contextSummary: {
            status: 'ready',
            inputTokenLimit: 128000,
            estimatedInputTokens: 10000,
            compactedSources: 3,
            error: null,
          },
        })
      )
    );
    expect(modernHtml).not.toContain('앞선 장면을 요약해요');
    expect(modernHtml).not.toContain('대화 요약');
    expect(modernHtml).toContain('story.read');
    expect(modernHtml).toContain('앞선 장면 3개는 필요할 때 story.read 도구로 조회해요');

    // Legacy 1.x attempt with historical summary + storyGuide parts deserializes and renders safely.
    const legacyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SceneReceipt, {
          usage: {
            inputTokens: 12000,
            outputTokens: 400,
            context: {
              estimatedInputTokens: 12000,
              inputTokenLimit: 128000,
              parts: {
                prompt: 2000,
                storyGuide: 1500,
                summary: 1200,
                history: 7300,
              },
            },
            receipt: {
              version: 1,
              model: { modelId: 'm1', title: 'Legacy Model' },
              prompt: null,
              persona: null,
              summary: { status: 'included', coveredSources: 5 },
              storyGuide: { status: 'included' },
            },
          },
        })
      )
    );
    expect(legacyHtml).toContain('이전 기록 요약 포함 (장면 5개)');
    expect(legacyHtml).toContain('원작 참고');
  });

  test('RunNotices renders contextPlan failure error without ContextSummaryStatus', () => {
    const failedRun: ReaderRun = {
      id: 'run-fail',
      chatId: 'chat-1',
      parentRevision: null,
      settingsRevision: 1,
      request: 'test',
      status: 'failed',
      sourceRevision: null,
      error: null,
      usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      snapshot: {},
      contextSummary: {
        status: 'failed',
        inputTokenLimit: 8192,
        estimatedInputTokens: 9000,
        compactedSources: 0,
        error: 'CONTEXT_FIXED_INPUT_TOO_LARGE',
      },
    };
    const html = renderToStaticMarkup(createElement(RunNotices, { run: failedRun }));
    expect(html).toContain('고정된 입력만으로 모델의 컨텍스트 한도를 넘었어요');
    expect(html).not.toContain('data-testid="context-summary"');
  });

  test('LoreContextPolicyEditor omits removed inline preview disclosure', () => {
    const html = renderToStaticMarkup(
      createElement(LoreContextPolicyEditor, {
        chatId: 'chat-1',
        onChange: () => {},
      })
    );
    expect(html).toContain('다음 장면에 참고할 로어');
    expect(html).not.toContain('다음 생성의 로어 미리보기');
    expect(html).not.toContain('로어 미리보기 갱신');
  });
});
