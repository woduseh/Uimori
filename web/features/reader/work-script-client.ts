import type {
  ReaderWorkScriptBundle,
  ScriptRenderViewPayload,
} from '../../../core/work-script-types.js';
import type {
  WorkScriptWorkerRenderRequest,
  WorkScriptWorkerRenderResult,
  WorkScriptWorkerResponse,
} from './work-script-worker.js';

const WORKER_INIT_TIMEOUT_MS = 10_000;
const WORKER_RENDER_TIMEOUT_MS = 2500;
const RENDER_CACHE_MAX_ENTRIES = 128;

type PendingRequest = {
  resolve: (result: WorkScriptWorkerRenderResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

let sharedWorker: Worker | null = null;
let workerInitialized = false;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();
const inFlightByKey = new Map<string, Promise<WorkScriptWorkerRenderResult>>();
const renderCache = new Map<string, WorkScriptWorkerRenderResult>();

function hashKeyString(value: string): string {
  // Dual 32-bit FNV-1a digest keeps cache keys bounded while incorporating full payload contents.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${value.length.toString(36)}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function cacheGet(key: string): WorkScriptWorkerRenderResult | undefined {
  const hit = renderCache.get(key);
  if (!hit) return undefined;
  renderCache.delete(key);
  renderCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: WorkScriptWorkerRenderResult): void {
  if (renderCache.has(key)) renderCache.delete(key);
  if (renderCache.size >= RENDER_CACHE_MAX_ENTRIES) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  renderCache.set(key, value);
}

function resetWorker(reasonCode: string, reasonMessage: string): void {
  workerInitialized = false;
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {}
    sharedWorker = null;
  }
  for (const [id, entry] of pending.entries()) {
    clearTimeout(entry.timer);
    entry.resolve({
      ok: false,
      code: reasonCode,
      message: reasonMessage,
      logs: [],
      elapsedMs: WORKER_RENDER_TIMEOUT_MS,
    });
    pending.delete(id);
  }
}

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;
  const worker = new Worker(new URL('./work-script-worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (event: MessageEvent<WorkScriptWorkerResponse>) => {
    const data = event.data;
    if (!data || typeof data.id !== 'number') return;
    workerInitialized = true;
    const entry = pending.get(data.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(data.id);
    entry.resolve(data.result);
  };
  worker.onerror = (event) => {
    resetWorker('WORKER_ERROR', event.message || 'Script worker encountered an error');
  };
  sharedWorker = worker;
  return worker;
}

export function buildRenderViewCacheKey(
  bundleDigest: string,
  payload: ScriptRenderViewPayload,
  disableBotAssets: boolean
): string {
  const raw = JSON.stringify([
    bundleDigest,
    disableBotAssets ? 1 : 0,
    payload.tag,
    payload.placement,
    payload.props,
    payload.slots,
    payload.state,
    payload.controls,
    payload.meta,
    payload.imageAliases,
    payload.images,
    payload.entities,
    payload.sceneText ?? '',
    payload.recentScenes ?? [],
  ]);
  return hashKeyString(raw);
}

export function readCachedWorkViewRender(
  cacheKey: string
): WorkScriptWorkerRenderResult | undefined {
  return cacheGet(cacheKey);
}

export async function renderWorkViewInWorker(params: {
  bundle: ReaderWorkScriptBundle;
  payload: ScriptRenderViewPayload;
  disableBotAssets: boolean;
  cacheKey?: string;
}): Promise<WorkScriptWorkerRenderResult> {
  const key =
    params.cacheKey ??
    buildRenderViewCacheKey(params.bundle.digest, params.payload, params.disableBotAssets);
  const cached = cacheGet(key);
  if (cached) return cached;

  const existing = inFlightByKey.get(key);
  if (existing) return existing;

  const worker = getOrCreateWorker();
  if (!worker) {
    return {
      ok: false,
      code: 'WORKER_UNAVAILABLE',
      message: 'Web Worker is unavailable in this environment',
      logs: [],
      elapsedMs: 0,
    };
  }

  const id = nextRequestId++;
  const timeoutMs = workerInitialized ? WORKER_RENDER_TIMEOUT_MS : WORKER_INIT_TIMEOUT_MS;
  const promise = new Promise<WorkScriptWorkerRenderResult>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resetWorker('SCRIPT_TIMEOUT', 'renderView exceeded browser worker timeout');
      resolve({
        ok: false,
        code: 'SCRIPT_TIMEOUT',
        message: 'renderView exceeded browser worker timeout',
        logs: [],
        elapsedMs: timeoutMs,
      });
    }, timeoutMs);

    pending.set(id, { resolve, timer });
    const message: WorkScriptWorkerRenderRequest = {
      id,
      kind: 'renderView',
      bundle: params.bundle,
      payload: params.payload,
      disableBotAssets: params.disableBotAssets,
    };
    worker.postMessage(message);
  }).finally(() => {
    inFlightByKey.delete(key);
  });

  inFlightByKey.set(key, promise);
  const result = await promise;
  if (result.ok) {
    cacheSet(key, result);
  }
  return result;
}
