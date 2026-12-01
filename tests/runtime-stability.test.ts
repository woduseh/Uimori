import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../server/store.js';
import { executeDbQuery } from '../server/db/db-query.js';
import { CodexRuntime } from '../server/providers/codex-runtime.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { removeIllustration } from '../server/illustration/illustrations.js';
import { createHash } from 'node:crypto';

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-wave1-'));
  dirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { dir, dbPath, store };
}

describe('Wave 1 runtime stability fixes', () => {
  it('executeDbQuery supports COUNT(*) over single-table views, exposes effective_usd, and does not lock process hard_heap_limit', () => {
    const { dbPath, store } = createTempStore();
    const beforeLimit = Number(
      (store.db.prepare('PRAGMA hard_heap_limit').get() as { hard_heap_limit: number })
        .hard_heap_limit
    );
    const countResult = executeDbQuery(dbPath, {
      sql: 'SELECT COUNT(*) AS n FROM agent_outline',
    }) as { rows: { n: bigint | number }[] };
    expect(Number(countResult.rows[0]?.n)).toBe(0);
    expect(() =>
      executeDbQuery(dbPath, { sql: 'SELECT COUNT(*) AS n FROM outline_nodes' })
    ).toThrow(/not authorized/i);

    const usageResult = executeDbQuery(dbPath, {
      sql: 'SELECT effective_usd, estimated_usd, estimate_status FROM agent_usage LIMIT 5',
    }) as { rows: unknown[] };
    expect(Array.isArray(usageResult.rows)).toBe(true);

    const probe = new DatabaseSync(':memory:');
    try {
      const afterLimit = Number(
        (probe.prepare('PRAGMA hard_heap_limit').get() as { hard_heap_limit: number })
          .hard_heap_limit
      );
      expect(afterLimit).toBe(beforeLimit);
    } finally {
      probe.close();
    }
  });

  it('Store.transaction defers changed() notifications until commit and drops them on rollback', () => {
    const { store } = createTempStore();
    const seen: (string | null)[] = [];
    store.observeChanges((chatId) => seen.push(chatId));

    expect(() =>
      store.transaction(() => {
        store.changed('chat-rolled-back');
        throw new Error('force rollback');
      })
    ).toThrow('force rollback');
    expect(seen).toEqual([]);

    store.transaction(() => {
      store.changed('chat-committed');
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(['chat-committed']);
  });

  it('removeIllustration queues deleted illustration_images hashes for cleanup', () => {
    const { store } = createTempStore();
    const now = new Date().toISOString();
    const chatId = 'chat-ill-cleanup-1';
    store.db
      .prepare(
        `INSERT INTO chats(id,title,created_at,head_revision,settings,settings_revision)
         VALUES(?,'Illustration cleanup chat',?,NULL,'{}',1)`
      )
      .run(chatId, now);
    const runId = 'run-ill-cleanup-1';
    const sourceId = 'src-ill-cleanup-1';
    const sourceHash = createHash('sha256').update('A glowing lantern.').digest('hex');
    store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,request,status,snapshot,request_key,command,created_at,updated_at)
         VALUES(?,?,NULL,'Draw a lantern','completed','{}','req-key-1','{}',?,?)`
      )
      .run(runId, chatId, now, now);
    store.db
      .prepare(
        `INSERT INTO sources(id,chat_id,parent_revision,run_id,text,hash,created_at)
         VALUES(?,?,NULL,?,'A glowing lantern.',?,?)`
      )
      .run(sourceId, chatId, runId, sourceHash, now);
    const bytes = Buffer.from('synthetic-webp-bytes');
    const hash = createHash('sha256').update(bytes).digest('hex');
    storeImage(store.db, { hash, mime: 'image/webp', bytes });

    const jobId = 'ill-job-cleanup-1';
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,attempt,input,created_at,updated_at)
         VALUES(?,?,?,?,?,'completed',1,?,?,?)`
      )
      .run(
        jobId,
        chatId,
        sourceId,
        sourceHash,
        'manual',
        JSON.stringify({ task: 'render', generator: 'novelai' }),
        now,
        now
      );
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,0,'image/webp',?,'{}',?)`
      )
      .run('ill-img-1', jobId, chatId, hash, now);

    let cleanupRequested = false;
    store.observeImageCleanup(() => {
      cleanupRequested = true;
    });
    removeIllustration(store, jobId, { schedulePlacement: false });

    expect(cleanupRequested).toBe(true);
    const queued = store.db
      .prepare('SELECT hash FROM image_cleanup_candidates WHERE hash=?')
      .get(hash);
    expect(queued).toEqual({ hash });
  });

  it('CodexRuntime.pruneStaleSessions removes old session logs while preserving auth.json and recent files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-codex-prune-'));
    dirs.push(dir);
    const dbPath = join(dir, 'app.sqlite');
    const codexHome = `${dbPath}.codex`;
    const oldDir = join(codexHome, 'sessions', '2026', '01');
    const recentDir = join(codexHome, 'sessions', '2026', '12');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(recentDir, { recursive: true });

    const authFile = join(codexHome, 'auth.json');
    const oldSession = join(oldDir, 'rollout-old.jsonl');
    const recentSession = join(recentDir, 'rollout-new.jsonl');
    writeFileSync(authFile, '{"token":"keep"}');
    writeFileSync(oldSession, '{}');
    writeFileSync(recentSession, '{}');

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldSession, tenDaysAgo, tenDaysAgo);
    utimesSync(authFile, tenDaysAgo, tenDaysAgo);

    const runtime = new CodexRuntime(dbPath, { enabled: false });
    await runtime.pruneStaleSessions(7 * 24 * 60 * 60 * 1000);
    await runtime.close();

    expect(existsSync(authFile)).toBe(true);
    expect(existsSync(recentSession)).toBe(true);
    expect(existsSync(oldSession)).toBe(false);
    expect(existsSync(oldDir)).toBe(false);
  });
});
