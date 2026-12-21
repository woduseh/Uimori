import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { afterEach, describe, expect, test } from 'vitest';
import { BUILTIN_THEME_ASSET_FILES } from '../core/builtin-theme-assets.js';
import { resolveAcpPaths } from '../server/acp/acp-environment.js';
import { createApp, type App } from '../server/app.js';
import {
  blobFilePath,
  blobStoreDir,
  deleteExternalBlobsAsync,
  openExternalBlobStream,
  readExternalBlobAsync,
  writeBlobToDirAsync,
  writeExternalBlobAsync,
} from '../server/db/blob-store.js';
import { storeImageAsync } from '../server/illustration/image-storage.js';
import { registerFontAsync } from '../server/library/fonts.js';
import { storeThemeAsset } from '../server/library/theme-assets.js';
import { Store } from '../server/store.js';
import { chatWithSource } from './fixtures/story.js';

const tempDirs: string[] = [];
const openApps: App[] = [];
const openStores: Store[] = [];

function createTempDir(prefix = 'uimori-stream-blob-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function streamToBuffer(body: Buffer | Readable): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function makeFakeWoff2(payloadSize: number): Buffer {
  const size = Math.max(64, payloadSize);
  const buf = Buffer.alloc(size);
  buf.write('wOF2', 0, 'ascii');
  buf.writeUInt32BE(0x00010000, 4);
  buf.writeUInt32BE(size, 8);
  buf.writeUInt16BE(1, 12);
  buf.writeUInt16BE(0, 14);
  buf.writeUInt32BE(size, 16);
  randomBytes(size - 48).copy(buf, 48);
  return buf;
}

function makeLargePng(payloadSize: number): Buffer {
  // Minimal valid PNG header + random payload bytes (for raw blob streaming tests)
  const header = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([header, randomBytes(Math.max(1024, payloadSize - header.length))]);
}

function seedIllustrationImage(
  store: Store,
  chatId: string,
  sourceId: string,
  sourceHash: string,
  jobId: string,
  imageId: string,
  hash: string,
  mime: string
) {
  const now = new Date().toISOString();
  store.db
    .prepare(
      "INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,input,created_at,updated_at) VALUES(?,?,?,?,?,'completed',?,?,?)"
    )
    .run(jobId, chatId, sourceId, sourceHash, 'manual', '{}', now, now);
  store.db
    .prepare(
      'INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at) VALUES(?,?,?,?,?,?,?,?)'
    )
    .run(imageId, jobId, chatId, 0, mime, hash, JSON.stringify({ id: imageId }), now);
}

