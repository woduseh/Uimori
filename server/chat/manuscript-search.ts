import { authoredOpeningSql } from './authored-opening.js';
import { Worker } from 'node:worker_threads';
import type { FastifyInstance } from 'fastify';
import type {
  ManuscriptSearchQuery,
  ManuscriptSearchResult,
  SearchIndexBatch,
} from '../../core/manuscript-search.js';
import { AppError } from '../app-errors.js';
import { personalWorkspaceEndpoints } from '#contracts';
import { type ManuscriptSearchInput, personalWorkspaceOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { foldSearchText } from './search-schema.js';
import type { Store } from '../store.js';

type PendingSearchJob = {
  id: number;
  operation: 'index' | 'search';
  query?: ManuscriptSearchQuery;
  signal?: AbortSignal;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

const MAX_PENDING_SEARCH_JOBS = 16;

export class ManuscriptSearch {
  private worker: Worker | null = null;
  private active: PendingSearchJob | null = null;
  private readonly queue: PendingSearchJob[] = [];
  private nextId = 1;
  private indexing: Promise<void> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly store: Store;
  private readonly writable: () => boolean;
  private checkedEditedRequests = false;
  constructor(store: Store, writable: () => boolean = () => true) {
    this.store = store;
    this.writable = writable;
  }
  private queueExistingRequestEdits() {
    if (this.checkedEditedRequests || this.closed || !this.writable()) return;
    // Earlier indexes contained only the original request. Rebuild just the affected entries once.
    this.store.transaction(() => {
      const db = this.store.db;
      if (
        db.prepare("INSERT OR IGNORE INTO app_metadata VALUES('search-edited-requests','1')").run()
          .changes
      )
        db.exec(`INSERT OR IGNORE INTO search_dirty_sources(source_id,revision)
          SELECT source_id,1 FROM scene_context WHERE request_text IS NOT NULL`);
    });
    this.checkedEditedRequests = true;
  }
  private spawnWorker(): Worker {
    if (this.worker) return this.worker;
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const worker = new Worker(new URL(`./manuscript-search-worker.${extension}`, import.meta.url), {
      workerData: {
        path: this.store.path,
        openingSql: authoredOpeningSql('r.snapshot'),
      },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.on('message', (message: { id?: number; result?: unknown; error?: string }) => {
      const current = this.active;
      if (!current || message.id !== current.id) return;
      this.active = null;
      this.settle(
        current,
        message.result,
        message.error
          ? message.error === 'SEARCH_CURSOR_STALE'
            ? new AppError(409, 'SEARCH_CURSOR_STALE')
            : new AppError(400, 'SEARCH_FAILED')
          : undefined
      );
      this.pump();
    });
    worker.once('error', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      const current = this.active;
      this.active = null;
      if (current) this.settle(current, undefined, new AppError(503, 'SEARCH_FAILED'));
      if (!this.closed) this.pump();
    });
    worker.once('exit', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      const current = this.active;
      this.active = null;
      if (current) this.settle(current, undefined, new AppError(503, 'SEARCH_INTERRUPTED'));
      if (!this.closed) this.pump();
    });
    this.worker = worker;
    return worker;
  }
  private terminateWorker(): Promise<number> | undefined {
    const worker = this.worker;
    this.worker = null;
    return worker?.terminate();
  }
  private async closeWorkerGracefully(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      worker.once('exit', () => {
        exited = true;
        resolve();
      });
    });
    try {
      worker.postMessage({ id: -1, operation: 'close' });
    } catch {
      await worker.terminate().catch(() => {});
      return;
    }
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 200);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (!exited) await worker.terminate().catch(() => {});
  }
  private settle(job: PendingSearchJob, value?: unknown, error?: Error) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timer);
    if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
    if (error) job.reject(error);
    else job.resolve(value);
  }
  private pump() {
    if (this.active || this.closed) return;
    while (this.queue.length) {
      const job = this.queue.shift()!;
      if (job.settled) continue;
      if (job.signal?.aborted) {
        this.settle(job, undefined, new AppError(408, 'SEARCH_TIMEOUT'));
        continue;
      }
      this.active = job;
      const worker = this.spawnWorker();
      worker.ref();
      job.timer = setTimeout(() => {
        if (this.active !== job) return;
        this.active = null;
        this.settle(job, undefined, new AppError(408, 'SEARCH_TIMEOUT'));
        void this.terminateWorker();
        this.pump();
      }, 8000);
      worker.postMessage({ id: job.id, operation: job.operation, query: job.query });
      return;
    }
    this.worker?.unref();
  }
  private work<T>(
    operation: 'index' | 'search',
    query?: ManuscriptSearchQuery,
    signal?: AbortSignal
  ): Promise<T> {
    if (this.closed || signal?.aborted)
      return Promise.reject(new AppError(503, 'SEARCH_INTERRUPTED'));
    if (this.queue.length + (this.active ? 1 : 0) >= MAX_PENDING_SEARCH_JOBS)
      return Promise.reject(new AppError(429, 'SEARCH_BUSY'));
    return new Promise<T>((resolve, reject) => {
      const job: PendingSearchJob = {
        id: this.nextId++,
        operation,
        query,
        signal,
        settled: false,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (signal) {
        job.onAbort = () => {
          if (this.active === job) {
            this.active = null;
            this.settle(job, undefined, new AppError(408, 'SEARCH_TIMEOUT'));
            void this.terminateWorker();
            this.pump();
          } else {
            const idx = this.queue.indexOf(job);
            if (idx >= 0) this.queue.splice(idx, 1);
            this.settle(job, undefined, new AppError(408, 'SEARCH_TIMEOUT'));
          }
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }
  async search(
    input: ManuscriptSearchInput,
    signal?: AbortSignal
  ): Promise<ManuscriptSearchResult> {
    this.queueExistingRequestEdits();
    const { scope, kinds, limit = 20 } = input;
    const chatId = scope === 'chat' ? input.chatId : undefined;
    const botId = scope === 'bot' ? input.botId : undefined;
    if (chatId) this.store.chat(chatId);
    if (botId) this.store.organization.bot(botId);
    return this.work(
      'search',
      {
        query: input.query.trim(),
        scope,
        chatId,
        botId,
        kinds,
        cursor: input.cursor ?? null,
        limit,
      },
      signal
    );
  }
  async refreshBatch(): Promise<void> {
    this.queueExistingRequestEdits();
    if (this.indexing) return this.indexing;
    if (
      this.closed ||
      !this.writable() ||
      !this.store.db.prepare('SELECT 1 FROM search_dirty_sources LIMIT 1').get()
    )
      return;
    this.indexing = (async () => {
      const batch = await this.work<SearchIndexBatch>('index');
      if (this.closed || !this.writable()) return;
      this.store.transaction(() => {
        const insert = this.store.db.prepare(
          "INSERT INTO search_documents(source_id,chat_id,kind,content_hash,text,search_text) VALUES(?,?,?,?,?,'')"
        );
        const indexTrigrams = this.store.db.prepare(
          'INSERT INTO search_trigrams(rowid,text) VALUES(?,?)'
        );
        for (const item of batch) {
          const pending = this.store.db
            .prepare('SELECT revision FROM search_dirty_sources WHERE source_id=?')
            .get(item.sourceId);
          if (!pending || Number(pending.revision) !== item.revision) continue;
          this.store.db
            .prepare('DELETE FROM search_documents WHERE source_id=?')
            .run(item.sourceId);
          for (const doc of item.documents)
            indexTrigrams.run(
              insert.run(doc.sourceId, doc.chatId, doc.kind, doc.contentHash, doc.text)
                .lastInsertRowid,
              foldSearchText(doc.text)
            );
          this.store.db
            .prepare('DELETE FROM search_dirty_sources WHERE source_id=?')
            .run(item.sourceId);
        }
      });
    })().finally(() => {
      this.indexing = null;
    });
    return this.indexing;
  }
  listen() {
    const tick = async () => {
      try {
        await this.refreshBatch();
      } catch {}
      if (!this.closed) {
        this.timer = setTimeout(() => void tick(), 1000);
        this.timer.unref();
      }
    };
    void tick();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    const active = this.active;
    this.active = null;
    if (active) this.settle(active, undefined, new AppError(503, 'SEARCH_INTERRUPTED'));
    while (this.queue.length) {
      this.settle(this.queue.shift()!, undefined, new AppError(503, 'SEARCH_INTERRUPTED'));
    }
    await Promise.allSettled([this.closeWorkerGracefully()]);
    await this.indexing?.catch(() => {});
  }
}
export function manuscriptSearchRoutes(app: FastifyInstance, service: ManuscriptSearch) {
  registerEndpoint(
    app,
    personalWorkspaceEndpoints.searchManuscripts,
    personalWorkspaceOperations.searchManuscripts,
    async (input, _request, reply) => {
      const controller = new AbortController();
      const abort = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', abort);
      try {
        return await service.search(input, controller.signal);
      } finally {
        reply.raw.removeListener('close', abort);
      }
    }
  );
}
