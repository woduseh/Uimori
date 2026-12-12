import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type {
  NativeLuaHostReply,
  NativeLuaWorkerInput,
  NativeLuaWorkerLimits,
  NativeLuaWorkerMessage,
} from './risu-lua-protocol.js';
import { extractRisuFailureCode } from './risu-failure-code.js';

export const NATIVE_LUA_LIMITS: NativeLuaWorkerLimits = {
  cpuMs: 3_000,
  guestJsonBytes: 8 * 1024 * 1024,
  snapshotJsonBytes: 64 * 1024 * 1024,
  sourceBytes: 16 * 1024 * 1024,
  hostMethodChars: 80,
  hostCalls: 2_048,
  hostPending: 1,
  hostResultBytes: 16 * 1024 * 1024,
  valueDepth: 32,
  valueNodes: 100_000,
  valueEntries: 10_000,
  luaMemoryBytes: 192 * 1024 * 1024,
};
type Host = (method: string, args: unknown, signal: AbortSignal) => Promise<unknown>;
type Options = { signal?: AbortSignal; sessionKey?: string; sessionOwner: object };
const failure = (code: string, detail?: string) =>
  Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, statusCode: 400 });
const sessions = new Map<string, Session>();
const queues = new Map<string, Promise<unknown>>();
const MAX_EXECUTING = 8;
const MAX_SLOT_WAITERS = 256;
const MAX_SESSIONS = 12;
let executing = 0;
let queued = 0;
const slotWaiters: (() => void)[] = [];

