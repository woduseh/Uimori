import { Worker } from 'node:worker_threads';
import { nativeRisuEntropyMarker } from './risu-native-entropy.js';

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

const bootstrap = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
${typeScriptSourceHooks}
const entropy = Symbol.for('uimori.native-risu.entropy');
import(workerData.module).then(module => {
  const run = async input => {
    try {
      globalThis[entropy] = false;
      const result = await module[workerData.method](input);
      parentPort.postMessage({ ok: true, result, entropyUsed: globalThis[entropy] === true });
    } catch (error) {
      parentPort.postMessage({ ok: false, code: String(error.message || error) });
    }
  };
  if (workerData.session) parentPort.on('message', run);
  else void run(workerData.input);
}).catch(error => parentPort.postMessage({ ok: false, code: String(error.message || error) }));
`;

const pooledBootstrap = String.raw`
const { parentPort } = require('node:worker_threads');
${typeScriptSourceHooks}
const entropy = Symbol.for('uimori.native-risu.entropy');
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
    const result = await mod[task.method](task.input);
    parentPort.postMessage({ ok: true, result, entropyUsed: globalThis[entropy] === true });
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

function startWorker(module: URL, method: string, input: unknown, session = false) {
  return new Worker(bootstrap, {
    eval: true,
    env: {},
    execArgv: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'],
    workerData: { module: module.href, method, input, session },
    resourceLimits: WORKER_RESOURCE_LIMITS,
  });
}

function startPooledWorker() {
  return new Worker(pooledBootstrap, {
    eval: true,
    env: {},
    execArgv: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'],
    resourceLimits: WORKER_RESOURCE_LIMITS,
  });
}

let idleWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let disposingIdle = false;

function clearIdleTimer() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function parkIdleWorker(worker: Worker) {
  if (disposingIdle || idleWorker) {
    void worker.terminate().catch(() => {});
    return;
  }
  idleWorker = worker;
  worker.unref();
  worker.once('exit', () => {
    if (idleWorker !== worker) return;
    idleWorker = null;
    clearIdleTimer();
  });
  worker.once('error', () => {
    if (idleWorker !== worker) return;
    idleWorker = null;
    clearIdleTimer();
    void worker.terminate().catch(() => {});
  });
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (idleWorker !== worker) return;
    idleWorker = null;
    void worker.terminate().catch(() => {});
  }, IDLE_WORKER_TTL_MS);
  idleTimer.unref();
}

function acquirePooledWorker(): Worker {
  if (idleWorker) {
    const reused = idleWorker;
    idleWorker = null;
    clearIdleTimer();
    reused.removeAllListeners('exit');
    reused.removeAllListeners('error');
    reused.ref();
    return reused;
  }
  return startPooledWorker();
}

export async function disposeIdleNativeRisuWorkers(): Promise<void> {
  disposingIdle = true;
  clearIdleTimer();
  const current = idleWorker;
  idleWorker = null;
  try {
    if (current) await current.terminate();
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
    }) => {
      if (message.entropyUsed) markEntropy();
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
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const stop = (error: Error): Promise<void> => {
    stopped ??= error;
    signal?.removeEventListener('abort', abort);
    const current = pending;
    pending = undefined;
    if (current) clearTimeout(current.timer);
    closing ??= worker ? worker.terminate().then(() => {}) : Promise.resolve();
    if (current) void closing.then(() => current.reject(stopped!), current.reject);
    return closing;
  };
  const fail = (error: Error) => {
    void stop(error).catch(() => {});
  };
  const abort = () => fail(new Error('CANCELLED'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return {
    run(input: Input): Promise<Result> {
      if (stopped) return Promise.reject(stopped);
      if (pending) return Promise.reject(new Error('RISU_NATIVE_WORKER_BUSY'));
      const markEntropy = nativeRisuEntropyMarker();
      return new Promise<Result>((resolve, reject) => {
        pending = {
          resolve,
          reject,
          markEntropy,
          timer: setTimeout(() => fail(new Error('RISU_NATIVE_TIMEOUT')), timeoutMs),
        };
        try {
          if (!worker) {
            worker = startWorker(module, method, undefined, true);
            worker.on('message', (message) => {
              const current = pending;
              if (!current || stopped) return;
              if (message.entropyUsed) current.markEntropy();
              if (!message.ok) return fail(new Error(message.code));
              pending = undefined;
              clearTimeout(current.timer);
              current.resolve(message.result);
            });
            worker.once('error', (error) =>
              fail(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'))
            );
            worker.once('exit', () => {
              if (!stopped) fail(new Error('RISU_NATIVE_WORKER_EXIT'));
            });
          }
          worker.postMessage(input);
        } catch (error) {
          fail(error instanceof Error ? error : new Error('RISU_NATIVE_WORKER_FAILED'));
        }
      });
    },
    close: () => stop(new Error('RISU_NATIVE_WORKER_CLOSED')),
  };
}
