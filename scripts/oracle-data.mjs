import { createHash } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  chmodSync,
  chownSync,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const database = 'uimori.sqlite';
const credentials = [`${database}.vertex-credentials`, `${database}.codex/auth.json`, 'acp-home'];
// Recreated or independently managed under /data; skipping them during stopped release backups
// avoids copying hundreds of MB of CLI binaries or derived cache during deployment downtime.
const backupExcludedEntries = new Set(['cli-tools', `${database}.presentation-cache`]);
// Schema-independent managed CLI binaries stay in place on the live /data volume across rollbacks;
// presentation-cache is intentionally dropped on restore so stale rendered entries are regenerated.
const restorePreservedEntries = new Set(['cli-tools']);
const quote = (name) => `"${name.replaceAll('"', '""')}"`;

function verifyAssets(db, directory) {
  const verified = new Set();
  let count = 0;
  for (const [table, column] of [
    ['image_blobs', 'hash'],
    ['media_blobs', 'hash'],
    ['theme_assets', 'hash'],
    ['font_assets', 'id'],
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
      continue;
    for (const { hash, bytes } of db
      .prepare(`SELECT ${column} AS hash, bytes FROM ${table}`)
      .iterate()) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash))
        throw new Error('Invalid asset reference');
      let content = bytes;
      if (content === null) {
        if (verified.has(hash)) continue;
        const file = join(directory, `${database}.blobs`, 'sha256', hash.slice(0, 2), hash);
        if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file)
          throw new Error('Missing or linked workspace asset');
        content = readFileSync(file);
        verified.add(hash);
      }
      if (createHash('sha256').update(content).digest('hex') !== hash)
        throw new Error('Workspace asset checksum mismatch');
      count++;
    }
  }
  return count;
}

export function inspectData(
  directory,
  { integrity = false, idle = true, columns = false, checkSpace = false } = {}
) {
  const file = join(directory, database);
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular workspace database');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const active = {};
    const tableColumns = {};
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()) {
      const info = db.prepare(`PRAGMA table_info(${quote(name)})`).all();
      if (columns)
        tableColumns[name] = Object.fromEntries(
          info.map(({ name, type, notnull, pk }) => [
            name,
            { type: type.toUpperCase(), notnull, pk },
          ])
        );
      if (!info.some((column) => column.name === 'status')) continue;
      const { count } =
        name === 'provider_batches'
          ? db
              .prepare(
                `SELECT count(*) AS count FROM provider_batches b
                 LEFT JOIN runs r ON b.owner_kind='run' AND r.id=b.run_id
                 LEFT JOIN jobs j ON b.owner_kind='job' AND j.id=b.job_id
                 WHERE b.status IN ('queued','running')
                   AND (r.status IN ('queued','running') OR j.status IN ('queued','running'))`
              )
              .get()
          : db
              .prepare(
                `SELECT count(*) AS count FROM ${quote(name)} WHERE status IN ('queued','running')`
              )
              .get();
      if (count) active[name] = count;
    }
    /** @type {{ schema: number; active: Record<string, number>; columns?: Record<string, string[]>; verifiedAssets?: number; integrity?: string }} */
    const result = { schema: db.prepare('PRAGMA user_version').get().user_version, active };
    if (columns) result.columns = tableColumns;
    if (idle && Object.keys(active).length)
      throw new Error(`Active work prevents deployment: ${JSON.stringify(active)}`);
    if (integrity) {
      if (
        db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').all().length
      )
        throw new Error('Database integrity check failed');
      if (
        db.prepare("SELECT value FROM app_metadata WHERE key='format'").get()?.value !==
        'uimori-personal-v1'
      )
        throw new Error('Invalid workspace database');
      result.verifiedAssets = verifyAssets(db, realpathSync(directory));
      result.integrity = 'ok';
    }
    return checkSpace ? { ...result, skipCompaction: compactionPlan(db).skip } : result;
  } finally {
    db.close();
  }
}

function assertSeparate(source, destination) {
  const nested = (a, b) => {
    const path = relative(a, b);
    return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
  };
  if (
    nested(resolve(source), resolve(destination)) ||
    nested(resolve(destination), resolve(source))
  )
    throw new Error('Overlapping data directories');
}

function emptyDestination(source, destination) {
  source = resolve(source);
  destination = resolve(destination);
  assertSeparate(source, destination);
  mkdirSync(destination, { recursive: true });
  if (readdirSync(destination).some((name) => name !== '.uimori-data'))
    throw new Error('Destination must be empty');
}

