import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, expect, test } from 'vitest';
import { NATIVE_ARCHIVE_MAX_BYTES } from '../core/native-archive.js';
import {
  isBlockedCloudMetadataAddress,
  isBlockedCloudMetadataHostname,
} from '../core/outbound-policy.js';
import { validateProviderEndpoint } from '../core/product.js';
import { editableResource } from '../core/resource-editing.js';
import { providerFetch } from '../core/provider-fetch.js';
import { blobStoreDir, hydrateDatabaseBlobsAsync } from '../server/db/blob-store.js';
import {
  createDatabaseSnapshot,
  databaseBackupStream,
  pruneOrphanBackupTempFiles,
} from '../server/db/database-backup.js';
import {
  decodeUndoModel,
  encodeUndoModel,
  isCompressedUndoModel,
  parseUndoModel,
} from '../server/db/undo-codec.js';
import { pruneExpiredExecutionInputs } from '../server/execution/execution-retention.js';
import { validateComfyBaseUrl } from '../server/illustration/comfyui-client.js';
import { saveResource, undoResource } from '../server/library/resource-service.js';
import {
  deleteUpload,
  readUpload,
  storeUpload,
  uploadDirectory,
  uploadRoutes,
  UPLOAD_MAX_BYTES,
  UPLOAD_TOTAL_MAX_BYTES,
} from '../server/library/uploads.js';
import { renderNativeRisuMessageInWorker } from '../server/risu/risu-native-render.js';
import { executeRisuNative } from '../server/risu/risu-native-runtime.js';
import { Store } from '../server/store.js';
import { nativeContent } from './fixtures/native-content.js';

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStore(): { dir: string; store: Store } {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-hardening-pr1-'));
  tempDirs.push(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  stores.push(store);
  return { dir, store };
}

test('undo-codec compresses large undo payloads transparently while preserving legacy plaintext', () => {
  const small = JSON.stringify({ title: 'Short' });
  expect(encodeUndoModel(small)).toBe(small);
  expect(isCompressedUndoModel(encodeUndoModel(small))).toBe(false);
  expect(parseUndoModel(small)).toEqual({ title: 'Short' });

  const large = JSON.stringify({
    title: 'Huge Bot',
    lore: '반복되는 로어북 본문 '.repeat(400),
  });
  const encoded = encodeUndoModel(large);
  expect(isCompressedUndoModel(encoded)).toBe(true);
  expect(encoded.length).toBeLessThan(large.length * 0.25);
  expect(decodeUndoModel(encoded)).toBe(large);
  expect(parseUndoModel(encoded)).toEqual(JSON.parse(large));
});

test('resource undo stores large models compressed and retention sweep compresses legacy rows and settles unsettled completed runs', () => {
  const { store } = createStore();
  const largeDescription = '세계관 설정 본문 '.repeat(300);
  const created = saveResource(store, {
    kind: 'content',
    id: null,
    model: {
      kind: 'bot',
      title: '압축 테스트 봇',
      description: largeDescription,
      text: largeDescription,
      loading: 'pinned',
      relatedIds: [],
      package: nativeContent({ name: '압축 테스트 봇', description: largeDescription }),
    },
  });
  const botId = (created.saved as { id: string }).id;
  const updated = saveResource(store, {
    kind: 'content',
    id: botId,
    expectedRevision: created.saved.revision,
    model: {
      ...(editableResource('content', created.saved) as Parameters<
        typeof saveResource
      >[1]['model']),
      title: '압축 테스트 봇 v2',
    },
  });

  const undoRow = store.db
    .prepare(
      'SELECT model FROM resource_undo_entries WHERE kind=? AND id=? ORDER BY seq DESC LIMIT 1'
    )
    .get('content', botId) as { model: string };
  expect(isCompressedUndoModel(undoRow.model)).toBe(true);

  const undone = undoResource(store, 'content', botId, updated.saved.revision);
  expect((undone.saved as { title: string }).title).toBe('압축 테스트 봇');

  // Insert a completed run with unstripped attempt bodies to verify retention sweep strips payloads.
  const chat = store.createChat('Sweep Test', { botId });
  const now = new Date().toISOString();
  store.db
    .prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES(?,?,NULL,'completed','button','{}',?,'{}',?,?)`
    )
    .run('completed-run-1', chat.id, 'req-key-1', now, now);
  store.db
    .prepare(
      `INSERT INTO attempts(id,chat_id,run_id,job_id,role,connection_id,model_id,status,request,response,started_at)
       VALUES('att-1',?,'completed-run-1',NULL,'main','conn-1','gpt-5','completed',?,?,?)`
    )
    .run(
      chat.id,
      JSON.stringify({ protocol: 'openai-responses-v1', body: 'X'.repeat(4096) }),
      JSON.stringify({ status: 'completed', text: 'Y'.repeat(4096) }),
      now
    );

  pruneExpiredExecutionInputs(store.db);

  const strippedRow = store.db
    .prepare('SELECT request, response FROM attempts WHERE id=?')
    .get('att-1') as { request: string; response: string };
  expect(JSON.parse(strippedRow.request)).toMatchObject({ detailsOmitted: true });
  expect(JSON.parse(strippedRow.request)).not.toHaveProperty('body');
  expect(JSON.parse(strippedRow.response)).toMatchObject({ detailsOmitted: true });
  expect(JSON.parse(strippedRow.response)).not.toHaveProperty('text');
});

test('backup pipeline hydrates external blobs asynchronously and cleans orphan temp files', async () => {
  const { dir, store } = createStore();
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  const orphanDb = join(dir, 'app.sqlite.backup-11111111-1111-4111-8111-111111111111.sqlite');
  const orphanDownload = join(
    backupDir,
    '.download-backup-20260101T000000000Z-11111111-1111-4111-8111-111111111111-22222222-2222-4222-8222-222222222222.sqlite'
  );
  const orphanPartial = join(backupDir, '.partial-backup-20260101T000000000Z-11111111');
  writeFileSync(orphanDb, 'stale');
  writeFileSync(orphanDownload, 'stale');
  mkdirSync(orphanPartial, { recursive: true });
  writeFileSync(join(orphanPartial, 'uimori.sqlite'), 'stale');

  await pruneOrphanBackupTempFiles(store.path, backupDir);
  expect(existsSync(orphanDb)).toBe(false);
  expect(existsSync(orphanDownload)).toBe(false);
  expect(existsSync(orphanPartial)).toBe(false);

  const snapshotPath = join(dir, 'snap.sqlite');
  await createDatabaseSnapshot(store, snapshotPath);
  const hydrated = await hydrateDatabaseBlobsAsync(snapshotPath, [blobStoreDir(store.path)]);
  expect(typeof hydrated).toBe('boolean');

  const stream = await databaseBackupStream(store);
  let total = 0;
  for await (const chunk of stream) total += (chunk as Buffer).length;
  expect(total).toBeGreaterThan(0);
});

test('only backup uploads admit declared sizes above 1 GiB through 2 GiB, with staging headroom', async () => {
  const { store } = createStore();
  const app = Fastify();
  uploadRoutes(app, store.path);
  // Exercise Content-Length admission without writing gigabytes in every test run.
  const upload = (length: number, query = '') =>
    app.inject({
      method: 'POST',
      url: '/api/uploads' + query,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(length) },
      payload: Buffer.of(1),
    });
  try {
    expect(UPLOAD_MAX_BYTES).toBe(1024 ** 3);
    expect(NATIVE_ARCHIVE_MAX_BYTES).toBe(2 * 1024 ** 3);
    expect(UPLOAD_TOTAL_MAX_BYTES).toBeGreaterThan(NATIVE_ARCHIVE_MAX_BYTES);
    expect((await upload(UPLOAD_MAX_BYTES)).statusCode).toBe(200);
    expect((await upload(UPLOAD_MAX_BYTES + 1)).statusCode).toBe(413);
    expect((await upload(UPLOAD_MAX_BYTES + 1, '?purpose=backup')).statusCode).toBe(200);
    expect((await upload(NATIVE_ARCHIVE_MAX_BYTES, '?purpose=backup')).statusCode).toBe(200);
    expect((await upload(NATIVE_ARCHIVE_MAX_BYTES + 1, '?purpose=backup')).statusCode).toBe(413);
    expect(readdirSync(uploadDirectory(store.path))).toHaveLength(3);
  } finally {
    await app.close();
  }
});

test('a cancelled backup and a 507 leave the previous staged files intact', async () => {
  const { store } = createStore();
  const previous = await storeUpload(store.path, Readable.from([Buffer.of(1)]));
  const cancelled = new PassThrough();
  const pending = storeUpload(store.path, cancelled, NATIVE_ARCHIVE_MAX_BYTES);
  cancelled.write(Buffer.alloc(64));
  cancelled.emit('aborted');
  await expect(pending).rejects.toThrow('UPLOAD_ABORTED');
  await expect(
    storeUpload(
      store.path,
      Readable.from([Buffer.alloc(4), Buffer.of(1)]),
      NATIVE_ARCHIVE_MAX_BYTES,
      5
    )
  ).rejects.toMatchObject({ statusCode: 507, message: 'UPLOAD_STORAGE_FULL' });
  expect(readdirSync(uploadDirectory(store.path))).toEqual([`${previous.uploadId}.bin`]);
});

test('storeUpload aborts cleanly on premature stream close and enforces total directory quota', async () => {
  const { store } = createStore();
  const broken = new Readable({
    read() {
      this.push(Buffer.from('partial-bytes'));
      this.destroy();
    },
  });
  await expect(storeUpload(store.path, broken)).rejects.toThrow();

  const ok = Readable.from([Buffer.from('1234567890')]);
  const stored = await storeUpload(store.path, ok, 1024, 15);
  expect(stored.bytes).toBe(10);
  expect(existsSync(join(uploadDirectory(store.path), `${stored.uploadId}.bin`))).toBe(true);

  const overQuota = Readable.from([Buffer.from('123456')]);
  await expect(storeUpload(store.path, overQuota, 1024, 15)).rejects.toThrow('UPLOAD_STORAGE_FULL');
  expect(readdirSync(uploadDirectory(store.path))).toEqual([`${stored.uploadId}.bin`]);
});

test('overlapping uploads account for committed and still buffered chunks in the same directory', async () => {
  const { store } = createStore();
  const stage = (size: number) =>
    storeUpload(store.path, Readable.from([Buffer.alloc(size)]), 1024, 15);
  const requests = await Promise.allSettled([stage(10), stage(10)]);
  const [saved] = requests.filter((r) => r.status === 'fulfilled');
  const [failed] = requests.filter((r) => r.status === 'rejected');
  expect(saved?.value.bytes).toBe(10);
  expect(failed?.reason.message).toBe('UPLOAD_STORAGE_FULL');
  expect(readdirSync(uploadDirectory(store.path))).toEqual([`${saved.value.uploadId}.bin`]);
  const slow = new PassThrough();
  const pending = storeUpload(store.path, slow, 1024, 15);
  slow.write(Buffer.alloc(3));
  try {
    await expect(stage(3)).rejects.toThrow('UPLOAD_STORAGE_FULL');
    deleteUpload(store.path, saved.value.uploadId);
    await expect(stage(12)).resolves.toMatchObject({ bytes: 12 });
  } finally {
    slow.end();
    const result = await pending;
    expect(readUpload(store.path, result.uploadId)).toHaveLength(3);
  }
});

test('aborted uploads return their quota while a sibling is still active', async () => {
  const { store } = createStore();
  const ongoing = new PassThrough();
  const first = storeUpload(store.path, ongoing, 10, 10);
  const cancelled = new PassThrough();
  const second = storeUpload(store.path, cancelled, 10, 10);
  cancelled.write(Buffer.alloc(9));
  cancelled.destroy();
  await expect(second).rejects.toThrow('UPLOAD_ABORTED');
  ongoing.end(Buffer.alloc(10));
  const { uploadId } = await first;
  expect(readUpload(store.path, uploadId)).toHaveLength(10);
  expect(readdirSync(uploadDirectory(store.path))).toEqual([`${uploadId}.bin`]);
});

test('failed uploads preserve their specific errors and free space for an immediate retry', async () => {
  const { store } = createStore();
  const staging = new PassThrough();
  const pending = storeUpload(store.path, staging, 10, 10);
  staging.write(Buffer.alloc(2));
  try {
    await expect(storeUpload(store.path, Readable.from([]), 5, 10)).rejects.toMatchObject({
      statusCode: 400,
      code: 'UPLOAD_EMPTY',
    });
    await expect(
      storeUpload(store.path, Readable.from([Buffer.alloc(5), Buffer.alloc(1)]), 5, 10)
    ).rejects.toMatchObject({ statusCode: 413, code: 'UPLOAD_TOO_LARGE' });
    const retry = await storeUpload(store.path, Readable.from([Buffer.alloc(8)]), 8, 10);
    expect(readUpload(store.path, retry.uploadId)).toHaveLength(8);
  } finally {
    staging.end();
    await pending;
  }
  expect(readdirSync(uploadDirectory(store.path))).toHaveLength(2);
});

test('cloud metadata endpoints are blocked across provider and ComfyUI validation while preserving LAN/loopback', async () => {
  for (const blocked of [
    '169.254.169.254',
    '169.254.0.1',
    '0.0.0.0',
    'fe80::1',
    'fd00:ec2::254',
    '::ffff:169.254.169.254',
    'metadata.google.internal',
    '2852039166',
  ]) {
    expect(isBlockedCloudMetadataHostname(blocked), blocked).toBe(true);
  }
  for (const allowed of [
    '127.0.0.1',
    'localhost',
    '::1',
    '192.168.1.20',
    '100.64.0.10',
    'api.openai.com',
  ]) {
    expect(isBlockedCloudMetadataHostname(allowed), allowed).toBe(false);
  }
  expect(isBlockedCloudMetadataAddress('::ffff:a9fe:a9fe')).toBe(true);

  expect(() =>
    validateProviderEndpoint('openai-chat-v1', 'http://169.254.169.254/opc/v2/instance/')
  ).toThrow('BLOCKED_METADATA_ENDPOINT');
  expect(() => validateComfyBaseUrl('http://169.254.169.254:8188')).toThrow(
    'COMFYUI_BASE_URL_INVALID'
  );
  expect(() => validateComfyBaseUrl('http://127.0.0.1:8188')).not.toThrow();
  expect(() => validateComfyBaseUrl('http://192.168.0.10:8188')).not.toThrow();
  await expect(providerFetch('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
    'Blocked cloud metadata endpoint'
  );
});

test('Lua sandbox blocks pcall timeout bypass, raw __globals leak in pairs(_G), and binary bytecode load', async () => {
  const pkg = nativeContent({
    name: 'Sandbox Bot',
    extensions: {
      risuai: {
        triggerscript: [
          {
            comment: 'Timeout Bypass Test',
            type: 'manual',
            conditions: [],
            effect: [
              {
                type: 'triggerlua',
                code: `
function spinLoop(id)
  while true do
    pcall(function()
      while true do end
    end)
  end
end
function checkPairsAndLoad(id)
  local _, t = pairs(_G)
  local leaked = type(t) == 'table'
  local fn, err = load(string.char(27, 76, 117, 97), 'bin', 'b')
  setChatVar(id, 'leaked', leaked and 'yes' or 'no')
  setChatVar(id, 'binErr', tostring(err))
end
`,
              },
            ],
          },
        ],
      },
    },
  });

  const startedAt = Date.now();
  await expect(
    executeRisuNative({
      native: pkg.nativeRisu,
      event: 'manual',
      argument: 'spinLoop',
      variables: {},
      messages: [],
      charName: 'Sandbox Bot',
      userName: 'User',
    })
  ).rejects.toThrow('RISU_LUA_PROGRAM_TIMEOUT');
  expect(Date.now() - startedAt).toBeLessThan(15_000);

  const checkResult = await executeRisuNative({
    native: pkg.nativeRisu,
    event: 'manual',
    argument: 'checkPairsAndLoad',
    variables: {},
    messages: [],
    charName: 'Sandbox Bot',
    userName: 'User',
  });
  expect(checkResult.variables.leaked).toBe('no');
  expect(checkResult.variables.binErr).toBe('LUA_TEXT_ONLY');
});

test('renderNativeRisuMessage ignores out-of-range literal risu-style placeholder tags without crashing', () => {
  const pkg = nativeContent({ name: 'Render Test' });
  const rendered = renderNativeRisuMessageInWorker({
    native: pkg.nativeRisu,
    text: 'Hello <risu-style data-index="999"></risu-style> world',
    context: {
      charName: 'Bot',
      userName: 'User',
      variables: {},
    },
  });
  expect(rendered.html).toContain('Hello');
  expect(rendered.html).toContain('world');
});
