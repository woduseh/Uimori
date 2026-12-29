import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { activityRepresentation } from '../core/activity-feed.js';
import { notificationIntent } from '../core/push.js';
import { readerTargetFromUrl, readerTargetUrl } from '../core/reader-target.js';
import { initialMode } from '../web/features/reader/source-reader-dom.js';

const scene = { chatId: 'chat', sourceId: 'scene' };

afterEach(() => vi.unstubAllGlobals());

test('scene URLs keep an absent mode distinct from explicit reading positions', () => {
  expect(readerTargetUrl(scene)).toBe('?chat=chat&source=scene');
  expect(readerTargetFromUrl(readerTargetUrl(scene))).toStrictEqual(scene);
  expect(readerTargetFromUrl('?chat=chat&source=scene&mode=unknown')).toStrictEqual(scene);
  const request = { ...scene, revealRequest: true, highlightQuery: '요청만 일치' };
  expect(readerTargetFromUrl(readerTargetUrl(request))).toStrictEqual(request);
  for (const representation of ['original', 'translation'] as const) {
    const target = {
      ...scene,
      representation,
      blockAnchor: '문단 1',
      offsetRatio: 0.25,
      contentHash: 'hash',
      highlightQuery: '달',
    };
    expect(readerTargetFromUrl(readerTargetUrl(target))).toStrictEqual(target);
  }
});

test('opening a translated scene uses its tab choice before the live preference', () => {
  const getItem = vi.fn<Storage['getItem']>().mockReturnValue(null);
  vi.stubGlobal('sessionStorage', { getItem });
  expect(initialMode('scene', true, 'original')).toBe('original');
  expect(initialMode('scene', true, 'translation')).toBe('translation');
  getItem.mockReturnValue('original');
  expect(initialMode('scene', true, 'translation')).toBe('original');
  getItem.mockReturnValue('translation');
  expect(initialMode('scene', true, 'original')).toBe('translation');
  expect(initialMode('scene', false, 'translation')).toBe('original');
  getItem.mockImplementation(() => {
    throw new Error('storage disabled');
  });
  expect(initialMode('scene', true, 'original')).toBe('original');
});

test('activity jumps request a specific mode only for completed translations', () => {
  expect(activityRepresentation('translation', 'completed')).toBe('translation');
  for (const kind of ['main', 'illustration'])
    expect(activityRepresentation(kind, 'completed')).toBeUndefined();
  for (const status of ['running', 'failed', 'partial', 'interrupted'])
    expect(activityRepresentation('translation', status)).toBeUndefined();
});

test('v1 push clicks agree for a new window and a running reader, including legacy targets', async () => {
  const handlers = new Map<string, (event: object) => void>();
  const openWindow = vi.fn();
  const postMessage = vi.fn();
  const showNotification = vi.fn();
  const self = {
    location: { origin: 'https://reader.test' },
    addEventListener: (name: string, handler: (event: object) => void) =>
      handlers.set(name, handler),
    registration: { showNotification },
    clients: { openWindow, matchAll: vi.fn() },
  };
  runInNewContext(readFileSync('web/public/sw.js', 'utf8'), { self, URL });
  const dispatch = (name: string, event: object) => {
    let pending: Promise<void> | undefined;
    handlers.get(name)!({
      ...event,
      waitUntil: (work: Promise<void>) => {
        pending = work;
      },
    });
    return pending;
  };
  for (const [kind, representation, translated] of [
    ['illustration-completed', 'original', false],
    ['main-completed', 'original', false],
    ['task-failed', 'translation', false],
    ['request-translated', 'translation', true],
    ['translation-completed', 'translation', true],
    [undefined, 'original', false],
    [undefined, 'translation', true],
  ] as const) {
    const payload = { ...scene, representation };
    if (kind) await dispatch('push', { data: { json: () => ({ version: 1, kind, ...payload }) } });
    const data = kind ? showNotification.mock.lastCall![1].data : payload;
    const notification = { data, close: vi.fn() };
    const expected = translated ? { ...scene, representation: 'translation' as const } : scene;
    self.clients.matchAll.mockResolvedValueOnce([]);
    await dispatch('notificationclick', { notification });
    expect(new URL(openWindow.mock.lastCall![0]).search).toBe(readerTargetUrl(expected));
    self.clients.matchAll.mockResolvedValueOnce([
      { url: self.location.origin, postMessage, focus: vi.fn() },
    ]);
    await dispatch('notificationclick', { notification });
    expect(notificationIntent(postMessage.mock.lastCall![0].payload)?.target).toStrictEqual(
      expected
    );
    if (!kind) expect(notificationIntent(payload)?.target).toStrictEqual(expected);
  }
});