async function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw failure('RISU_NATIVE_ABORTED');
  if (executing < MAX_EXECUTING) {
    executing++;
    return;
  }
  if (slotWaiters.length >= MAX_SLOT_WAITERS) throw failure('RISU_NATIVE_BUSY');
  await new Promise<void>((resolve, reject) => {
    const wake = () => {
      signal?.removeEventListener('abort', onAbort);
      executing++;
      resolve();
    };
    const onAbort = () => {
      const index = slotWaiters.indexOf(wake);
      if (index >= 0) slotWaiters.splice(index, 1);
      reject(failure('RISU_NATIVE_ABORTED'));
    };
    slotWaiters.push(wake);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function releaseSlot(): void {
  executing--;
  if (executing < MAX_EXECUTING && slotWaiters.length > 0) slotWaiters.shift()!();
}
const json = (value: unknown, snapshot = false) => {
  const encoded = JSON.stringify(value);
  const maximum = snapshot ? NATIVE_LUA_LIMITS.snapshotJsonBytes : NATIVE_LUA_LIMITS.guestJsonBytes;
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maximum)
    throw failure(snapshot ? 'RISU_NATIVE_SNAPSHOT_LIMIT' : 'RISU_NATIVE_VALUE_LIMIT');
  return encoded;
};
interface Invocation {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  host: Host;
  signal?: AbortSignal;
  abort: () => void;
  controller: AbortController;
  hostFailure?: unknown;
}
class Session {
  worker?: Worker;
  current?: Invocation;
  owner?: object;
  ownerSignal?: AbortSignal;
  ownerAbort?: () => void;
  waitingId?: number;
  hostId = 0;
  pending = false;
  closed = false;
  timer?: ReturnType<typeof setTimeout>;
  readonly work = new Set<Promise<void>>();
  readonly source: string;
  readonly fingerprint: string;
  readonly key?: string;
  constructor(source: string, fingerprint: string, key?: string) {
    this.source = source;
    this.fingerprint = fingerprint;
    this.key = key;
  }
  watch(ms: number, idle = false) {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.dispose(idle ? undefined : failure('RISU_NATIVE_TIMEOUT')),
      ms
    );
    if (idle) this.timer.unref();
  }
  dispose(error: unknown = failure('RISU_NATIVE_SESSION_CLOSED')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (this.ownerAbort) this.ownerSignal?.removeEventListener('abort', this.ownerAbort);
    this.ownerSignal = undefined;
    this.ownerAbort = undefined;
    if (this.key && sessions.get(this.key) === this) sessions.delete(this.key);
    const current = this.current;
    this.current = undefined;
    current?.signal?.removeEventListener('abort', current.abort);
    current?.controller.abort();
    const termination = this.worker?.terminate();
    void Promise.allSettled([termination, ...this.work]).then(() => current?.reject(error));
  }
  complete(result: unknown) {
    const current = this.current;
    if (!current) return this.dispose(failure('RISU_NATIVE_WORKER_PROTOCOL'));
    const value = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
    this.current = undefined;
    current.signal?.removeEventListener('abort', current.abort);
    current.controller.abort();
    if (value.ok !== true) {
      const raw =
        typeof value.error === 'string' && value.error.length > 0
          ? value.error.slice(0, 300)
          : 'RISU_NATIVE_LUA_FAILED';
      const hostFailure = raw === 'RISU_NATIVE_HOST_UNAVAILABLE' ? current.hostFailure : undefined;
      const risuCode = extractRisuFailureCode(raw);
      const err =
        hostFailure ??
        (risuCode
          ? Object.assign(new Error(raw), { code: risuCode, statusCode: 400 })
          : failure('RISU_NATIVE_LUA_FAILED', raw));
      if (!this.key || value.initialized === false || hostFailure) {
        this.current = current;
        return this.dispose(err);
      }
      this.worker?.unref();
      this.watch(5 * 60 * 1000, true);
      current.reject(err);
      return;
    }
    if (!this.key) this.dispose();
    else {
      this.worker?.unref();
      this.watch(5 * 60 * 1000, true);
    }
    current.resolve(result);
  }
  message(value: NativeLuaWorkerMessage) {
    if (this.closed) return;
    if (!value || typeof value !== 'object')
      return this.dispose(failure('RISU_NATIVE_WORKER_PROTOCOL'));
    if (value.type === 'phase') return;
    if (value.type === 'result')
      return this.dispose(failure(value.ok ? 'RISU_NATIVE_SESSION_ENDED' : value.code));
    if (
      value.type !== 'host-call' ||
      this.pending ||
      !this.current ||
      value.id !== this.hostId + 1 ||
      typeof value.method !== 'string' ||
      typeof value.argsJson !== 'string' ||
      Buffer.byteLength(value.argsJson) >
        (['__native.next', 'cbs'].includes(value.method)
          ? NATIVE_LUA_LIMITS.snapshotJsonBytes
          : NATIVE_LUA_LIMITS.guestJsonBytes)
    )
      return this.dispose(failure('RISU_NATIVE_WORKER_PROTOCOL'));
    this.hostId = value.id;
    let args: unknown;
    try {
      args = JSON.parse(value.argsJson);
    } catch {
      return this.dispose(failure('RISU_NATIVE_WORKER_PROTOCOL'));
    }
    if (value.method === '__native.next') {
      this.waitingId = value.id;
      this.complete(args);
      return;
    }
    const current = this.current;
    current.hostFailure = undefined;
    this.pending = true;
    clearTimeout(this.timer);
    const operation = (async () => {
      try {
        const result = await current.host(value.method, args, current.controller.signal);
        if (!this.closed)
          this.worker!.postMessage({
            type: 'host-result',
            id: value.id,
            ok: true,
            json: json(result, value.method === 'cbs'),
          } satisfies NativeLuaHostReply);
      } catch (error) {
        current.hostFailure = error;
        if (!this.closed)
          this.worker!.postMessage({
            type: 'host-result',
            id: value.id,
            ok: false,
            code: 'RISU_NATIVE_HOST_UNAVAILABLE',
          } satisfies NativeLuaHostReply);
      } finally {
        this.pending = false;
        if (!this.closed) this.watch(60_000);
      }
    })();
    this.work.add(operation);
    void operation.finally(() => this.work.delete(operation));
  }
  invoke(input: unknown, history: unknown, options: Options, host: Host): Promise<unknown> {
    if (this.closed || this.current) return Promise.reject(failure('RISU_NATIVE_SESSION_BUSY'));
    if (options.signal?.aborted) return Promise.reject(failure('RISU_NATIVE_ABORTED'));
    if (this.ownerAbort) this.ownerSignal?.removeEventListener('abort', this.ownerAbort);
    this.owner = options.sessionOwner;
    this.ownerSignal = options.signal;
    this.ownerAbort = options.signal
      ? () => this.dispose(failure('RISU_NATIVE_ABORTED'))
      : undefined;
    if (this.ownerAbort) options.signal!.addEventListener('abort', this.ownerAbort, { once: true });
    return new Promise((resolve, reject) => {
      const snapshot = AsyncLocalStorage.snapshot();
      const abort = () => this.dispose(failure('RISU_NATIVE_ABORTED'));
      this.current = {
        resolve: (value) => snapshot(resolve, value),
        reject: (error) => snapshot(reject, error),
        host: (method, args, signal) => snapshot(host, method, args, signal),
        signal: options.signal,
        abort,
        controller: new AbortController(),
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      this.watch(60_000);
      try {
        if (!this.worker) {
          const compiled = new URL('./risu-lua-worker.js', import.meta.url);
          const file = existsSync(compiled)
            ? compiled
            : new URL('./risu-lua-worker.ts', import.meta.url);
          this.worker = new Worker(file, {
            execArgv: file.pathname.endsWith('.ts') ? ['--experimental-strip-types'] : undefined,
            env: {},
            workerData: {
              source: this.source,
              inputJSON: json({ state: {}, input }, true),
              historyJSON: json(history, true),
              limits: NATIVE_LUA_LIMITS,
              hostErrorCodes: ['RISU_NATIVE_HOST_UNAVAILABLE'],
            } satisfies NativeLuaWorkerInput,
            resourceLimits: {
              maxOldGenerationSizeMb: 192,
              maxYoungGenerationSizeMb: 32,
              stackSizeMb: 2,
            },
          });
          this.worker.on('message', (value: NativeLuaWorkerMessage) => this.message(value));
          this.worker.once('error', () => this.dispose(failure('RISU_NATIVE_WORKER_FAILED')));
          this.worker.once('exit', () => this.dispose(failure('RISU_NATIVE_WORKER_EXIT')));
        } else {
          if (this.waitingId === undefined) throw failure('RISU_NATIVE_WORKER_PROTOCOL');
          this.worker.ref();
          this.worker.postMessage({
            type: 'host-result',
            id: this.waitingId,
            ok: true,
            json: json(input, true),
            historyJSON: json(history, true),
            resetBudget: true,
          } satisfies NativeLuaHostReply);
          this.waitingId = undefined;
        }
      } catch (error) {
        this.dispose(error);
      }
    });
  }
}

export function disposeNativeRisuSession(key: string, owner?: object) {
  const session = sessions.get(key);
  if (session && (owner === undefined || session.owner === owner)) session.dispose();
}
export function disposeAllNativeRisuSessions() {
  for (const session of sessions.values()) session.dispose();
}
export function disposeNativeRisuChatSessions(chatId: string) {
  for (const [key, session] of sessions) if (key.startsWith(`native:${chatId}:`)) session.dispose();
}

export async function runNativeRisuLua(
  source: string,
  input: unknown,
  history: unknown,
  options: Options,
  host: Host
): Promise<unknown> {
  if (Buffer.byteLength(source) > NATIVE_LUA_LIMITS.sourceBytes)
    throw failure('RISU_NATIVE_SOURCE_LIMIT');
  const fingerprint = createHash('sha256').update(source).digest('hex');
  const key = options.sessionKey;
  const run = async () => {
    await acquireSlot(options.signal);
    try {
      if (options.signal?.aborted) throw failure('RISU_NATIVE_ABORTED');
      let session = key ? sessions.get(key) : undefined;
      if (session && session.fingerprint !== fingerprint) {
        session.dispose();
        session = undefined;
      }
      if (!session) {
        if (sessions.size >= MAX_SESSIONS) {
          const idle = [...sessions.values()].find((candidate) => !candidate.current);
          if (!idle) throw failure('RISU_NATIVE_BUSY');
          idle.dispose();
        }
        session = new Session(source, fingerprint, key);
        if (key) sessions.set(key, session);
      }
      return await session.invoke(input, history, options, host);
    } finally {
      releaseSlot();
    }
  };
  if (!key) return run();
  if (key.length > 1000) throw failure('RISU_NATIVE_SESSION_KEY');
  if (queued >= 256) throw failure('RISU_NATIVE_BUSY');
  queued++;
  const previous = queues.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(run);
  queues.set(key, operation);
  try {
    return await operation;
  } finally {
    queued--;
    if (queues.get(key) === operation) queues.delete(key);
  }
}
