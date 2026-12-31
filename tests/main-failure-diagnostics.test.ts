import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { ReaderRun } from '../core/types.js';
import { knownContextError } from '../web/features/story/context-error.js';
import { resolveMainRunDiagnostic } from '../web/features/story/main-run-diagnostics.js';
import { RetryFailure } from '../web/features/story/RetryFailure.js';
import { RunError, RunNotices } from '../web/features/story/run-task-widgets.js';
import { resolveActivityDiagnostic } from '../web/features/workspace/activity-diagnostics.js';

function firstParagraphText(html: string): string {
  const match = /<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/u.exec(html);
  return match ? match[1]!.replace(/<[^>]+>/gu, '') : '';
}

function makeReaderRun(overrides: Partial<ReaderRun> = {}): ReaderRun {
  return {
    id: 'run-1',
    chatId: 'chat-1',
    status: 'failed',
    request: '다음 장면',
    error: 'HTTP_400',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:05.000Z',
    snapshot: {
      promptId: 'p1',
      promptTitle: '기본 프롬프트',
      modelId: 'm1',
      modelTitle: '테스트 모델',
      resources: [],
    },
    usage: { modelCalls: 1, inputTokens: 10, outputTokens: 0, costUsd: 0 },
    ...overrides,
  } as ReaderRun;
}

