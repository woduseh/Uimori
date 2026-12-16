import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { Store } from '../server/store.js';
import {
  auditExternalBlobs,
  blobFilePath,
  blobStoreDir,
  deleteExternalBlobs,
  copySnapshotBlobs,
} from '../server/db/blob-store.js';
import { restoreBackup } from '../server/db/restore-backup.js';
import { BackupService } from '../server/db/backup-service.js';
import { databaseBackupStream } from '../server/db/database-backup.js';
import { DATABASE_SCHEMA_VERSION, databaseSchemaVersion } from '../server/db/database-schema.js';
import { readImage, storeImage } from '../server/illustration/image-storage.js';
import { registerFont } from '../server/library/fonts.js';
import { readThemeAsset, storeThemeAsset } from '../server/library/theme-assets.js';
import {
  readPreviousResource,
  saveResource,
  undoResource,
} from '../server/library/resource-service.js';
import { canChangePackageStart } from '../server/library/package-start.js';
import { chatWithSource } from './fixtures/story.js';
import { editableResource, type ContentEditModel } from '../core/resource-editing.js';
import type { Content } from '../core/product.js';
import sharp from 'sharp';

const tempDirs: string[] = [];
const openStores: Store[] = [];
const openServices: BackupService[] = [];

function createTempDir(prefix = 'uimori-v18-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const service of openServices.splice(0)) await service.close();
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function backupFixture() {
  const root = createTempDir();
  const store = new Store(join(root, 'live', 'app.sqlite'));
  openStores.push(store);
  const { source } = chatWithSource(store);
  const service = new BackupService(store, 'test-build', join(root, 'backups'));
  openServices.push(service);
  service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });
  const bytes = Buffer.from('original');
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/webp', bytes });
  const live = blobFilePath(blobStoreDir(store.path), hash);
  const pool = blobFilePath(join(service.directory, 'blobs'), hash);
  return { store, service, live, pool, bytes, hash, source };
}

async function backup(service: BackupService) {
  service.start();
  await service.settle();
  const status = await service.status();
  expect(status.error).toBeNull();
  return status.backups[0]!;
}

