import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import {
  deferImageCleanup,
  flushPendingImageCleanup,
  PendingImageCleanup,
  pruneUnusedData,
} from '../server/db/unused-data.js';
import { planUnusedData } from '../server/db/unused-data-scan.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { Store } from '../server/store.js';

const tempDirs: string[] = [];
const openStores: Store[] = [];

function createDiskStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-unused-data-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  openStores.push(store);
  return { store, dbPath };
}

function seedBlob(store: Store, label: string): string {
  const bytes = Buffer.from(`image-bytes:${label}:${randomUUID()}`);
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/png', bytes });
  store.db
    .prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)')
    .run(`image-meta:${hash}`, JSON.stringify({ width: 16, height: 16 }));
  return hash;
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('unused-data referenced image preservation and cleanup invariants', () => {
  test('preserves every referenced image across library, assets, runs, illustrations, themes, folders, sources, helper attachments, and undo while pruning unreferenced orphans', () => {
    const { store, dbPath } = createDiskStore();
    const now = new Date().toISOString();

    const orphanHash = seedBlob(store, 'orphan');
    const contentBlobHash = seedBlob(store, 'content-package-blob');
    const assetBlobHash = seedBlob(store, 'chat-asset-blob');
    const hiddenReferencedAssetHash = seedBlob(store, 'hidden-referenced-asset');
    const hiddenUnreferencedAssetHash = seedBlob(store, 'hidden-unreferenced-asset');
    const requestImageHash = seedBlob(store, 'request-image');
    const illustrationHash = seedBlob(store, 'illustration-image');
    const themeHash = seedBlob(store, 'theme-pref-image');
    const folderCoverHash = seedBlob(store, 'folder-cover');
    const sourceUrlHash = seedBlob(store, 'source-markdown-blob');
    const sourceEditHash = seedBlob(store, 'source-edit-blob');
    const helperAttachHash = seedBlob(store, 'helper-attachment');
    const undoHistoryHash = seedBlob(store, 'undo-history');

    // 1. Active library content referencing a package image blob + undo entry referencing an older blob
    const bot = store.product.content({
      kind: 'bot',
      title: 'Referenced Bot',
      description: 'desc',
      text: `Portrait: /api/package-image-blobs/${contentBlobHash}`,
      loading: 'pinned',
      relatedIds: [],
    });
    store.db
      .prepare(
        'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
      )
      .run(
        'content',
        bot.id,
        1,
        1,
        JSON.stringify({ text: `/api/package-image-blobs/${undoHistoryHash}` })
      );

    // 2. Chat with sources, source_edits, runs (requestImages), and assets (visible + referenced hidden + unreferenced hidden)
    const chat = store.createChat('Preservation Test Chat', { botId: bot.id });
    const runId = randomUUID();
    const sourceId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        runId,
        chat.id,
        null,
        'completed',
        'hello',
        JSON.stringify({ requestImages: [{ sha256: requestImageHash, name: 'ref.png' }] }),
        randomUUID(),
        '{}',
        now,
        now
      );

    const hiddenRefAssetId = randomUUID();
    const hiddenDropAssetId = randomUUID();
    const liveAssetId = randomUUID();
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run(
        liveAssetId,
        chat.id,
        JSON.stringify({ id: liveAssetId, hash: assetBlobHash }),
        assetBlobHash
      );
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run(
        hiddenRefAssetId,
        chat.id,
        JSON.stringify({ id: hiddenRefAssetId, hash: hiddenReferencedAssetHash }),
        hiddenReferencedAssetHash
      );
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run(
        hiddenDropAssetId,
        chat.id,
        JSON.stringify({ id: hiddenDropAssetId, hash: hiddenUnreferencedAssetHash }),
        hiddenUnreferencedAssetHash
      );
    store.db
      .prepare('INSERT INTO library_hidden(kind,id) VALUES(?,?)')
      .run('asset', hiddenRefAssetId);
    store.db
      .prepare('INSERT INTO library_hidden(kind,id) VALUES(?,?)')
      .run('asset', hiddenDropAssetId);

    store.db
      .prepare(
        `INSERT INTO sources(id,chat_id,run_id,parent_revision,text,hash,created_at)
         VALUES(?,?,?,?,?,?,?)`
      )
      .run(
        sourceId,
        chat.id,
        runId,
        null,
        `Look at /api/package-image-blobs/${sourceUrlHash} and /api/assets/${hiddenRefAssetId}`,
        'src-hash-1',
        now
      );
    store.db
      .prepare(
        `INSERT INTO source_edits(source_id,revision,text,hash,created_at)
         VALUES(?,?,?,?,?)`
      )
      .run(
        sourceId,
        1,
        `Previous edit /api/package-image-blobs/${sourceEditHash}`,
        'edit-hash-1',
        now
      );

    // 3. Illustration job + image row
    const illuJobId = randomUUID();
    const illuId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)`
      )
      .run(illuJobId, chat.id, sourceId, 'src-hash-1', 'manual', 'completed', '{}', now, now);
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(illuId, illuJobId, chat.id, 0, 'image/png', illustrationHash, '{}', now);

    // 4. Theme preference metadata + library folder cover
    store.db
      .prepare("INSERT OR REPLACE INTO app_metadata(key,value) VALUES('theme-preferences',?)")
      .run(JSON.stringify({ backgroundHash: themeHash }));
    const folderId = randomUUID();
    store.db
      .prepare('INSERT INTO library_folders(id,category,title,sort_position) VALUES(?,?,?,?)')
      .run(folderId, 'bot', 'Cover Folder', 0);
    store.db
      .prepare('INSERT INTO library_folder_covers(folder_id,hash) VALUES(?,?)')
      .run(folderId, folderCoverHash);

    // 5. Helper conversation + task + message attachment
    const convId = randomUUID();
    const taskId = randomUUID();
    const msgId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO helper_conversations(id,scope_key,creation_key,creation_hash,chat_id,scope,title,auto_title,revision,persona,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        convId,
        'global',
        randomUUID(),
        'h1',
        null,
        '{"kind":"global"}',
        'Helper',
        0,
        1,
        '',
        now,
        now
      );
    store.db
      .prepare(
        `INSERT INTO helper_tasks(id,conversation_id,request_key,request,status,snapshot,usage,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)`
      )
      .run(taskId, convId, randomUUID(), 'attach', 'completed', '{}', '{}', now, now);
    store.db
      .prepare(
        `INSERT INTO helper_messages(id,conversation_id,task_id,role,text,artifacts,created_at)
         VALUES(?,?,?,?,?,?,?)`
      )
      .run(msgId, convId, taskId, 'user', 'attach', '[]', now);
    store.db
      .prepare(
        `INSERT INTO helper_message_attachments(message_id,conversation_id,images,files)
         VALUES(?,?,?,?)`
      )
      .run(msgId, convId, JSON.stringify([{ hash: helperAttachHash }]), '[]');

    // Mark ALL blobs as candidates and run pruneUnusedData
    const removed = pruneUnusedData(store.db, null);

    expect(new Set(removed)).toEqual(new Set([orphanHash, hiddenUnreferencedAssetHash]));

    const mustKeep = [
      contentBlobHash,
      assetBlobHash,
      hiddenReferencedAssetHash,
      requestImageHash,
      illustrationHash,
      themeHash,
      folderCoverHash,
      sourceUrlHash,
      sourceEditHash,
      helperAttachHash,
      undoHistoryHash,
    ];
    for (const hash of mustKeep) {
      expect(
        store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(hash),
        `expected DB blob preserved for ${hash}`
      ).toBeTruthy();
      expect(
        existsSync(blobFilePath(blobStoreDir(dbPath), hash)),
        `expected external blob file preserved for ${hash}`
      ).toBe(true);
    }

    for (const dropped of [orphanHash, hiddenUnreferencedAssetHash]) {
      expect(
        store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(dropped)
      ).toBeUndefined();
      expect(
        store.db.prepare('SELECT 1 FROM app_metadata WHERE key=?').get(`image-meta:${dropped}`)
      ).toBeUndefined();
      expect(existsSync(blobFilePath(blobStoreDir(dbPath), dropped))).toBe(false);
    }
    expect(store.db.prepare('SELECT 1 FROM assets WHERE id=?').get(hiddenRefAssetId)).toBeTruthy();
    expect(
      store.db.prepare('SELECT 1 FROM assets WHERE id=?').get(hiddenDropAssetId)
    ).toBeUndefined();
  });

  test('defers cleanup while any background run or job is active and flushes cleanly once idle', async () => {
    const { store, dbPath } = createDiskStore();
    const now = new Date().toISOString();
    const bot = store.product.content({
      kind: 'bot',
      title: 'Active Guard Bot',
      description: 'desc',
      text: 'body',
      loading: 'pinned',
      relatedIds: [],
    });
    const chat = store.createChat('Active Guard Chat', { botId: bot.id });
    const orphanHash = seedBlob(store, 'deferred-orphan');
    const activeRunId = randomUUID();
    store.db
      .prepare(
        `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(activeRunId, chat.id, null, 'running', 'running', '{}', randomUUID(), '{}', now, now);

    // While a run is active, pruneUnusedData must NOT delete the candidate and must keep cleanup-needed flag
    const skipped = pruneUnusedData(store.db, [orphanHash]);
    expect(skipped).toEqual([]);
    expect(store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(orphanHash)).toBeTruthy();
    expect(
      store.db.prepare("SELECT value FROM app_metadata WHERE key='image-cleanup-needed'").get()
    ).toEqual({ value: '1' });

    // Even PendingImageCleanup.flush() stays idle while work is active
    const unlinked: string[] = [];
    const cleaner = new PendingImageCleanup({
      db: store.db,
      path: store.path,
      transaction: (fn) => store.transaction(fn),
      scheduleBlobUnlink: (hashes) => unlinked.push(...hashes),
    });
    await cleaner.flush();
    expect(store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(orphanHash)).toBeTruthy();

    // Once the active run finishes, flushPendingImageCleanup prunes the queued candidate
    store.db.prepare("UPDATE runs SET status='completed' WHERE id=?").run(activeRunId);
    expect(planUnusedData(store.db).images).toContain(orphanHash);
    flushPendingImageCleanup(store.db);
    expect(
      store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(orphanHash)
    ).toBeUndefined();
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), orphanHash))).toBe(false);

    // Deferring another orphan and running PendingImageCleanup.flush() via worker thread also works
    const orphan2 = seedBlob(store, 'worker-orphan');
    deferImageCleanup(store.db, [orphan2]);
    await cleaner.flush();
    await cleaner.close();
    expect(store.db.prepare('SELECT 1 FROM image_blobs WHERE hash=?').get(orphan2)).toBeUndefined();
    expect(unlinked).toContain(orphan2);
  });
});
