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

type ReceiveRender = (result: WorkScriptWorkerRenderResult) => void;
type RenderJob = {
  key: string;
  message: WorkScriptWorkerRenderRequest;
  listeners: Set<ReceiveRender>;
};

let sharedWorker: Worker | null = null;
let workerInitialized = false;
let nextRequestId = 1;
let active: { job: RenderJob; timer: ReturnType<typeof setTimeout> } | null = null;
// Insertion order is the queue. Keep the active job here too so a second view
// can share it, even when the original view unmounts and quickly comes back.
const pending = new Map<string, RenderJob>();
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

function deliver(job: RenderJob, result: WorkScriptWorkerRenderResult) {
  pending.delete(job.key);
  if (result.ok) cacheSet(job.key, result);
  for (const receive of job.listeners) receive(result);
}

function resetWorker(code: string, message: string): void {
  terminateWorker();
  const current = active;
  if (current) clearTimeout(current.timer);
  active = null;
  for (const job of [...pending.values()]) {
    deliver(job, {
      ok: false,
      code,
      message,
      logs: [],
      elapsedMs: job === current?.job ? WORKER_RENDER_TIMEOUT_MS : 0,
    });
  }
}

function pumpQueue(): void {
  if (active) return;
  const job = pending.values().next().value;
  if (!job) return;
  const worker = getOrCreateWorker();
  if (!worker) {
    resetWorker('WORKER_UNAVAILABLE', 'Web Worker is unavailable in this environment');
    return;
  }
  const timeoutMs = workerInitialized ? WORKER_RENDER_TIMEOUT_MS : WORKER_INIT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (active?.job !== job) return;
    active = null;
    terminateWorker();
    deliver(job, {
      ok: false,
      code: 'SCRIPT_TIMEOUT',
      message: 'renderView exceeded browser worker timeout',
      logs: [],
      elapsedMs: timeoutMs,
    });
    pumpQueue();
  }, timeoutMs);
  active = { job, timer };
  worker.postMessage(job.message);
}

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;
  const worker = new Worker(new URL('./work-script-worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (event: MessageEvent<WorkScriptWorkerResponse>) => {
    const data = event.data;
    if (!data || !active || active.job.message.id !== data.id) return;
    workerInitialized = true;
    const { job, timer } = active;
    active = null;
    clearTimeout(timer);
    deliver(job, data.result);
    pumpQueue();
  };
  worker.onerror = (event) => {
    if (worker === sharedWorker)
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
  // renderView can read every part of the payload, including work and audio metadata.
  return hashKeyString(JSON.stringify([bundleDigest, disableBotAssets, payload]));
}

export function readCachedWorkViewRender(
  cacheKey: string
): WorkScriptWorkerRenderResult | undefined {
  return cacheGet(cacheKey);
}

export function subscribeWorkViewRender(
  params: {
    bundle: ReaderWorkScriptBundle;
    payload: ScriptRenderViewPayload;
    disableBotAssets: boolean;
    cacheKey?: string;
  },
  receive: ReceiveRender
): (() => void) | undefined {
  const { bundle, payload, disableBotAssets } = params;
  const key = params.cacheKey ?? buildRenderViewCacheKey(bundle.digest, payload, disableBotAssets);
  const cached = cacheGet(key);
  if (cached) {
    receive(cached);
    return;
  }
  let job = pending.get(key);
  if (!job) {
    job = {
      key,
      message: { id: nextRequestId++, kind: 'renderView', bundle, payload, disableBotAssets },
      listeners: new Set(),
    };
    pending.set(key, job);
  }
  job.listeners.add(receive);
  pumpQueue();
  return () => {
    job.listeners.delete(receive);
    if (!job.listeners.size && active?.job !== job && pending.get(key) === job) pending.delete(key);
  };
}
