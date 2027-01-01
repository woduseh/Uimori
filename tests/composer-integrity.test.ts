import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { RequestPreview } from '../core/request-preview.js';
import { resolveSubmissionFailure } from '../core/story-submission-machine.js';
import type { ReaderNavigationItem } from '../core/types.js';
import { executeMcpTool } from '../server/helper/mcp-tools.js';
import { flashbackPoint } from '../web/features/story/flashback.js';
import { NarrativeEyesPanel } from '../web/features/story/NarrativeEyesPanel.js';
import { RequestPreviewSemanticSection } from '../web/features/story/RequestPreviewSemanticSection.js';
import { queryKeys } from '../web/lib/query-client.js';
import { createFixtureChat } from './fixtures/chat.js';
import { createTestStore } from './fixtures/story.js';

describe('uncertain request recovery', () => {
  test.each([
    [400, 'REQUEST_IMAGE_DIMENSIONS_INVALID', true],
    [400, 'REQUEST_IMAGE_ANIMATED', true],
    [400, 'REQUEST_IMAGE_MISSING', false],
    [400, 'BAD_REQUEST', false],
    [400, null, false],
    [403, 'FORBIDDEN', false],
    [404, 'UPLOAD_NOT_FOUND', true],
    [409, 'REVISION_CONFLICT', true],
    [503, 'REQUEST_IMAGE_DIMENSIONS_INVALID', false],
    [null, null, false],
  ] as const)(
    'replay status %s, code %s preserves the key and offers manual recovery only when appropriate',
    (httpStatus, errorCode, confirmationBlocked) => {
      const result = resolveSubmissionFailure({
        flow: 'command-replay',
        idempotencyKey: 'original',
        startedAt: '2026-12-02T00:00:00.000Z',
        isReplay: true,
        httpStatus,
        errorCode,
        definiteRejection: httpStatus !== null && httpStatus < 500,
      });
      expect(result.clearSavedCommand).toBe(false);
      expect(result.phase).toMatchObject({
        status: 'uncertain',
        idempotencyKey: 'original',
        confirmationBlocked,
      });
    }
  );
});

describe('flashback target', () => {
  test('preview and character eyes show the reader point even when transcript numbers include an opening', () => {
    const anchorPoint = '1장 직후';
    const preview: Pick<RequestPreview, 'narrative' | 'caveats'> = {
      caveats: [],
      narrative: {
        frameRevision: 1,
        ledgerEventCount: 0,
        ledgerDigest: '',
        authorizedSecretCount: 0,
        readScopeMode: 'flashback',
        flashbackSceneNumber: 2,
      },
    };
    const html = renderToStaticMarkup(
      createElement(RequestPreviewSemanticSection, { preview, anchorPoint })
    );
    expect(html).toContain('회상: 1장 직후');
    const client = new QueryClient();
    client.setQueryData(queryKeys.narrativeGraph('b'), {
      entities: [{ id: 'c', name: '나리', kind: 'character' }],
    });
    client.setQueryData(queryKeys.narrativeEyes('chat', 'c', 'first'), {
      mode: 'flashback',
      anchorSceneNumber: 2,
      anchorSourceId: 'first',
      epistemicMode: 'strict',
      hiddenSecretCount: 0,
      entityName: '나리',
      knownFacts: [],
      beliefs: [],
      observableCues: [],
      activeRelations: [],
      voicePreview: { selectedSeeds: [] },
    });
    try {
      const eyes = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(NarrativeEyesPanel, {
            chatId: 'chat',
            botId: 'b',
            anchorSourceId: 'first',
            anchorPoint,
          })
        )
      );
      expect(eyes).toContain('회상: 1장 직후');
      expect(eyes).toContain('1장 직후 시점');
      expect(eyes).not.toContain('2장 직후');
    } finally {
      client.clear();
    }
  });
  test('uses reader numbers, keeps authored openings distinct and never guesses a missing location', () => {
    const navigation: ReaderNavigationItem[] = [
      { id: 'opening', number: 0, opening: true, label: '첫 메시지' },
      { id: 'first', number: 1, label: '첫 장면' },
      { id: 'second', number: 2, label: '둘째 장면' },
    ];
    expect(flashbackPoint(navigation, 'opening')).toBe('첫 메시지 직후');
    expect(flashbackPoint(navigation, 'first')).toBe('1장 직후');
    expect(flashbackPoint(navigation.slice(1), 'second')).toBe('2장 직후');
    expect(flashbackPoint(navigation, 'deleted')).toBe('선택한 과거 장면');
  });
});

