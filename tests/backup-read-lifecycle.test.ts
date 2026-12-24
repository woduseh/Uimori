import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { createApp, type App } from '../server/app.js';
import { BackupService } from '../server/db/backup-service.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { databaseBackupStream } from '../server/db/database-backup.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { exportNativeArchive } from '../server/library/native-transfer-archive.js';
import { readNativeArchive } from '../server/library/native-transfer-archive-codec.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { Store } from '../server/store.js';

const directories: string[] = [];
const stores: Store[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-backup-read-lifecycle-'));
  directories.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { dir, dbPath, store };
}

function tinyPng(): { bytes: Buffer; hash: string } {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
    'base64'
  );
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

async function collectStream(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('backup read & archive streaming lifecycle', () => {
  test('exportNativeArchive holds blob unlinks and tracks activeBackupReadCount until stream finishes', async () => {
    const { dbPath, store } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(store.db, { hash, mime: 'image/png', bytes });

    const work = createEmptyNativeWork();
    work.images = [
      {
        id: 'img-1',
        title: '표지',
        description: '',
        blobHash: hash,
        mime: 'image/png',
        allowedUse: 'both',
      },
    ];
    const bot = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '스트리밍 보호 테스트',
      description: '',
      work,
    });
    const bundle = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'preserve');
    const externalFile = blobFilePath(blobStoreDir(dbPath), hash);
    expect(existsSync(externalFile)).toBe(true);

    // Open archive stream without draining it yet
    const stream = exportNativeArchive(store, bundle);
    expect(store.activeBackupReadCount()).toBe(1);

    // Delete the DB row and schedule external blob unlink while archive stream is open
    store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hash);
    store.scheduleBlobUnlink([hash]);
    // Blob unlink must be deferred until archive finishes streaming
    expect(existsSync(externalFile)).toBe(true);

    const zip = await collectStream(stream);
    const members = readNativeArchive(zip.length, (offset, len) =>
      zip.subarray(offset, offset + len)
    );
    expect(members.get(`images/${hash}.bin`)!().equals(bytes)).toBe(true);

    // Once stream ends/closes, active read counter resets and deferred unlink flushes
    expect(store.activeBackupReadCount()).toBe(0);
    expect(existsSync(externalFile)).toBe(false);
  });

  test('databaseBackupStream tracks activeBackupReadCount and releases cleanly on early destroy', async () => {
    const { store } = createStore();
    expect(store.activeBackupReadCount()).toBe(0);

    const stream = await databaseBackupStream(store);
    expect(store.activeBackupReadCount()).toBe(1);

    const closed = new Promise<void>((resolve) => stream.once('close', resolve));
    stream.destroy();
    await closed;
    expect(store.activeBackupReadCount()).toBe(0);
  });

  test('BackupService.download pins active snapshot against retention pruning and reports activeWork via maintenance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-backup-download-pin-'));
    directories.push(dir);
    const backupDir = join(dir, 'backups');
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      backupDirectory: backupDir,
      buildId: 'test-backup-pin',
      testMode: true,
    });
    apps.push(app);

    const service = new BackupService(app.store, 'test-backup-pin', backupDir);
    service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });

    // Create backup #1
    service.start();
    await service.settle();
    const list1 = await service.list();
    expect(list1).toHaveLength(1);
    const backup1 = list1[0]!;

    // Start downloading backup #1 and keep stream paused/open
    const stream = await service.download(backup1.id);
    expect(app.store.activeBackupReadCount()).toBe(1);

    // Maintenance endpoint must observe activeWork >= 1 while backup download is open
    const maintOpen = await app.inject({ method: 'GET', url: '/api/maintenance' });
    expect(maintOpen.statusCode).toBe(200);
    expect(maintOpen.json().activeWork).toBeGreaterThanOrEqual(1);

    // Create backup #2 with retain=1 -> must NOT prune backup #1 while actively downloading!
    service.start();
    await service.settle();
    const list2 = await service.list();
    expect(list2.some((b) => b.id === backup1.id)).toBe(true);
    expect(list2.length).toBe(2);

    // Drain the download stream to EOF cleanly
    const downloaded = await collectStream(stream);
    expect(downloaded.byteLength).toBeGreaterThan(0);
    expect(app.store.activeBackupReadCount()).toBe(0);

    // Now that download finished, next backup prunes backup #1 down to retain=1
    service.start();
    await service.settle();
    const list3 = await service.list();
    expect(list3).toHaveLength(1);
    expect(list3.some((b) => b.id === backup1.id)).toBe(false);
    await service.close();
  });
});
