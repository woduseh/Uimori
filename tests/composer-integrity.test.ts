import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { RequestPreview } from '../core/request-preview.js';
import { resolveSubmissionFailure } from '../core/story-submission-machine.js';
import type { ReaderNavigationItem } from '../core/types.js';
import { flashbackPoint } from '../web/features/story/flashback.js';
import { NarrativeEyesPanel } from '../web/features/story/NarrativeEyesPanel.js';
import { RequestPreviewSemanticSection } from '../web/features/story/RequestPreviewSemanticSection.js';
import { queryKeys } from '../web/lib/query-client.js';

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
