import type { FastifyInstance } from 'fastify';
import { sha256Hex } from '../../core/sha256.js';
import { text } from '../request-validation.js';
import type { Store } from '../store.js';
import { AppError } from '../app-errors.js';
import { transferRawInputs } from '#contracts/operations';
import { registerRawRoute } from '../endpoint.js';

function readAttachment(store: Pick<Store, 'db'>, hash: string): Buffer {
  if (!/^[a-f0-9]{64}$/u.test(hash)) throw new AppError(404, 'REQUEST_FILE_MISSING');
  const row = store.db.prepare('SELECT bytes FROM attachment_blobs WHERE hash=?').get(hash);
  if (!row) throw new AppError(404, 'REQUEST_FILE_MISSING');
  const bytes = Buffer.from(row.bytes as Uint8Array);
  if (sha256Hex(bytes) !== hash) throw new AppError(409, 'REQUEST_FILE_CHANGED');
  return bytes;
}

function fileName(value: unknown): string {
  const name = text(value, 'file name', 300);
  if (/[\p{Cc}/\\]/u.test(name)) throw new AppError(400, 'REQUEST_FILE_NAME_INVALID');
  return name;
}

export function requestFileRoutes(app: FastifyInstance, store: Pick<Store, 'db'>): void {
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/request-files/:hash',
      cache: 'no-store-refusals',
      input: transferRawInputs.requestFile,
    },
    (input, _request, reply) => {
      const bytes = readAttachment(store, input.hash);
      const name = input.name === undefined ? 'attachment.bin' : fileName(input.name);
      const encodedName = encodeURIComponent(name).replace(
        /[!'()*]/gu,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      );
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .header(
          'Content-Disposition',
          `attachment; filename="attachment"; filename*=UTF-8''${encodedName}`
        )
        .type('application/octet-stream')
        .send(bytes);
    }
  );
}
