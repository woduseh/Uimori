import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { deleteExternalBlobs } from './blob-store.js';
import { resourceCheckpointKeyPrefix } from './resource-checkpoint-storage.js';
import type { ResourceKind } from '../../core/resource-editing.js';
import { imageDataHashes, planUnusedData, type UnusedDataPlan } from './unused-data-scan.js';
import type { Store } from '../store.js';

export { imageDataHashes };

export function queueImageCleanup(db: DatabaseSync, candidates: Iterable<string>): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO image_cleanup_candidates(hash) SELECT hash FROM image_blobs WHERE hash=? UNION SELECT hash FROM media_blobs WHERE hash=?'
  );
  for (const hash of candidates) insert.run(hash, hash);
}

const cleanupPending = (db: DatabaseSync) =>
  !!(
    db.prepare('SELECT 1 FROM image_cleanup_candidates LIMIT 1').get() ||
    db.prepare("SELECT 1 FROM app_metadata WHERE key='image-cleanup-needed'").get()
  );

const workActive = (db: DatabaseSync) =>
  ['runs', 'jobs', 'illustration_jobs', 'attempts', 'provider_connection_tests'].some(
    (table) =>
      !!db.prepare(`SELECT 1 FROM ${table} WHERE status IN ('queued','running') LIMIT 1`).get()
  );

function applyUnusedDataPlan(db: DatabaseSync, plan: UnusedDataPlan): string[] {
  for (const { kind, id } of plan.hidden) {
    if (kind === 'asset') db.prepare('DELETE FROM assets WHERE id=?').run(id);
    else
      db.prepare(
        `DELETE FROM ${kind === 'connection' || kind === 'model' ? 'provider_settings' : 'versions'} WHERE kind=? AND id=?`
      ).run(kind, id);
    db.prepare('DELETE FROM resource_undo_entries WHERE kind=? AND id=?').run(kind, id);
    if (
      kind === 'content' ||
      kind === 'prompt-preset' ||
      kind === 'prompt-workspace' ||
      kind === 'theme' ||
      kind === 'illustration-preset'
    ) {
      const cpPrefix = resourceCheckpointKeyPrefix(kind as ResourceKind, id);
      db.prepare('DELETE FROM app_metadata WHERE key >= ? AND key < ?').run(
        cpPrefix,
        `${cpPrefix}\uffff`
      );
    }
    db.prepare('DELETE FROM library_hidden WHERE kind=? AND id=?').run(kind, id);
  }
  if (plan.images.length) {
    db.prepare('DELETE FROM image_metadata WHERE hash IN (SELECT value FROM json_each(?))').run(
      JSON.stringify(plan.images)
    );
  }
  db.prepare('DELETE FROM image_blobs WHERE hash IN (SELECT value FROM json_each(?))').run(
    JSON.stringify(plan.images)
  );
  db.prepare('DELETE FROM media_blobs WHERE hash IN (SELECT value FROM json_each(?))').run(
    JSON.stringify(plan.images)
  );
  db.exec('DELETE FROM image_cleanup_candidates');
  db.prepare("DELETE FROM app_metadata WHERE key='image-cleanup-needed'").run();
  return plan.images;
}

function cleanupReady(db: DatabaseSync): boolean {
  if (
    !db.prepare('SELECT 1 FROM image_cleanup_candidates LIMIT 1').get() &&
    !db.prepare('SELECT 1 FROM library_hidden LIMIT 1').get()
  ) {
    db.prepare("DELETE FROM app_metadata WHERE key='image-cleanup-needed'").run();
    return false;
  }
  db.prepare("INSERT OR REPLACE INTO app_metadata VALUES('image-cleanup-needed','1')").run();
  return !workActive(db);
}

export function deferImageCleanup(
  db: DatabaseSync,
  candidates: Iterable<string> | null = []
): void {
  if (candidates === null)
    db.exec(
      'INSERT OR IGNORE INTO image_cleanup_candidates SELECT hash FROM image_blobs UNION SELECT hash FROM media_blobs'
    );
  else queueImageCleanup(db, candidates);
  if (
    db.prepare('SELECT 1 FROM image_cleanup_candidates LIMIT 1').get() ||
    db.prepare('SELECT 1 FROM library_hidden LIMIT 1').get()
  ) {
    db.prepare("INSERT OR REPLACE INTO app_metadata VALUES('image-cleanup-needed','1')").run();
  }
}

