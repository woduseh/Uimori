import { afterEach, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { BackupService, nextBackupAt } from '../server/db/backup-service.js';
import { blobFilePath } from '../server/db/blob-store.js';
import { storeImage } from '../server/illustration/image-storage.js';
import { createApp, type App } from '../server/app.js';
import { chatWithSource } from './fixtures/story.js';
import { recordToolDiagnostic } from '../server/execution/execution-diagnostics.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, statfs: vi.fn(actual.statfs) };
});

const directories: string[] = [];
const stores: Store[] = [];
const services: BackupService[] = [];
const apps: App[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-backup-'));
  directories.push(directory);
  const store = new Store(join(directory, 'live', 'app.sqlite'));
  stores.push(store);
  const service = new BackupService(store, 'synthetic-build', join(directory, 'backups'));
  services.push(service);
  return { store, service, directory };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const service of services.splice(0)) await service.close();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

test('consistent snapshot restores saved prose, blobs and settings without starting any workers', async () => {
  const { store, service, directory } = fixture();
  const { chat, source } = chatWithSource(store);
  recordToolDiagnostic(
    store.db,
    { kind: 'run', id: source.runId, origin: 'writer' },
    {
      callId: 'backup-read',
      name: 'story.read',
      args: { sceneNumber: 1 },
      result: { text: 'PRIVATE_BACKUP_READ' },
      denied: false,
    },
    { elapsedMs: 7 }
  );
  const bytes = Buffer.from('synthetic-image-bytes');
  const hash = createHash('sha256').update(bytes).digest('hex');
  store.db
    .prepare('INSERT INTO image_blobs(hash,mime,bytes) VALUES(?,?,?)')
    .run(hash, 'image/png', bytes);
  store.db
    .prepare('INSERT INTO app_metadata VALUES(?,?)')
    .run('synthetic-private-setting', 'retained');
  expect(service.settings()).toMatchObject({ enabled: true, retain: 2, hour: 3, minute: 0 });
  expect(service.settings().nextRunAt).toBeTruthy();
  service.start();
  expect(() => service.start()).toThrow('BACKUP_RUNNING');
  await service.settle();
  const status = await service.status();
  expect(status.error).toBeNull();
  expect(status.status).toBe('idle');
  expect(status.backups).toHaveLength(1);
  const manifest = status.backups[0];
  const path = join(service.directory, manifest.id, 'uimori.sqlite');
  expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(manifest.sha256);
  const restore = join(directory, 'restored.sqlite');
  writeFileSync(restore, readFileSync(path));
  const restored = new Store(restore);
  stores.push(restored);
  expect(restored.chat(chat.id).title).toBe(chat.title);
  expect(restored.source(source.id).text).toBe(store.source(source.id).text);
  const diagnostic = restored.db
    .prepare('SELECT data FROM execution_tool_diagnostics WHERE run_id=?')
    .get(source.runId)!;
  expect(JSON.parse(String(diagnostic.data))).toMatchObject({
    name: 'story.read',
    state: 'finished',
    elapsedMs: 7,
  });
  expect(String(diagnostic.data)).not.toContain('PRIVATE_BACKUP_READ');
  expect(
    Buffer.from(
      restored.db.prepare('SELECT bytes FROM image_blobs WHERE hash=?').get(hash)!
        .bytes as Uint8Array
    )
  ).toEqual(bytes);
  expect(
    restored.db
      .prepare('SELECT value FROM app_metadata WHERE key=?')
      .get('synthetic-private-setting')!.value
  ).toBe('retained');
  expect(restored.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const freshService = new BackupService(restored, 'restored-build', service.directory);
  services.push(freshService);
  expect((await freshService.status()).backups).toHaveLength(1);
  expect((await freshService.status()).status).not.toBe('running');
});

test('retention follows success, leaves unrelated data, and never prunes to make room for a failed backup', async () => {
  const { store, service } = fixture();
  chatWithSource(store);
  service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });
  mkdirSync(join(service.directory, 'deployment-backup'), { recursive: true });
  writeFileSync(join(service.directory, 'deployment-backup', 'important'), 'keep');
  service.start();
  await service.settle();
  const first = (await service.list())[0];
  vi.mocked(fs.statfs).mockRejectedValueOnce(
    Object.assign(new Error('synthetic no space'), { code: 'ENOSPC' })
  );
  service.start();
  await service.settle();
  expect((await service.status()).status).toBe('failed');
  expect((await service.status()).lastSuccess!.id).toBe(first.id);
  expect((await service.list()).map((item) => item.id)).toEqual([first.id]);
  expect((await service.status()).error).toBe('BACKUP_DISK_FULL');
  service.start();
  await service.settle();
  expect(await service.list()).toHaveLength(1);
  expect((await service.list())[0].id).not.toBe(first.id);
  expect(readFileSync(join(service.directory, 'deployment-backup', 'important'), 'utf8')).toBe(
    'keep'
  );
  await expect(service.download('../app.sqlite')).rejects.toThrow();
});

