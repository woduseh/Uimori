import { expect, test, vi } from 'vitest';
import type { Illustration } from '../core/illustration.js';
import type { Job, ReaderDetail } from '../core/types.js';
import {
  applySceneContext,
  createReaderPageCache,
  mergeReaderPage,
} from '../web/features/story/reader-page-cache.js';

const lookup = (source: string, chatId = 'chat', limit = 5) => ({ source, chatId, limit });
const context = (revision: number) => ({
  revision,
  requestText: 'draft ' + revision,
  requestEnabled: true,
  sceneEnabled: false,
});
function page(
  cursor: number,
  { id = 'chat', start = 0, order = ['a', 'b', 'c'] } = {}
): ReaderDetail {
  return {
    chat: {
      id,
      title: id,
      botId: 'bot',
      headRevision: order.at(-1) ?? null,
      settingsRevision: 0,
      settings: { maxCalls: 1 },
    },
    sources: order.map((sceneId) => ({
      id: sceneId,
      chatId: id,
      runId: 'run-' + sceneId,
      parentRevision: null,
      hash: sceneId,
      text: 'text ' + sceneId,
      sceneContext: context(cursor),
    })),
    runs: [],
    jobs: [],
    reader: {
      cursor,
      order,
      start,
      total: order.length + start,
      projection: true,
      previous: null,
      next: null,
      latest: null,
      navigation: [],
      activeJobs: 0,
      presentationRevisions: {},
    },
  };
}

function delayedPage() {
  let resolve!: (detail: ReaderDetail) => void;
  const promise = new Promise<ReaderDetail>((done) => {
    resolve = done;
  });
  return { load: () => promise, resolve };
}

test('all aliases refer to the same current page and a shifted page cannot revive stale scene data', () => {
  const cache = createReaderPageCache();
  cache.store(page(1), 5);
  const latest = page(2);
  cache.store(latest, 5);
  for (const source of ['', 'a', 'b', 'c']) expect(cache.find(lookup(source))?.detail).toBe(latest);
  const shifted = page(3, { start: 5, order: ['b', 'c', 'd'] });
  cache.store(shifted, 5);
  expect(cache.find(lookup('b'))?.detail).toBe(shifted);
  expect(cache.find(lookup('a'))).toBeNull();
  expect(cache.find(lookup(''))).toBeNull();
});

test('slow prefetches cannot overwrite foreground changes or undo an authoritative restore', async () => {
  const cache = createReaderPageCache();
  const { load, resolve } = delayedPage();
  const delayed = cache.prefetch(lookup('b'), load);
  cache.store(page(7), 5);
  cache.store(page(7, { start: 5, order: ['d'] }), 5);
  const restored = page(2);
  cache.store(restored, 5);
  resolve(page(6));
  await delayed;
  expect(cache.find(lookup('a'))?.detail).toBe(restored);
  expect(cache.find(lookup('d'))).toBeNull();
});

test.each([true, false])(
  'the newer cursor wins across concurrent page aliases, older first %s',
  async (olderFirst) => {
    const cache = createReaderPageCache();
    const { load, resolve } = delayedPage();
    const delayed = cache.prefetch(lookup('a'), load);
    await cache.prefetch(lookup('b'), async () => page(olderFirst ? 1 : 2));
    resolve(page(olderFirst ? 2 : 1));
    await delayed;
    for (const id of ['a', 'b', 'c']) expect(cache.find(lookup(id))?.detail.reader.cursor).toBe(2);
  }
);

test('removing a chat invalidates even its first prefetch and allows the same key to reopen', async () => {
  const cache = createReaderPageCache();
  const request = lookup('a');
  const { load, resolve } = delayedPage();
  const delayed = cache.prefetch(request, load);
  cache.evict((id) => id === 'chat');
  expect(cache.takePrefetch(request)).toBeUndefined();
  const next = page(1);
  await cache.prefetch(request, async () => next);
  resolve(page(7));
  await delayed;
  expect(cache.find(request)?.detail).toBe(next);
});

test('fresh pages skip duplicate prefetches, while distinct chats and page sizes remain independent', async () => {
  const cache = createReaderPageCache();
  const load = vi.fn(async () => page(1));
  await Promise.all([cache.prefetch(lookup('a'), load), cache.prefetch(lookup('a'), load)]);
  await cache.prefetch(lookup('b'), load);
  expect(load).toHaveBeenCalledTimes(1);
  expect(cache.find(lookup('a', 'other'))).toBeNull();
  expect(cache.find(lookup('a', 'chat', 15))).toBeNull();
  cache.store(page(2, { id: 'other' }), 5);
  cache.store(page(3), 15);
  expect(cache.find(lookup('a'))?.detail.reader.cursor).toBe(1);
});

test('opening the exact pending page takes the read and prevents late background publication', async () => {
  const cache = createReaderPageCache();
  const { load, resolve } = delayedPage();
  const request = lookup('a');
  const background = cache.prefetch(request, load);
  for (const other of [lookup('a', 'other'), lookup('b'), lookup('a', 'chat', 15)])
    expect(cache.takePrefetch(other)).toBeUndefined();

  const opened = cache.takePrefetch(request);
  expect(cache.takePrefetch(request)).toBeUndefined();
  const next = page(1);
  resolve(next);
  await background;
  expect(await opened).toBe(next);
  // If the user already changed chats, the abandoned read stays out of the cache.
  expect(cache.find(request)).toBeNull();
});

