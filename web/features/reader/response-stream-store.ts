import { readerEndpoints } from '#contracts';
import type { ResponseStreamPage, ResponseTaskKind } from '../../../core/response-stream.js';
import { ApiError, callEndpoint } from '../../lib/api.js';
import { responseStreamPollDelay } from '../../lib/poll-delays.js';
import {
  type PushedResponsePage,
  responseStreamIsPushed,
  watchResponseStream,
} from '../../lib/response-stream-bridge.js';

export class ResponseStreamError extends Error {}

export type ResponseStreamConnectionState = 'connected' | 'reconnecting' | 'halted';
export type ResponseStreamHaltReason = 'auth' | 'stream_error';

export type ResponseStreamSnapshot = {
  readonly segments: readonly (readonly [string, string])[];
  readonly status: string;
  readonly thought: string;
  readonly disconnected: boolean;
  readonly connectionState: ResponseStreamConnectionState;
  readonly haltReason?: ResponseStreamHaltReason;
  readonly loaded: boolean;
};

export type ResponseStreamStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ResponseStreamSnapshot;
  start: () => void;
  reconnect: () => void;
  setVisible: (visible: boolean) => void;
  dispose: () => void;
};

export type ResponseStreamStoreDeps = {
  readPage?: (
    taskKind: ResponseTaskKind,
    taskId: string,
    after: number,
    signal: AbortSignal
  ) => Promise<ResponseStreamPage>;
  readFallbackStatus?: (
    taskKind: ResponseTaskKind,
    taskId: string,
    signal: AbortSignal
  ) => Promise<string | undefined>;
  watchPush?: typeof watchResponseStream;
  isPushed?: typeof responseStreamIsPushed;
  isHidden?: () => boolean;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (handle: number) => void;
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout> | undefined) => void;
  listenResume?: (resume: () => void) => () => void;
};

const PUSHED_PAGE_LIMIT = 16;

export const isResponseTaskActive = (status?: string) =>
  status === undefined || ['queued', 'running'].includes(status);

const INITIAL_SEGMENTS: readonly (readonly [string, string])[] = [];

const defaultReadPage: NonNullable<ResponseStreamStoreDeps['readPage']> = (
  taskKind,
  taskId,
  after,
  signal
) =>
  callEndpoint(
    readerEndpoints.readResponseStream,
    { taskKind, taskId, after },
    signal
  ) as Promise<ResponseStreamPage>;

const defaultReadFallbackStatus: NonNullable<
  ResponseStreamStoreDeps['readFallbackStatus']
> = async (taskKind, taskId, signal) => {
  try {
    if (taskKind === 'main') {
      return (await callEndpoint(readerEndpoints.readRun, { runId: taskId }, signal)).status;
    }
    const job = (await callEndpoint(readerEndpoints.readJob, { jobId: taskId }, signal)) as {
      status?: string;
    };
    return job.status;
  } catch (cause) {
    if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) return 'missing';
    return undefined;
  }
};

const defaultListenResume: NonNullable<ResponseStreamStoreDeps['listenResume']> = (resume) => {
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  return () => {
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('focus', resume);
  };
};