test('an asset copy that cannot fit leaves the previous backup and pool intact', async () => {
  const { store, service, directory } = fixture();
  service.update({ enabled: false, hour: 3, minute: 0, retain: 1 });
  service.start();
  await service.settle();
  const first = (await service.list())[0]!;
  const bytes = Buffer.from('new asset');
  const hash = createHash('sha256').update(bytes).digest('hex');
  storeImage(store.db, { hash, mime: 'image/webp', bytes });
  const space = await fs.statfs(directory, { bigint: true });
  vi.mocked(fs.statfs)
    .mockResolvedValueOnce(space)
    .mockResolvedValueOnce({ ...space, bsize: 4096n, bavail: 4096n });
  service.start();
  await service.settle();
  expect((await service.status()).error).toBe('BACKUP_DISK_FULL');
  expect(await service.list()).toEqual([first]);
  expect(existsSync(blobFilePath(join(service.directory, 'blobs'), hash))).toBe(false);
});

test('download rejects a same-size change in an otherwise readable SQLite backup', async () => {
  const { store, service } = fixture();
  store.db.prepare('INSERT INTO app_metadata VALUES(?,?)').run('synthetic-key', 'original-value');
  service.start();
  await service.settle();
  const snapshot = (await service.list())[0]!;
  const path = join(service.directory, snapshot.id, 'uimori.sqlite');
  const bytes = readFileSync(path);
  const start = bytes.indexOf('original-value');
  expect(start).toBeGreaterThan(0);
  bytes.write('modified-value', start);
  writeFileSync(path, bytes);
  await expect(service.download(snapshot.id)).rejects.toThrow('BACKUP_INTEGRITY_FAILED');
});

test('successful backup prunes older pre-migration snapshots while keeping the latest one and manual folders', async () => {
  const { store, service } = fixture();
  chatWithSource(store);
  service.update({ enabled: false, hour: 3, minute: 0, retain: 2 });
  mkdirSync(join(service.directory, 'manual-snapshot'), { recursive: true });
  writeFileSync(join(service.directory, 'manual-snapshot', 'keep.txt'), 'manual');
  const olderPre = join(
    service.directory,
    'app.sqlite.pre-v16-from-v15-2026-11-28T21-07-03-571Z-d4d74e29.sqlite'
  );
  const latestPre = join(
    service.directory,
    'app.sqlite.pre-v17-from-v16-2026-11-28T23-15-50-691Z-809352b2.sqlite'
  );
  writeFileSync(olderPre, 'old');
  writeFileSync(latestPre, 'new');
  service.start();
  await service.settle();
  expect((await service.status()).error).toBeNull();
  expect((await service.status()).warning).toBeNull();
  expect(() => readFileSync(olderPre)).toThrow();
  expect(readFileSync(latestPre, 'utf8')).toBe('new');
  expect(readFileSync(join(service.directory, 'manual-snapshot', 'keep.txt'), 'utf8')).toBe(
    'manual'
  );
});

test('daily Korea time and downtime catch-up do not create a burst or overlap', async () => {
  const { service } = fixture();
  expect(nextBackupAt(new Date('2026-09-27T17:59:59Z'), 3, 0)).toBe('2026-09-27T18:00:00.000Z');
  expect(nextBackupAt(new Date('2026-09-27T18:00:00Z'), 3, 0)).toBe('2026-09-28T18:00:00.000Z');
  const saved = service.update({
    enabled: true,
    hour: 3,
    minute: 0,
    retain: 7,
  });
  const future = new Date(Date.parse(saved.nextRunAt!) + 4 * 86400_000);
  service.tick(future);
  service.tick(future);
  await service.settle();
  service.tick(future);
  await service.settle();
  expect(await service.list()).toHaveLength(1);
  expect(Date.parse(service.settings().nextRunAt!)).toBeGreaterThan(future.getTime());
});

