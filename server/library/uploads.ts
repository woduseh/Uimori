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
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../request-validation.js';
import { AppError } from '../app-errors.js';
import { registerRawRoute } from '../endpoint.js';
import { RISU_IMPORT_MAX_UPLOAD_BYTES } from '../../core/risu-import.js';

export const UPLOAD_MAX_BYTES = RISU_IMPORT_MAX_UPLOAD_BYTES;
export const UPLOAD_TOTAL_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{32}$/u;

export function uploadDirectory(dbPath: string): string {
  return join(dirname(resolve(dbPath)), 'uploads');
}
function uploadPath(dbPath: string, id: string): string {
  if (!ID.test(id)) throw new AppError(400, 'UPLOAD_NOT_FOUND');
  return join(uploadDirectory(dbPath), `${id}.bin`);
}

export function pruneUploads(dbPath: string, maxAgeMs = UPLOAD_MAX_AGE_MS): void {
  const directory = uploadDirectory(dbPath);
  if (!existsSync(directory)) return;
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  for (const entry of readdirSync(directory)) {
    if (!/^[a-f0-9]{32}\.bin$/u.test(entry)) continue;
    const path = join(directory, entry);
    try {
      const info = lstatSync(path);
      if (info.isFile() && info.mtimeMs < cutoff) rmSync(path, { force: true });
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
  const existingBytes = totalUploadBytes(directory);
  if (existingBytes >= totalLimit) {
    throw new HttpError(507, 'UPLOAD_STORAGE_FULL');
  }
  const effectiveLimit = Math.min(limit, totalLimit - existingBytes);
  const uploadId = randomBytes(16).toString('hex');
  const path = join(directory, `${uploadId}.bin`);
  const file = createWriteStream(path);
  const digest = createHash('sha256');
  let bytes = 0;
  try {
    await new Promise<void>((settle, fail) => {
      let finished = false;
      let ended = false;
      const done = (error?: unknown) => {
        if (finished) return;
        finished = true;
        if (error !== undefined) {
          stream.destroy();
          file.destroy();
          fail(error);
        } else {
          settle();
        }
      };
      stream.on('data', (chunk: Buffer) => {
        if (finished) return;
        bytes += chunk.length;
        if (bytes > effectiveLimit) {
          done(
            bytes > limit
              ? new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: limit })
              : new HttpError(507, 'UPLOAD_STORAGE_FULL')
          );
          return;
        }
        digest.update(chunk);
        if (!file.write(chunk)) {
          stream.pause();
          file.once('drain', () => {
            if (!finished) stream.resume();
          });
        }
      });
      stream.on('error', done);
      stream.on('aborted', () => done(new HttpError(400, 'UPLOAD_ABORTED')));
      stream.on('close', () => {
        if (!ended) done(new HttpError(400, 'UPLOAD_ABORTED'));
      });
      file.on('error', done);
      stream.on('end', () => {
        ended = true;
        file.end(() => done());
      });
    });
  } catch (error) {
    deleteUpload(dbPath, uploadId);
    throw error;
  }
  if (!bytes) {
    deleteUpload(dbPath, uploadId);
    throw new AppError(400, 'UPLOAD_EMPTY');
  }
  return { uploadId, bytes, sha256: digest.digest('hex') };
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
    if (lstatSync(path).isFile()) rmSync(path, { force: true });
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
    { method: 'POST', url: '/api/uploads', cache: 'no-store', bodyLimit: UPLOAD_MAX_BYTES },
    async (_input, request) => {
      if (request.headers['content-type'] !== 'application/octet-stream')
        throw new HttpError(415, 'Expected application/octet-stream');
      pruneUploads(dbPath);
      return storeUpload(dbPath, request.raw);
    }
  );
}
