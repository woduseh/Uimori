import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { sha256Hex } from '../core/sha256.js';
import { Store } from '../server/store.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { DATABASE_SCHEMA_VERSION } from '../server/db/database-schema.js';
import { storeImage } from '../server/illustration/image-storage.js';
import {
  createResourceCheckpoint,
  restoreResourceCheckpoint,
} from '../server/library/resource-checkpoints.js';
import { saveResource, undoResource } from '../server/library/resource-service.js';
import { fixtureBotInput } from './fixtures/chat.js';
import { chatWithSource } from './fixtures/story.js';
import {
  compactDatabase,
  copyStoppedData,
  dataMaintenance,
  inspectData,
  restoreData,
} from '../scripts/oracle-data.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('copyStoppedData preserves symlinks verbatim without dereferencing external targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-data-'));
  tempDirs.push(root);
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  workspace(src, 'Symlink fixture');

  const shimDir = join(src, 'acp-home', '.codex', 'tmp', 'arg0');
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, 'marker.txt'), 'ok', 'utf8');
  const linkPath = join(shimDir, 'apply_patch');
  let symlinkCreated = false;
  try {
    symlinkSync('/nonexistent/read-only/codex-binary', linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks; still verify normal copy.
  }

  const result = copyStoppedData(src, dst);
  expect(result).toEqual({ copied: true, integrity: 'ok' });

  if (symlinkCreated) {
    const copiedLink = join(dst, 'acp-home', '.codex', 'tmp', 'arg0', 'apply_patch');
    expect(lstatSync(copiedLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(copiedLink)).toBe('/nonexistent/read-only/codex-binary');
  }
});

function workspace(directory: string, title: string) {
  const file = join(directory, 'uimori.sqlite');
  const store = new Store(file);
  try {
    const { source, chat } = chatWithSource(store, title);
    const bytes = Buffer.from(title);
    const hash = sha256Hex(bytes);
    storeImage(store.db, { hash, bytes, mime: 'image/png' });
    return { file, chat, source, bytes, blob: blobFilePath(blobStoreDir(file), hash) };
  } finally {
    store.close();
  }
}

test('compaction reclaims free pages while preserving the closed gate, undo and checkpoints', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-compact-'));
  tempDirs.push(root);
  const { file, chat, source, blob, bytes } = workspace(root, 'Compaction');
  const id = chat.botId;
  const store = new Store(file);
  let checkpointId: string;
  try {
    for (const title of ['First', 'Second']) {
      const model = fixtureBotInput(title, title.repeat(1500));
      saveResource(store, { kind: 'content', id, model });
    }
    checkpointId = createResourceCheckpoint(store, 'content', id).checkpoint.id;
    // Simulate the free pages left by a migration without depending on a particular schema.
    store.db.exec(`
      CREATE TABLE reclaimed(bytes BLOB);
      INSERT INTO reclaimed VALUES(zeroblob(1024 * 1024));
      DROP TABLE reclaimed;
    `);
    const preview = inspectData(root, { checkSpace: true });
    expect(preview).toMatchObject({
      skipCompaction: { compacted: false, reason: 'below-threshold' },
    });
  } finally {
    store.close();
  }
  const closed = dataMaintenance(root, 'oracle:compaction');
  const before = statSync(file).size;
  const skipped = compactDatabase(root);
  expect(skipped).toMatchObject({ compacted: false, reason: 'below-threshold' });
  expect(skipped.freeBytes).toBeGreaterThan(0);
  expect(compactDatabase(root, { minFreeRatio: 0, minFreeBytes: 0 })).toMatchObject({
    compacted: true,
    beforeBytes: before,
  });
  expect(statSync(file).size).toBeLessThan(before);
  expect(dataMaintenance(root)).toEqual(closed);
  expect(inspectData(root, { integrity: true })).toMatchObject({
    integrity: 'ok',
    schema: DATABASE_SCHEMA_VERSION,
  });
  const reopened = new Store(file);
  try {
    expect(reopened.source(source.id).text).toBe(source.text);
    expect(readFileSync(blob)).toEqual(bytes);
    expect(undoResource(reopened, 'content', id).saved).toMatchObject({
      title: 'First',
      text: 'First'.repeat(1500),
    });
    expect(restoreResourceCheckpoint(reopened, 'content', id, checkpointId).saved).toMatchObject({
      title: 'Second',
      text: 'Second'.repeat(1500),
    });
  } finally {
    reopened.close();
  }
});