function copyWithOwnership(source, destination) {
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  function visit(from, to) {
    const stat = lstatSync(from);
    // Use lchownSync so symlinks pointing into the read-only container rootfs (e.g. codex arg0 shims)
    // do not dereference and fail with EROFS during stop-and-backup.
    if (process.getuid?.() === 0) lchownSync(to, stat.uid, stat.gid);
    if (stat.isDirectory())
      for (const name of readdirSync(from)) visit(join(from, name), join(to, name));
  }
  visit(source, destination);
}

export function copyStoppedData(source, destination) {
  emptyDestination(source, destination);
  for (const name of readdirSync(source)) {
    if (backupExcludedEntries.has(name)) continue;
    copyWithOwnership(join(source, name), join(destination, name));
  }
  const database = inspectData(destination, { integrity: true });
  return { copied: true, integrity: database.integrity };
}

export function restoreData(source, destination) {
  source = realpathSync(source);
  destination = realpathSync(destination);
  assertSeparate(source, destination);
  const existing = readdirSync(destination);
  if (existing.some((name) => name.startsWith('.uimori-restore-')))
    throw new Error('Inspect the incomplete restore before retrying');
  if (!existing.includes(database) && existing.some((name) => name !== '.uimori-data'))
    throw new Error('Destination is not a workspace');
  // The volume mount itself cannot be swapped. Stage and rename its entries on the same filesystem.
  const staging = mkdtempSync(join(destination, '.uimori-restore-'));
  const candidate = join(staging, 'candidate');
  const previous = join(staging, 'previous');
  const moved = [];
  function move(from, to, name) {
    const original = join(from, name),
      target = join(to, name);
    renameSync(original, target);
    moved.push([target, original]);
  }
  let result;
  try {
    result = copyStoppedData(source, candidate);
    mkdirSync(previous);
    for (const name of existing) {
      if (restorePreservedEntries.has(name)) continue;
      move(destination, previous, name);
    }
    for (const name of readdirSync(candidate)) move(candidate, destination, name);
  } catch (error) {
    for (const [target, original] of moved.reverse()) renameSync(target, original);
    rmSync(staging, { recursive: true });
    throw error;
  }
  rmSync(staging, { recursive: true });
  return result;
}

export function copyCredentials(source, destination) {
  emptyDestination(source, destination);
  const copied = [];
  for (const name of credentials) {
    const file = join(source, name);
    if (!existsSync(file)) continue;
    mkdirSync(resolve(destination, name, '..'), { recursive: true });
    copyWithOwnership(file, join(destination, name));
    copied.push(name);
  }
  if (process.getuid?.() === 0) {
    chownSync(destination, 1000, 1000);
    if (existsSync(join(destination, `${database}.codex`)))
      chownSync(join(destination, `${database}.codex`), 1000, 1000);
  }
  return { copied, settingsRetained: false };
}

export async function snapshotDatabase(source, destination) {
  emptyDestination(source, destination);
  inspectData(source);
  const db = new DatabaseSync(join(source, database), { readOnly: true });
  try {
    // https://sqlite.org/backup.html#using_the_sqlite_online_backup_api (2026-11-20): a completed
    // online backup is a bit-wise identical copy of the source database as it was when copying
    // began.
    await backup(db, join(destination, database));
  } finally {
    db.close();
  }
  const sourceBlobs = join(source, `${database}.blobs`);
  const destinationBlobs = join(destination, `${database}.blobs`);
  if (existsSync(sourceBlobs)) {
    copyWithOwnership(sourceBlobs, destinationBlobs);
    if (process.getuid?.() === 0) {
      function chownTree(target) {
        lchownSync(target, 1000, 1000);
        if (lstatSync(target).isDirectory()) {
          for (const name of readdirSync(target)) chownTree(join(target, name));
        }
      }
      chownTree(destinationBlobs);
    }
  }
  if (process.getuid?.() === 0) {
    chownSync(destination, 1000, 1000);
    chownSync(join(destination, database), 1000, 1000);
  }
  return inspectData(destination, { integrity: true });
}

function contentIdentity(db) {
  const schema = db
    .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
    .all();
  return JSON.stringify({
    version: db.prepare('PRAGMA user_version').get().user_version,
    schema,
    rows: schema
      .filter((entry) => entry.type === 'table')
      .map((entry) => db.prepare(`SELECT count(*) AS count FROM ${quote(entry.name)}`).get().count),
  });
}

