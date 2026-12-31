import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  createWriteStream,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { registerRawRoute } from '../endpoint.js';
import { NATIVE_ARCHIVE_MAX_BYTES } from '../../core/native-archive.js';
import { RISU_IMPORT_MAX_UPLOAD_BYTES } from '../../core/risu-import.js';

export const UPLOAD_MAX_BYTES = RISU_IMPORT_MAX_UPLOAD_BYTES;
export const UPLOAD_TOTAL_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{32}$/u;
// Overlapping writers share one disk snapshot. Include buffered bytes before they reach stat().
const uploading = new Map<string, { bytes: number; writers: Set<string> }>();

export function uploadDirectory(dbPath: string): string {
  return join(dirname(resolve(dbPath)), 'uploads');
}
function uploadPath(dbPath: string, id: string): string {
  if (!ID.test(id)) throw new AppError(400, 'UPLOAD_NOT_FOUND');
  return join(uploadDirectory(dbPath), `${id}.bin`);
}

function removeStoredUpload(path: string, cutoff = Infinity): void {
  const usage = uploading.get(dirname(path));
  if (usage?.writers.has(path)) return;
  const info = lstatSync(path);
  if (!info.isFile() || info.mtimeMs >= cutoff) return;
  rmSync(path, { force: true });
  if (usage) usage.bytes -= info.size;
}

export function pruneUploads(dbPath: string, maxAgeMs = UPLOAD_MAX_AGE_MS): void {
  const directory = uploadDirectory(dbPath);
  if (!existsSync(directory)) return;
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  for (const entry of readdirSync(directory)) {
    if (!/^[a-f0-9]{32}\.bin$/u.test(entry)) continue;
    try {
      removeStoredUpload(join(directory, entry), cutoff);
    } catch {}
  }
}

function totalUploadBytes(directory: string): number {
  if (!existsSync(directory)) return 0;
  let total = 0;
  for (const entry of readdirSync(directory)) {
    if (!/^[a-f0-9]{32}\.bin$/u.test(entry)) continue;
    try {
      const info = lstatSync(join(directory, entry));
      if (info.isFile()) total += info.size;
    } catch {}
  }
  return total;
}

export async function storeUpload(
  dbPath: string,
  stream: Readable,
  limit = UPLOAD_MAX_BYTES,
  totalLimit = UPLOAD_TOTAL_MAX_BYTES
): Promise<{ uploadId: string; bytes: number; sha256: string }> {
  const directory = uploadDirectory(dbPath);
  mkdirSync(directory, { recursive: true });
  const usage = uploading.get(directory) ?? {
    bytes: totalUploadBytes(directory),
    writers: new Set<string>(),
  };
  if (usage.bytes >= totalLimit) {
    throw new HttpError(507, 'UPLOAD_STORAGE_FULL');
  }
  const uploadId = randomBytes(16).toString('hex');
  const path = join(directory, `${uploadId}.bin`);
  const digest = createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (bytes + chunk.length > limit)
        return done(new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: limit }));
      if (usage.bytes + chunk.length > totalLimit)
        return done(new HttpError(507, 'UPLOAD_STORAGE_FULL'));
      bytes += chunk.length;
      usage.bytes += chunk.length;
      digest.update(chunk);
      done(null, chunk);
    },
  });
  const file = createWriteStream(path);
  const closed = new Promise<void>((resolve) => file.once('close', resolve));
  usage.writers.add(path);
  uploading.set(directory, usage);
  const onAbort = () => meter.destroy(new HttpError(400, 'UPLOAD_ABORTED'));
  stream.once('aborted', onAbort);
  try {
    await pipeline(stream, meter, file);
    if (!bytes) throw new AppError(400, 'UPLOAD_EMPTY');
    return { uploadId, bytes, sha256: digest.digest('hex') };
  } catch (error) {
    // A rejected stream may still be opening its output file.
    await closed;
    rmSync(path, { force: true });
    usage.bytes -= bytes;
    if ((error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
      throw new HttpError(400, 'UPLOAD_ABORTED');
    throw error;
  } finally {
    stream.off('aborted', onAbort);
    usage.writers.delete(path);
    if (usage.writers.size === 0) uploading.delete(directory);
  }
}

export function readUpload(dbPath: string, id: string, limit = UPLOAD_MAX_BYTES): Buffer {
  const path = uploadPath(dbPath, id);
  if (!existsSync(path)) throw new AppError(404, 'UPLOAD_NOT_FOUND');
  if (statSync(path).size > limit) throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: limit });
  return readFileSync(path);
}

export function deleteUpload(dbPath: string, id: string): void {
  const path = uploadPath(dbPath, id);
  try {
    removeStoredUpload(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function uploadRoutes(app: FastifyInstance, dbPath: string) {
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
    done(null, payload)
  );
  registerRawRoute(
    app,
    { method: 'POST', url: '/api/uploads', cache: 'no-store', bodyLimit: NATIVE_ARCHIVE_MAX_BYTES },
    async (_input, request) => {
      if (request.headers['content-type'] !== 'application/octet-stream')
        throw new HttpError(415, 'Expected application/octet-stream');
      const { purpose } = request.query as { purpose?: string };
      const limit = purpose === 'backup' ? NATIVE_ARCHIVE_MAX_BYTES : UPLOAD_MAX_BYTES;
      if (Number(request.headers['content-length']) > limit)
        throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: limit });
      pruneUploads(dbPath);
      return storeUpload(dbPath, request.raw, limit);
    }
  );
}