describe('resolveMainRunDiagnostic and resolveActivityDiagnostic', () => {
  test.each([
    ['script', '확장 호출'],
    ['selectionRevision', '선택 문장 수정'],
    ['inputSuggestion', '제안'],
    ['title', '채팅 제목'],
    ['illustrationPrompt', '삽화 프롬프트'],
  ])('names the missing %s model in stored errors', (role, label) => {
    expect(knownContextError(`MODEL_REQUIRED:${role}`)).toBe(
      `설정 → 역할별 모델에서 ${label} 모델을 선택해 주세요.`
    );
  });

  test.each([
    [
      'ILLUSTRATION_PROMPT_CALL_BUDGET_EXHAUSTED',
      { scope: 'chat', section: 'prompts', label: '생성 설정' },
    ],
    ['ILLUSTRATION_PROMPT_MODEL_REQUIRED', { scope: 'app', tab: 'models', label: '역할별 모델' }],
    ['ILLUSTRATION_PROMPT_TIMEOUT', { scope: 'app', tab: 'illustrations', label: '삽화 설정' }],
  ] as const)('opens the matching settings for %s', (error, target) => {
    expect(
      resolveActivityDiagnostic({ kind: 'illustration', status: 'failed', error })?.settingsTarget
    ).toEqual(target);
  });

  test('maps newly added main-run error codes to natural Korean diagnostics and settings targets', () => {
    const cases = [
      {
        error: 'EMPTY_COMPLETION',
        summaryIncludes: '비어 있는 응답',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'POSTPROCESS_EMPTY_OUTPUT',
        summaryIncludes: '이야기 UI 정리 뒤 비어',
        target: null,
      },
      {
        error: 'STORY_UI_STALE_SOURCE',
        summaryIncludes: '이야기 화면이 있는 장면이 바뀌었어요',
        target: null,
      },
      {
        error: 'UNSUPPORTED_OPTIONS',
        summaryIncludes: '요청 옵션을 지원하지 않아요',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'INTERNAL_FAULT',
        summaryIncludes: '앱 내부 오류',
        target: null,
      },
      {
        error: 'PROMPT_UNKNOWN_SLOT',
        summaryIncludes: '프롬프트에 사용할 수 없는 항목이 있어요',
        target: { scope: 'chat', section: 'prompts', label: '생성 설정' },
      },
      {
        error: 'SAFETY',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'PROHIBITED_CONTENT',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'BLOCKLIST',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'SPII',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'RECITATION',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'ANTHROPIC_REFUSAL',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
      {
        error: 'HELPER_RESPONSE_REFUSED:POLICY',
        summaryIncludes: '안전 정책',
        target: { scope: 'app', tab: 'models', label: '역할별 모델' },
      },
    ] as const;

    for (const item of cases) {
      const main = resolveMainRunDiagnostic({ status: 'failed', error: item.error });
      expect(main, item.error).not.toBeNull();
      expect(main?.summary, item.error).toContain(item.summaryIncludes);
      expect(main?.code, item.error).toBe(item.error);
      expect(main?.settingsTarget, item.error).toEqual(item.target);

      const activity = resolveActivityDiagnostic({
        kind: 'main',
        status: 'failed',
        error: item.error,
      });
      expect(activity, item.error).toEqual({ ...main, nodeErrors: [] });
    }
  });

  test('keeps translation PROMPT_UNKNOWN_SLOT copy distinct from main-run PROMPT_UNKNOWN_SLOT', () => {
    const main = resolveActivityDiagnostic({
      kind: 'main',
      status: 'failed',
      error: 'PROMPT_UNKNOWN_SLOT',
    });
    const translation = resolveActivityDiagnostic({
      kind: 'translation',
      status: 'failed',
      error: 'PROMPT_UNKNOWN_SLOT',
    });

    expect(main?.summary).toBe('프롬프트에 사용할 수 없는 항목이 있어요.');
    expect(main?.summary).not.toContain('번역');
    expect(translation?.summary).toContain('번역 프롬프트');
  });

  test('maps context, model, auth, HTTP, batch, and Vertex Deferred targets accurately', () => {
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'CONTEXT_WINDOW_EXCEEDED' })
    ).toMatchObject({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      summary: expect.stringContaining('컨텍스트 창'),
      settingsTarget: { scope: 'chat', section: 'story', label: '로어 컨텍스트' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'CONTEXT_SUMMARY_MODEL_DISABLED' })
    ).toMatchObject({
      code: 'CONTEXT_SUMMARY_MODEL_DISABLED',
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'MODEL_REQUIRED:main' })
    ).toMatchObject({
      code: 'MODEL_REQUIRED:main',
      summary: expect.stringContaining('본문 모델'),
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'CONNECTION_NOT_AUTHORIZED' })
    ).toMatchObject({
      code: 'CONNECTION_NOT_AUTHORIZED',
      settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
    });
    expect(resolveMainRunDiagnostic({ status: 'failed', error: 'HTTP_400' })).toMatchObject({
      code: 'HTTP_400',
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(resolveMainRunDiagnostic({ status: 'failed', error: 'HTTP_404' })).toMatchObject({
      code: 'HTTP_404',
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(resolveMainRunDiagnostic({ status: 'failed', error: 'HTTP_422' })).toMatchObject({
      code: 'HTTP_422',
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'OPENAI_BATCH_INPUT_TOO_LARGE' })
    ).toMatchObject({
      code: 'OPENAI_BATCH_INPUT_TOO_LARGE',
      summary: expect.stringContaining('200MB'),
      settingsTarget: { scope: 'app', tab: 'models' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'GEMINI_BATCH_INLINE_TOO_LARGE' })
    ).toMatchObject({
      code: 'GEMINI_BATCH_INLINE_TOO_LARGE',
      summary: expect.stringContaining('20MB'),
      settingsTarget: { scope: 'app', tab: 'models', label: '역할별 모델' },
    });
    expect(
      resolveMainRunDiagnostic({
        status: 'failed',
        error: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
      })
    ).toMatchObject({
      code: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
      settingsTarget: { scope: 'app', tab: 'connections', label: '프로바이더 설정' },
    });
    expect(
      resolveMainRunDiagnostic({ status: 'failed', error: 'PROVIDER_UNCERTAIN' })
    ).toMatchObject({
      code: 'PROVIDER_UNCERTAIN',
      summary: expect.stringContaining('중간에 끊겼어요'),
      settingsTarget: null,
    });
  });
});

