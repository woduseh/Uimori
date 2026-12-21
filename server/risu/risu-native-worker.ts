import { Worker } from 'node:worker_threads';
import type { ViewportDependency } from '#contracts';
import { nativeRisuEntropyMarker } from './risu-native-entropy.js';
import {
  isViewportDependency,
  nativeRisuViewportDependencyMarker,
} from './risu-native-viewport.js';

export const typeScriptSourceHooks = String.raw`
const { registerHooks } = require('node:module');
const { existsSync } = require('node:fs');
const { fileURLToPath } = require('node:url');
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('#')) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const missing = error?.code === 'ERR_MODULE_NOT_FOUND' ? error.url : undefined;
      if (typeof missing !== 'string' || !missing.startsWith('file:') || !missing.endsWith('.js'))
        throw error;
      const source = missing.slice(0, -3) + '.ts';
      if (!existsSync(fileURLToPath(source))) throw error;
      return nextResolve(source, context);
    }
  }
  if ((specifier.startsWith('.') || specifier.startsWith('file:')) && specifier.endsWith('.js')) {
    const url = new URL(specifier, context.parentURL);
    if (!existsSync(fileURLToPath(url))) return nextResolve(url.href.slice(0, -3) + '.ts', context);
  }
  return nextResolve(specifier, context);
}});
`;

const pooledBootstrap = String.raw`
const { parentPort } = require('node:worker_threads');
${typeScriptSourceHooks}
const entropy = Symbol.for('uimori.native-risu.entropy');
const viewportDependency = Symbol.for('uimori.native-risu.viewportDependency');
const modules = new Map();
const loadModule = href => {
  let cached = modules.get(href);
  if (!cached) {
    cached = import(href).catch(error => {
      modules.delete(href);
      throw error;
    });
    modules.set(href, cached);
  }
  return cached;
};
parentPort.on('message', async task => {
  try {
    const mod = await loadModule(task.module);
    globalThis[entropy] = false;
    globalThis[viewportDependency] = 'none';
    const result = await mod[task.method](task.input);
    parentPort.postMessage({
      ok: true,
      result,
      entropyUsed: globalThis[entropy] === true,
      viewportDependency: globalThis[viewportDependency] ?? 'none',
    });
  } catch (error) {
    parentPort.postMessage({ ok: false, code: String(error?.message || error) });
  }
});
`;

const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 96,
  maxYoungGenerationSizeMb: 16,
  stackSizeMb: 4,
};
const IDLE_WORKER_TTL_MS = 30_000;
const MAX_IDLE_WORKERS = 3;

function startPooledWorker() {
  return new Worker(pooledBootstrap, {
    eval: true,
    env: {},
    execArgv: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'],
    resourceLimits: WORKER_RESOURCE_LIMITS,
  });
}

type IdleEntry = {
  worker: Worker;
  timer: ReturnType<typeof setTimeout>;
  onExit: () => void;
  onError: () => void;
};

const idleWorkers: IdleEntry[] = [];
let disposingIdle = false;

function detachIdleEntry(entry: IdleEntry) {
  const index = idleWorkers.indexOf(entry);
  if (index >= 0) idleWorkers.splice(index, 1);
  clearTimeout(entry.timer);
  entry.worker.off('exit', entry.onExit);
  entry.worker.off('error', entry.onError);
}

function parkIdleWorker(worker: Worker) {
  if (disposingIdle || idleWorkers.length >= MAX_IDLE_WORKERS) {
    void worker.terminate().catch(() => {});
    return;
  }
  worker.unref();
  const entry: IdleEntry = {
    worker,
    timer: setTimeout(() => {
      detachIdleEntry(entry);
      void worker.terminate().catch(() => {});
    }, IDLE_WORKER_TTL_MS),
    onExit: () => detachIdleEntry(entry),
    onError: () => {
      detachIdleEntry(entry);
      void worker.terminate().catch(() => {});
    },
  };
  entry.timer.unref();
  worker.once('exit', entry.onExit);
  worker.once('error', entry.onError);
  idleWorkers.push(entry);
}

function acquirePooledWorker(): Worker {
  const entry = idleWorkers.pop();
  if (entry) {
    detachIdleEntry(entry);
    entry.worker.ref();
    return entry.worker;
  }
  return startPooledWorker();
}

export async function disposeIdleNativeRisuWorkers(): Promise<void> {
  disposingIdle = true;
  const entries = idleWorkers.splice(0);
  try {
    await Promise.allSettled(
      entries.map((entry) => {
        clearTimeout(entry.timer);
        entry.worker.off('exit', entry.onExit);
        entry.worker.off('error', entry.onError);
        return entry.worker.terminate();
      })
    );
  } finally {
    disposingIdle = false;
  }
}

