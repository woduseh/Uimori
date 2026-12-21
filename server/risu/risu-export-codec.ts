import { createCipheriv, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { crc32, deflateRaw, deflateRawSync, gzip, gzipSync } from 'node:zlib';
import { pack } from '../../core/msgpack.js';
import {
  RISU_IMPORT_MAX_BYTES,
  RISU_IMPORT_MAX_ENTRY_BYTES,
  RISU_IMPORT_MAX_JSON_BYTES,
  RISU_IMPORT_MAX_UPLOAD_BYTES,
  RISU_IMPORT_MAX_ZIP_MEMBERS,
  risuImportExpandedLimit,
} from '../../core/risu-import.js';
import { encodeRPack, encodeRPackAsync } from './compat/rpack.js';

import { AppError } from '../app-errors.js';

const deflateRawAsync = promisify(deflateRaw);
const gzipAsync = promisify(gzip);
const DEFAULT_RISU_ZIP_CONCURRENCY = 4;
const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export const exportLimit = (size: number, maximum = RISU_IMPORT_MAX_UPLOAD_BYTES) => {
  if (size > maximum) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
};
export function exportJson(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > RISU_IMPORT_MAX_JSON_BYTES) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  return bytes;
}
export function assertExportPath(path: string): void {
  if (
    !path ||
    path.length > 4000 ||
    /[\\:\p{Cc}]/u.test(path) ||
    path.startsWith('/') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new AppError(409, 'RISU_EXPORT_ASSET_PATH');
}

type RisuZipEntry = {
  path: Buffer;
  bytes: Buffer;
  compressed: Buffer;
  checksum: number;
  stored: boolean;
};

function finalizeRisuZip(entries: RisuZipEntry[], expanded: number, fileCount: number): Buffer {
  let size = entries.reduce(
    (sum, entry) =>
      sum +
      76 +
      entry.path.length * 2 +
      (entry.stored ? entry.bytes.length : entry.compressed.length),
    22
  );
  exportLimit(size);
  const candidates = entries
    .filter((entry) => !entry.stored)
    .sort((a, b) => b.bytes.length - b.compressed.length - (a.bytes.length - a.compressed.length));
  for (const entry of candidates) {
    if (expanded <= risuImportExpandedLimit(size)) break;
    const increase = entry.bytes.length - entry.compressed.length;
    if (size + increase > RISU_IMPORT_MAX_UPLOAD_BYTES) continue;
    entry.stored = true;
    size += increase;
  }
  if (expanded > risuImportExpandedLimit(size)) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  const local: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const { path, bytes, compressed, checksum, stored } of entries) {
    const payload = stored ? bytes : compressed;
    const method = stored ? 0 : 8;
    const header = Buffer.alloc(30),
      directory = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(path.length, 26);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(payload.length, 20);
    directory.writeUInt32LE(bytes.length, 24);
    directory.writeUInt16LE(path.length, 28);
    directory.writeUInt32LE(offset, 42);
    local.push(header, path, payload);
    central.push(directory, path);
    offset += header.length + path.length + payload.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(fileCount, 8);
  end.writeUInt16LE(fileCount, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  exportLimit(offset + directory.length + end.length);
  return Buffer.concat([...local, directory, end]);
}

export function writeRisuZip(files: Map<string, Buffer>): Buffer {
  if (files.size > RISU_IMPORT_MAX_ZIP_MEMBERS) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  const storedSize = [...files].reduce(
    (size, [name, bytes]) => size + 76 + Buffer.byteLength(name) * 2 + bytes.length,
    22
  );
  let expanded = 0;
  const entries: RisuZipEntry[] = [...files].map(([name, bytes]) => {
    assertExportPath(name);
    exportLimit(bytes.length, RISU_IMPORT_MAX_ENTRY_BYTES);
    exportLimit((expanded += bytes.length), risuImportExpandedLimit(RISU_IMPORT_MAX_UPLOAD_BYTES));
    const compressed =
      storedSize <= RISU_IMPORT_MAX_UPLOAD_BYTES && /\.(?:png|jpe?g|webp|avif|gif)$/iu.test(name)
        ? bytes
        : deflateRawSync(bytes);
    return {
      path: Buffer.from(name),
      bytes,
      compressed,
      checksum: crc32(bytes),
      stored: compressed.length >= bytes.length,
    };
  });
  return finalizeRisuZip(entries, expanded, files.size);
}

export async function writeRisuZipAsync(
  files: Map<string, Buffer>,
  concurrency = DEFAULT_RISU_ZIP_CONCURRENCY
): Promise<Buffer> {
  if (files.size > RISU_IMPORT_MAX_ZIP_MEMBERS) throw new AppError(413, 'RISU_EXPORT_TOO_LARGE');
  const fileList = [...files];
  const storedSize = fileList.reduce(
    (size, [name, bytes]) => size + 76 + Buffer.byteLength(name) * 2 + bytes.length,
    22
  );
  let expanded = 0;
  for (const [name, bytes] of fileList) {
    assertExportPath(name);
    exportLimit(bytes.length, RISU_IMPORT_MAX_ENTRY_BYTES);
    exportLimit((expanded += bytes.length), risuImportExpandedLimit(RISU_IMPORT_MAX_UPLOAD_BYTES));
  }
  const entries = new Array<RisuZipEntry>(fileList.length);
  const workerCount = Math.max(1, Math.min(concurrency, fileList.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < fileList.length) {
        const index = cursor++;
        const [name, bytes] = fileList[index]!;
        const useStore =
          storedSize <= RISU_IMPORT_MAX_UPLOAD_BYTES &&
          /\.(?:png|jpe?g|webp|avif|gif)$/iu.test(name);
        const compressed = useStore ? bytes : await deflateRawAsync(bytes);
        entries[index] = {
          path: Buffer.from(name),
          bytes,
          compressed,
          checksum: crc32(bytes),
          stored: compressed.length >= bytes.length,
        };
        if (useStore) {
          await yieldEventLoop();
        }
      }
    })
  );
  return finalizeRisuZip(entries, expanded, files.size);
}

// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/process/modules.ts#L61-L122 (2026-11-20):
// Risu writes a module as magic byte 111 and version byte 0, the RPack-encoded
// `{ module, type: 'risuModule' }` JSON after a 4-byte length, each asset as byte 1 plus a
// 4-byte length and its RPack bytes, then a 0 byte.
export function writeEmbeddedRisuModule(module: Record<string, unknown>, assets: Buffer[]): Buffer {
  const json = exportJson({ type: 'risuModule', module });
  exportLimit(7 + json.length + assets.reduce((sum, bytes) => sum + 5 + bytes.length, 0));
  const payload = (bytes: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return [length, encodeRPack(bytes)];
  };
  for (const bytes of assets) exportLimit(bytes.length, RISU_IMPORT_MAX_ENTRY_BYTES);
  return Buffer.concat([
    Buffer.from([111, 0]),
    ...payload(json),
    ...assets.flatMap((bytes) => [Buffer.from([1]), ...payload(bytes)]),
    Buffer.from([0]),
  ]);
}

export async function writeEmbeddedRisuModuleAsync(
  module: Record<string, unknown>,
  assets: Buffer[]
): Promise<Buffer> {
  const json = exportJson({ type: 'risuModule', module });
  exportLimit(7 + json.length + assets.reduce((sum, bytes) => sum + 5 + bytes.length, 0));
  for (const bytes of assets) exportLimit(bytes.length, RISU_IMPORT_MAX_ENTRY_BYTES);
  const payloadAsync = async (bytes: Buffer): Promise<[Buffer, Buffer]> => {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return [length, await encodeRPackAsync(bytes)];
  };
  const parts: Buffer[] = [Buffer.from([111, 0]), ...(await payloadAsync(json))];
  for (const bytes of assets) {
    parts.push(Buffer.from([1]), ...(await payloadAsync(bytes)));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/storage/database.svelte.ts#L2308-L2318 (2026-11-20):
// Risu's .risup export is RPack(compressSync(msgpack({ presetVersion: 2, type: 'preset',
// preset }))), where `preset` is the msgpack preset encrypted with the constant key 'risupreset'.
// https://github.com/kwaroran/RisuAI/blob/cad8595aa39620df4246f56918f0962c2aa0263a/src/ts/util.ts#L378-L401 (2026-11-20):
// encryptBuffer uses AES-GCM with the SHA-256 of that key string and a zero 12-byte IV.
export function writeRisuPreset(preset: Record<string, unknown>): Buffer {
  exportLimit(Buffer.byteLength(JSON.stringify(preset)), RISU_IMPORT_MAX_BYTES);
  const cipher = createCipheriv(
    'aes-256-gcm',
    createHash('sha256').update('risupreset').digest(),
    Buffer.alloc(12)
  );
  const encrypted = Buffer.concat([
    cipher.update(pack(preset)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const bytes = encodeRPack(
    gzipSync(pack({ presetVersion: 2, type: 'preset', preset: encrypted }))
  );
  exportLimit(bytes.length, RISU_IMPORT_MAX_BYTES);
  return bytes;
}

export async function writeRisuPresetAsync(preset: Record<string, unknown>): Promise<Buffer> {
  exportLimit(Buffer.byteLength(JSON.stringify(preset)), RISU_IMPORT_MAX_BYTES);
  await yieldEventLoop();
  const packedPreset = pack(preset);
  await yieldEventLoop();
  const cipher = createCipheriv(
    'aes-256-gcm',
    createHash('sha256').update('risupreset').digest(),
    Buffer.alloc(12)
  );
  const encrypted = Buffer.concat([
    cipher.update(packedPreset),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  await yieldEventLoop();
  const wrapped = pack({ presetVersion: 2, type: 'preset', preset: encrypted });
  const compressed = await gzipAsync(wrapped);
  const bytes = await encodeRPackAsync(compressed);
  exportLimit(bytes.length, RISU_IMPORT_MAX_BYTES);
  return bytes;
}
