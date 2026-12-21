import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  existsSync,
  mkdirSync,
  type ReadStream,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  copyFile,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const BLOB_TABLES = [
  { table: 'image_blobs', column: 'hash' },
  { table: 'media_blobs', column: 'hash' },
  { table: 'theme_assets', column: 'hash' },
  { table: 'font_assets', column: 'id' },
] as const;
const dbPathCache = new WeakMap<DatabaseSync, string | null>();

export function resolveDatabasePath(db: DatabaseSync): string | null {
  if (dbPathCache.has(db)) return dbPathCache.get(db) ?? null;
  let resolved: string | null = null;
  try {
    const rows = db.prepare('PRAGMA database_list').all() as {
      name?: unknown;
      file?: unknown;
    }[];
    const main = rows.find((row) => String(row.name) === 'main');
    const file = typeof main?.file === 'string' ? main.file.trim() : '';
    if (file && file !== ':memory:') resolved = resolve(file);
  } catch {
    resolved = null;
  }
  dbPathCache.set(db, resolved);
  return resolved;
}

export function blobStoreDir(dbPath: string): string {
  return `${resolve(dbPath)}.blobs`;
}

export function blobFilePath(blobDir: string, hash: string): string {
  if (!HASH_PATTERN.test(hash)) throw new Error(`Invalid blob hash: ${hash}`);
  return join(blobDir, 'sha256', hash.slice(0, 2), hash);
}

export function writeBlobToDir(blobDir: string, hash: string, bytes: Uint8Array): void {
  const target = blobFilePath(blobDir, hash);
  if (existsSync(target)) {
    try {
      if (statSync(target).size === bytes.byteLength) return;
    } catch {}
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, target);
    } catch (error) {
      if (existsSync(target) && statSync(target).size === bytes.byteLength) {
        rmSync(tmp, { force: true });
        return;
      }
      throw error;
    }
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeExternalBlob(db: DatabaseSync, hash: string, bytes: Uint8Array): boolean {
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return false;
  writeBlobToDir(blobStoreDir(dbPath), hash, bytes);
  return true;
}

export async function writeBlobToDirAsync(
  blobDir: string,
  hash: string,
  bytes: Uint8Array
): Promise<void> {
  const target = blobFilePath(blobDir, hash);
  const existing = await stat(target, { throwIfNoEntry: false });
  if (existing && existing.size === bytes.byteLength) return;
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmp, bytes);
    try {
      await rename(tmp, target);
    } catch (error) {
      const raced = await stat(target, { throwIfNoEntry: false });
      if (raced && raced.size === bytes.byteLength) {
        await rm(tmp, { force: true }).catch(() => {});
        return;
      }
      throw error;
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeExternalBlobAsync(
  db: DatabaseSync,
  hash: string,
  bytes: Uint8Array
): Promise<boolean> {
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return false;
  await writeBlobToDirAsync(blobStoreDir(dbPath), hash, bytes);
  return true;
}

export function databaseBlobDirs(dbPath: string): string[] {
  return [blobStoreDir(dbPath), join(dirname(dbPath), '..', 'blobs')];
}

function candidateBlobPaths(dbPath: string, hash: string): string[] {
  return databaseBlobDirs(dbPath).map((dir) => blobFilePath(dir, hash));
}

function matchesHash(bytes: Uint8Array, hash: string): boolean {
  return createHash('sha256').update(bytes).digest('hex') === hash;
}

function readableExistsSync(target: string): boolean {
  try {
    return existsSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_ACCESS_DENIED' || code === 'EACCES') return false;
    throw error;
  }
}

export type ExternalBlobStream = {
  body: Buffer | ReadStream;
  size: number;
};

function isIgnorableReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ERR_ACCESS_DENIED' || code === 'EACCES';
}

