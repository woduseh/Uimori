import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { inflateRawSync } from 'node:zlib';
import Fastify from 'fastify';
import sharp from 'sharp';
import { describe, expect, test } from 'vitest';
import type { ManuscriptBookInput } from '../core/manuscript-export.js';
import type { Content, PromptPreset } from '../core/product.js';
import {
  buildEpubBuffer,
  buildEpubBufferAsync,
  type EpubBookInput,
} from '../server/chat/epub-builder.js';
import {
  exportManuscriptFile,
  exportManuscriptFileAsync,
} from '../server/chat/manuscript-export.js';
import { readExternalBlob, readExternalBlobAsync } from '../server/db/blob-store.js';
import {
  captureIllustrations,
  captureIllustrationsBinaryAsync,
} from '../server/illustration/illustration-copy.js';
import { processImage } from '../server/illustration/image-processing.js';
import { readImage, readImageAsync, storeImage } from '../server/illustration/image-storage.js';
import { putImageBlob, putValidatedImageBlob } from '../server/illustration/package-images.js';
import { exportNativeArchive } from '../server/library/native-transfer-archive.js';
import {
  nativeArchiveStream,
  readNativeArchive,
} from '../server/library/native-transfer-archive-codec.js';
import { captureResourceBundle } from '../server/library/resource-bundle.js';
import { transferRoutes } from '../server/library/transfer-routes.js';
import { cardZip, readCharacterCard } from '../server/risu/character-card-file.js';
import { encodeRPack, encodeRPackAsync } from '../server/risu/compat/rpack.js';
import {
  exportJson,
  writeEmbeddedRisuModule,
  writeEmbeddedRisuModuleAsync,
  writeRisuPreset,
  writeRisuPresetAsync,
  writeRisuZip,
  writeRisuZipAsync,
} from '../server/risu/risu-export-codec.js';
import {
  exportRisuContent,
  exportRisuContentAsync,
  exportRisuPrompt,
  exportRisuPromptAsync,
  risuExportRoutes,
} from '../server/risu/risu-export.js';
import { analyzeNativeRisuImport } from '../server/risu/risu-native-import.js';
import { readRisuPresetFile } from '../server/risu/risu-preset-file.js';
import { createFixtureChat } from './fixtures/chat.js';
import { nativeContent } from './fixtures/native-content.js';
import { completedSource, createTestStore } from './fixtures/story.js';

type ParsedZipEntry = {
  name: string;
  method: number;
  checksum: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
};