test('the least recently visited page is removed when the cache reaches capacity', () => {
  const cache = createReaderPageCache();
  for (let index = 0; index < 24; index++) cache.store(page(1, { id: 'chat-' + index }), 5);
  expect(cache.find(lookup('b', 'chat-0'))).not.toBeNull();
  cache.store(page(1, { id: 'chat-24' }), 5);
  expect(cache.find(lookup('a', 'chat-1'))).toBeNull();
  expect(cache.find(lookup('a', 'chat-0'))).not.toBeNull();
});

test('a saved context updates only the matching scene without acknowledging unread server events', () => {
  const current = page(2);
  const saved = applySceneContext(current, current.sources[0], context(4));
  expect(saved.sources[0].sceneContext).toEqual(context(4));
  expect(saved.sources[1]).toBe(current.sources[1]);
  expect(saved.reader.cursor).toBe(2);
  expect(applySceneContext(saved, current.sources[0], context(3))).toBe(saved);
  expect(applySceneContext(saved, { ...current.sources[0], chatId: 'other' }, context(5))).toBe(
    saved
  );
  expect(applySceneContext(saved, { ...current.sources[0], id: 'different' }, context(5))).toBe(
    saved
  );
});

test('mergeReaderPage preserves object identity for unchanged scenes, jobs, illustrations and presentation metadata on full refresh', () => {
  const makeJob = (id: string, sourceRevision: string, text: string): Job => ({
    id,
    chatId: 'chat',
    sourceRevision,
    sourceHash: sourceRevision,
    kind: 'translation',
    status: 'completed',
    attempt: 1,
    error: null,
    revision: 1,
    result: {
      mock: false,
      text,
      sourceRevision,
      sourceHash: sourceRevision,
    },
  });
  const makeIllustration = (
    id: string,
    sourceRevision: string,
    updatedAt: string
  ): Illustration => ({
    id,
    task: 'render',
    chatId: 'chat',
    sourceRevision,
    sourceHash: sourceRevision,
    origin: 'automatic',
    generator: 'fixture',
    status: 'completed',
    attempt: 1,
    maxAutoRetries: 3,
    error: null,
    images: [
      {
        id: `${id}-img`,
        url: `/api/illustrations/${id}/images/0`,
        hash: `${id}-hash`,
        position: 0,
        caption: '장면 삽화',
        mime: 'image/png',
        width: 1216,
        height: 832,
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  });

  const makeFullPage = (cursor: number, mutateSceneB = false): ReaderDetail => ({
    ...page(cursor),
    sources: page(1).sources.map((src) => ({
      ...src,
      text: mutateSceneB && src.id === 'b' ? 'edited text b' : src.text,
      hash: mutateSceneB && src.id === 'b' ? 'b-v2' : src.hash,
      editRevision: mutateSceneB && src.id === 'b' ? 2 : 1,
      blocks: [{ anchor: `${src.id}-0`, index: 0, text: src.text, start: 0, end: src.text.length }],
    })),
    jobs: [
      makeJob('job-a', 'a', '번역 a'),
      makeJob('job-b', 'b', mutateSceneB ? '번역 b v2' : '번역 b'),
    ],
    illustrations: [
      makeIllustration('ill-a', 'a', '2026-01-01T00:00:00.000Z'),
      makeIllustration(
        'ill-b',
        'b',
        mutateSceneB ? '2026-01-01T00:05:00.000Z' : '2026-01-01T00:00:00.000Z'
      ),
    ],
    assets: [],
    reader: {
      ...page(cursor).reader,
      workPresentationHash: 'wp-hash-1',
      workPresentation: { version: 1, title: '작품' } as ReaderDetail['reader']['workPresentation'],
      imageAliases: { hero: '/api/assets/hero' },
    },
  });

  const cached = makeFullPage(10);
  const unchangedRefresh = mergeReaderPage(cached, makeFullPage(10));
  expect(unchangedRefresh.chat).toBe(cached.chat);
  expect(unchangedRefresh.sources).toBe(cached.sources);
  expect(unchangedRefresh.jobs).toBe(cached.jobs);
  expect(unchangedRefresh.illustrations).toBe(cached.illustrations);
  expect(unchangedRefresh.assets).toBe(cached.assets);
  expect(unchangedRefresh.reader.workPresentation).toBe(cached.reader.workPresentation);
  expect(unchangedRefresh.reader.imageAliases).toBe(cached.reader.imageAliases);

  const partialChange = mergeReaderPage(cached, makeFullPage(11, true));
  expect(partialChange.sources[0]).toBe(cached.sources[0]);
  expect(partialChange.sources[1]).not.toBe(cached.sources[1]);
  expect(partialChange.sources[1]?.text).toBe('edited text b');
  expect(partialChange.sources[2]).toBe(cached.sources[2]);
  expect(partialChange.jobs[0]).toBe(cached.jobs[0]);
  expect(partialChange.jobs[1]?.result?.text).toBe('번역 b v2');
  expect(partialChange.illustrations?.[0]).toBe(cached.illustrations?.[0]);
  expect(partialChange.illustrations?.[1]).not.toBe(cached.illustrations?.[1]);
});
