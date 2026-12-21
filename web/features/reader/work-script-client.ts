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

export type WorkViewRenderPriority = 'stage' | 'visible' | 'background';

const PRIORITY_RANK: Record<WorkViewRenderPriority, number> = {
  stage: 3,
  visible: 2,
  background: 1,
};

type QueuedRequest = {
  id: number;
  cacheKey: string;
  priority: number;
  surfaceKeys: Set<string>;
  message: WorkScriptWorkerRenderRequest;
  resolve: (result: WorkScriptWorkerRenderResult) => void;
};

type ActiveRequest = {
  id: number;
  resolve: (result: WorkScriptWorkerRenderResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

let sharedWorker: Worker | null = null;
let workerInitialized = false;
let nextRequestId = 1;
let activeRequest: ActiveRequest | null = null;
const dispatchQueue: QueuedRequest[] = [];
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

function terminateWorker(): void {
  workerInitialized = false;
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {}
    sharedWorker = null;
  }
}

function resetWorker(reasonCode: string, reasonMessage: string): void {
  terminateWorker();
  if (activeRequest) {
    const current = activeRequest;
    activeRequest = null;
    clearTimeout(current.timer);
    current.resolve({
      ok: false,
      code: reasonCode,
      message: reasonMessage,
      logs: [],
      elapsedMs: WORKER_RENDER_TIMEOUT_MS,
    });
  }
  while (dispatchQueue.length > 0) {
    const queued = dispatchQueue.shift()!;
    queued.resolve({
      ok: false,
      code: reasonCode,
      message: reasonMessage,
      logs: [],
      elapsedMs: 0,
    });
  }
}

function takeNextQueuedRequest(): QueuedRequest | undefined {
  if (dispatchQueue.length === 0) return undefined;
  let bestIdx = 0;
  let best = dispatchQueue[0]!;
  for (let i = 1; i < dispatchQueue.length; i++) {
    const candidate = dispatchQueue[i]!;
    if (
      candidate.priority > best.priority ||
      (candidate.priority === best.priority && candidate.id < best.id)
    ) {
      bestIdx = i;
      best = candidate;
    }
  }
  dispatchQueue.splice(bestIdx, 1);
  return best;
}

function supersedeQueuedSurfaceRequests(surfaceKey: string, nextCacheKey: string): void {
  for (let i = dispatchQueue.length - 1; i >= 0; i--) {
    const queued = dispatchQueue[i]!;
    if (queued.cacheKey === nextCacheKey) continue;
    if (!queued.surfaceKeys.delete(surfaceKey)) continue;
    if (queued.surfaceKeys.size === 0) {
      dispatchQueue.splice(i, 1);
      queued.resolve({
        ok: false,
        code: 'REQUEST_SUPERSEDED',
        message: 'Superseded by a newer render request for this view surface',
        logs: [],
        elapsedMs: 0,
      });
    }
  }
}

function pumpQueue(): void {
  if (activeRequest !== null || dispatchQueue.length === 0) return;
  const worker = getOrCreateWorker();
  if (!worker) {
    while (dispatchQueue.length > 0) {
      const queued = dispatchQueue.shift()!;
      queued.resolve({
        ok: false,
        code: 'WORKER_UNAVAILABLE',
        message: 'Web Worker is unavailable in this environment',
        logs: [],
        elapsedMs: 0,
      });
    }
    return;
  }
  const next = takeNextQueuedRequest()!;
  const timeoutMs = workerInitialized ? WORKER_RENDER_TIMEOUT_MS : WORKER_INIT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (activeRequest?.id !== next.id) return;
    activeRequest = null;
    terminateWorker();
    next.resolve({
      ok: false,
      code: 'SCRIPT_TIMEOUT',
      message: 'renderView exceeded browser worker timeout',
      logs: [],
      elapsedMs: timeoutMs,
    });
    pumpQueue();
  }, timeoutMs);
  activeRequest = { id: next.id, resolve: next.resolve, timer };
  worker.postMessage(next.message);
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
    if (!activeRequest || activeRequest.id !== data.id) return;
    const current = activeRequest;
    activeRequest = null;
    clearTimeout(current.timer);
    current.resolve(data.result);
    pumpQueue();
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

export function resetWorkScriptClient(): void {
  resetWorker('WORKER_RESET', 'Script worker client was reset');
  inFlightByKey.clear();
  renderCache.clear();
  nextRequestId = 1;
}

export async function renderWorkViewInWorker(params: {
  bundle: ReaderWorkScriptBundle;
  payload: ScriptRenderViewPayload;
  disableBotAssets: boolean;
  cacheKey?: string;
  priority?: WorkViewRenderPriority;
  surfaceKey?: string;
}): Promise<WorkScriptWorkerRenderResult> {
  const key =
    params.cacheKey ??
    buildRenderViewCacheKey(params.bundle.digest, params.payload, params.disableBotAssets);
  const priorityName: WorkViewRenderPriority =
    params.priority ?? (params.payload.placement === 'stage' ? 'stage' : 'visible');
  const priorityRank = PRIORITY_RANK[priorityName];

  if (params.surfaceKey) {
    supersedeQueuedSurfaceRequests(params.surfaceKey, key);
  }

  const cached = cacheGet(key);
  if (cached) return cached;

  const existing = inFlightByKey.get(key);
  if (existing) {
    const queued = dispatchQueue.find((item) => item.cacheKey === key);
    if (queued) {
      if (priorityRank > queued.priority) queued.priority = priorityRank;
      if (params.surfaceKey) queued.surfaceKeys.add(params.surfaceKey);
    }
    return existing;
  }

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
  const surfaceKeys = new Set<string>();
  if (params.surfaceKey) surfaceKeys.add(params.surfaceKey);
  const promise = new Promise<WorkScriptWorkerRenderResult>((resolve) => {
    const message: WorkScriptWorkerRenderRequest = {
      id,
      kind: 'renderView',
      bundle: params.bundle,
      payload: params.payload,
      disableBotAssets: params.disableBotAssets,
    };
    dispatchQueue.push({
      id,
      cacheKey: key,
      priority: priorityRank,
      surfaceKeys,
      message,
      resolve,
    });
    pumpQueue();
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