test.each(['missing', 'same-size corruption'])(
  'restore rejects %s before replacing the current database or files',
  (problem) => {
    const root = mkdtempSync(join(tmpdir(), 'uimori-restore-'));
    tempDirs.push(root);
    const src = join(root, 'prior');
    const dst = join(root, 'current');
    const backup = workspace(src, 'Backup');
    const current = workspace(dst, 'Current');
    const before = sha256Hex(readFileSync(current.file));
    const files = readdirSync(dst);
    if (problem === 'missing') rmSync(backup.blob);
    else writeFileSync(backup.blob, Buffer.alloc(backup.bytes.length));

    expect(() => restoreData(src, dst)).toThrow(/asset/i);
    expect(sha256Hex(readFileSync(current.file))).toBe(before);
    expect(readFileSync(current.blob)).toEqual(current.bytes);
    expect(readdirSync(dst)).toEqual(files);
    expect(() => copyStoppedData(src, join(root, 'copy'))).toThrow(/asset/i);
  }
);

test('restoring stopped data leaves a self-contained working copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-restore-'));
  tempDirs.push(root);
  const src = join(root, 'prior');
  const dst = join(root, 'current');
  const backup = workspace(src, 'Backup');
  const current = workspace(dst, 'Current');
  expect(restoreData(src, dst).integrity).toBe('ok');
  expect(existsSync(current.blob)).toBe(false);
  rmSync(backup.blob);
  expect(readFileSync(blobFilePath(blobStoreDir(current.file), sha256Hex(backup.bytes)))).toEqual(
    backup.bytes
  );
  const restored = new Store(current.file);
  try {
    expect(restored.chat(backup.chat.id).title).toBe('Backup');
    expect(restored.source(backup.source.id).text).toBe(backup.source.text);
  } finally {
    restored.close();
  }
});

test('inspectData ignores stale queued provider_batches owned by terminal runs while still blocking active ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-batch-'));
  tempDirs.push(root);
  const dataDir = join(root, 'data');
  const { file, chat } = workspace(dataDir, 'Batch Preflight');
  const now = '2026-12-13T10:30:00.000Z';
  const store = new Store(file);
  try {
    store.db
      .prepare(
        "INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at) VALUES('run-cancelled',?,NULL,'cancelled','req','{}','rk-c','{}',?,?)"
      )
      .run(chat.id, now, now);
    store.db
      .prepare(
        "INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,started_at) VALUES('att-cancelled',?,'run-cancelled',NULL,'main','conn','gemini','cancelled','{}','{}',?)"
      )
      .run(chat.id, now);
    store.db
      .prepare(
        "INSERT INTO provider_batches(attempt_id,owner_kind,run_id,job_id,protocol,ordinal,batch_id,custom_id,request_sha256,status,created_at,updated_at) VALUES('att-cancelled','run','run-cancelled',NULL,'vertex-gemini-v1',0,'int-1','att-cancelled','sha','queued',?,?)"
      )
      .run(now, now);
  } finally {
    store.close();
  }

  expect(inspectData(dataDir).active).toEqual({});

  const store2 = new Store(file);
  try {
    store2.db.prepare("UPDATE runs SET status='running' WHERE id='run-cancelled'").run();
  } finally {
    store2.close();
  }

  expect(() => inspectData(dataDir)).toThrow(
    /Active work prevents deployment:.*"provider_batches":1/
  );
});