function parseZipEntries(zip: Buffer): ParsedZipEntry[] {
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const count = zip.readUInt16LE(eocdOffset + 10);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);
  const entries: ParsedZipEntry[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const method = zip.readUInt16LE(cursor + 10);
    const checksum = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    entries.push({ name, method, checksum, compressedSize, uncompressedSize, data });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function normalizeOpfUuid(text: string): string {
  return text.replace(/urn:uuid:[0-9a-f-]+/gu, 'urn:uuid:NORMALIZED');
}

async function collectStream(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNIK1/1HwAFVQKH+f6iOwAAAABJRU5ErkJggg==',
  'base64'
);

describe('async export pipeline parity', () => {
  test('readExternalBlobAsync and readImageAsync match sync readers for externalized disk blobs', async () => {
    const store = createTestStore();
    const bytes = randomBytes(48 * 1024);
    const hash = createHash('sha256').update(bytes).digest('hex');
    storeImage(store.db, { hash, mime: 'image/webp', bytes });

    const syncBlob = readExternalBlob(store.db, hash);
    const asyncBlob = await readExternalBlobAsync(store.db, hash);
    expect(syncBlob).not.toBeNull();
    expect(asyncBlob).not.toBeNull();
    expect(asyncBlob!.equals(syncBlob!)).toBe(true);

    const syncImg = readImage(store.db, hash);
    const asyncImg = await readImageAsync(store.db, hash);
    expect(asyncImg.hash).toBe(syncImg.hash);
    expect(asyncImg.mime).toBe(syncImg.mime);
    expect(asyncImg.bytes.equals(syncImg.bytes)).toBe(true);
    expect(await readExternalBlobAsync(store.db, '0'.repeat(64))).toBeNull();
  });

  test('buildEpubBufferAsync matches buildEpubBuffer with both base64 and raw Buffer inputs', async () => {
    const imgA = randomBytes(64 * 1024);
    const imgB = randomBytes(32 * 1024);
    const syncBook: ManuscriptBookInput = {
      title: '비동기 원고 테스트',
      mode: 'source',
      exportedAt: '2026-12-21T00:00:00.000Z',
      scenes: [
        {
          number: 1,
          heading: '장면 1 · 새벽',
          paragraphs: ['첫 번째 문단입니다.', '두 번째 문단입니다. *강조*와 함께.'],
          storyUiCards: ['상태 카드: 맑음'],
          illustrations: [
            {
              mime: 'image/webp',
              base64: imgA.toString('base64'),
              title: '첫 삽화',
              afterParagraphIndex: 0,
            },
          ],
        },
        {
          number: 2,
          heading: '장면 2 · 항구',
          paragraphs: ['바다 냄새가 바람에 실려 왔다.', '배가 천천히 부두를 떠났다.'],
          storyUiCards: [],
          illustrations: [
            {
              mime: 'image/png',
              base64: imgB.toString('base64'),
              title: '항구 풍경',
            },
          ],
        },
      ],
    };
    const rawBufferBook: EpubBookInput = {
      ...syncBook,
      scenes: syncBook.scenes.map((scene, idx) => ({
        ...scene,
        illustrations: scene.illustrations.map(({ base64: _b64, ...rest }) => ({
          ...rest,
          bytes: idx === 0 ? imgA : imgB,
        })),
      })),
    };

    const syncZip = buildEpubBuffer(syncBook);
    const asyncFromBase64 = await buildEpubBufferAsync(syncBook);
    const asyncFromBytes = await buildEpubBufferAsync(rawBufferBook);

    const syncEntries = parseZipEntries(syncZip);
    for (const candidate of [asyncFromBase64, asyncFromBytes]) {
      const asyncEntries = parseZipEntries(candidate);
      expect(asyncEntries.map((e) => e.name)).toEqual(syncEntries.map((e) => e.name));
      expect(asyncEntries[0]?.name).toBe('mimetype');
      expect(asyncEntries[0]?.method).toBe(0);
      for (let i = 0; i < syncEntries.length; i++) {
        const expected = syncEntries[i]!;
        const actual = asyncEntries[i]!;
        expect(actual.method).toBe(expected.method);
        if (expected.name.startsWith('OEBPS/images/')) {
          expect(actual.method).toBe(0);
        }
        if (expected.name === 'OEBPS/content.opf') {
          expect(normalizeOpfUuid(actual.data.toString('utf8'))).toBe(
            normalizeOpfUuid(expected.data.toString('utf8'))
          );
        } else {
          expect(actual.checksum).toBe(expected.checksum);
          expect(actual.compressedSize).toBe(expected.compressedSize);
          expect(actual.data.equals(expected.data)).toBe(true);
        }
      }
    }
  });

  test('exportManuscriptFileAsync and captureIllustrationsBinaryAsync match sync manuscript export', async () => {
    const store = createTestStore();
    const chat = createFixtureChat(store, '삽화 원고');
    const source = completedSource(store, chat.id, '첫 문단입니다.\n\n두 번째 문단입니다.');
    const imageBytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#335577' },
    })
      .webp()
      .toBuffer();
    const imageHash = createHash('sha256').update(imageBytes).digest('hex');
    storeImage(store.db, { hash: imageHash, mime: 'image/webp', bytes: imageBytes });
    const jobId = randomUUID();
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,created_at,updated_at)
         VALUES(?,?,?,?,'manual','completed',1,1,?,?,?)`
      )
      .run(jobId, chat.id, source.id, source.hash, JSON.stringify({ version: 1 }), now, now);
    store.db
      .prepare(
        `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        randomUUID(),
        jobId,
        chat.id,
        0,
        'image/webp',
        imageHash,
        JSON.stringify({ caption: '바다 일러스트' }),
        now
      );

    const history = store.history(source.id);
    const syncIlls = captureIllustrations(store, history, false);
    const asyncIlls = await captureIllustrationsBinaryAsync(store, history);
    expect(asyncIlls).toHaveLength(syncIlls.length);
    expect(asyncIlls[0]!.bytes.equals(Buffer.from(syncIlls[0]!.base64, 'base64'))).toBe(true);

    const syncMd = exportManuscriptFile(store, chat.id, { format: 'markdown', mode: 'source' });
    const asyncMd = await exportManuscriptFileAsync(store, chat.id, {
      format: 'markdown',
      mode: 'source',
    });
    expect(asyncMd.body.equals(syncMd.body)).toBe(true);

    const syncEpub = exportManuscriptFile(store, chat.id, { format: 'epub', mode: 'source' });
    const asyncEpub = await exportManuscriptFileAsync(store, chat.id, {
      format: 'epub',
      mode: 'source',
    });
    const syncEntries = parseZipEntries(syncEpub.body);
    const asyncEntries = parseZipEntries(asyncEpub.body);
    expect(asyncEntries.map((e) => e.name)).toEqual(syncEntries.map((e) => e.name));
    const imgEntry = asyncEntries.find((e) => e.name.startsWith('OEBPS/images/'));
    expect(imgEntry?.method).toBe(0);
    expect(imgEntry?.data.equals(imageBytes)).toBe(true);
  });

  test('writeRisuZipAsync, encodeRPackAsync, writeEmbeddedRisuModuleAsync, and writeRisuPresetAsync are byte-identical to sync baselines', async () => {
    const bigPayload = randomBytes(600 * 1024);
    expect((await encodeRPackAsync(bigPayload)).equals(encodeRPack(bigPayload))).toBe(true);

    const files = new Map<string, Buffer>([
      ['card.json', Buffer.from(JSON.stringify({ name: 'test', notes: 'a'.repeat(50_000) }))],
      ['assets/icon/main.png', randomBytes(40 * 1024)],
      ['assets/bg/scene.webp', randomBytes(40 * 1024)],
      ['module.risum', randomBytes(30 * 1024)],
    ]);
    const syncZip = writeRisuZip(files);
    const asyncZip = await writeRisuZipAsync(files);
    expect(asyncZip.equals(syncZip)).toBe(true);

    const mod = { name: 'Async Module', description: 'desc', assets: [['a', '', 'png']] };
    const assets = [randomBytes(320 * 1024), randomBytes(16 * 1024)];
    const syncMod = writeEmbeddedRisuModule(mod, assets);
    const asyncMod = await writeEmbeddedRisuModuleAsync(mod, assets);
    expect(asyncMod.equals(syncMod)).toBe(true);

    const preset = {
      name: 'Parity Preset',
      promptTemplate: Array.from({ length: 100 }, (_, i) => ({
        type: 'plain',
        text: `Prompt block ${i}: ${'lorem ipsum '.repeat(40)}`,
      })),
    };
    const syncPreset = writeRisuPreset(preset);
    const asyncPreset = await writeRisuPresetAsync(preset);
    expect(asyncPreset.equals(syncPreset)).toBe(true);
    expect(
      readRisuPresetFile({ name: 'test.risup', base64: asyncPreset.toString('base64') }).preset.name
    ).toBe('Parity Preset');
  });

  test('exportRisuContentAsync and exportRisuPromptAsync match sync baselines byte-for-byte', async () => {
    const store = createTestStore();
    const cardData = {
      name: 'Async Card',
      description: 'Description',
      assets: [{ name: 'main', type: 'icon', uri: 'embeded://assets/main.png', ext: 'png' }],
    };
    const zip = writeRisuZip(
      new Map([
        ['card.json', exportJson({ spec: 'chara_card_v3', spec_version: '3.0', data: cardData })],
        ['assets/main.png', tinyPng],
      ])
    );
    const analyzed = analyzeNativeRisuImport(
      readCharacterCard({ name: 'async.charx', base64: zip.toString('base64') })
    );
    for (const image of analyzed.file.images) putValidatedImageBlob(store.product, image);
    const { id: _id, revision: _rev, ...body } = analyzed.file.contents[0]!.source;
    const saved = store.product.content(body) as Content;

    const syncExport = exportRisuContent(store.product, saved);
    const asyncExport = await exportRisuContentAsync(store.product, saved);
    expect(asyncExport.filename).toBe(syncExport.filename);
    expect(asyncExport.mediaType).toBe(syncExport.mediaType);
    expect(asyncExport.revision).toBe(syncExport.revision);
    expect(asyncExport.contentKind).toBe(syncExport.contentKind);
    expect(asyncExport.bytes.equals(syncExport.bytes)).toBe(true);
    expect(cardZip(asyncExport.bytes).get('assets/main.png')?.().equals(tinyPng)).toBe(true);

    const presetItem: PromptPreset = {
      id: 'preset-1',
      title: 'Test Preset',
      description: '',
      loading: 'manual',
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      program: {
        nativeRisuPreset: {
          version: 1,
          preset: {
            name: 'Test Preset',
            mainPrompt: 'Be helpful.',
            promptTemplate: [{ type: 'plain', text: 'Hello' }],
          },
        },
      },
    } as unknown as PromptPreset;
    const syncPrompt = exportRisuPrompt(presetItem);
    const asyncPrompt = await exportRisuPromptAsync(presetItem);
    expect(asyncPrompt.bytes.equals(syncPrompt.bytes)).toBe(true);
  });

  test('async nativeArchiveStream matches sync entries byte-for-byte and closes snapshot DB on abort', async () => {
    const manifest = Buffer.from(JSON.stringify({ ok: true }));
    const hash = createHash('sha256').update(tinyPng).digest('hex');
    const syncBytes = await collectStream(
      nativeArchiveStream([
        { name: 'manifest.json', read: () => manifest },
        { name: `images/${hash}.bin`, read: () => tinyPng },
      ])
    );
    const asyncBytes = await collectStream(
      nativeArchiveStream([
        { name: 'manifest.json', read: async () => manifest },
        {
          name: `images/${hash}.bin`,
          read: async () => {
            await new Promise<void>((resolve) => setImmediate(resolve));
            return tinyPng;
          },
        },
      ])
    );
    expect(asyncBytes.equals(syncBytes)).toBe(true);
    const members = readNativeArchive(asyncBytes.length, (offset, len) =>
      asyncBytes.subarray(offset, offset + len)
    );
    expect(members.get(`images/${hash}.bin`)!().equals(tinyPng)).toBe(true);

    // Verify early stream destruction cleans up without throwing
    const store = createTestStore();
    const processed = await processImage(tinyPng);
    const storedImg = putImageBlob(store.product, {
      mime: processed.mime,
      base64: processed.bytes.toString('base64'),
    });
    const pkg = nativeContent(
      { name: 'Abort Card', description: 'desc' },
      {
        images: [
          {
            id: 'img-1',
            title: 'One',
            description: '',
            blobHash: storedImg.hash,
            mime: storedImg.mime,
            allowedUse: 'both',
          },
        ],
      }
    );
    const content = store.product.content({
      kind: 'bot',
      title: pkg.title,
      description: pkg.description,
      text: pkg.body,
      loading: 'pinned',
      relatedIds: [],
      package: pkg,
    });
    const bundle = captureResourceBundle(store, [{ kind: 'content', id: content.id }], 'library');
    const stream = exportNativeArchive(store, bundle);
    const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    stream.destroy();
    await closed;
  });
});

