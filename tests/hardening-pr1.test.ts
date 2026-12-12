import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, test } from 'vitest';
import {
  isBlockedCloudMetadataAddress,
  isBlockedCloudMetadataHostname,
} from '../core/outbound-policy.js';
import { validateProviderEndpoint } from '../core/product.js';
import { editableResource } from '../core/resource-editing.js';
import { providerFetch } from '../core/provider-fetch.js';
import { createApp } from '../server/app.js';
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
import { storeUpload, uploadDirectory } from '../server/library/uploads.js';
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

  // Insert legacy uncompressed undo row and unsettled completed run to verify sweep.
  const legacyJson = JSON.stringify({ title: 'Legacy', text: 'A'.repeat(4096) });
  store.db
    .prepare(
      'INSERT INTO resource_undo_entries(kind,id,seq,saved_revision,model) VALUES(?,?,?,?,?)'
    )
    .run('content', botId, 99, 99, legacyJson);
  store.db.prepare("DELETE FROM app_metadata WHERE key='resource-undo-compressed:v1'").run();

  const chat = store.createChat('Sweep Test', { botId });
  const now = new Date().toISOString();
  const hugeSnapshot = {
    chatId: chat.id,
    parentRevision: null,
    settingsRevision: 0,
    settings: { autoTranslate: false, translationLanguage: 'Korean' },
    request: 'button',
    history: [{ revision: 'rev1', text: 'B'.repeat(4096) }],
    resources: [{ id: botId, text: 'C'.repeat(4096) }],
    profile: {
      chatId: chat.id,
      revision: 1,
      routes: { main: null, translation: null },
      image: false,
      imageTranslation: false,
      pinned: [],
      packageAttachments: [],
      loreContext: { enabled: true, maxTokens: 4000, scanDepth: 10 },
      models: { main: { title: 'Test Model' } },
      packages: [{ id: botId, huge: 'D'.repeat(8192) }],
    },
  };
  store.db
    .prepare(
      `INSERT INTO runs(id,chat_id,parent_revision,status,request,snapshot,request_key,command,created_at,updated_at)
       VALUES(?,?,NULL,'completed','button',?,?,'{}',?,?)`
    )
    .run('unsettled-run-1', chat.id, JSON.stringify(hugeSnapshot), 'req-key-1', now, now);

  pruneExpiredExecutionInputs(store.db);

  const compressedRow = store.db
    .prepare('SELECT model FROM resource_undo_entries WHERE kind=? AND id=? AND seq=99')
    .get('content', botId) as { model: string };
  expect(isCompressedUndoModel(compressedRow.model)).toBe(true);
  expect(parseUndoModel(compressedRow.model)).toEqual(JSON.parse(legacyJson));

  const settledRow = store.db
    .prepare('SELECT snapshot FROM runs WHERE id=?')
    .get('unsettled-run-1') as { snapshot: string };
  const parsedSettled = JSON.parse(settledRow.snapshot) as {
    settled?: boolean;
    history?: unknown[];
    resources?: unknown[];
    profile?: { packages?: unknown };
  };
  expect(parsedSettled.settled).toBe(true);
  expect(parsedSettled.history).toEqual([]);
  expect(parsedSettled.resources).toEqual([]);
  expect(parsedSettled.profile?.packages).toBeUndefined();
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
});

test('request-file downloads force octet-stream and sandbox CSP regardless of ?name= extension', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uimori-reqfile-sec-'));
  tempDirs.push(dir);
  const app = await createApp({
    dbPath: join(dir, 'app.sqlite'),
    buildId: 'test-pr1',
    testMode: true,
  });
  try {
    const bytes = Buffer.from('alert(document.domain)');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const download = () =>
      app.inject({ method: 'GET', url: `/api/request-files/${hash}?name=evil.js` });
    expect((await download()).statusCode).toBe(404);
    app.store.db.prepare('INSERT INTO attachment_blobs(hash,bytes) VALUES(?,?)').run(hash, bytes);

    const res = await download();
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload).toEqual(bytes);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    app.store.db
      .prepare('UPDATE attachment_blobs SET bytes=? WHERE hash=?')
      .run(Buffer.from('mismatch'), hash);
    expect((await download()).statusCode).toBe(409);
  } finally {
    await app.close();
  }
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