async function restoreDownload(stream: NodeJS.ReadableStream) {
  const path = join(createTempDir(), 'standalone.sqlite');
  writeFileSync(path, await streamToBuffer(stream));
  const restored = new Store(path);
  openStores.push(restored);
  expect(restored.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  return restored;
}

test.each(['tampered', 'short'])(
  'repairs a %s pool file and restores independently of live assets',
  async (corruption) => {
    const { service, pool, bytes, hash, live, source } = backupFixture();
    mkdirSync(dirname(pool), { recursive: true });
    writeFileSync(pool, corruption);
    const snapshot = await backup(service);
    expect(readFileSync(pool)).toEqual(bytes);
    rmSync(live);
    const restored = await restoreDownload(await service.download(snapshot.id));
    expect(restored.source(source.id).text).toBe(source.text);
    expect(readImage(restored.db, hash).bytes).toEqual(bytes);
  }
);

test('detaches legacy hard links and hydrates only from a matching copy', async () => {
  const { store, service, pool, live, hash, bytes } = backupFixture();
  mkdirSync(dirname(pool), { recursive: true });
  linkSync(live, pool);
  const snapshot = await backup(service);
  writeFileSync(pool, 'tampered');
  expect(readFileSync(live)).toEqual(bytes);
  const restored = await restoreDownload(await service.download(snapshot.id));
  expect(readImage(restored.db, hash).bytes).toEqual(bytes);
  writeFileSync(live, 'short');
  await expect(service.download(snapshot.id)).rejects.toThrow(/corrupt external blob/);
  await expect(databaseBackupStream(store)).rejects.toThrow(/corrupt external blob/);
  expect(readdirSync(service.directory).some((name) => name.startsWith('.download-'))).toBe(false);
});

test('one verified font file restores both font and theme records in a standalone copy', async () => {
  const { store, service } = backupFixture();
  const bytes = readFileSync(
    join(import.meta.dirname, '..', 'third_party', 'theme-assets', 'NanumPenScript-Regular.woff2')
  );
  const font = registerFont(store, { title: 'Test font', bytes });
  const theme = await storeThemeAsset(store.db, 'font', bytes);
  expect(theme.hash).toBe(font.id);
  const snapshot = await backup(service);
  rmSync(blobFilePath(blobStoreDir(store.path), font.id));
  const restored = await restoreDownload(await service.download(snapshot.id));
  const fontRow = restored.db.prepare('SELECT bytes FROM font_assets WHERE id=?').get(font.id)!;
  const themeRow = restored.db
    .prepare('SELECT bytes FROM theme_assets WHERE hash=?')
    .get(theme.hash)!;
  for (const row of [fontRow, themeRow]) {
    expect(
      createHash('sha256')
        .update(row.bytes as Uint8Array)
        .digest('hex')
    ).toBe(font.id);
  }
});

test('a corrupt new asset cannot replace the last good backup or poison the shared pool', async () => {
  const { store, service, pool, hash, bytes, live } = backupFixture();
  const snapshot = await backup(service);
  writeFileSync(live, 'tampered');
  expect(readFileSync(pool)).toEqual(bytes);
  const next = Buffer.from('other');
  const nextHash = createHash('sha256').update(next).digest('hex');
  storeImage(store.db, { hash: nextHash, mime: 'image/webp', bytes: next });
  writeFileSync(blobFilePath(blobStoreDir(store.path), nextHash), 'wrong');
  service.start();
  await service.settle();
  expect((await service.status()).status).toBe('failed');
  expect(await service.list()).toEqual([snapshot]);
  expect(existsSync(blobFilePath(join(service.directory, 'blobs'), nextHash))).toBe(false);
  const restored = await restoreDownload(await service.download(snapshot.id));
  expect(readImage(restored.db, hash).bytes).toEqual(bytes);
});

test('inline corruption cannot replace the last good snapshot or be downloaded as a valid backup', async () => {
  const { store, service, bytes, hash } = backupFixture();
  store.db.prepare('UPDATE image_blobs SET bytes=? WHERE hash=?').run(bytes, hash);
  const good = await backup(service);
  store.db
    .prepare('UPDATE image_blobs SET bytes=? WHERE hash=?')
    .run(Buffer.alloc(bytes.length), hash);
  service.start();
  await service.settle();
  expect(await service.status()).toMatchObject({ status: 'failed', backups: [{ id: good.id }] });
  await expect(databaseBackupStream(store)).rejects.toThrow(/corrupt/i);
  const restored = await restoreDownload(await service.download(good.id));
  expect(readImage(restored.db, hash).bytes).toEqual(bytes);
});

test('offline restore verifies the manifest and every asset before publishing an independent workspace', async () => {
  const { service, source, hash, bytes, pool, live } = backupFixture();
  const snapshot = await backup(service);
  const folder = join(service.directory, snapshot.id);
  const root = createTempDir();
  const output = join(root, 'recovered');
  const manifestFile = join(folder, 'manifest.json');
  writeFileSync(manifestFile, JSON.stringify({ ...snapshot, sha256: '0'.repeat(64) }));
  await expect(restoreBackup(folder, output)).rejects.toThrow(/일치/);
  writeFileSync(manifestFile, JSON.stringify(snapshot));
  rmSync(pool);
  await expect(restoreBackup(folder, output)).rejects.toThrow(/Missing external blob/);
  writeFileSync(pool, Buffer.alloc(bytes.length));
  await expect(restoreBackup(join(folder, 'uimori.sqlite'), output)).rejects.toThrow(
    /Corrupt backup blob/
  );
  expect(readdirSync(root)).toEqual([]);
  writeFileSync(pool, bytes);
  const { file } = await restoreBackup(folder, output);
  await expect(restoreBackup(folder, output)).rejects.toThrow(/이미 있는/);
  rmSync(pool);
  rmSync(live);
  const copy = new Store(file);
  openStores.push(copy);
  expect(copy.source(source.id).text).toBe(source.text);
  expect(readImage(copy.db, hash).bytes).toEqual(bytes);
  const portable = join(root, 'portable.sqlite');
  writeFileSync(portable, await streamToBuffer(await databaseBackupStream(copy)));
  const again = new Store((await restoreBackup(portable, join(root, 'second'))).file);
  openStores.push(again);
  expect(again.source(source.id).text).toBe(source.text);
  expect(readImage(again.db, hash).bytes).toEqual(bytes);
});

test('a copied snapshot with its sibling blob pool can be backed up again', async () => {
  const { service, pool, hash, bytes } = backupFixture();
  const snapshot = await backup(service);
  const root = createTempDir();
  const path = join(root, snapshot.id, 'uimori.sqlite');
  const asset = blobFilePath(join(root, 'blobs'), hash);
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(dirname(asset), { recursive: true });
  copyFileSync(join(service.directory, snapshot.id, 'uimori.sqlite'), path);
  copyFileSync(pool, asset);
  const copy = new Store(path);
  openStores.push(copy);
  expect(readImage(copy.db, hash).bytes).toEqual(bytes);
  const direct = await restoreDownload(await databaseBackupStream(copy));
  expect(readImage(direct.db, hash).bytes).toEqual(bytes);
  const independent = new BackupService(copy, 'test-build', join(root, 'second'));
  openServices.push(independent);
  const second = await backup(independent);
  rmSync(asset);
  const restored = await restoreDownload(await independent.download(second.id));
  expect(readImage(restored.db, hash).bytes).toEqual(bytes);
});

test('retention follows the snapshot database even if the old reference list lost an asset', async () => {
  const { store, service, hash, bytes } = backupFixture();
  service.update({ enabled: false, hour: 3, minute: 0, retain: 2 });
  const first = await backup(service);
  writeFileSync(join(service.directory, first.id, 'blob-refs.json'), '[]');
  store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hash);
  deleteExternalBlobs(store.db, [hash]);
  await backup(service);
  const restored = await restoreDownload(await service.download(first.id));
  expect(readImage(restored.db, hash).bytes).toEqual(bytes);
});