afterEach(async () => {
  for (const app of openApps.splice(0)) {
    app.server.closeAllConnections?.();
    await app.close();
  }
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Async blob store APIs', () => {
  test('writeExternalBlobAsync, openExternalBlobStream, readExternalBlobAsync, and deleteExternalBlobsAsync work with atomic writes and shared-ref protection', async () => {
    const dir = createTempDir();
    const dbPath = join(dir, 'app.sqlite');
    const store = new Store(dbPath);
    openStores.push(store);

    const bytes = randomBytes(256 * 1024);
    const hash = sha256(bytes);

    // Concurrent duplicate writes must succeed cleanly and leave no temp files
    const results = await Promise.all(
      Array.from({ length: 6 }, () => writeExternalBlobAsync(store.db, hash, bytes))
    );
    expect(results.every((value) => value === true)).toBe(true);

    const target = blobFilePath(blobStoreDir(dbPath), hash);
    expect(existsSync(target)).toBe(true);
    const bucketEntries = readdirSync(join(blobStoreDir(dbPath), 'sha256', hash.slice(0, 2)));
    expect(bucketEntries).toEqual([hash]);

    // Stream read returns a Readable stream with exact byte size and content
    const opened = await openExternalBlobStream(store.db, hash, null);
    expect(opened).not.toBeNull();
    expect(opened!.size).toBe(bytes.byteLength);
    expect(opened!.body).toBeInstanceOf(Readable);
    expect(sha256(await streamToBuffer(opened!.body))).toBe(hash);

    // Async buffer read matches exact bytes
    const asyncBytes = await readExternalBlobAsync(store.db, hash, null);
    expect(asyncBytes).toEqual(bytes);

    // Missing hash returns null
    const missingHash = 'f'.repeat(64);
    expect(await openExternalBlobStream(store.db, missingHash, null)).toBeNull();
    expect(await readExternalBlobAsync(store.db, missingHash, null)).toBeNull();

    // Shared reference protection across image_blobs and theme_assets
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
      .run(hash, 'image/webp', null, bytes.byteLength);
    store.db
      .prepare(
        'INSERT INTO theme_assets(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
      )
      .run(hash, 'image', 'image/webp', null, bytes.byteLength, new Date().toISOString());

    store.db.prepare('DELETE FROM image_blobs WHERE hash=?').run(hash);
    await deleteExternalBlobsAsync(store.db, [hash]);
    expect(existsSync(target)).toBe(true);

    store.db.prepare('DELETE FROM theme_assets WHERE hash=?').run(hash);
    await deleteExternalBlobsAsync(store.db, [hash]);
    expect(existsSync(target)).toBe(false);

    // Direct writeBlobToDirAsync helper writes to arbitrary directory
    const customDir = join(dir, 'custom-blobs');
    await writeBlobToDirAsync(customDir, hash, bytes);
    expect(readFileSync(blobFilePath(customDir, hash))).toEqual(bytes);
  });

  test(':memory: SQLite inline bytes fallback works for openExternalBlobStream, readExternalBlobAsync, and writeExternalBlobAsync', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const bytes = Buffer.from('in-memory-inline-blob-bytes');
      const hash = sha256(bytes);

      expect(await writeExternalBlobAsync(db, hash, bytes)).toBe(false);
      const opened = await openExternalBlobStream(db, hash, bytes);
      expect(opened).not.toBeNull();
      expect(Buffer.isBuffer(opened!.body)).toBe(true);
      expect(opened!.size).toBe(bytes.byteLength);
      expect(opened!.body).toEqual(bytes);

      expect(await readExternalBlobAsync(db, hash, bytes)).toEqual(bytes);
      expect(await openExternalBlobStream(db, hash, null)).toBeNull();
      await expect(deleteExternalBlobsAsync(db, [hash])).resolves.toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe('Binary HTTP streaming routes', () => {
  test('all six binary GET routes preserve exact headers, status codes, error codes, and inline fallback', async () => {
    const dir = createTempDir();
    const acpHome = join(dir, 'acp-home');
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-stream-parity',
      testMode: true,
      maintenance: false,
      updateCheck: false,
      acp: { homeDir: acpHome, workDir: dir },
    });
    openApps.push(app);
    const { store } = app;
    const { chat, source } = chatWithSource(store);

    const png = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 30, g: 90, b: 140, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const pngHash = sha256(png);

    // 1. Seed package image blob + illustration image + chat asset
    await storeImageAsync(store.db, { hash: pngHash, mime: 'image/png', bytes: png });
    const illustrationId = 'ill-stream-1';
    seedIllustrationImage(
      store,
      chat.id,
      source.id,
      source.hash,
      'job-stream-1',
      illustrationId,
      pngHash,
      'image/png'
    );
    const asset = store.product.createAsset(chat.id, {
      mime: 'image/png',
      base64: png.toString('base64'),
      title: 'Stream test asset',
      description: 'desc',
      actor: '',
      outfit: '',
      location: '',
      allowedUse: 'profile',
    });

    // 2. Seed theme asset (async write) and font (async write)
    const themeAsset = await storeThemeAsset(store.db, 'image', png);
    const themeBytes = await readExternalBlobAsync(store.db, themeAsset.hash, null);
    expect(themeBytes).not.toBeNull();

    const fontBytes = makeFakeWoff2(4096);
    const font = await registerFontAsync(store, { title: 'Stream Font', bytes: fontBytes });

    // 3. Seed ACP session + session image file
    const sessionId = 'acp-session-stream-1';
    const now = new Date().toISOString();
    store.db
      .prepare(
        'INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(sessionId, `chat:${chat.id}`, chat.id, 'chat', 'Stream ACP', null, null, now, now);
    const acpPaths = resolveAcpPaths(store.path, { homeDir: acpHome, workDir: dir });
    const sessionBrainDir = join(acpPaths.brainDir, sessionId);
    mkdirSync(sessionBrainDir, { recursive: true });
    const acpFileName = 'preview_stream_1.png';
    writeFileSync(join(sessionBrainDir, acpFileName), png);

    // Route 1: GET /api/illustration-images/:id
    const illRes = await app.inject({
      method: 'GET',
      url: `/api/illustration-images/${illustrationId}`,
    });
    expect(illRes.statusCode).toBe(200);
    expect(illRes.headers['x-content-type-options']).toBe('nosniff');
    expect(illRes.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(illRes.headers['content-type']).toBe('image/png');
    expect(Number(illRes.headers['content-length'])).toBe(png.byteLength);
    expect(sha256(illRes.rawPayload)).toBe(pngHash);

    const illMissing = await app.inject({
      method: 'GET',
      url: '/api/illustration-images/missing-id',
    });
    expect(illMissing.statusCode).toBe(404);
    expect(illMissing.headers['cache-control']).toBe('no-store');
    expect(illMissing.body).toContain('Illustration image not found');

    // Route 2: GET /api/package-image-blobs/:hash (full + thumbnail + 400 + 404)
    const pkgRes = await app.inject({ method: 'GET', url: `/api/package-image-blobs/${pngHash}` });
    expect(pkgRes.statusCode).toBe(200);
    expect(pkgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(pkgRes.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(pkgRes.headers['content-type']).toBe('image/png');
    expect(Number(pkgRes.headers['content-length'])).toBe(png.byteLength);
    expect(sha256(pkgRes.rawPayload)).toBe(pngHash);

    const thumbRes = await app.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${pngHash}?w=256`,
    });
    expect(thumbRes.statusCode).toBe(200);
    expect(thumbRes.headers['content-type']).toBe('image/webp');
    expect(Number(thumbRes.headers['content-length'])).toBe(thumbRes.rawPayload.byteLength);

    const badWidthRes = await app.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${pngHash}?w=999`,
    });
    expect(badWidthRes.statusCode).toBe(400);
    expect(badWidthRes.body).toContain('Unsupported image width');

    const pkgMissing = await app.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${'0'.repeat(64)}`,
    });
    expect(pkgMissing.statusCode).toBe(404);
    expect(pkgMissing.body).toContain('IMAGE_NOT_FOUND');

    // Route 3: GET /api/assets/:id
    const assetRes = await app.inject({ method: 'GET', url: `/api/assets/${asset.id}` });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.headers['x-content-type-options']).toBe('nosniff');
    expect(assetRes.headers['cache-control']).toBe('private, max-age=86400');
    expect(assetRes.headers['content-type']).toBe('image/png');
    expect(Number(assetRes.headers['content-length'])).toBe(png.byteLength);
    expect(sha256(assetRes.rawPayload)).toBe(pngHash);

    const assetMissing = await app.inject({ method: 'GET', url: '/api/assets/nonexistent-asset' });
    expect(assetMissing.statusCode).toBe(404);
    expect(assetMissing.body).toContain('IMAGE_NOT_FOUND');

    // Route 4: GET /api/theme-assets/:hash (stored + built-in + 404)
    const themeRes = await app.inject({
      method: 'GET',
      url: `/api/theme-assets/${themeAsset.hash}`,
    });
    expect(themeRes.statusCode).toBe(200);
    expect(themeRes.headers['x-content-type-options']).toBe('nosniff');
    expect(themeRes.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(themeRes.headers['content-type']).toBe(themeAsset.mime);
    expect(Number(themeRes.headers['content-length'])).toBe(themeBytes!.byteLength);
    expect(sha256(themeRes.rawPayload)).toBe(themeAsset.hash);

    const builtin = BUILTIN_THEME_ASSET_FILES[0];
    if (builtin) {
      const builtinRes = await app.inject({
        method: 'GET',
        url: `/api/theme-assets/${builtin.hash}`,
      });
      expect(builtinRes.statusCode).toBe(200);
      expect(builtinRes.headers['content-type']).toBe(builtin.mime);
      expect(sha256(builtinRes.rawPayload)).toBe(builtin.hash);
    }

    const themeMissing = await app.inject({
      method: 'GET',
      url: `/api/theme-assets/${'1'.repeat(64)}`,
    });
    expect(themeMissing.statusCode).toBe(404);
    expect(themeMissing.body).toContain('THEME_ASSET_NOT_FOUND');

    // Route 5: GET /api/fonts/:id/file
    const fontRes = await app.inject({ method: 'GET', url: `/api/fonts/${font.id}/file` });
    expect(fontRes.statusCode).toBe(200);
    expect(fontRes.headers['x-content-type-options']).toBe('nosniff');
    expect(fontRes.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(fontRes.headers['content-type']).toBe(font.mimeType);
    expect(Number(fontRes.headers['content-length'])).toBe(fontBytes.byteLength);
    expect(sha256(fontRes.rawPayload)).toBe(font.id);

    const fontMissing = await app.inject({
      method: 'GET',
      url: `/api/fonts/${'2'.repeat(64)}/file`,
    });
    expect(fontMissing.statusCode).toBe(404);
    expect(fontMissing.body).toContain('FONT_NOT_FOUND');

    // Route 6: GET /api/acp/sessions/:id/images/:name
    const acpRes = await app.inject({
      method: 'GET',
      url: `/api/acp/sessions/${sessionId}/images/${acpFileName}`,
    });
    expect(acpRes.statusCode).toBe(200);
    expect(acpRes.headers['x-content-type-options']).toBe('nosniff');
    expect(acpRes.headers['cache-control']).toBe('private, max-age=3600');
    expect(acpRes.headers['content-type']).toBe('image/png');
    expect(Number(acpRes.headers['content-length'])).toBe(png.byteLength);
    expect(sha256(acpRes.rawPayload)).toBe(pngHash);

    const acpMissingSession = await app.inject({
      method: 'GET',
      url: `/api/acp/sessions/missing-session/images/${acpFileName}`,
    });
    expect(acpMissingSession.statusCode).toBe(404);
    expect(acpMissingSession.body).toContain('ACP_SESSION_NOT_FOUND');

    const acpInvalidName = await app.inject({
      method: 'GET',
      url: `/api/acp/sessions/${sessionId}/images/..%2Fescape.png`,
    });
    expect(acpInvalidName.statusCode).toBe(400);
    expect(acpInvalidName.body).toContain('INVALID_REQUEST');

    // Missing externalized file on disk returns clean 404 JSON error before streaming
    rmSync(blobFilePath(blobStoreDir(store.path), font.id));
    const missingDiskFont = await app.inject({ method: 'GET', url: `/api/fonts/${font.id}/file` });
    expect(missingDiskFont.statusCode).toBe(404);
    expect(missingDiskFont.headers['cache-control']).toBe('no-store');
    expect(missingDiskFont.body).toContain('FONT_NOT_FOUND');

    // Inline bytes fallback when DB row contains inline bytes
    const inlineBytes = Buffer.from('inline-fallback-image-bytes');
    const inlineHash = sha256(inlineBytes);
    store.db
      .prepare('INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?)')
      .run(inlineHash, 'image/png', inlineBytes, inlineBytes.byteLength);
    const inlineRes = await app.inject({
      method: 'GET',
      url: `/api/package-image-blobs/${inlineHash}`,
    });
    expect(inlineRes.statusCode).toBe(200);
    expect(Number(inlineRes.headers['content-length'])).toBe(inlineBytes.byteLength);
    expect(inlineRes.rawPayload).toEqual(inlineBytes);
  });

  test('concurrent multi-megabyte blob GETs across all six routes preserve hashes and keep event-loop lag low', async () => {
    const dir = createTempDir('uimori-stream-perf-');
    const acpHome = join(dir, 'acp-home');
    const app = await createApp({
      dbPath: join(dir, 'app.sqlite'),
      buildId: 'test-stream-perf',
      testMode: true,
      maintenance: false,
      updateCheck: false,
      acp: { homeDir: acpHome, workDir: dir },
    });
    openApps.push(app);
    const { store } = app;
    const { chat, source } = chatWithSource(store);

    const payloadSize = 2 * 1024 * 1024;
    const illBytes = makeLargePng(payloadSize);
    const pkgBytes = makeLargePng(payloadSize);
    const assetBytes = makeLargePng(payloadSize);
    const themeBytes = makeLargePng(payloadSize);
    const fontBytes = makeFakeWoff2(payloadSize);
    const acpBytes = makeLargePng(payloadSize);

    const illHash = sha256(illBytes);
    const pkgHash = sha256(pkgBytes);
    const assetHash = sha256(assetBytes);
    const themeHash = sha256(themeBytes);
    const fontHash = sha256(fontBytes);
    const acpHash = sha256(acpBytes);

    await Promise.all([
      storeImageAsync(store.db, { hash: illHash, mime: 'image/png', bytes: illBytes }),
      storeImageAsync(store.db, { hash: pkgHash, mime: 'image/png', bytes: pkgBytes }),
      storeImageAsync(store.db, { hash: assetHash, mime: 'image/png', bytes: assetBytes }),
      writeExternalBlobAsync(store.db, themeHash, themeBytes),
      registerFontAsync(store, { title: 'Large Stream Font', bytes: fontBytes }),
    ]);

    const now = new Date().toISOString();
    const illId = 'ill-large-1';
    seedIllustrationImage(
      store,
      chat.id,
      source.id,
      source.hash,
      'job-large-1',
      illId,
      illHash,
      'image/png'
    );

    const assetId = 'asset-large-1';
    store.db.prepare('INSERT INTO assets(id,chat_id,hash,body) VALUES(?,?,?,?)').run(
      assetId,
      chat.id,
      assetHash,
      JSON.stringify({
        id: assetId,
        chatId: chat.id,
        revision: 1,
        hash: assetHash,
        mime: 'image/png',
        title: 'Large Asset',
        description: '',
        actor: '',
        outfit: '',
        location: '',
        allowedUse: 'profile',
        createdAt: now,
      })
    );

    store.db
      .prepare(
        'INSERT INTO theme_assets(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
      )
      .run(themeHash, 'image', 'image/png', null, themeBytes.byteLength, now);

    const sessionId = 'acp-large-1';
    store.db
      .prepare(
        'INSERT INTO acp_sessions(id,scope_key,chat_id,scope,title,model_id,thought_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(sessionId, `chat:${chat.id}`, chat.id, 'chat', 'Large ACP', null, null, now, now);
    const acpPaths = resolveAcpPaths(store.path, { homeDir: acpHome, workDir: dir });
    const sessionBrainDir = join(acpPaths.brainDir, sessionId);
    mkdirSync(sessionBrainDir, { recursive: true });
    writeFileSync(join(sessionBrainDir, 'large_output.png'), acpBytes);

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const targets = [
      {
        url: `${baseUrl}/api/illustration-images/${illId}`,
        hash: illHash,
        size: illBytes.byteLength,
        cache: 'private, max-age=31536000, immutable',
        mime: 'image/png',
      },
      {
        url: `${baseUrl}/api/package-image-blobs/${pkgHash}`,
        hash: pkgHash,
        size: pkgBytes.byteLength,
        cache: 'private, max-age=31536000, immutable',
        mime: 'image/png',
      },
      {
        url: `${baseUrl}/api/assets/${assetId}`,
        hash: assetHash,
        size: assetBytes.byteLength,
        cache: 'private, max-age=86400',
        mime: 'image/png',
      },
      {
        url: `${baseUrl}/api/theme-assets/${themeHash}`,
        hash: themeHash,
        size: themeBytes.byteLength,
        cache: 'private, max-age=31536000, immutable',
        mime: 'image/png',
      },
      {
        url: `${baseUrl}/api/fonts/${fontHash}/file`,
        hash: fontHash,
        size: fontBytes.byteLength,
        cache: 'private, max-age=31536000, immutable',
        mime: 'font/woff2',
      },
      {
        url: `${baseUrl}/api/acp/sessions/${sessionId}/images/large_output.png`,
        hash: acpHash,
        size: acpBytes.byteLength,
        cache: 'private, max-age=3600',
        mime: 'image/png',
      },
    ];

    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    try {
      // 18 concurrent 2 MB GETs across all 6 routes
      const requests = Array.from({ length: 18 }, (_, index) => {
        const target = targets[index % targets.length]!;
        return fetch(target.url).then(async (res) => {
          expect(res.status).toBe(200);
          expect(res.headers.get('x-content-type-options')).toBe('nosniff');
          expect(res.headers.get('cache-control')).toBe(target.cache);
          expect(res.headers.get('content-type')).toBe(target.mime);
          expect(Number(res.headers.get('content-length'))).toBe(target.size);
          const buf = Buffer.from(await res.arrayBuffer());
          expect(sha256(buf)).toBe(target.hash);
        });
      });
      await Promise.all(requests);
    } finally {
      histogram.disable();
    }

    const p99Ms = histogram.percentile(99) / 1e6;
    expect(p99Ms).toBeLessThan(80);

    // Client abort mid-stream closes cleanly and server remains responsive
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(`${baseUrl}/api/package-image-blobs/${pkgHash}`, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNRESET') resolve();
        else reject(error);
      });
      req.end();
    });

    const controlRes = await fetch(`${baseUrl}/api/test/control`);
    expect(controlRes.status).toBe(200);
  });

  test('binary GET route modules do not regress to synchronous readFileSync or readExternalBlob on request paths', () => {
    const routeChecks = [
      {
        file: 'server/illustration/illustration-routes.ts',
        forbidden: ['readExternalBlob', 'readFileSync'],
      },
      {
        file: 'server/illustration/package-images.ts',
        forbidden: ['readImage(', 'readFileSync'],
      },
      {
        file: 'server/chat/chat-asset-routes.ts',
        forbidden: ['product.asset(', 'readFileSync'],
      },
      {
        file: 'server/acp/acp-routes.ts',
        forbidden: ['readAcpSessionImage', 'readFileSync'],
      },
    ];
    for (const check of routeChecks) {
      const source = readFileSync(join(import.meta.dirname, '..', check.file), 'utf8');
      for (const token of check.forbidden) {
        expect(source).not.toContain(token);
      }
    }
  });
});