export function scheduleImageCleanup(
  store: Pick<Store, 'db' | 'requestImageCleanup'> & {
    scheduleBlobUnlink?: (hashes: Iterable<string>) => void;
  },
  candidates: Iterable<string> | null = []
): void {
  if (store.requestImageCleanup()) {
    deferImageCleanup(store.db, candidates);
    return;
  }
  const removed = pruneUnusedData(store.db, candidates);
  if (removed.length && store.db.isTransaction) {
    store.scheduleBlobUnlink?.(removed);
  }
}

export function pruneUnusedData(
  db: DatabaseSync,
  candidates: Iterable<string> | null = []
): string[] {
  if (candidates === null)
    db.exec(
      'INSERT OR IGNORE INTO image_cleanup_candidates SELECT hash FROM image_blobs UNION SELECT hash FROM media_blobs'
    );
  else queueImageCleanup(db, candidates);
  if (cleanupReady(db)) {
    const removed = applyUnusedDataPlan(db, planUnusedData(db));
    if (removed.length && !db.isTransaction) deleteExternalBlobs(db, removed);
    return removed;
  }
  return [];
}

export function flushPendingImageCleanup(db: DatabaseSync): void {
  if (cleanupPending(db)) pruneUnusedData(db);
}

export class PendingImageCleanup {
  private running: Promise<void> | null = null;
  private worker?: Worker;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private rejectScan?: (error: unknown) => void;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryCount = 0;
  private closed = false;
  private readonly store: Pick<Store, 'db' | 'path' | 'transaction' | 'scheduleBlobUnlink'>;
  constructor(store: Pick<Store, 'db' | 'path' | 'transaction' | 'scheduleBlobUnlink'>) {
    this.store = store;
  }
  private startWorker() {
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const worker = new Worker(new URL(`./unused-data-scan.${extension}`, import.meta.url), {
      workerData: { unusedDataPath: this.store.path },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const stopped = (error: unknown) => {
      if (this.worker !== worker) return;
      clearTimeout(this.idleTimer);
      this.worker = undefined;
      this.rejectScan?.(error);
      this.rejectScan = undefined;
    };
    worker.once('error', stopped);
    worker.once('exit', () => stopped(new Error('IMAGE_CLEANUP_SCAN_STOPPED')));
    return worker;
  }
  private plan(): Promise<UnusedDataPlan> {
    return new Promise((resolve, reject) => {
      clearTimeout(this.idleTimer);
      const worker = (this.worker ??= this.startWorker());
      // flush() serializes scans, so a worker can safely keep a warm undo cache
      // between edits without holding a SQLite read transaction open.
      this.rejectScan = reject;
      worker.ref();
      worker.once('message', (message: { plan?: UnusedDataPlan }) => {
        this.rejectScan = undefined;
        if (!this.closed) {
          worker.unref();
          this.idleTimer = setTimeout(() => {
            if (this.worker !== worker) return;
            this.worker = undefined;
            void worker.terminate();
          }, 5 * 60_000);
          this.idleTimer.unref();
        }
        if (message.plan) resolve(message.plan);
        else reject(new Error('IMAGE_CLEANUP_SCAN_FAILED'));
      });
      worker.postMessage('scan');
    });
  }
  private changes(): number {
    return Number(this.store.db.prepare('SELECT total_changes() AS n').get()!.n);
  }
  flush(): Promise<void> {
    const db = this.store.db;
    if (this.running) return this.running;
    if (this.closed || db.isTransaction || !cleanupPending(db) || !cleanupReady(db))
      return Promise.resolve();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const observed = this.changes();
    let conflicted = false;
    this.running = this.plan()
      .then((plan) => {
        if (this.closed) return;
        this.store.transaction(() => {
          if (this.changes() === observed) {
            const removed = applyUnusedDataPlan(db, plan);
            if (removed.length) this.store.scheduleBlobUnlink(removed);
            this.retryCount = 0;
          } else {
            conflicted = true;
          }
        });
      })
      .catch(() => {
        if (!this.closed) process.stderr.write('IMAGE_CLEANUP_DEFERRED\n');
      })
      .finally(() => {
        this.running = null;
        if (conflicted && !this.closed && this.retryCount < 3) {
          this.retryCount += 1;
          const delayMs = 2000 * this.retryCount;
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.flush();
          }, delayMs);
          this.retryTimer.unref();
        }
      });
    return this.running;
  }
  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    await this.worker?.terminate();
    await this.running?.catch(() => {});
  }
}
