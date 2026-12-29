import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createReaderSync, readerRefreshDelay } from '../web/features/reader/reader-sync.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function pendingReader(initialCursor = 4) {
  let cursor = initialCursor;
  const refresh = vi.fn(async () => {
    cursor = 8;
    return true;
  });
  const sync = createReaderSync({ cursor: () => cursor, refresh, onError: vi.fn() });
  let resolve!: (value: boolean) => void;
  let reject!: (error: Error) => void;
  sync.track(
    new Promise<boolean>((done, fail) => {
      resolve = done;
      reject = fail;
    })
  );
  return {
    sync,
    refresh,
    reject,
    apply(next: number) {
      cursor = next;
      resolve(true);
    },
  };
}

test('stream events covered by a slow foreground load do not supersede its response', async () => {
  const { sync, refresh, apply } = pendingReader();
  sync.request(5);
  sync.request(6);
  await vi.advanceTimersByTimeAsync(3 * readerRefreshDelay);
  expect(refresh).not.toHaveBeenCalled();
  apply(6);
  await vi.advanceTimersByTimeAsync(3 * readerRefreshDelay);
  expect(refresh).not.toHaveBeenCalled();
  sync.dispose();
});

test('events newer than the foreground response trigger exactly one incremental refresh', async () => {
  const { sync, refresh, apply } = pendingReader();
  sync.request(6);
  sync.request(8);
  await vi.advanceTimersByTimeAsync(3 * readerRefreshDelay);
  expect(refresh).not.toHaveBeenCalled();
  apply(5);
  await vi.advanceTimersByTimeAsync(3 * readerRefreshDelay);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
  sync.dispose();
});

test('a stalled first response cannot block a newly committed scene from another device', async () => {
  const { sync, refresh } = pendingReader(-1);
  sync.request(6);
  await vi.advanceTimersByTimeAsync(readerRefreshDelay);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
  sync.dispose();
});

test('even with a cached page, events can overtake a stalled read', async () => {
  const { sync, refresh } = pendingReader();
  sync.request(6);
  await vi.advanceTimersByTimeAsync(1000);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
  sync.dispose();
});

test('a rejected load does not lose a reconnect or refresh a hidden reader', async () => {
  const { sync, refresh, reject } = pendingReader();
  sync.disconnected();
  sync.request(5, true);
  sync.setActive(false);
  reject(new Error('disconnected'));
  await vi.advanceTimersByTimeAsync(3 * readerRefreshDelay);
  expect(refresh).not.toHaveBeenCalled();
  sync.setActive(true);
  await vi.advanceTimersByTimeAsync(readerRefreshDelay);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(false);
  sync.dispose();
});