export async function openExternalBlobStream(
  db: DatabaseSync,
  hash: string,
  inlineBytes?: Uint8Array | Buffer | null
): Promise<ExternalBlobStream | null> {
  if (inlineBytes != null) {
    const bytes = Buffer.from(inlineBytes);
    return { body: bytes, size: bytes.byteLength };
  }
  if (!HASH_PATTERN.test(hash)) return null;
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return null;
  for (const candidate of candidateBlobPaths(dbPath, hash)) {
    let handle: FileHandle;
    try {
      handle = await open(candidate, 'r');
    } catch (error) {
      if (isIgnorableReadError(error)) continue;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close().catch(() => {});
        continue;
      }
      return {
        body: handle.createReadStream({ autoClose: true }),
        size: info.size,
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }
  return null;
}

export async function readExternalBlobAsync(
  db: DatabaseSync,
  hash: string,
  inlineBytes?: Uint8Array | Buffer | null
): Promise<Buffer | null> {
  if (inlineBytes != null) return Buffer.from(inlineBytes);
  if (!HASH_PATTERN.test(hash)) return null;
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return null;
  for (const candidate of candidateBlobPaths(dbPath, hash)) {
    try {
      return await readFile(candidate);
    } catch (error) {
      if (isIgnorableReadError(error)) continue;
      throw error;
    }
  }
  return null;
}

export function readExternalBlob(
  db: DatabaseSync,
  hash: string,
  inlineBytes?: Uint8Array | Buffer | null
): Buffer | null {
  if (inlineBytes != null) return Buffer.from(inlineBytes);
  if (!HASH_PATTERN.test(hash)) return null;
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return null;
  for (const candidate of candidateBlobPaths(dbPath, hash)) {
    if (readableExistsSync(candidate)) return readFileSync(candidate);
  }
  return null;
}

export function readExternalBlobSize(
  db: DatabaseSync,
  hash: string,
  inlineBytes?: Uint8Array | Buffer | null,
  recordedLength?: number | null
): number | null {
  if (
    typeof recordedLength === 'number' &&
    Number.isFinite(recordedLength) &&
    recordedLength >= 0
  ) {
    return recordedLength;
  }
  if (inlineBytes != null) return inlineBytes.byteLength;
  if (!HASH_PATTERN.test(hash)) return null;
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return null;
  for (const candidate of candidateBlobPaths(dbPath, hash)) {
    if (readableExistsSync(candidate)) return statSync(candidate).size;
  }
  return null;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

export function deleteExternalBlobs(db: DatabaseSync, hashes: Iterable<string>): void {
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return;
  const unique = [...new Set(hashes)].filter((hash) => HASH_PATTERN.test(hash));
  if (!unique.length) return;
  const dir = blobStoreDir(dbPath);
  if (!existsSync(dir)) return;
  const references = BLOB_TABLES.filter(({ table }) => hasTable(db, table)).map(
    ({ table, column }) => db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`)
  );
  for (const hash of unique) {
    if (references.some((query) => query.get(hash))) continue;
    rmSync(blobFilePath(dir, hash), { force: true });
  }
}

const UNLINK_CONCURRENCY = 8;

async function unlinkPathsBounded(paths: readonly string[]): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(UNLINK_CONCURRENCY, paths.length) }, async () => {
    while (cursor < paths.length) {
      const next = paths[cursor++];
      if (next) await rm(next, { force: true });
    }
  });
  await Promise.all(workers);
}

export function deleteExternalBlobsAsync(
  db: DatabaseSync,
  hashes: Iterable<string>
): Promise<void> {
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return Promise.resolve();
  const unique = [...new Set(hashes)].filter((hash) => HASH_PATTERN.test(hash));
  if (!unique.length) return Promise.resolve();
  const dir = blobStoreDir(dbPath);
  const references = BLOB_TABLES.filter(({ table }) => hasTable(db, table)).map(
    ({ table, column }) => db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`)
  );
  const targets: string[] = [];
  for (const hash of unique) {
    if (references.some((query) => query.get(hash))) continue;
    targets.push(blobFilePath(dir, hash));
  }
  if (!targets.length) return Promise.resolve();
  return unlinkPathsBounded(targets);
}

export function collectExternalizedHashes(db: DatabaseSync): string[] {
  const hashes = new Set<string>();
  for (const { table, column } of BLOB_TABLES) {
    if (!hasTable(db, table)) continue;
    for (const row of db
      .prepare(`SELECT ${column} AS hash FROM ${table} WHERE bytes IS NULL`)
      .all()) {
      const hash = String(row.hash);
      if (!HASH_PATTERN.test(hash)) throw new Error('Invalid external blob reference');
      hashes.add(hash);
    }
  }
  return [...hashes].sort();
}

export function verifyInlineBlobs(db: DatabaseSync) {
  for (const { table, column } of BLOB_TABLES) {
    if (!hasTable(db, table)) continue;
    for (const row of db
      .prepare(`SELECT ${column} AS hash,bytes FROM ${table} WHERE bytes IS NOT NULL`)
      .iterate()) {
      if (!(row.bytes instanceof Uint8Array) || !matchesHash(row.bytes, String(row.hash)))
        throw new Error('Corrupt inline backup asset');
    }
  }
}

export function hydrateDatabaseBlobs(snapshotDbPath: string, sourceBlobDirs: string[]): boolean {
  const dirs = sourceBlobDirs.filter((dir) => readableExistsSync(dir));
  const db = new DatabaseSync(snapshotDbPath);
  try {
    let hydrated = false;
    const findBytes = (hash: string): Buffer => {
      for (const dir of dirs) {
        const candidate = blobFilePath(dir, hash);
        if (!existsSync(candidate)) continue;
        const bytes = readFileSync(candidate);
        if (matchesHash(bytes, hash)) return bytes;
      }
      throw new Error(`Missing or corrupt external blob for hydration: ${hash}`);
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { table, column } of BLOB_TABLES) {
        if (!hasTable(db, table)) continue;
        const missing = db
          .prepare(`SELECT ${column} AS hash FROM ${table} WHERE bytes IS NULL`)
          .all() as { hash: string }[];
        if (!missing.length) continue;
        const update = db.prepare(
          `UPDATE ${table} SET bytes=? WHERE ${column}=? AND bytes IS NULL`
        );
        for (const row of missing) {
          const hash = String(row.hash);
          const bytes = findBytes(hash);
          update.run(bytes, hash);
          hydrated = true;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    return hydrated;
  } finally {
    db.close();
  }
}

export function estimateExternalizedBlobBytes(db: DatabaseSync): bigint {
  let total = 0n;
  for (const { table } of BLOB_TABLES) {
    if (!hasTable(db, table)) continue;
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
    if (!cols.some((col) => col.name === 'byte_length')) continue;
    const row = db
      .prepare(`SELECT COALESCE(SUM(byte_length), 0) AS total FROM ${table} WHERE bytes IS NULL`)
      .get() as { total?: unknown } | undefined;
    const n = Number(row?.total ?? 0);
    if (Number.isFinite(n) && n > 0) total += BigInt(Math.trunc(n));
  }
  return total;
}

export function hydrateDatabaseBlobsAsync(
  snapshotDbPath: string,
  sourceBlobDirs: string[]
): Promise<boolean> {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return new Promise((accept, reject) => {
    const worker = new Worker(new URL(`./blob-store.${extension}`, import.meta.url), {
      workerData: { hydrateSnapshotPath: snapshotDbPath, sourceBlobDirs },
      execArgv: [],
    });
    let answered = false;
    worker.once('message', (message: { hydrated?: boolean; error?: string }) => {
      answered = true;
      if (message?.error) reject(new Error(message.error));
      else accept(Boolean(message?.hydrated));
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (!answered)
        reject(new Error(code ? `BLOB_HYDRATION_FAILED:${code}` : 'BLOB_HYDRATION_INCOMPLETE'));
    });
  });
}

if (!isMainThread && workerData?.hydrateSnapshotPath) {
  try {
    const snapshot = new DatabaseSync(String(workerData.hydrateSnapshotPath), { readOnly: true });
    try {
      verifyInlineBlobs(snapshot);
    } finally {
      snapshot.close();
    }
    const hydrated = hydrateDatabaseBlobs(
      String(workerData.hydrateSnapshotPath),
      Array.isArray(workerData.sourceBlobDirs) ? workerData.sourceBlobDirs.map(String) : []
    );
    parentPort!.postMessage({ hydrated });
  } catch (error) {
    parentPort!.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function hasBackupDiskSpace(directory: string, requiredBytes: bigint) {
  const space = await statfs(directory, { bigint: true });
  return space.bavail * space.bsize >= requiredBytes + 16n * 1024n * 1024n;
}

async function copyVerifiedBlob(source: string, destination: string, hash: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const tmp = `${destination}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await copyFile(source, tmp, constants.COPYFILE_FICLONE);
    if (!matchesHash(await readFile(tmp), hash)) throw new Error(`Corrupt backup blob: ${hash}`);
    await rename(tmp, destination);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function auditExternalBlobs(db: DatabaseSync): { total: number; missing: string[] } {
  const hashes = collectExternalizedHashes(db);
  if (!hashes.length) return { total: 0, missing: [] };
  const dbPath = resolveDatabasePath(db);
  if (!dbPath) return { total: hashes.length, missing: hashes };
  const missing: string[] = [];
  for (const hash of hashes) {
    if (!candidateBlobPaths(dbPath, hash).some((candidate) => readableExistsSync(candidate))) {
      missing.push(hash);
    }
  }
  return { total: hashes.length, missing };
}

function snapshotHashes(path: string): string[] {
  const snapshotDb = new DatabaseSync(path, { readOnly: true });
  try {
    return collectExternalizedHashes(snapshotDb);
  } finally {
    snapshotDb.close();
  }
}

export async function copySnapshotBlobs(
  snapshotDbPath: string,
  sourceDbPath: string,
  poolDir: string
): Promise<void> {
  const hashes = snapshotHashes(snapshotDbPath);
  if (!hashes.length) return;
  const copies: { source: string; destination: string; hash: string }[] = [];
  let requiredBytes = 0n;
  for (const hash of hashes) {
    const destination = blobFilePath(poolDir, hash);
    const info = await stat(destination, { throwIfNoEntry: false });
    const verified = info && matchesHash(await readFile(destination), hash);
    // A legacy hard link shares in-place corruption with the live file.
    if (verified && info?.nlink === 1) continue;
    const source = verified
      ? destination
      : candidateBlobPaths(sourceDbPath, hash).find(readableExistsSync);
    if (!source) throw new Error(`Missing external blob for backup: ${hash}`);
    requiredBytes += BigInt((await stat(source)).size);
    copies.push({ source, destination, hash });
  }
  if (copies.length && !(await hasBackupDiskSpace(dirname(poolDir), requiredBytes))) {
    throw Object.assign(new Error('Insufficient backup space'), { code: 'ENOSPC' });
  }
  for (const { source, destination, hash } of copies) {
    await copyVerifiedBlob(source, destination, hash);
  }
}

export async function pruneBackupBlobPool(
  backupDirectory: string,
  retainedBackupIds: string[]
): Promise<void> {
  const poolShaDir = join(backupDirectory, 'blobs', 'sha256');
  let buckets: string[];
  try {
    buckets = await readdir(poolShaDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const live = new Set<string>();
  for (const id of retainedBackupIds) {
    for (const hash of snapshotHashes(join(backupDirectory, id, 'uimori.sqlite'))) live.add(hash);
  }
  for (const bucket of buckets) {
    const bucketDir = join(poolShaDir, bucket);
    let files: string[];
    try {
      files = await readdir(bucketDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (HASH_PATTERN.test(file) && !live.has(file)) {
        await rm(join(bucketDir, file), { force: true });
      }
    }
  }
}
