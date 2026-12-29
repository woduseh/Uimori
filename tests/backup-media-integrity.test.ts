import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { NATIVE_WORK_FORMAT } from '../core/content-model.js';
import { createEmptyNativeWork } from '../core/native-work.js';
import { MAX_WORK_AUDIO_GUIDE_CHARS } from '../core/package-media.js';
import { sha256Hex } from '../core/sha256.js';
import { WORK_STATE_MAX_JSON_BYTES } from '../core/work-state-actions.js';
import { createApp, type App } from '../server/app.js';
import { exportChatBackupArchive, importPreparedChatBackup } from '../server/chat/chat-backup.js';
import { createChatAsync } from '../server/chat/chat-creation.js';
import {
  readSceneCheckpoint,
  ROOT_SCENE_CHECKPOINT_ID,
  writeSceneCheckpointRow,
} from '../server/chat/scene-tree.js';
import { updateChatWorkControls } from '../server/chat/work-controls.js';
import { blobFilePath, blobStoreDir } from '../server/db/blob-store.js';
import { readImage, storeImage } from '../server/illustration/image-storage.js';
import {
  readMediaBlob,
  storeMediaBlob,
  validatePackageMediaBytes,
} from '../server/library/package-media.js';
import {
  exportNativeArchive,
  prepareNativeArchive,
  readPreparedArchive,
} from '../server/library/native-transfer-archive.js';
import { uploadDirectory } from '../server/library/uploads.js';
import { readNativeArchive } from '../server/library/native-transfer-archive-codec.js';
import {
  captureResourceBundle,
  importPreparedResourceBundle,
} from '../server/library/resource-bundle.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'uimori-backup-media-integrity-'));
  directories.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const store = new Store(dbPath);
  stores.push(store);
  return { dir, dbPath, store };
}

function tinyPng(salt?: number): { bytes: Buffer; hash: string } {
  const base = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
    'base64'
  );
  const bytes = salt === undefined ? base : Buffer.concat([base, Buffer.from([salt])]);
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