describe('RetryFailure', () => {
  test('renders specific Korean causes and target-labeled settings buttons for actionable errors', () => {
    const actionableCases = [
      { error: 'CONTEXT_WINDOW_EXCEEDED', copy: '컨텍스트 창', buttonLabel: '로어 컨텍스트' },
      { error: 'MODEL_REQUIRED:main', copy: '본문', buttonLabel: '역할별 모델' },
      {
        error: 'CONNECTION_NOT_AUTHORIZED',
        copy: '모델 연결을 쓸 수 없어요',
        buttonLabel: '프로바이더 설정',
      },
      { error: 'HTTP_400', copy: '요청 형식을 받아들이지 않았어요', buttonLabel: '역할별 모델' },
      { error: 'HTTP_404', copy: '모델이나 경로를 찾지 못했어요', buttonLabel: '역할별 모델' },
      { error: 'HTTP_422', copy: '요청 매개변수를 거부했어요', buttonLabel: '역할별 모델' },
      {
        error: 'GEMINI_BATCH_INLINE_TOO_LARGE',
        copy: 'Gemini Batch 인라인 한도',
        buttonLabel: '역할별 모델',
      },
      {
        error: 'VERTEX_DEFERRED_TOO_LARGE',
        copy: 'Vertex Deferred',
        buttonLabel: '역할별 모델',
      },
      {
        error: 'VERTEX_DEFERRED_GLOBAL_LOCATION_REQUIRED',
        copy: 'global',
        buttonLabel: '프로바이더 설정',
      },
      { error: 'EMPTY_COMPLETION', copy: '비어 있는 응답', buttonLabel: '역할별 모델' },
      {
        error: 'PROMPT_UNKNOWN_SLOT',
        copy: '프롬프트에 사용할 수 없는 항목이 있어요',
        buttonLabel: '생성 설정',
      },
    ];

    for (const item of actionableCases) {
      const html = renderToStaticMarkup(
        createElement(RetryFailure, {
          status: 'failed',
          error: item.error,
          onRetry: () => {},
          onSettings: () => {},
        })
      );
      expect(firstParagraphText(html), item.error).toContain(item.copy);
      expect(html, item.error).toContain(`>${item.buttonLabel}</button>`);
      expect(html, item.error).not.toContain('>설정 확인</button>');
    }
  });

  test('omits settings button when diagnostic has no settingsTarget', () => {
    for (const error of [
      'PROVIDER_UNCERTAIN',
      'POSTPROCESS_EMPTY_OUTPUT',
      'STORY_UI_STALE_SOURCE',
      'INTERNAL_FAULT',
    ]) {
      const html = renderToStaticMarkup(
        createElement(RetryFailure, {
          status: 'failed',
          error,
          onRetry: () => {},
          onSettings: () => {},
        })
      );
      expect(firstParagraphText(html), error).not.toBe('응답을 만들지 못했어요.');
      expect(html, error).not.toContain('역할별 모델');
      expect(html, error).not.toContain('프로바이더 설정');
      expect(html, error).not.toContain('생성 설정');
      expect(html, error).not.toContain('로어 컨텍스트');
    }
  });

  test('preserves rejudge, partial-salvage, and status precedence and recovery controls', () => {
    const rejudgeHtml = renderToStaticMarkup(
      createElement(RetryFailure, {
        status: 'failed',
        error: 'HTTP_400',
        partialText: '살릴 수 있는 본문',
        onAcceptPartial: () => {},
        onRejudge: () => {},
        onResume: () => {},
        onRetry: () => {},
        onSettings: () => {},
      })
    );
    expect(firstParagraphText(rejudgeHtml)).toContain('거절 판정을 마치지 못했어요');
    expect(rejudgeHtml).toContain('판정만 다시 시도');
    expect(rejudgeHtml).toContain('그대로 본문에 반영');
    expect(rejudgeHtml).toContain('모델을 다시 호출하지 않고');
    expect(rejudgeHtml).not.toContain('불완전한 꼬리');
    expect(rejudgeHtml).toContain('이어서 하기');
    expect(rejudgeHtml).toContain('다시 시도');
    expect(rejudgeHtml).toContain('역할별 모델');

    const salvageHtml = renderToStaticMarkup(
      createElement(RetryFailure, {
        status: 'refused',
        error: 'MAIN_RESPONSE_REFUSED',
        partialText: '거절로 오탐된 장면 본문입니다.',
        onAcceptPartial: () => {},
        onRetry: () => {},
        onSettings: () => {},
      })
    );
    expect(firstParagraphText(salvageHtml)).toContain('오탐이라면 아래 응답을 확인한 뒤');
    expect(salvageHtml).toContain('그대로 본문에 반영');
    expect(salvageHtml).toContain('판정된 응답 확인');
    expect(salvageHtml).toContain('역할별 모델');

    const cancelledHtml = renderToStaticMarkup(
      createElement(RetryFailure, {
        status: 'cancelled',
        error: 'Run cancelled',
        onRetry: () => {},
        onSettings: () => {},
      })
    );
    expect(firstParagraphText(cancelledHtml)).toBe('응답 생성을 취소했어요.');
  });
});