export function createResponseStreamStore(options: {
  taskKind: ResponseTaskKind;
  taskId: string;
  settled: boolean;
  visible?: boolean;
  readTaskStatus?: () => string | undefined;
  deps?: ResponseStreamStoreDeps;
}): ResponseStreamStore {
  const { taskKind, taskId, settled } = options;
  const readPage = options.deps?.readPage ?? defaultReadPage;
  const readFallbackStatus = options.deps?.readFallbackStatus ?? defaultReadFallbackStatus;
  const watchPush = options.deps?.watchPush ?? watchResponseStream;
  const isPushed = options.deps?.isPushed ?? responseStreamIsPushed;
  const isHidden = options.deps?.isHidden ?? (() => document.hidden);
  const scheduleFrame =
    options.deps?.scheduleFrame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame = options.deps?.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
  const scheduleTimeout =
    options.deps?.setTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancelTimeout = options.deps?.clearTimeout ?? ((handle) => clearTimeout(handle));
  const listenResume = options.deps?.listenResume ?? defaultListenResume;

  const listeners = new Set<() => void>();
  let snapshot: ResponseStreamSnapshot = {
    segments: INITIAL_SEGMENTS,
    status: 'running',
    thought: '',
    disconnected: false,
    connectionState: 'connected',
    loaded: false,
  };

  let visible = options.visible ?? true;
  let texts = new Map<string, string>();
  let offsets = new Map<string, number>();
  let pushed: PushedResponsePage[] = [];
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  let closed = true;
  let terminal = false;
  let haltReason: ResponseStreamHaltReason | undefined;
  let polling = false;
  let cursor = 0;
  let failures = 0;
  let unwatch = () => {};
  let unlisten = () => {};

  const emit = (patch: Partial<ResponseStreamSnapshot>) => {
    const nextSegments = patch.segments ?? snapshot.segments;
    const nextStatus = patch.status ?? snapshot.status;
    const nextThought = patch.thought ?? snapshot.thought;
    const nextDisconnected = patch.disconnected ?? snapshot.disconnected;
    const nextConnectionState = patch.connectionState ?? snapshot.connectionState;
    const nextHaltReason = 'haltReason' in patch ? patch.haltReason : snapshot.haltReason;
    const nextLoaded = patch.loaded ?? snapshot.loaded;
    if (
      nextSegments === snapshot.segments &&
      nextStatus === snapshot.status &&
      nextThought === snapshot.thought &&
      nextDisconnected === snapshot.disconnected &&
      nextConnectionState === snapshot.connectionState &&
      nextHaltReason === snapshot.haltReason &&
      nextLoaded === snapshot.loaded
    )
      return;
    snapshot = {
      segments: nextSegments,
      status: nextStatus,
      thought: nextThought,
      disconnected: nextDisconnected,
      connectionState: nextConnectionState,
      ...(nextHaltReason ? { haltReason: nextHaltReason } : {}),
      loaded: nextLoaded,
    };
    for (const listener of [...listeners]) listener();
  };

  const reading = () => !closed && !terminal && visible && !isHidden();

  const commitSegments = (extra?: Omit<Partial<ResponseStreamSnapshot>, 'segments'>) => {
    if (frame) {
      cancelFrame(frame);
      frame = 0;
    }
    emit({ ...extra, segments: [...texts] });
  };

  const receive = (page: ResponseStreamPage) => {
    if (closed || terminal) return;
    if (page.taskKind !== taskKind || page.taskId !== taskId || !Array.isArray(page.chunks))
      throw new ResponseStreamError('RESPONSE_STREAM_IDENTITY_MISMATCH');
    let added = false;
    for (const chunk of page.chunks) {
      if (chunk.seq <= cursor) continue;
      const key = `${chunk.segment}:${chunk.attemptId}`;
      if (
        !Number.isSafeInteger(chunk.seq) ||
        typeof chunk.text !== 'string' ||
        !Number.isSafeInteger(chunk.offset) ||
        chunk.offset !== (offsets.get(key) ?? 0) + chunk.text.length
      )
        throw new ResponseStreamError('RESPONSE_STREAM_OFFSET_MISMATCH');
      offsets.set(key, chunk.offset);
      cursor = chunk.seq;
      texts.set(key, (texts.get(key) ?? '') + chunk.text);
      added = true;
    }
    failures = 0;
    haltReason = undefined;
    const nextThought = page.thought ?? '';
    if (page.status !== 'running' && !page.hasMore) {
      terminal = true;
      pushed.length = 0;
      cancelTimeout(timer);
      timer = undefined;
      commitSegments({
        status: page.status,
        thought: nextThought,
        disconnected: false,
        connectionState: 'connected',
        haltReason: undefined,
        loaded: true,
      });
    } else {
      emit({
        status: page.status,
        thought: nextThought,
        disconnected: false,
        connectionState: 'connected',
        haltReason: undefined,
      });
      if (added && !settled && !frame) frame = scheduleFrame(() => commitSegments());
    }
  };

  const receivePushed = () => {
    while (!terminal && pushed.length && pushed[0].after <= cursor) receive(pushed.shift()!);
  };

  const stop = (reason: ResponseStreamHaltReason) => {
    terminal = true;
    haltReason = reason;
    pushed.length = 0;
    cancelTimeout(timer);
    timer = undefined;
    emit({ disconnected: true, connectionState: 'halted', haltReason: reason });
  };

  const schedule = (delay: number) => {
    cancelTimeout(timer);
    timer = scheduleTimeout(() => {
      timer = undefined;
      void poll();
    }, delay);
  };

  const retry = () => {
    if (!reading()) return;
    emit({ disconnected: true, connectionState: 'reconnecting', haltReason: undefined });
    schedule(Math.min(10000, 1200 * 2 ** Math.min(failures++, 3)));
  };

  const poll = async () => {
    if (polling || !reading()) return;
    cancelTimeout(timer);
    timer = undefined;
    polling = true;
    try {
      let page: ResponseStreamPage;
      let textArrived = false;
      do {
        const requested = cursor;
        page = await readPage(taskKind, taskId, requested, controller.signal);
        if (closed) return;
        receive(page);
        textArrived = cursor > requested;
        if (page.hasMore && !textArrived)
          throw new ResponseStreamError('RESPONSE_STREAM_CURSOR_STALLED');
        receivePushed();
      } while (!terminal && page.hasMore && visible && !isHidden());
      if (!reading()) return;
      schedule(
        textArrived || pushed.length
          ? responseStreamPollDelay.streaming
          : !settled && isPushed(taskKind, taskId)
            ? responseStreamPollDelay.pushed
            : responseStreamPollDelay.waiting
      );
    } catch (error) {
      if (closed) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        stop('auth');
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        let task = options.readTaskStatus?.();
        if (task === undefined) {
          task = await readFallbackStatus(taskKind, taskId, controller.signal);
        }
        if (closed || terminal) return;
        if (!isResponseTaskActive(task)) {
          terminal = true;
          haltReason = undefined;
          emit({
            status: task!,
            disconnected: false,
            connectionState: 'connected',
            haltReason: undefined,
            loaded: true,
          });
          return;
        }
      } else if (error instanceof ResponseStreamError) {
        stop('stream_error');
        return;
      }
      retry();
    } finally {
      polling = false;
    }
  };

  const resume = () => {
    cancelTimeout(timer);
    timer = undefined;
    void poll();
  };

  const dispose = () => {
    closed = true;
    controller.abort();
    cancelTimeout(timer);
    timer = undefined;
    if (frame) {
      cancelFrame(frame);
      frame = 0;
    }
    unwatch();
    unwatch = () => {};
    unlisten();
    unlisten = () => {};
  };

  const start = () => {
    if (!closed) dispose();
    texts = new Map();
    offsets = new Map();
    pushed = [];
    controller = new AbortController();
    timer = undefined;
    frame = 0;
    closed = false;
    terminal = false;
    haltReason = undefined;
    polling = false;
    cursor = 0;
    failures = 0;
    emit({
      segments: INITIAL_SEGMENTS,
      status: 'running',
      thought: '',
      disconnected: false,
      connectionState: 'connected',
      haltReason: undefined,
      loaded: false,
    });
    unwatch = settled
      ? () => {}
      : watchPush(taskKind, taskId, {
          cursor: () => cursor,
          receive: (page) => {
            if (!reading()) {
              pushed.length = 0;
              return;
            }
            if (pushed.push(page) > PUSHED_PAGE_LIMIT) pushed.shift();
            const before = cursor;
            try {
              receivePushed();
            } catch {
              stop('stream_error');
              return;
            }
            if (terminal || polling) return;
            if (pushed.length) void poll();
            else if (cursor > before) schedule(responseStreamPollDelay.pushed);
          },
          disconnected: () => {
            pushed.length = 0;
            if (reading() && !polling) void poll();
          },
        });
    unlisten = listenResume(resume);
    void poll();
  };

  const reconnect = () => {
    if (closed) return;
    if (terminal && !haltReason) return;
    const resetStream = haltReason === 'stream_error';
    const wasDisconnected = snapshot.disconnected || terminal;
    terminal = false;
    haltReason = undefined;
    failures = 0;
    pushed.length = 0;
    cancelTimeout(timer);
    timer = undefined;
    if (resetStream) {
      cursor = 0;
      texts = new Map();
      offsets = new Map();
      if (frame) {
        cancelFrame(frame);
        frame = 0;
      }
      emit({
        segments: INITIAL_SEGMENTS,
        disconnected: true,
        connectionState: 'reconnecting',
        haltReason: undefined,
      });
    } else if (wasDisconnected) {
      emit({
        disconnected: true,
        connectionState: 'reconnecting',
        haltReason: undefined,
      });
    }
    void poll();
  };

  const setVisible = (nextVisible: boolean) => {
    visible = nextVisible;
    cancelTimeout(timer);
    timer = undefined;
    if (nextVisible && !closed) void poll();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    start,
    reconnect,
    setVisible,
    dispose,
  };
}