// The runner can avoid a restart for small upgrades. Recheck on the stopped
// database after checkpointing the WAL before doing any work on disk.
function compactionPlan(db, { minFreeRatio = 0.2, minFreeBytes = 64 * 1024 * 1024 } = {}) {
  const pragma = (name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);
  const pageSize = pragma('page_size');
  const pages = pragma('page_count');
  const free = pragma('freelist_count');
  const measured = {
    beforeBytes: pages * pageSize,
    freeBytes: free * pageSize,
    freeRatio: pages ? Math.round((free / pages) * 1000) / 1000 : 0,
  };
  const skip =
    measured.freeRatio < minFreeRatio || measured.freeBytes < minFreeBytes
      ? { compacted: false, reason: 'below-threshold', ...measured }
      : null;
  return { measured, skip };
}

/** @param {{ minFreeRatio?: number; minFreeBytes?: number; swapDeadlineMs?: number }} [options] */
export function compactDatabase(directory, options = {}) {
  const { swapDeadlineMs = 15 * 60_000 } = options;
  const file = join(directory, database);
  const copy = `${file}.compact`;
  const started = Date.now();
  const db = new DatabaseSync(file);
  let measured;
  let identity;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const plan = compactionPlan(db, options);
    if (plan.skip) return plan.skip;
    measured = plan.measured;
    const disk = statfsSync(directory);
    if (
      Number(disk.bavail) * Number(disk.bsize) <
      (measured.beforeBytes - measured.freeBytes) * 1.1
    )
      return { compacted: false, reason: 'insufficient-disk', ...measured };
    rmSync(copy, { force: true });
    identity = contentIdentity(db);
    db.prepare('VACUUM INTO ?').run(copy);
  } finally {
    db.close();
  }
  try {
    const compacted = new DatabaseSync(copy, { readOnly: true });
    try {
      if (
        compacted.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        compacted.prepare('PRAGMA foreign_key_check').all().length ||
        contentIdentity(compacted) !== identity
      )
        throw new Error('Compacted database differs from its source');
    } finally {
      compacted.close();
    }
    if (Date.now() - started > swapDeadlineMs) {
      rmSync(copy, { force: true });
      return { compacted: false, reason: 'too-slow', ...measured };
    }
    const original = lstatSync(file);
    const descriptor = openSync(copy, 'r+');
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    if (process.getuid?.() === 0) chownSync(copy, original.uid, original.gid);
    chmodSync(copy, original.mode & 0o7777);
    for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
    renameSync(copy, file);
  } catch (error) {
    rmSync(copy, { force: true });
    throw error;
  }
  return {
    compacted: true,
    ...measured,
    afterBytes: statSync(file).size,
    durationMs: Date.now() - started,
  };
}

export function dataMaintenance(directory, closeOwner) {
  const db = new DatabaseSync(join(directory, database), { readOnly: !closeOwner });
  try {
    if (closeOwner) {
      if (!closeOwner.startsWith('oracle:')) throw new Error('Invalid maintenance owner');
      db.prepare(
        "UPDATE maintenance SET status='closed', epoch=epoch+1, reason=?, updated_at=? WHERE id=1"
      ).run(closeOwner, new Date().toISOString());
    }
    const row = db.prepare('SELECT status, reason, epoch FROM maintenance WHERE id=1').get();
    if (!row) throw new Error('Maintenance row missing');
    return row;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, source = '/data', destination = '/backup'] = process.argv.slice(2);
  const actions = {
    inspect: () => inspectData(source, { checkSpace: true }),
    audit: () => inspectData(source, { integrity: true, idle: false }),
    backup: () => copyStoppedData(source, destination),
    restore: () => restoreData(source, destination),
    credentials: () => copyCredentials(source, destination),
    snapshot: () => snapshotDatabase(source, destination),
    compact: () => compactDatabase(source),
    maintenance: () => dataMaintenance(source),
    'close-maintenance': () => {
      if (!process.env.UIMORI_MAINTENANCE_OWNER) throw new Error('Missing maintenance owner');
      return dataMaintenance(source, process.env.UIMORI_MAINTENANCE_OWNER);
    },
  };
  if (!actions[command])
    throw new Error(
      'Expected inspect, audit, backup, restore, credentials, snapshot, compact, maintenance, or close-maintenance'
    );
  console.log(JSON.stringify(await actions[command]()));
}