describe('RunError and RunNotices', () => {
  test('never prints raw English error codes in the primary paragraph and labels code metadata in Korean', () => {
    const errors = [
      'HTTP_400',
      'HTTP_404',
      'HTTP_422',
      'HTTP_429',
      'HTTP_500',
      'TIMEOUT',
      'EMPTY_COMPLETION',
      'POSTPROCESS_EMPTY_OUTPUT',
      'STORY_UI_STALE_SOURCE',
      'UNSUPPORTED_OPTIONS',
      'INTERNAL_FAULT',
      'PROMPT_UNKNOWN_SLOT',
      'PROVIDER_UNCERTAIN',
      'CONTEXT_WINDOW_EXCEEDED',
      'MODEL_REQUIRED:main',
      'CONNECTION_NOT_AUTHORIZED',
      'GEMINI_BATCH_INLINE_TOO_LARGE',
      'VERTEX_DEFERRED_TOO_LARGE',
      'ANTHROPIC_REFUSAL',
      'UNMAPPED_CUSTOM_CODE',
    ];

    for (const code of errors) {
      const html = renderToStaticMarkup(createElement(RunError, { error: code }));
      const primary = firstParagraphText(html);
      expect(primary, code).not.toBe('');
      expect(primary, code).not.toContain(code);
      expect(primary, code).toMatch(/[가-힣]/u);
      expect(html, code).toContain(`<small>오류 코드: ${code}</small>`);
    }
  });

  test('RunNotices renders Korean diagnostics for failed main runs without leaking raw error codes as primary text', () => {
    const html = renderToStaticMarkup(
      createElement(RunNotices, {
        run: makeReaderRun({ status: 'failed', error: 'EMPTY_COMPLETION' }),
        readyContext: false,
      })
    );
    expect(firstParagraphText(html)).toContain('비어 있는 응답');
    expect(html).toContain('프롬프트나 모델 설정을 확인한 뒤 다시 시도해 주세요.');
    expect(html).toContain('<small>오류 코드: EMPTY_COMPLETION</small>');
  });

  test('RunNotices does not duplicate ProviderRejectionNotice text when run carries rejection', () => {
    const rejection = {
      httpStatus: 400,
      options: ['reasoningMode' as const],
      message: 'Unknown parameter: reasoning_effort',
    };
    const html = renderToStaticMarkup(
      createElement(RunNotices, {
        run: makeReaderRun({
          status: 'failed',
          error: 'HTTP_400',
          rejection,
        }),
        readyContext: false,
      })
    );
    expect(html).toContain('<small>오류 코드: HTTP_400</small>');
    expect(html).toContain('Unknown parameter: reasoning_effort');
    const summaryMatches = html.match(/추론 모드/gu) ?? [];
    expect(summaryMatches).toHaveLength(1);
  });
});