test('HTTP creation and download require the existing session; maintenance blocks new snapshots', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-backup-api-'));
  directories.push(directory);
  const app = await createApp({
    dbPath: join(directory, 'app.sqlite'),
    backupDirectory: join(directory, 'backups'),
    buildId: 'fixture',
    testMode: true,
    accessToken: 'synthetic-access-token',
  });
  apps.push(app);
  expect((await app.inject({ method: 'GET', url: '/api/backups' })).statusCode).toBe(401);
  const publicApp = await createApp({
    dbPath: join(directory, 'other.sqlite'),
    buildId: 'fixture',
    testMode: true,
    maintenance: true,
  });
  apps.push(publicApp);
  expect(
    (await publicApp.inject({ method: 'POST', url: '/api/backups', payload: {} })).statusCode
  ).toBe(503);
});

test('maintenance counts an admitted backup until its asynchronous work settles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'uimori-backup-drain-'));
  directories.push(directory);
  const app = await createApp({
    dbPath: join(directory, 'app.sqlite'),
    backupDirectory: join(directory, 'backups'),
    buildId: 'fixture',
    testMode: true,
  });
  apps.push(app);
  let finish!: (value: never) => void;
  const held = new Promise<never>((_resolve, reject) => {
    finish = reject;
  });
  vi.mocked(fs.statfs).mockClear();
  vi.mocked(fs.statfs).mockReturnValueOnce(held);
  expect((await app.inject({ method: 'POST', url: '/api/backups', payload: {} })).statusCode).toBe(
    202
  );
  const closed = await app.inject({
    method: 'POST',
    url: '/api/maintenance',
    payload: { status: 'closed' },
  });
  expect(closed.json().activeWork).toBe(1);
  await vi.waitFor(
    () => {
      expect(vi.mocked(fs.statfs).mock.calls.length).toBeGreaterThan(0);
    },
    { timeout: 5000, interval: 10 }
  );
  finish(Object.assign(new Error('synthetic no space'), { code: 'ENOSPC' }) as never);
  await vi.waitFor(
    async () => {
      expect((await app.inject('/api/maintenance')).json().activeWork).toBe(0);
    },
    { timeout: 5000, interval: 10 }
  );
  expect((await app.inject('/api/backups')).json().status).toBe('failed');
});

test('fresh workspaces default to daily 03:00 KST with 2 retained backups without immediate boot backup, while preserving saved preferences', async () => {
  const { service: fresh } = fixture();
  const bootTime = new Date('2026-12-24T02:00:00Z');
  fresh.listen(bootTime);
  await fresh.settle();
  expect(await fresh.list()).toHaveLength(0);
  expect(fresh.settings()).toMatchObject({
    enabled: true,
    hour: 3,
    minute: 0,
    retain: 2,
    nextRunAt: '2026-12-24T18:00:00.000Z',
  });

  // Once the scheduled slot passes, tick triggers automatic backup and enforces retain=2.
  fresh.tick(new Date('2026-12-24T18:00:01Z'));
  await fresh.settle();
  fresh.tick(new Date('2026-12-25T18:00:01Z'));
  await fresh.settle();
  fresh.tick(new Date('2026-12-26T18:00:01Z'));
  await fresh.settle();
  expect(await fresh.list()).toHaveLength(2);

  // Existing workspaces with an explicit saved preference keep their own setting on listen().
  const { service: existing } = fixture();
  existing.update({ enabled: false, hour: 4, minute: 30, retain: 7 });
  existing.listen(bootTime);
  await existing.settle();
  expect(existing.settings()).toMatchObject({
    enabled: false,
    hour: 4,
    minute: 30,
    retain: 7,
    nextRunAt: null,
  });

  // Upgraded pre-1.0 workspaces that never saved scheduled-backup-settings keep the legacy
  // off/retain-7 fallback and never auto-run or prune pre-existing manual backups.
  const { store: upgradedStore, service: upgraded } = fixture();
  upgradedStore.db.prepare("DELETE FROM app_metadata WHERE key='scheduled-backup-settings'").run();
  for (let i = 0; i < 4; i++) {
    upgraded.start(false);
    await upgraded.settle();
  }
  expect(await upgraded.list()).toHaveLength(4);
  upgraded.listen(bootTime);
  await upgraded.settle();
  expect(upgraded.settings()).toMatchObject({
    enabled: false,
    hour: 3,
    minute: 0,
    retain: 7,
    nextRunAt: null,
  });
  upgraded.tick(new Date('2026-12-24T18:00:01Z'));
  await upgraded.settle();
  expect(await upgraded.list()).toHaveLength(4);
});