test('verifyAssets checks externalized media_blobs integrity during backup and restore', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-media-'));
  tempDirs.push(root);
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  const { file } = workspace(src, 'Media Fixture');
  const mediaBytes = Buffer.from('fake-audio-payload');
  const mediaHash = sha256Hex(mediaBytes);
  const mediaBlob = blobFilePath(blobStoreDir(file), mediaHash);
  mkdirSync(dirname(mediaBlob), { recursive: true });
  writeFileSync(mediaBlob, mediaBytes);
  const store = new Store(file);
  try {
    store.db
      .prepare(
        "INSERT INTO media_blobs(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,'audio','audio/mpeg',NULL,?,?)"
      )
      .run(mediaHash, mediaBytes.length, new Date().toISOString());
  } finally {
    store.close();
  }

  expect(inspectData(src, { integrity: true }).integrity).toBe('ok');
  expect(copyStoppedData(src, dst)).toEqual({ copied: true, integrity: 'ok' });

  rmSync(mediaBlob);
  expect(() => inspectData(src, { integrity: true })).toThrow(/asset/i);
  expect(() => restoreData(src, dst)).toThrow(/asset/i);
});

test('copyStoppedData excludes cli-tools and presentation-cache while copying user workspace state', () => {
  const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-exclude-'));
  tempDirs.push(root);
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  workspace(src, 'Backup Exclusions');

  mkdirSync(join(src, 'cli-tools', 'agy', 'versions', '1.6.4'), { recursive: true });
  writeFileSync(join(src, 'cli-tools', 'agy', 'current.json'), '{"version":"1.6.4"}', 'utf8');
  mkdirSync(join(src, 'uimori.sqlite.presentation-cache'), { recursive: true });
  writeFileSync(join(src, 'uimori.sqlite.presentation-cache', 'v13-sample.json'), '{}', 'utf8');
  mkdirSync(join(src, 'acp-home', '.gemini'), { recursive: true });
  writeFileSync(join(src, 'acp-home', '.gemini', 'oauth.json'), '{"ok":true}', 'utf8');
  mkdirSync(join(src, 'uploads'), { recursive: true });
  writeFileSync(join(src, 'uploads', 'draft.txt'), 'keep', 'utf8');

  expect(copyStoppedData(src, dst)).toEqual({ copied: true, integrity: 'ok' });
  expect(existsSync(join(dst, 'cli-tools'))).toBe(false);
  expect(existsSync(join(dst, 'uimori.sqlite.presentation-cache'))).toBe(false);
  expect(readFileSync(join(dst, 'acp-home', '.gemini', 'oauth.json'), 'utf8')).toBe('{"ok":true}');
  expect(readFileSync(join(dst, 'uploads', 'draft.txt'), 'utf8')).toBe('keep');
});

test.each(['new-backup-without-excluded', 'legacy-backup-with-excluded'])(
  'restoreData preserves live cli-tools and drops presentation-cache (%s)',
  (backupKind) => {
    const root = mkdtempSync(join(tmpdir(), 'uimori-oracle-restore-preserve-'));
    tempDirs.push(root);
    const src = join(root, 'prior');
    const dst = join(root, 'current');
    const backup = workspace(src, 'Backup');
    const current = workspace(dst, 'Current');

    if (backupKind === 'legacy-backup-with-excluded') {
      mkdirSync(join(src, 'cli-tools', 'agy'), { recursive: true });
      writeFileSync(join(src, 'cli-tools', 'agy', 'current.json'), '{"version":"1.0.0"}', 'utf8');
      mkdirSync(join(src, 'uimori.sqlite.presentation-cache'), { recursive: true });
      writeFileSync(
        join(src, 'uimori.sqlite.presentation-cache', 'v12-old.json'),
        '{"old":true}',
        'utf8'
      );
    }

    mkdirSync(join(dst, 'cli-tools', 'agy'), { recursive: true });
    writeFileSync(join(dst, 'cli-tools', 'agy', 'current.json'), '{"version":"1.6.4"}', 'utf8');
    mkdirSync(join(dst, 'uimori.sqlite.presentation-cache'), { recursive: true });
    writeFileSync(
      join(dst, 'uimori.sqlite.presentation-cache', 'v99-future.json'),
      '{"stale":true}',
      'utf8'
    );

    expect(restoreData(src, dst).integrity).toBe('ok');
    expect(readFileSync(join(dst, 'cli-tools', 'agy', 'current.json'), 'utf8')).toBe(
      '{"version":"1.6.4"}'
    );
    expect(existsSync(join(dst, 'uimori.sqlite.presentation-cache'))).toBe(false);

    const restored = new Store(current.file);
    try {
      expect(restored.chat(backup.chat.id).title).toBe('Backup');
    } finally {
      restored.close();
    }
  }
);
