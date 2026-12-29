import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { ChatTurnFrameState } from '../core/narrative-ledger.js';
import type { RequestPreview } from '../core/request-preview.js';
import { resolveSubmissionFailure } from '../core/story-submission-machine.js';
import type { ReaderNavigationItem } from '../core/types.js';
import {
  changeFlashback,
  flashbackPoint,
  matchesFlashback,
} from '../web/features/story/flashback.js';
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
  const anchor = { sourceId: 'first', sourceHash: 'a'.repeat(64) };
  const frame: ChatTurnFrameState = {
    chatId: 'c',
    headSourceId: 'last',
    chatHeadRevision: 'last',
    defaults: {},
    directionActiveForHead: true,
    direction: { timeAnchor: anchor },
    revision: 4,
    updatedAt: null,
  };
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

  test('only retries a clear when the same scene, content and branch are still active', () => {
    const matches = (patch: Partial<ChatTurnFrameState>) =>
      matchesFlashback({ ...frame, ...patch }, 'last', anchor);
    expect(
      matches({ revision: 5, defaults: { sceneOverrides: { old: { kind: 'omitted' } } } })
    ).toBe(true);
    expect(matches({ directionActiveForHead: false })).toBe(false);
    expect(matches({ direction: null })).toBe(false);
    expect(matches({ chatHeadRevision: 'other' })).toBe(false);
    expect(matches({ headSourceId: 'other', chatHeadRevision: undefined })).toBe(false);
    expect(matches({ direction: { timeAnchor: { ...anchor, sourceId: 'second' } } })).toBe(false);
    expect(matches({ direction: { timeAnchor: { ...anchor, sourceHash: 'b'.repeat(64) } } })).toBe(
      false
    );
  });

  test('the initial refresh never toggles another editor’s selection back to the old anchor', async () => {
    const next = { sourceId: 'second', sourceHash: 'b'.repeat(64) };
    const changed = { ...frame, revision: 5, direction: { timeAnchor: next } };
    const client = new QueryClient();
    const fetch = vi.fn(async () => Response.json(changed));
    vi.stubGlobal('fetch', fetch);
    try {
      expect(await changeFlashback(client, 'c', frame, null)).toBe(false);
      expect(await changeFlashback(client, 'c', { ...frame, direction: null }, next)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKeys.narrativeFrame('c'))).toEqual(changed);
    } finally {
      client.clear();
      vi.unstubAllGlobals();
    }
  });

  test('a revision conflict on another field preserves the latest reveal and retries only once', async () => {
    const client = new QueryClient();
    const revealAuthorizations = [{ secretId: 'secret', scope: 'next-generation' }];
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'PUT') {
        writes.push(JSON.parse(String(init.body)));
        return writes.length === 1
          ? Response.json({ code: 'REVISION_CONFLICT' }, { status: 409 })
          : Response.json({ ...frame, revision: 6, direction: { revealAuthorizations } });
      }
      return Response.json(
        writes.length
          ? { ...frame, revision: 5, direction: { timeAnchor: anchor, revealAuthorizations } }
          : frame
      );
    });
    try {
      expect(await changeFlashback(client, 'c', frame, null)).toBe(true);
      expect(writes).toEqual([
        { expectedHeadRevision: 'last', expectedFrameRevision: 4, direction: null },
        {
          expectedHeadRevision: 'last',
          expectedFrameRevision: 5,
          direction: { revealAuthorizations },
        },
      ]);
    } finally {
      client.clear();
      vi.unstubAllGlobals();
    }
  });
});