describe('event loop responsiveness and non-blocking export path guards', () => {
  test('HTTP export routes keep event loop delay bounded under monitorEventLoopDelay', async () => {
    const store = createTestStore();
    const app = Fastify();
    transferRoutes(app, store, () => {});
    risuExportRoutes(app, store);

    // 1. Illustrated EPUB manuscript download
    const chat = createFixtureChat(store, '반응성 원고');
    const paragraph = '가을 바람이 창가를 스치며 오래된 책장을 넘겼다. '.repeat(20);
    const imgBytes = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#446688' },
    })
      .webp()
      .toBuffer();
    const imgHash = createHash('sha256').update(imgBytes).digest('hex');
    storeImage(store.db, { hash: imgHash, mime: 'image/webp', bytes: imgBytes });
    for (let s = 0; s < 6; s++) {
      const src = completedSource(store, chat.id, `${paragraph}\n\n${paragraph}`);
      const jId = randomUUID();
      const now = new Date().toISOString();
      store.db
        .prepare(
          `INSERT INTO illustration_jobs(id,chat_id,source_revision,source_hash,origin,status,generation,attempt,input,created_at,updated_at)
           VALUES(?,?,?,?,'manual','completed',1,1,?,?,?)`
        )
        .run(jId, chat.id, src.id, src.hash, JSON.stringify({ version: 1 }), now, now);
      store.db
        .prepare(
          `INSERT INTO illustration_images(id,job_id,chat_id,position,mime,hash,body,created_at)
           VALUES(?,?,?,?,?,?,?,?)`
        )
        .run(
          randomUUID(),
          jId,
          chat.id,
          0,
          'image/webp',
          imgHash,
          JSON.stringify({ caption: `삽화 ${s + 1}` }),
          now
        );
    }

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    try {
      const epubRes = await app.inject({
        method: 'POST',
        url: `/api/chats/${chat.id}/manuscript-export/download`,
        payload: { format: 'epub', mode: 'source', includeIllustrations: true },
      });
      expect(epubRes.statusCode).toBe(200);
      expect(epubRes.headers['content-type']).toBe('application/epub+zip');
      expect(epubRes.headers['x-export-filename']).toBeTruthy();
      expect(parseZipEntries(epubRes.rawPayload)[0]?.name).toBe('mimetype');
    } finally {
      histogram.disable();
    }
    const epubMaxMs = histogram.max / 1e6;
    expect(epubMaxMs).toBeLessThan(150);

    // 2. Risu content export route
    const cardData = {
      name: 'Responsive Card',
      description: 'Hello '.repeat(4000),
      assets: [{ name: 'main', type: 'icon', uri: 'embeded://assets/main.png', ext: 'png' }],
    };
    const charxZip = writeRisuZip(
      new Map([
        ['card.json', exportJson({ spec: 'chara_card_v3', spec_version: '3.0', data: cardData })],
        ['assets/main.png', tinyPng],
      ])
    );
    const analyzed = analyzeNativeRisuImport(
      readCharacterCard({ name: 'resp.charx', base64: charxZip.toString('base64') })
    );
    for (const image of analyzed.file.images) putValidatedImageBlob(store.product, image);
    const { id: _id, revision: _rev, ...contentBody } = analyzed.file.contents[0]!.source;
    const content = store.product.content(contentBody);

    const risuHist = monitorEventLoopDelay({ resolution: 1 });
    risuHist.enable();
    try {
      const risuRes = await app.inject({
        method: 'GET',
        url: `/api/content/${content.id}/risu-export`,
      });
      expect(risuRes.statusCode).toBe(200);
      expect(risuRes.headers['x-uimori-content-kind']).toBe(content.kind);
      expect(risuRes.headers['x-uimori-revision']).toBe(String(content.revision));
    } finally {
      risuHist.disable();
    }
    expect(risuHist.max / 1e6).toBeLessThan(150);

    // 3. Native archive export route
    const archiveHist = monitorEventLoopDelay({ resolution: 1 });
    archiveHist.enable();
    try {
      const archiveRes = await app.inject({
        method: 'POST',
        url: '/api/native-transfers/export-archive',
        payload: { items: [{ kind: 'content', id: content.id }] },
      });
      expect(archiveRes.statusCode).toBe(200);
      expect(archiveRes.headers['content-type']).toBe('application/zip');
    } finally {
      archiveHist.disable();
    }
    expect(archiveHist.max / 1e6).toBeLessThan(150);
  });

  test('async HTTP export code paths do not invoke deflateRawSync, gzipSync, or readFileSync', () => {
    const repoRoot = process.cwd();
    const readSrc = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');

    const extractFunctionBody = (source: string, signature: string): string => {
      const start = source.indexOf(signature);
      expect(start).toBeGreaterThanOrEqual(0);
      const braceStart = source.indexOf('{', start);
      let depth = 0;
      for (let i = braceStart; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
          depth--;
          if (depth === 0) return source.slice(start, i + 1);
        }
      }
      throw new Error(`Unclosed function ${signature}`);
    };

    const blockingCalls = /\b(?:deflateRawSync|gzipSync|readFileSync)\b/u;

    const blobStoreSrc = readSrc('server/db/blob-store.ts');
    expect(
      extractFunctionBody(blobStoreSrc, 'export async function readExternalBlobAsync')
    ).not.toMatch(blockingCalls);

    const epubBuilderSrc = readSrc('server/chat/epub-builder.ts');
    expect(extractFunctionBody(epubBuilderSrc, 'async function buildZipBufferAsync')).not.toMatch(
      blockingCalls
    );
    expect(
      extractFunctionBody(epubBuilderSrc, 'export async function buildEpubBufferAsync')
    ).not.toMatch(blockingCalls);

    const manuscriptExportSrc = readSrc('server/chat/manuscript-export.ts');
    expect(
      extractFunctionBody(manuscriptExportSrc, 'export async function exportManuscriptFileAsync')
    ).not.toMatch(blockingCalls);

    const transferRoutesSrc = readSrc('server/library/transfer-routes.ts');
    expect(transferRoutesSrc).not.toMatch(blockingCalls);
    expect(transferRoutesSrc).toContain('await exportManuscriptFileAsync');

    const risuCodecSrc = readSrc('server/risu/risu-export-codec.ts');
    expect(
      extractFunctionBody(risuCodecSrc, 'export async function writeRisuZipAsync')
    ).not.toMatch(blockingCalls);
    expect(
      extractFunctionBody(risuCodecSrc, 'export async function writeEmbeddedRisuModuleAsync')
    ).not.toMatch(blockingCalls);
    expect(
      extractFunctionBody(risuCodecSrc, 'export async function writeRisuPresetAsync')
    ).not.toMatch(blockingCalls);

    const risuExportSrc = readSrc('server/risu/risu-export.ts');
    expect(
      extractFunctionBody(risuExportSrc, 'export async function exportRisuContentAsync')
    ).not.toMatch(blockingCalls);
    expect(
      extractFunctionBody(risuExportSrc, 'export async function exportRisuPromptAsync')
    ).not.toMatch(blockingCalls);
    expect(extractFunctionBody(risuExportSrc, 'export function risuExportRoutes')).toContain(
      'await exportRisuContentAsync'
    );
    expect(extractFunctionBody(risuExportSrc, 'export function risuExportRoutes')).toContain(
      'await exportRisuPromptAsync'
    );

    const nativeArchiveSrc = readSrc('server/library/native-transfer-archive.ts');
    expect(
      extractFunctionBody(nativeArchiveSrc, 'export function exportNativeArchive')
    ).not.toMatch(blockingCalls);
    expect(extractFunctionBody(nativeArchiveSrc, 'export function exportNativeArchive')).toContain(
      'readImageAsync'
    );
  });
});