export function runNativeRisuWorker<T>(
  module: URL,
  method: string,
  input: unknown,
  timeoutMs = 3000,
  signal?: AbortSignal
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 15_000)
    throw new Error('RISU_NATIVE_TIMEOUT_INVALID');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('CANCELLED'));
    const markEntropy = nativeRisuEntropyMarker();
    const markViewportDependency = nativeRisuViewportDependencyMarker();
    const worker = acquirePooledWorker();
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const failAndTerminate = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().then(() => reject(error), reject);
    };
    const completeAndPark = (error?: Error, result?: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      parkIdleWorker(worker);
      if (error) reject(error);
      else resolve(result!);
    };
    const onMessage = (message: {
      ok?: boolean;
      result?: T;
      code?: string;
      entropyUsed?: boolean;
      viewportDependency?: ViewportDependency;
    }) => {
      if (message.entropyUsed) markEntropy();
      if (isViewportDependency(message.viewportDependency))
        markViewportDependency(message.viewportDependency);
      if (message.ok) completeAndPark(undefined, message.result);
      else completeAndPark(new Error(message.code));
    };
    const onError = (error: unknown) =>
      failAndTerminate(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'));
    const onExit = () => {
      if (!settled) failAndTerminate(new Error('RISU_NATIVE_WORKER_EXIT'));
    };
    const timer = setTimeout(() => failAndTerminate(new Error('RISU_NATIVE_TIMEOUT')), timeoutMs);
    const abort = () => failAndTerminate(new Error('CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    try {
      worker.postMessage({ module: module.href, method, input });
    } catch (error) {
      failAndTerminate(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'));
    }
  });
}

export function createNativeRisuWorkerSession<Input, Result>(
  module: URL,
  method: string,
  timeoutMs = 3000,
  signal?: AbortSignal
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 15_000)
    throw new Error('RISU_NATIVE_TIMEOUT_INVALID');
  let worker: Worker | undefined;
  let stopped: Error | undefined;
  let closing: Promise<void> | undefined;
  let pending:
    | {
        resolve: (result: Result) => void;
        reject: (error: Error) => void;
        markEntropy: () => void;
        markViewportDependency: (dependency: ViewportDependency) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const onMessage = (message: {
    ok?: boolean;
    result?: Result;
    code?: string;
    entropyUsed?: boolean;
    viewportDependency?: ViewportDependency;
  }) => {
    const current = pending;
    if (!current || stopped) return;
    if (message.entropyUsed) current.markEntropy();
    if (isViewportDependency(message.viewportDependency))
      current.markViewportDependency(message.viewportDependency);
    if (!message.ok) return fail(new Error(message.code));
    pending = undefined;
    clearTimeout(current.timer);
    current.resolve(message.result!);
  };
  const onError = (error: unknown) =>
    fail(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'));
  const onExit = () => {
    if (!stopped) fail(new Error('RISU_NATIVE_WORKER_EXIT'));
  };
  const detachListeners = (target: Worker) => {
    target.off('message', onMessage);
    target.off('error', onError);
    target.off('exit', onExit);
  };
  const stop = (error: Error, reusable = false): Promise<void> => {
    stopped ??= error;
    signal?.removeEventListener('abort', abort);
    const current = pending;
    pending = undefined;
    if (current) clearTimeout(current.timer);
    const target = worker;
    worker = undefined;
    if (target) detachListeners(target);
    if (!closing) {
      if (target && reusable && !current) {
        parkIdleWorker(target);
        closing = Promise.resolve();
      } else {
        closing = target ? target.terminate().then(() => {}) : Promise.resolve();
      }
    }
    if (current) void closing.then(() => current.reject(stopped!), current.reject);
    return closing;
  };
  const fail = (error: Error) => {
    void stop(error, false).catch(() => {});
  };
  const abort = () => fail(new Error('CANCELLED'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return {
    run(input: Input): Promise<Result> {
      if (stopped) return Promise.reject(stopped);
      if (pending) return Promise.reject(new Error('RISU_NATIVE_WORKER_BUSY'));
      const markEntropy = nativeRisuEntropyMarker();
      const markViewportDependency = nativeRisuViewportDependencyMarker();
      return new Promise<Result>((resolve, reject) => {
        pending = {
          resolve,
          reject,
          markEntropy,
          markViewportDependency,
          timer: setTimeout(() => fail(new Error('RISU_NATIVE_TIMEOUT')), timeoutMs),
        };
        try {
          if (!worker) {
            worker = acquirePooledWorker();
            worker.on('message', onMessage);
            worker.once('error', onError);
            worker.once('exit', onExit);
          }
          worker.postMessage({ module: module.href, method, input });
        } catch (error) {
          fail(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'));
        }
      });
    },
    close: () => stop(new Error('RISU_NATIVE_WORKER_CLOSED'), true),
  };
}