test('a corrupt external asset blocks migration without publishing an incomplete pre-migration backup', () => {
  const dir = createTempDir();
  const path = join(dir, 'app.sqlite');
  const store = new Store(path);
  const bytes = Buffer.from('original');
  const hash = createHash('sha256').update(bytes).digest('hex');
  try {
    storeImage(store.db, { hash, mime: 'image/png', bytes });
    store.db.exec('PRAGMA user_version=23');
  } finally {
    store.close();
  }
  writeFileSync(blobFilePath(blobStoreDir(path), hash), 'tampered');
  expect(() => new Store(path)).toThrow(/corrupt external blob/);
  expect(readdirSync(dir).filter((entry) => entry.includes('.pre-v'))).toEqual([]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(databaseSchemaVersion(db)).toBe(23);
  } finally {
    db.close();
  }
});

describe('Wave 2: external blob store, schema v18, row undo, and Risu single-source', () => {
  test('disk-backed store externalizes blobs to .blobs, supports inline fallback, and protects shared hashes across tables', async () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath);
    openStores.push(store);

    const png = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const storedTheme = await storeThemeAsset(store.db, 'image', png);
    const themeAsset = readThemeAsset(store.db, storedTheme.hash);
    const normalizedBytes = themeAsset.bytes;

    storeImage(store.db, {
      hash: storedTheme.hash,
      mime: themeAsset.mime as 'image/webp',
      bytes: normalizedBytes,
    });

    const imgRow = store.db
      .prepare('SELECT bytes, byte_length FROM image_blobs WHERE hash=?')
      .get(storedTheme.hash) as { bytes: Uint8Array | null; byte_length: number };
    expect(imgRow.bytes).toBeNull();
    expect(imgRow.byte_length).toBe(normalizedBytes.byteLength);
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), storedTheme.hash))).toBe(true);
    expect(readImage(store.db, storedTheme.hash).bytes).toEqual(normalizedBytes);

    // Deleting from image_blobs must NOT delete the shared .blobs file while theme_assets still references it
    store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(storedTheme.hash);
    deleteExternalBlobs(store.db, [storedTheme.hash]);
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), storedTheme.hash))).toBe(true);
    expect(readThemeAsset(store.db, storedTheme.hash).bytes).toEqual(normalizedBytes);

    // Once theme_assets also removes it, deleteExternalBlobs unlinks the file
    store.db.prepare('DELETE FROM theme_assets WHERE hash=?').run(storedTheme.hash);
    deleteExternalBlobs(store.db, [storedTheme.hash]);
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), storedTheme.hash))).toBe(false);

    // Inline bytes fallback still works for legacy/direct inserts
    const inlineBytes = Buffer.from('inline-only-blob');
    const inlineHash = createHash('sha256').update(inlineBytes).digest('hex');
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(inlineHash, 'image/png', inlineBytes);
    expect(readImage(store.db, inlineHash).bytes).toEqual(inlineBytes);
  });

  test('migrates v17 database to v18: externalizes blobs, unwraps multi-step resource_undo, and backfills versions summaries', () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'legacy-v17.sqlite');
    const initial = new Store(dbPath);
    const bot = initial.product.content({
      kind: 'bot',
      title: 'Legacy Bot',
      description: 'Desc',
      text: 'Body text',
      loading: 'discoverable',
      relatedIds: [],
    });
    const bytes = Buffer.from('v17-inline-image-payload');
    const hash = createHash('sha256').update(bytes).digest('hex');
    initial.db.exec('PRAGMA foreign_keys=OFF');
    initial.db.exec('DROP TABLE image_blobs');
    initial.db.exec(
      'CREATE TABLE image_blobs(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB NOT NULL)'
    );
    initial.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
      .run(hash, 'image/webp', bytes);
    initial.db.exec('DROP TABLE resource_undo_entries');
    initial.db.exec(
      'CREATE TABLE resource_undo(kind TEXT NOT NULL,id TEXT NOT NULL,saved_revision INTEGER NOT NULL,model TEXT NOT NULL,PRIMARY KEY(kind,id))'
    );
    const undoEnvelope = {
      __uimoriUndoStack: 1,
      entries: [
        { savedRevision: 3, model: { ...editableResource('content', bot), title: 'Rev 2 Title' } },
        { savedRevision: 2, model: { ...editableResource('content', bot), title: 'Rev 1 Title' } },
      ],
    };
    initial.db
      .prepare('INSERT INTO resource_undo(kind,id,saved_revision,model) VALUES(?,?,?,?)')
      .run('content', bot.id, 3, JSON.stringify(undoEnvelope));
    initial.db.prepare('UPDATE versions SET title=NULL,subkind=NULL,summary_json=NULL').run();
    initial.db.exec('PRAGMA user_version=17');
    initial.db.exec('PRAGMA foreign_keys=ON');
    initial.close();

    const migrated = new Store(dbPath);
    openStores.push(migrated);
    expect(databaseSchemaVersion(migrated.db)).toBe(DATABASE_SCHEMA_VERSION);
    expect(migrated.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    expect(migrated.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Pre-migration backup exists
    const preBackups = readdirSync(dirname(dbPath)).filter((name) =>
      name.startsWith(`legacy-v17.sqlite.pre-v${DATABASE_SCHEMA_VERSION}-from-v17-`)
    );
    expect(preBackups).toHaveLength(1);

    // Blob externalized and readable
    const blobRow = migrated.db
      .prepare('SELECT bytes, byte_length FROM image_blobs WHERE hash=?')
      .get(hash) as { bytes: Uint8Array | null; byte_length: number };
    expect(blobRow.bytes).toBeNull();
    expect(blobRow.byte_length).toBe(bytes.byteLength);
    expect(readImage(migrated.db, hash).bytes).toEqual(bytes);

    // Multi-step undo migrated to resource_undo_entries in order
    expect(
      migrated.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='resource_undo'").get()
    ).toBeUndefined();
    const undoRows = migrated.db
      .prepare(
        'SELECT seq, saved_revision, model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC'
      )
      .all('content', bot.id) as { seq: number; saved_revision: number; model: string }[];
    expect(undoRows).toHaveLength(2);
    expect(undoRows[0]!.saved_revision).toBe(3);
    expect(JSON.parse(undoRows[0]!.model).title).toBe('Rev 2 Title');
    expect(undoRows[1]!.saved_revision).toBe(2);
    expect(JSON.parse(undoRows[1]!.model).title).toBe('Rev 1 Title');

    // Summary columns backfilled
    const summaryLib = migrated.product.library(true);
    expect(summaryLib.contents.find((c) => c.id === bot.id)?.title).toBe('Legacy Bot');
  });

  test('BackupService deduplicates external blobs into shared pool, prunes unreferenced pool blobs, and hydrates portable downloads', async () => {
    const dir = createTempDir();
    const store = new Store(join(dir, 'live', 'app.sqlite'));
    openStores.push(store);
    chatWithSource(store);

    const backupDir = join(dir, 'backups');
    const service = new BackupService(store, 'test-build', backupDir);
    openServices.push(service);
    service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });

    const bytesA = Buffer.from('externalized-backup-blob-A');
    const hashA = createHash('sha256').update(bytesA).digest('hex');
    storeImage(store.db, { hash: hashA, mime: 'image/webp', bytes: bytesA });

    service.start();
    await service.settle();
    const first = (await service.list())[0]!;
    expect(existsSync(blobFilePath(join(backupDir, 'blobs'), hashA))).toBe(true);

    // Portable download via BackupService.download hydrates bytes into standalone sqlite
    const downloadedBytes = await streamToBuffer(await service.download(first.id));
    const standalonePath = join(dir, 'downloaded-from-service.sqlite');
    writeFileSync(standalonePath, downloadedBytes);
    const probe1 = new DatabaseSync(standalonePath, { readOnly: true });
    try {
      const row = probe1.prepare('SELECT bytes FROM image_blobs WHERE hash=?').get(hashA) as {
        bytes: Uint8Array;
      };
      expect(Buffer.from(row.bytes)).toEqual(bytesA);
    } finally {
      probe1.close();
    }

    // Portable download via GET /api/backup (databaseBackupStream) also hydrates bytes
    const liveStreamBytes = await streamToBuffer(await databaseBackupStream(store));
    const standaloneLivePath = join(dir, 'downloaded-live.sqlite');
    writeFileSync(standaloneLivePath, liveStreamBytes);
    const probe2 = new DatabaseSync(standaloneLivePath, { readOnly: true });
    try {
      const row = probe2.prepare('SELECT bytes FROM image_blobs WHERE hash=?').get(hashA) as {
        bytes: Uint8Array;
      };
      expect(Buffer.from(row.bytes)).toEqual(bytesA);
    } finally {
      probe2.close();
    }

    // Remove hashA from live DB, add hashB, rotate backup (retain=1) -> pool prunes hashA and keeps hashB
    store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hashA);
    deleteExternalBlobs(store.db, [hashA]);
    const bytesB = Buffer.from('externalized-backup-blob-B');
    const hashB = createHash('sha256').update(bytesB).digest('hex');
    storeImage(store.db, { hash: hashB, mime: 'image/webp', bytes: bytesB });

    service.start();
    await service.settle();
    expect(existsSync(blobFilePath(join(backupDir, 'blobs'), hashA))).toBe(false);
    expect(existsSync(blobFilePath(join(backupDir, 'blobs'), hashB))).toBe(true);
  });

  test('Risu single-source persistence omits duplicate projected fields on disk and hydrates transparently with row-based undo', () => {
    const dir = createTempDir();
    const store = new Store(join(dir, 'risu.sqlite'));
    openStores.push(store);

    const created = store.product.content({
      kind: 'bot',
      title: 'Risu Hero',
      description: 'Creator note',
      text: 'Main character description body',
      loading: 'discoverable',
      relatedIds: [],
      package: {
        version: 2,
        id: 'bot-single-source',
        revision: 1,
        title: 'Risu Hero',
        description: 'Creator note',
        body: 'Main character description body',
        lore: [],
        nativeRisu: {
          version: 1,
          card: {
            name: 'Risu Hero',
            description: 'Main character description body',
            creator_notes: 'Creator note',
            first_mes: 'Welcome to the pier!',
            alternate_greetings: ['Second greeting!'],
            character_book: {
              entries: [
                {
                  keys: ['lantern'],
                  content: 'The lantern burns golden.',
                  enabled: true,
                  insertion_order: 10,
                },
              ],
            },
            extensions: { risuai: {} },
          },
          assets: [],
          sourceHash: 'a'.repeat(64),
        },
      },
    });

    // Persisted raw JSON omits duplicate projected lore/starts/body
    const rawRow = store.db
      .prepare(
        "SELECT body, title, subkind, summary_json FROM versions WHERE kind='content' AND id=?"
      )
      .get(created.id) as { body: string; title: string; subkind: string; summary_json: string };
    const rawParsed = JSON.parse(rawRow.body);
    expect(rawParsed.__compactRisu).toBe(1);
    expect(rawParsed.text).toBe('');
    expect(rawParsed.package.lore).toBeUndefined();
    expect(rawParsed.package.starts).toBeUndefined();
    expect(rawParsed.package.body).toBeUndefined();
    expect(rawRow.title).toBe('Risu Hero');
    expect(rawRow.subkind).toBe('bot');
    expect(JSON.parse(rawRow.summary_json).title).toBe('Risu Hero');

    // Hydrated read returns full Content without __compactRisu leak
    const loaded = store.product.stored(
      'content',
      created.id
    ) as import('../core/product.js').LegacyRisuContent;
    expect((loaded as unknown as Record<string, unknown>).__compactRisu).toBeUndefined();
    expect(loaded.text).toBe('Main character description body');
    expect(loaded.package.starts).toHaveLength(2);
    expect(loaded.package.starts![0]!.text).toBe('Welcome to the pier!');
    expect(loaded.package.lore).toHaveLength(1);
    expect(loaded.package.lore[0]!.text).toBe('The lantern burns golden.');

    // canChangePackageStart works against compact single-source bot
    const chat = store.createChat('Start check', { botId: created.id });
    const priorProfile = store.product.profile(chat.id);
    store.product.updateProfile(chat.id, {
      ...priorProfile,
      packageAttachments: [{ id: created.id, revision: created.revision, role: 'bot' }],
      expectedRevision: priorProfile.revision,
    });
    expect(canChangePackageStart(store, chat.id)).toBe(true);

    // Row-based undo works cleanly across consecutive saves
    const edit1 = editableResource(
      'content',
      loaded
    ) as import('../core/resource-editing.js').LegacyRisuContentEditModel;
    edit1.title = 'Risu Hero v2';
    edit1.package.title = 'Risu Hero v2';
    edit1.package.nativeRisu.card.name = 'Risu Hero v2';
    const saved2 = saveResource(store, {
      kind: 'content',
      id: created.id,
      expectedRevision: loaded.revision,
      model: edit1,
    }).saved as Content;
    const prev = readPreviousResource(store, 'content', created.id);
    expect(prev.savedRevision).toBe(saved2.revision);
    expect((prev.model as ContentEditModel).title).toBe('Risu Hero');
    const undone = undoResource(store, 'content', created.id, saved2.revision).saved as Content;
    expect(undone.title).toBe('Risu Hero');
  });

  test('nested SAVEPOINT rollback preserves scheduled blob unlinks, holdBlobUnlinks prevents backup race, and missing blobs fail backup sync', async () => {
    const dir = createTempDir('uimori-blob-guard-');
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath);
    openStores.push(store);

    const bytes1 = Buffer.from('savepoint-protected-blob');
    const hash1 = createHash('sha256').update(bytes1).digest('hex');
    storeImage(store.db, { hash: hash1, mime: 'image/webp', bytes: bytes1 });
    expect(auditExternalBlobs(store.db)).toEqual({ total: 1, missing: [] });

    // Outer transaction succeeds while inner SAVEPOINT rolls back: blob must survive
    store.transaction(() => {
      expect(() =>
        store.transaction(() => {
          store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hash1);
          store.scheduleBlobUnlink([hash1]);
          throw new Error('INNER_ROLLBACK');
        })
      ).toThrow('INNER_ROLLBACK');
    });
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), hash1))).toBe(true);
    expect(readImage(store.db, hash1).bytes).toEqual(bytes1);

    // holdBlobUnlinks defers physical unlink until backup finishes
    const releaseHold = store.holdBlobUnlinks();
    store.transaction(() => {
      store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hash1);
      store.scheduleBlobUnlink([hash1]);
    });
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), hash1))).toBe(true);
    releaseHold();
    expect(existsSync(blobFilePath(blobStoreDir(dbPath), hash1))).toBe(false);

    const bytes2 = Buffer.from('missing-during-backup-blob');
    const hash2 = createHash('sha256').update(bytes2).digest('hex');
    storeImage(store.db, { hash: hash2, mime: 'image/webp', bytes: bytes2 });
    const snapshotPath = join(dir, 'snap.sqlite');
    store.db.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
    rmSync(blobFilePath(blobStoreDir(dbPath), hash2), { force: true });
    expect(auditExternalBlobs(store.db)).toEqual({ total: 1, missing: [hash2] });
    await expect(
      copySnapshotBlobs(snapshotPath, store.path, join(dir, 'backups', 'blobs'))
    ).rejects.toThrow(`Missing external blob for backup: ${hash2}`);
  });
});