describe('secondary screen cleanup contracts', () => {
  test('RequestPreviewSemanticSection hides zone/cache-anchor internals, folds delivery receipt, and hides default dramatic_irony', () => {
    const preview: Pick<RequestPreview, 'semantic' | 'narrative' | 'deliveryReceipt' | 'caveats'> =
      {
        caveats: [],
        semantic: {
          compilerVersion: 'uimori-semantic-ir-1',
          adapter: { family: 'pheme', dialect: 'novel' },
          zones: {
            constitution: 1200,
            canon: 800,
            workingMemory: 0,
            immutableTranscript: 400,
            turnFrameContext: 300,
            turnFrameDirectives: 200,
            currentInput: 50,
          },
          cacheBreakpoints: [
            {
              blockId: 'canon-end',
              afterMessageId: 'm2',
              zone: 'canon',
              policy: 'prefer',
            },
          ],
          diagnostics: [{ code: 'UNMAPPED_BLOCK', blockId: 'b1', status: 'not-applied' }],
          capabilityVersion: '1',
        },
        narrative: {
          frameRevision: 1,
          ledgerEventCount: 2,
          ledgerDigest: 'abc',
          authorizedSecretCount: 0,
          withheldSecretCount: 0,
          epistemicMode: 'dramatic_irony',
          povLabel: '3인칭 제한 (서하)',
          factCount: 2,
          openThreadCount: 1,
        },
        deliveryReceipt: {
          engine: 'semantic-ir',
          compilerVersion: 'uimori-semantic-ir-1',
          cacheOptimization: 'enabled',
          dynamicLoreIsolation: 'enabled',
          entries: [
            {
              key: 'perspective',
              label: '서술 시점',
              setting: '3인칭 제한 (서하)',
              status: 'applied',
              detail: '응답 지시 블록에 반영됨',
            },
          ],
        },
      };
    const html = renderToStaticMarkup(createElement(RequestPreviewSemanticSection, { preview }));
    expect(html).toContain('이번 장면 설정');
    expect(html).toContain('3인칭 제한 (서하)');
    expect(html).toContain('설정 반영 확인');
    expect(html).toContain('모두 적용됨');
    expect(html).toContain('<details');
    expect(html).not.toContain('Turn Frame과 캐시 경계');
    expect(html).not.toContain('Semantic IR');
    expect(html).not.toContain('캐시 앵커');
    expect(html).not.toContain('헌법과 원칙');
    expect(html).not.toContain('네이티브 프로토콜 배치');
    expect(html).not.toContain('극적 아이러니');
  });

  test('NarrativeEyesPanel renders inline markdown, natural Korean particles, and hides default dramatic_irony', () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.narrativeGraph('b'), {
      entities: [{ id: 'c', name: '나리', kind: 'character' }],
    });
    client.setQueryData(queryKeys.narrativeEyes('chat', 'c', undefined), {
      mode: 'present',
      epistemicMode: 'dramatic_irony',
      hiddenSecretCount: 0,
      entityName: '나리',
      knownFacts: [
        {
          kind: 'fact',
          id: 'f1',
          title: '사건',
          textMd: '**서하**가 *열쇠*(`key-01`)를 맡겼다.',
        },
      ],
      beliefs: [],
      observableCues: [],
      activeRelations: [],
      voicePreview: { baselineMd: '차분하고 *간결한* 말투', selectedSeeds: [] },
    });
    try {
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(NarrativeEyesPanel, { chatId: 'chat', botId: 'b' })
        )
      );
      expect(html).toContain('나리가 알고 있는 사실');
      expect(html).not.toContain('나리이(가)');
      expect(html).toContain('<strong>서하</strong>');
      expect(html).toContain('<em>열쇠</em>');
      expect(html).toContain('<code>key-01</code>');
      expect(html).not.toContain('극적 아이러니');
    } finally {
      client.clear();
    }
  });

  test('task_control(preview) exposes next-request preview diagnostics read-only to agents', async () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '미리보기 테스트');
    const response = await executeMcpTool(
      'task_control',
      {
        action: 'preview',
        chatId: chat.id,
        request: '다음 장면 컨텍스트 점검',
      },
      {
        store,
        signal: new AbortController().signal,
        chatChanged: () => {},
        chatDeleted: () => {},
        sceneChanged: () => {},
      }
    );
    expect(response.isError).not.toBe(true);
    const result = JSON.parse((response.content as { text: string }[])[0]!.text) as RequestPreview;
    expect(result.scope).toBe('next-request-read-only');
    expect(result.snapshot.chatId).toBe(chat.id);
    expect(result.tokens).toBeDefined();
    expect(result.lore).toBeDefined();
  });
});
