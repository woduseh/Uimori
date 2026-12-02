import { describe, expect, test, vi } from 'vitest';
import type { ResponseStreamPage } from '../core/response-stream.js';
import { ApiError } from '../web/lib/api.js';
import { createResponseStreamStore } from '../web/features/reader/response-stream-store.js';
import type { PushedResponsePage } from '../web/lib/response-stream-bridge.js';

function createFrameQueue() {
  let nextId = 1;
  const callbacks = new Map<number, () => void>();
  return {
    scheduleFrame(cb: () => void) {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    cancelFrame(id: number) {
      callbacks.delete(id);
    },
    flush() {
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of pending) cb();
    },
    size() {
      return callbacks.size;
    },
  };
}

describe('createResponseStreamStore', () => {
  test('coalesces pushed chunks per animation frame and flushes immediately on terminal completion', async () => {
    const frames = createFrameQueue();
    let pushWatcher:
      | {
          cursor: () => number;
          receive: (page: PushedResponsePage) => void;
          disconnected: () => void;
        }
      | undefined;

    const readPage = vi.fn(
      async (): Promise<ResponseStreamPage> => ({
        taskKind: 'main',
        taskId: 'run-1',
        status: 'running',
        cursor: 0,
        chunks: [],
        hasMore: false,
      })
    );

    const store = createResponseStreamStore({
      taskKind: 'main',
      taskId: 'run-1',
      settled: false,
      deps: {
        readPage,
        watchPush: (_kind, _id, watcher) => {
          pushWatcher = watcher;
          return () => {
            pushWatcher = undefined;
          };
        },
        isPushed: () => true,
        isHidden: () => false,
        scheduleFrame: frames.scheduleFrame,
        cancelFrame: frames.cancelFrame,
        setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => {},
        listenResume: () => () => {},
      },
    });

    const notifications = vi.fn();
    const unsub = store.subscribe(notifications);
    store.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(pushWatcher).toBeDefined();
    notifications.mockClear();

    // Two pushed pages in the same animation frame coalesce into one segment notification.
    pushWatcher!.receive({
      taskKind: 'main',
      taskId: 'run-1',
      status: 'running',
      cursor: 1,
      after: 0,
      hasMore: false,
      chunks: [{ seq: 1, segment: 0, attemptId: 'a1', offset: 3, text: '첫 문' }],
    });
    pushWatcher!.receive({
      taskKind: 'main',
      taskId: 'run-1',
      status: 'running',
      cursor: 2,
      after: 1,
      hasMore: false,
      chunks: [{ seq: 2, segment: 0, attemptId: 'a1', offset: 6, text: '장이다' }],
    });

    expect(frames.size()).toBe(1);
    expect(notifications).toHaveBeenCalledTimes(0);
    expect(store.getSnapshot().segments).toEqual([]);

    frames.flush();
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().segments).toEqual([['0:a1', '첫 문장이다']]);

    // Terminal completion flushes immediately without waiting for another frame.
    pushWatcher!.receive({
      taskKind: 'main',
      taskId: 'run-1',
      status: 'completed',
      cursor: 3,
      after: 2,
      hasMore: false,
      chunks: [{ seq: 3, segment: 0, attemptId: 'a1', offset: 7, text: '.' }],
    });
    expect(store.getSnapshot()).toEqual({
      segments: [['0:a1', '첫 문장이다.']],
      status: 'completed',
      thought: '',
      disconnected: false,
      loaded: true,
    });

    unsub();
    store.dispose();
  });

  test('stops with disconnected status on offset mismatch', async () => {
    const readPage = vi.fn(
      async (): Promise<ResponseStreamPage> => ({
        taskKind: 'main',
        taskId: 'run-2',
        status: 'running',
        cursor: 1,
        hasMore: false,
        chunks: [{ seq: 1, segment: 0, attemptId: 'a1', offset: 99, text: 'bad' }],
      })
    );

    const store = createResponseStreamStore({
      taskKind: 'main',
      taskId: 'run-2',
      settled: true,
      deps: {
        readPage,
        isHidden: () => false,
        setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => {},
        listenResume: () => () => {},
      },
    });

    store.start();
    await vi.waitFor(() => expect(store.getSnapshot().disconnected).toBe(true));
    expect(store.getSnapshot().segments).toEqual([]);
    store.dispose();
  });

  test('pauses polling while hidden or invisible and resumes when visible again', async () => {
    let hidden = true;
    let resumeHandler: (() => void) | undefined;
    const readPage = vi.fn(
      async (): Promise<ResponseStreamPage> => ({
        taskKind: 'translation',
        taskId: 'job-1',
        status: 'completed',
        cursor: 1,
        hasMore: false,
        chunks: [{ seq: 1, segment: 0, attemptId: 't1', offset: 5, text: '번역 완료' }],
      })
    );

    const store = createResponseStreamStore({
      taskKind: 'translation',
      taskId: 'job-1',
      settled: false,
      visible: false,
      deps: {
        readPage,
        watchPush: () => () => {},
        isPushed: () => false,
        isHidden: () => hidden,
        setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => {},
        listenResume: (resume) => {
          resumeHandler = resume;
          return () => {
            resumeHandler = undefined;
          };
        },
      },
    });

    store.start();
    await Promise.resolve();
    expect(readPage).toHaveBeenCalledTimes(0);

    // Becoming visible while document is still hidden does not poll yet.
    store.setVisible(true);
    await Promise.resolve();
    expect(readPage).toHaveBeenCalledTimes(0);

    // Tab returns to foreground -> resume triggers poll and completes cleanly.
    hidden = false;
    resumeHandler?.();
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().segments).toEqual([['0:t1', '번역 완료']]);
    store.dispose();
  });

  test('falls back to task status on 404 and marks non-active tasks loaded without error', async () => {
    const readPage = vi.fn(async () => {
      throw new ApiError('Not found', 404);
    });
    const readFallbackStatus = vi.fn(async () => 'cancelled');

    const store = createResponseStreamStore({
      taskKind: 'main',
      taskId: 'run-404',
      settled: true,
      deps: {
        readPage,
        readFallbackStatus,
        isHidden: () => false,
        setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => {},
        listenResume: () => () => {},
      },
    });

    store.start();
    await vi.waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
    expect(store.getSnapshot().status).toBe('cancelled');
    expect(store.getSnapshot().disconnected).toBe(false);
    expect(readFallbackStatus).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});