async function collectStream(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('backup media completeness, SHA-256 integrity, and self-healing import', () => {
  test('chat archive export includes images referenced only in rootWorkState and restores cleanly into a fresh workspace', async () => {
    const { store: src } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(src.db, { hash, mime: 'image/png', bytes });

    const work = createEmptyNativeWork();
    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '상태 이미지 보존 테스트',
      description: '',
      work,
    });
    const { chat } = await createChatAsync(src, { title: '초기 상태 채팅', botId: bot.id });
    const blobUrl = `/api/package-image-blobs/${hash}`;
    writeSceneCheckpointRow(src, chat.id, ROOT_SCENE_CHECKPOINT_ID, {
      workState: { savedPreview: blobUrl },
      workStateRevision: 1,
      capturedAt: new Date().toISOString(),
    });

    const zip = await collectStream(exportChatBackupArchive(src, chat.id));
    const members = readNativeArchive(zip.length, (offset, len) =>
      zip.subarray(offset, offset + len)
    );
    expect(members.has(`images/${hash}.bin`)).toBe(true);

    // Import into a completely empty destination workspace and verify the image blob + state survive
    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-${randomUUID()}`);
    expect(imported.created).toBe(true);
    const restoredBlob = readImage(dst.db, prepared.manifest.images[0]!.hash);
    expect(restoredBlob.bytes.byteLength).toBeGreaterThan(0);
    const checkpointRow = dst.db
      .prepare('SELECT body FROM scene_checkpoints WHERE chat_id=? AND checkpoint_id=?')
      .get(imported.chat.id, ROOT_SCENE_CHECKPOINT_ID) as { body: string };
    expect(checkpointRow.body).toContain(
      `/api/package-image-blobs/${prepared.manifest.images[0]!.hash}`
    );
  });

  test('archive export fails loudly instead of writing a silently corrupt ZIP when an external image blob has a 1-byte bitflip', async () => {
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
      title: '무결성 검증 테스트',
      description: '',
      work,
    });

    // Inject a 1-byte bitflip of identical byte length on disk
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    writeFileSync(blobFilePath(blobStoreDir(dbPath), hash), corrupted);

    const bundle = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'preserve');
    await expect(collectStream(exportNativeArchive(store, bundle))).rejects.toThrow(
      /NATIVE_TRANSFER_BLOB_CORRUPT/u
    );
  });

  test('staged import self-heals a pre-existing corrupted image blob when verified healthy bytes are imported', () => {
    const { dir, dbPath, store } = createStore();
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
      title: '자가복구 테스트',
      description: '',
      work,
    });
    const bundle = captureResourceBundle(store, [{ kind: 'content', id: bot.id }], 'preserve');

    // Corrupt the existing blob on disk with same byte length
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    writeFileSync(blobFilePath(blobStoreDir(dbPath), hash), corrupted);
    expect(sha256Hex(readImage(store.db, hash).bytes)).not.toBe(hash);

    // Import verified healthy staged image -> should atomically repair the corrupted blob
    const healthyPath = join(dir, 'healthy.png');
    writeFileSync(healthyPath, bytes);
    const receipt = importPreparedResourceBundle(
      store,
      bundle,
      [{ hash, mime: 'image/png', bytes: bytes.length, path: healthyPath }],
      { idempotencyKey: `heal-${randomUUID()}` }
    );
    expect(receipt.created).toBe(true);
    expect(sha256Hex(readImage(store.db, hash).bytes)).toBe(hash);
  });

  test('staged import overwrites an orphaned corrupt external blob file even when no DB row exists yet', () => {
    const { store: src } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(src.db, { hash, mime: 'image/png', bytes });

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
    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '고아 파일 자가복구 테스트',
      description: '',
      work,
    });
    const bundle = captureResourceBundle(src, [{ kind: 'content', id: bot.id }], 'preserve');

    const { dir: dstDir, dbPath: dstDbPath, store: dst } = createStore();
    const corruptFile = blobFilePath(blobStoreDir(dstDbPath), hash);
    mkdirSync(dirname(corruptFile), { recursive: true });
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    writeFileSync(corruptFile, corrupted);

    const healthyPath = join(dstDir, 'healthy.png');
    writeFileSync(healthyPath, bytes);
    const receipt = importPreparedResourceBundle(
      dst,
      bundle,
      [{ hash, mime: 'image/png', bytes: bytes.length, path: healthyPath }],
      { idempotencyKey: `heal-orphan-${randomUUID()}` }
    );
    expect(receipt.created).toBe(true);
    expect(sha256Hex(readImage(dst.db, hash).bytes)).toBe(hash);
  });

  test('10-03: failed import and rolled-back savepoints reclaim newly written unreferenced blobs while preserving existing blobs and active backup holds', () => {
    const { store: src } = createStore();
    const img1 = tinyPng(1);
    const img2 = tinyPng(2);
    storeImage(src.db, { hash: img1.hash, mime: 'image/png', bytes: img1.bytes });
    storeImage(src.db, { hash: img2.hash, mime: 'image/png', bytes: img2.bytes });

    const work = createEmptyNativeWork();
    work.images = [
      {
        id: 'img-1',
        title: '첫째',
        description: '',
        blobHash: img1.hash,
        mime: 'image/png',
        allowedUse: 'both',
      },
      {
        id: 'img-2',
        title: '둘째',
        description: '',
        blobHash: img2.hash,
        mime: 'image/png',
        allowedUse: 'both',
      },
    ];
    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '실패 롤백 고아 회수 테스트',
      description: '',
      work,
    });
    const bundle = captureResourceBundle(src, [{ kind: 'content', id: bot.id }], 'preserve');

    const { dir: dstDir, dbPath: dstDbPath, store: dst } = createStore();
    const p1 = join(dstDir, 'img1.png');
    const p2 = join(dstDir, 'img2.png');
    writeFileSync(p1, img1.bytes);
    const broken2 = Buffer.from(img2.bytes);
    broken2[broken2.length - 1] ^= 0xff;
    writeFileSync(p2, broken2);

    const blob1 = blobFilePath(blobStoreDir(dstDbPath), img1.hash);
    const blob2 = blobFilePath(blobStoreDir(dstDbPath), img2.hash);

    // 1. Failed bundle import reclaims newly created first blob
    expect(() =>
      importPreparedResourceBundle(
        dst,
        bundle,
        [
          { hash: img1.hash, mime: 'image/png', bytes: img1.bytes.length, path: p1 },
          { hash: img2.hash, mime: 'image/png', bytes: img2.bytes.length, path: p2 },
        ],
        { idempotencyKey: `fail-orphan-${randomUUID()}` }
      )
    ).toThrow(/NATIVE_TRANSFER_FILE_INVALID/u);
    expect(existsSync(blob1)).toBe(false);
    expect(existsSync(blob2)).toBe(false);

    // 2. Fixing second file and retrying succeeds cleanly
    writeFileSync(p2, img2.bytes);
    const retryReceipt = importPreparedResourceBundle(
      dst,
      bundle,
      [
        { hash: img1.hash, mime: 'image/png', bytes: img1.bytes.length, path: p1 },
        { hash: img2.hash, mime: 'image/png', bytes: img2.bytes.length, path: p2 },
      ],
      { idempotencyKey: `retry-orphan-${randomUUID()}` }
    );
    expect(retryReceipt.created).toBe(true);
    expect(existsSync(blob1)).toBe(true);
    expect(existsSync(blob2)).toBe(true);

    // 3. Reusing an already-existing blob in a failed transaction never deletes it
    const img3 = tinyPng(3);
    const blob3 = blobFilePath(blobStoreDir(dstDbPath), img3.hash);
    expect(() =>
      dst.transaction(() => {
        storeImage(dst.db, { hash: img1.hash, mime: 'image/png', bytes: img1.bytes });
        storeImage(dst.db, { hash: img3.hash, mime: 'image/png', bytes: img3.bytes });
        throw new Error('force-rollback');
      })
    ).toThrow('force-rollback');
    expect(existsSync(blob1)).toBe(true);
    expect(existsSync(blob3)).toBe(false);

    // 4. Nested SAVEPOINT rollback reclaims newly created blob on outer commit
    const img4 = tinyPng(4);
    const blob4 = blobFilePath(blobStoreDir(dstDbPath), img4.hash);
    dst.transaction(() => {
      expect(() =>
        dst.transaction(() => {
          storeImage(dst.db, { hash: img4.hash, mime: 'image/png', bytes: img4.bytes });
          throw new Error('savepoint-abort');
        })
      ).toThrow('savepoint-abort');
    });
    expect(existsSync(blob4)).toBe(false);

    // An enclosing savepoint can discard the inner cleanup queue before commit.
    const abortBoth = () =>
      dst.transaction(() =>
        dst.transaction(() => {
          storeImage(dst.db, { hash: img4.hash, mime: 'image/png', bytes: img4.bytes });
          throw new Error('abort-both');
        })
      );
    dst.transaction(() => {
      expect(abortBoth).toThrow('abort-both');
    });
    expect(existsSync(blob4)).toBe(false);
    dst.transaction(() => {
      expect(abortBoth).toThrow('abort-both');
      storeImage(dst.db, { hash: img4.hash, mime: 'image/png', bytes: img4.bytes });
    });
    expect(existsSync(blob4)).toBe(true);

    // 5. Active backup hold defers unlink until hold releases
    const img5 = tinyPng(5);
    const blob5 = blobFilePath(blobStoreDir(dstDbPath), img5.hash);
    const releaseHold = dst.holdBlobUnlinks();
    try {
      expect(() =>
        dst.transaction(() => {
          storeImage(dst.db, { hash: img5.hash, mime: 'image/png', bytes: img5.bytes });
          throw new Error('rollback-during-backup');
        })
      ).toThrow('rollback-during-backup');
      expect(existsSync(blob5)).toBe(true);
    } finally {
      releaseHold();
    }
    expect(existsSync(blob5)).toBe(false);
  });

  test('chat archive export includes chat-only media blobs referenced in rootWorkState and restores them cleanly', async () => {
    const { store: src } = createStore();
    // Minimal valid WOFF2 header ("wOF2", length=64, numTables=1, reserved=0)
    const woff2Bytes = Buffer.alloc(64);
    woff2Bytes.write('wOF2', 0, 'ascii');
    woff2Bytes.writeUInt32BE(64, 8);
    woff2Bytes.writeUInt16BE(1, 12);
    const validatedFont = validatePackageMediaBytes('font', 'font/woff2', woff2Bytes);
    storeMediaBlob(src.db, validatedFont);

    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '채팅 전용 미디어 테스트',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(src, { title: '미디어 상태 채팅', botId: bot.id });
    const mediaUrl = `/api/package-media-blobs/${validatedFont.hash}`;
    writeSceneCheckpointRow(src, chat.id, ROOT_SCENE_CHECKPOINT_ID, {
      workState: { customFontUrl: mediaUrl },
      workStateRevision: 1,
      capturedAt: new Date().toISOString(),
    });

    const zip = await collectStream(exportChatBackupArchive(src, chat.id));
    const members = readNativeArchive(zip.length, (offset, len) =>
      zip.subarray(offset, offset + len)
    );
    expect(members.has(`media/${validatedFont.hash}.bin`)).toBe(true);

    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-media-${randomUUID()}`);
    expect(imported.created).toBe(true);
    expect(readMediaBlob(dst.db, validatedFont.hash).hash).toBe(validatedFont.hash);
  });

  test('audio.guideMd promotes workspace asset URLs identically during dry-run, save, and resource export', async () => {
    const { store } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(store.db, { hash, mime: 'image/png', bytes });
    const owner = store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '소유 작품',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(store, { title: '자산 채팅', botId: owner.id });
    store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run('a', chat.id, '{}', hash);

    const work = createEmptyNativeWork();
    work.audio = {
      guideMd: `/api/assets/a ${'x'.repeat(MAX_WORK_AUDIO_GUIDE_CHARS - '/api/assets/a '.length)}`,
      tracks: [],
    };
    const payload = {
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '오디오 가이드 길이 검증',
      description: '',
      work,
    };

    expect(() => store.product.validateContentDryRun(payload)).toThrow(/NATIVE_WORK_AUDIO/u);
    expect(() => store.product.content(payload)).toThrow(/NATIVE_WORK_AUDIO/u);
  });

  test('workControls promotes /api/assets/... at save time and preserves bundled images across chat archive restore', async () => {
    const { store: src } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(src.db, { hash, mime: 'image/png', bytes });

    const work = createEmptyNativeWork();
    work.controls = [{ id: 'banner', type: 'text', label: '배너 URL', maxLength: 300 }];
    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '옵션 이미지 테스트',
      description: '',
      work,
    });
    const { chat } = await createChatAsync(src, { title: '옵션 채팅', botId: bot.id });
    src.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run('a', chat.id, '{}', hash);

    const updated = updateChatWorkControls(src, chat.id, {
      expectedHeadRevision: chat.headRevision,
      expectedRevision: 0,
      values: { banner: '/api/assets/a' },
    });
    expect(updated.values.banner).toBe(`/api/package-image-blobs/${hash}`);

    const zip = await collectStream(exportChatBackupArchive(src, chat.id));
    const members = readNativeArchive(zip.length, (offset, len) =>
      zip.subarray(offset, offset + len)
    );
    expect(members.has(`images/${hash}.bin`)).toBe(true);

    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-ctrl-${randomUUID()}`);
    expect(imported.created).toBe(true);
    const restoredCp = readSceneCheckpoint(dst, imported.chat.id, ROOT_SCENE_CHECKPOINT_ID);
    const restoredUrl = String(restoredCp?.workControls?.banner ?? '');
    const m = /^\/api\/package-image-blobs\/([a-f0-9]{64})$/u.exec(restoredUrl);
    expect(m).not.toBeNull();
    expect(readImage(dst.db, m![1]!).bytes.byteLength).toBeGreaterThan(0);
  });

  test('near-2MiB workState with /api/assets/... is rejected on write instead of silently losing the image on export', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-near-limit-state-'));
    directories.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-near-limit',
      testMode: true,
    });
    apps.push(app);

    const { bytes, hash } = tinyPng();
    storeImage(app.store.db, { hash, mime: 'image/png', bytes });
    const bot = app.store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '용량 경계 테스트',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(app.store, { title: '경계 채팅', botId: bot.id });
    app.store.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run('a', chat.id, '{}', hash);

    // Seed 3 chunks totaling just under 2 MiB (leaving ~50 bytes free — fits /api/assets/a raw, overflows after promotion)
    const chunkSize = 699_000;
    for (let i = 0; i < 3; i++) {
      const seed = await app.inject({
        method: 'POST',
        url: `/api/chats/${chat.id}/work-state-actions`,
        payload: {
          operations: [{ type: 'setState', key: `pad${i}`, value: 'x'.repeat(chunkSize) }],
        },
      });
      expect(seed.statusCode).toBe(200);
    }
    const existingLen = Buffer.byteLength(
      JSON.stringify(readSceneCheckpoint(app.store, chat.id, ROOT_SCENE_CHECKPOINT_ID)?.workState),
      'utf8'
    );
    const fillerLen = WORK_STATE_MAX_JSON_BYTES - existingLen - 35;
    expect(fillerLen).toBeGreaterThan(0);
    const fill = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        operations: [{ type: 'setState', key: 'fill', value: 'y'.repeat(fillerLen) }],
      },
    });
    expect(fill.statusCode).toBe(200);

    // Adding `/api/assets/a` would fit unpromoted (~23 bytes), but exceeds 2 MiB once promoted to `/api/package-image-blobs/<64-hex>` (~97 bytes)
    const res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        operations: [{ type: 'setState', key: 'img', value: '/api/assets/a' }],
      },
    });
    expect(res.statusCode).toBe(400);

    // Even if a pre-existing legacy DB row somehow overflows after promotion, export fails loudly rather than dropping the image
    const nearFull = readSceneCheckpoint(app.store, chat.id, ROOT_SCENE_CHECKPOINT_ID)!.workState!;
    writeSceneCheckpointRow(app.store, chat.id, ROOT_SCENE_CHECKPOINT_ID, {
      workState: { ...nearFull, img: '/api/assets/a' },
      workStateRevision: 10,
      capturedAt: new Date().toISOString(),
    });
    expect(() => exportChatBackupArchive(app.store, chat.id)).toThrow(/CHAT_BACKUP_INVALID/u);
  });

  test('16-level nested array accepted by live setState round-trips cleanly through chat archive export and restore, while 17-level is rejected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-depth-parity-'));
    directories.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-depth-parity',
      testMode: true,
    });
    apps.push(app);

    const bot = app.store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '중첩 깊이 일치 테스트',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat } = await createChatAsync(app.store, { title: '깊이 채팅', botId: bot.id });

    const makeNestedArray = (levels: number): unknown => {
      let node: unknown = 'leaf';
      for (let i = 0; i < levels; i++) node = [node];
      return node;
    };

    // 17 levels -> rejected by live API
    const tooDeep = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        operations: [{ type: 'setState', key: 'deep', value: makeNestedArray(17) }],
      },
    });
    expect(tooDeep.statusCode).toBe(400);

    // 16 levels -> accepted by live API AND must restore cleanly via prepareNativeArchive + importPreparedChatBackup
    const exact16 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-state-actions`,
      payload: {
        operations: [{ type: 'setState', key: 'deep', value: makeNestedArray(16) }],
      },
    });
    expect(exact16.statusCode).toBe(200);

    const zip = await collectStream(exportChatBackupArchive(app.store, chat.id));
    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-depth16-${randomUUID()}`);
    expect(imported.created).toBe(true);
    const restoredCp = readSceneCheckpoint(dst, imported.chat.id, ROOT_SCENE_CHECKPOINT_ID);
    expect(restoredCp?.workState?.deep).toEqual(makeNestedArray(16));
  });

  test('work.controls default asset URL promotes on save and survives chat creation + option override + chat archive restore', async () => {
    const { store: src } = createStore();
    const { bytes, hash } = tinyPng();
    storeImage(src.db, { hash, mime: 'image/png', bytes });

    const seedWork = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '자산 시드',
      description: '',
      work: createEmptyNativeWork(),
    });
    const { chat: assetChat } = await createChatAsync(src, {
      title: '자산 채팅',
      botId: seedWork.id,
    });
    src.db
      .prepare('INSERT INTO assets(id,chat_id,body,hash) VALUES(?,?,?,?)')
      .run('a', assetChat.id, '{}', hash);

    const work = createEmptyNativeWork();
    work.controls = [
      {
        id: 'banner',
        type: 'text',
        label: '배너 기본값',
        default: '/api/assets/a',
        maxLength: 300,
      },
    ];
    const bot = src.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '옵션 기본값 이미지 작품',
      description: '',
      work,
    });
    // ProductStore promotes work.controls[].default on save
    expect(
      bot.format === NATIVE_WORK_FORMAT && bot.work.controls?.[0]?.type === 'text'
        ? bot.work.controls[0].default
        : null
    ).toBe(`/api/package-image-blobs/${hash}`);

    // Create chat and override banner option -> initialValues still holds the default image URL!
    const { chat } = await createChatAsync(src, { title: '옵션 기본값 채팅', botId: bot.id });
    updateChatWorkControls(src, chat.id, {
      expectedHeadRevision: chat.headRevision,
      expectedRevision: 0,
      values: { banner: '다른 값으로 변경' },
    });

    const zip = await collectStream(exportChatBackupArchive(src, chat.id));
    const members = readNativeArchive(zip.length, (offset, len) =>
      zip.subarray(offset, offset + len)
    );
    expect(members.has(`images/${hash}.bin`)).toBe(true);

    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-default-${randomUUID()}`);
    expect(imported.created).toBe(true);
    const restoredProfile = dst.profiles.get(imported.chat.id);
    const initialBanner = String(restoredProfile.workSession?.initialValues.banner ?? '');
    const m = /^\/api\/package-image-blobs\/([a-f0-9]{64})$/u.exec(initialBanner);
    expect(m).not.toBeNull();
    expect(readImage(dst.db, m![1]!).bytes.byteLength).toBeGreaterThan(0);
  });

  test('POST /work-script-actions enforces the same 16-level nesting depth bound as backup restore (rejecting 17-level setState and 16-level appendState)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uimori-script-depth-parity-'));
    directories.push(dir);
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-script-depth-parity',
      testMode: true,
    });
    apps.push(app);

    const work = createEmptyNativeWork();
    work.scripts = {
      entry: 'main.js',
      modules: [
        {
          id: 'main.js',
          source: `
            function nest(n) {
              let node = 'leaf';
              for (let i = 0; i < n; i++) node = [node];
              return node;
            }
            export function onAction(ctx) {
              if (ctx.action.name === 'set17') ctx.setState('deep', nest(17));
              else if (ctx.action.name === 'append16') ctx.appendState('arr', nest(16));
              else if (ctx.action.name === 'set16') ctx.setState('deep', nest(16));
              return {};
            }
          `,
        },
      ],
    };
    const bot = app.store.product.content({
      kind: 'bot',
      format: NATIVE_WORK_FORMAT,
      title: '스크립트 중첩 깊이 테스트',
      description: '',
      work,
    });
    const { chat } = await createChatAsync(app.store, {
      title: '스크립트 깊이 채팅',
      botId: bot.id,
    });

    const set17 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-script-actions`,
      payload: { action: 'set17' },
    });
    expect(set17.statusCode).toBe(400);

    const append16 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-script-actions`,
      payload: { action: 'append16' },
    });
    expect(append16.statusCode).toBe(400);

    const set16 = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/work-script-actions`,
      payload: { action: 'set16' },
    });
    expect(set16.statusCode).toBe(200);

    const zip = await collectStream(exportChatBackupArchive(app.store, chat.id));
    const { store: dst } = createStore();
    const uploadId = randomBytes(16).toString('hex');
    const uploadsDir = uploadDirectory(dst.path);
    mkdirSync(uploadsDir, { recursive: true });
    writeFileSync(join(uploadsDir, `${uploadId}.bin`), zip);
    const preparedSummary = await prepareNativeArchive(dst, uploadId, 'chat');
    const prepared = readPreparedArchive(
      dst,
      preparedSummary.preparedId,
      preparedSummary.digest,
      'chat'
    );
    const imported = importPreparedChatBackup(dst, prepared, `import-script-16-${randomUUID()}`);
    expect(imported.created).toBe(true);
  });
});
