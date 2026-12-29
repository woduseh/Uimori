import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { libraryEndpoints } from '#contracts';
import { libraryOperations, transferRawInputs } from '#contracts/operations';
import type { FastifyInstance } from 'fastify';
import type { NativeTransferMedia } from '../../core/native-transfer.js';
import type { NativeWork } from '../../core/native-work.js';
import {
  MAX_PACKAGE_AUDIO_BYTES,
  MAX_PACKAGE_FONT_BYTES,
  PACKAGE_AUDIO_MIMES,
  PACKAGE_FONT_MIMES,
  type PackageAudioMime,
  type PackageFontMime,
  type PackageMediaKind,
} from '../../core/package-media.js';
import { AppError } from '../app-errors.js';
import {
  blobSourcePayload,
  readExternalBlob,
  resolveExternalBlobSource,
  writeExternalBlob,
} from '../db/blob-store.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { HttpError, fields, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import { deleteUpload, readUpload } from './uploads.js';

export type StoredPackageMedia = {
  hash: string;
  kind: PackageMediaKind;
  mime: PackageFontMime | PackageAudioMime;
  bytes: Buffer;
};

function isStrictBase64(value: string): boolean {
  let end = value.length;
  if (end === 0 || end % 4 !== 0) return false;
  let padding = 0;
  while (padding < 2 && end > 0 && value.charCodeAt(end - 1) === 61) {
    end--;
    padding++;
  }
  if (end === 0) return false;
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (
      !(
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 43 ||
        code === 47
      )
    ) {
      return false;
    }
  }
  return true;
}

function detectFontMime(bytes: Buffer): PackageFontMime | null {
  if (bytes.length < 12) return null;
  const signature = bytes.toString('ascii', 0, 4);
  if (signature === 'wOF2' || signature === 'wOFF') {
    const header = signature === 'wOF2' ? 48 : 44;
    if (
      bytes.length < header ||
      bytes.readUInt32BE(8) !== bytes.length ||
      !bytes.readUInt16BE(12) ||
      bytes.readUInt16BE(14) !== 0 ||
      bytes.readUInt32BE(16) > 100 * 1024 * 1024
    ) {
      return null;
    }
    return signature === 'wOF2' ? 'font/woff2' : 'font/woff';
  }
  const magic = bytes.readUInt32BE(0);
  if (signature !== 'OTTO' && signature !== 'true' && magic !== 0x00010000) {
    return null;
  }
  const tables = bytes.readUInt16BE(4);
  if (!tables || 12 + tables * 16 > bytes.length) return null;
  for (let index = 0; index < tables; index++) {
    const offset = 12 + index * 16;
    if (bytes.readUInt32BE(offset + 8) + bytes.readUInt32BE(offset + 12) > bytes.length) {
      return null;
    }
  }
  return signature === 'OTTO' ? 'font/otf' : 'font/ttf';
}

function isValidAudioBytes(mime: PackageAudioMime, bytes: Buffer): boolean {
  switch (mime) {
    case 'audio/mpeg': {
      if (bytes.length < 4) return false;
      if (bytes.toString('ascii', 0, 3) === 'ID3') return true;
      const b0 = bytes[0]!;
      const b1 = bytes[1]!;
      return b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00;
    }
    case 'audio/ogg':
      return bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS';
    case 'audio/wav':
      return (
        bytes.length >= 12 &&
        bytes.toString('ascii', 0, 4) === 'RIFF' &&
        bytes.toString('ascii', 8, 12) === 'WAVE'
      );
    case 'audio/webm':
      return (
        bytes.length >= 4 &&
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      );
    case 'audio/mp4':
      return bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp';
    case 'audio/aac': {
      if (bytes.length < 4) return false;
      if (bytes.toString('ascii', 0, 4) === 'ADIF') return true;
      if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') return true;
      const b0 = bytes[0]!;
      const b1 = bytes[1]!;
      return b0 === 0xff && (b1 & 0xf0) === 0xf0 && (b1 & 0x06) === 0x00;
    }
    case 'audio/flac':
      return bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'fLaC';
  }
}

export function validatePackageMediaBytes(
  kind: unknown,
  mime: unknown,
  bytes: Buffer
): StoredPackageMedia {
  if (bytes.length === 0) {
    throw new HttpError(400, 'Package media bytes cannot be empty');
  }
  if (kind === 'font') {
    if (!(PACKAGE_FONT_MIMES as readonly unknown[]).includes(mime)) {
      throw new HttpError(400, 'Unsupported font media type');
    }
    if (bytes.length > MAX_PACKAGE_FONT_BYTES) {
      throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: MAX_PACKAGE_FONT_BYTES });
    }
    const detected = detectFontMime(bytes);
    if (!detected) {
      throw new HttpError(400, 'Invalid font bytes');
    }
    return {
      hash: createHash('sha256').update(bytes).digest('hex'),
      kind: 'font',
      mime: detected,
      bytes,
    };
  }
  if (kind === 'audio') {
    if (!(PACKAGE_AUDIO_MIMES as readonly unknown[]).includes(mime)) {
      throw new HttpError(400, 'Unsupported audio media type');
    }
    if (bytes.length > MAX_PACKAGE_AUDIO_BYTES) {
      throw new AppError(413, 'UPLOAD_TOO_LARGE', { maxBytes: MAX_PACKAGE_AUDIO_BYTES });
    }
    const audioMime = mime as PackageAudioMime;
    if (!isValidAudioBytes(audioMime, bytes)) {
      throw new HttpError(400, 'Invalid audio bytes');
    }
    return {
      hash: createHash('sha256').update(bytes).digest('hex'),
      kind: 'audio',
      mime: audioMime,
      bytes,
    };
  }
  throw new HttpError(400, 'Unsupported package media kind');
}

export function decodePackageMediaBase64(
  kind: unknown,
  mime: unknown,
  encoded: unknown
): StoredPackageMedia {
  const maxBytes = kind === 'font' ? MAX_PACKAGE_FONT_BYTES : MAX_PACKAGE_AUDIO_BYTES;
  const maxBase64Chars = Math.ceil((maxBytes * 4) / 3) + 16;
  const base64 = text(encoded, 'media bytes', maxBase64Chars);
  if (!isStrictBase64(base64)) {
    throw new HttpError(400, 'Invalid media encoding');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) {
    throw new HttpError(400, 'Invalid media encoding');
  }
  return validatePackageMediaBytes(kind, mime, bytes);
}

export function validateTransferMediaBlob(value: unknown): NativeTransferMedia & { bytes: Buffer } {
  const blob = record(value);
  fields(blob, ['id', 'revision', 'hash', 'kind', 'mime', 'base64']);
  const decoded = decodePackageMediaBase64(blob.kind, blob.mime, blob.base64);
  if (blob.revision !== 1 || blob.id !== decoded.hash || blob.hash !== decoded.hash) {
    throw new HttpError(400, 'Package media blob identity mismatch');
  }
  return {
    id: decoded.hash,
    revision: 1,
    hash: decoded.hash,
    kind: decoded.kind,
    mime: decoded.mime,
    base64: blob.base64 as string,
    bytes: decoded.bytes,
  };
}

export function storeMediaBlob(
  db: DatabaseSync,
  media: StoredPackageMedia,
  options: { repairCorrupt?: boolean } = {}
): void {
  const existing = db
    .prepare('SELECT kind, mime, bytes FROM media_blobs WHERE hash=?')
    .get(media.hash) as { kind: string; mime: string; bytes: Uint8Array | null } | undefined;
  if (existing) {
    if (existing.kind !== media.kind || existing.mime !== media.mime) {
      throw new HttpError(409, 'Package media hash conflict');
    }
    if (options.repairCorrupt) {
      const storedBytes = readExternalBlob(db, media.hash, existing.bytes);
      const corrupt =
        !storedBytes || createHash('sha256').update(storedBytes).digest('hex') !== media.hash;
      if (corrupt) {
        const externalized = writeExternalBlob(db, media.hash, media.bytes, { overwrite: true });
        db.prepare('UPDATE media_blobs SET bytes=?, byte_length=? WHERE hash=?').run(
          externalized ? null : media.bytes,
          media.bytes.length,
          media.hash
        );
      }
      return;
    }
    writeExternalBlob(db, media.hash, media.bytes);
    return;
  }
  const externalized = writeExternalBlob(db, media.hash, media.bytes, {
    overwrite: options.repairCorrupt,
  });
  db.prepare(
    'INSERT INTO media_blobs(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
  ).run(
    media.hash,
    media.kind,
    media.mime,
    externalized ? null : media.bytes,
    media.bytes.length,
    new Date().toISOString()
  );
}

export function readMediaBlob(db: DatabaseSync, hash: string): StoredPackageMedia {
  const row = db
    .prepare('SELECT hash, kind, mime, bytes FROM media_blobs WHERE hash=?')
    .get(hash) as
    | { hash: string; kind: PackageMediaKind; mime: string; bytes: Uint8Array | null }
    | undefined;
  if (!row) {
    throw new HttpError(404, 'Package media blob not found');
  }
  const bytes = readExternalBlob(db, hash, row.bytes);
  if (!bytes) {
    throw new HttpError(404, 'Package media blob not found');
  }
  return {
    hash: String(row.hash),
    kind: row.kind,
    mime: row.mime as StoredPackageMedia['mime'],
    bytes,
  };
}

export function assertPackageMediaReferences(
  db: DatabaseSync,
  work: Pick<NativeWork, 'fonts' | 'audio'>
): void {
  const query = db.prepare('SELECT kind, mime FROM media_blobs WHERE hash=?');
  for (const font of work.fonts ?? []) {
    const row = query.get(font.blobHash) as { kind: string; mime: string } | undefined;
    if (!row) {
      throw new HttpError(400, `Missing package media blob: ${font.blobHash}`);
    }
    if (row.kind !== 'font' || row.mime !== font.mime) {
      throw new HttpError(400, `Package font media mismatch: ${font.blobHash}`);
    }
  }
  for (const track of work.audio?.tracks ?? []) {
    const row = query.get(track.blobHash) as { kind: string; mime: string } | undefined;
    if (!row) {
      throw new HttpError(400, `Missing package media blob: ${track.blobHash}`);
    }
    if (row.kind !== 'audio' || row.mime !== track.mime) {
      throw new HttpError(400, `Package audio media mismatch: ${track.blobHash}`);
    }
  }
}

function parseSingleByteRange(
  rangeHeader: string,
  totalLength: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).trim();
  if (!spec) return 'unsatisfiable';
  // RFC 9110 §14.1.2: servers that do not coalesce multi-part ranges fall back to 200 OK full representation.
  if (spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/u.exec(spec);
  if (!match) return 'unsatisfiable';
  const [, rawStart = '', rawEnd = ''] = match;
  if (!rawStart && !rawEnd) return 'unsatisfiable';
  if (totalLength <= 0) return 'unsatisfiable';

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalLength - suffixLength);
    return { start, end: totalLength - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
    return 'unsatisfiable';
  }
  if (!rawEnd) {
    return { start, end: totalLength - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(totalLength - 1, parsedEnd) };
}

export function packageMediaRoutes(app: FastifyInstance, store: Store): void {
  registerEndpoint(
    app,
    libraryEndpoints.uploadPackageMedia,
    libraryOperations.uploadPackageMedia,
    (input) => {
      const hasBase64 = input.base64 !== undefined;
      const hasUploadId = input.uploadId !== undefined;
      if (hasBase64 === hasUploadId) {
        throw new HttpError(400, 'Provide exactly one of base64 or uploadId');
      }
      const maxBytes = input.kind === 'font' ? MAX_PACKAGE_FONT_BYTES : MAX_PACKAGE_AUDIO_BYTES;
      let validated: StoredPackageMedia;
      if (input.uploadId !== undefined) {
        const bytes = readUpload(store.path, input.uploadId, maxBytes);
        try {
          validated = validatePackageMediaBytes(input.kind, input.mime, bytes);
        } finally {
          deleteUpload(store.path, input.uploadId);
        }
      } else {
        validated = decodePackageMediaBase64(input.kind, input.mime, input.base64);
      }
      storeMediaBlob(store.db, validated);
      return {
        hash: validated.hash,
        kind: validated.kind,
        mime: validated.mime,
        byteLength: validated.bytes.length,
        url: `/api/package-media-blobs/${validated.hash}`,
      };
    }
  );

  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/package-media-blobs/:hash',
      cache: 'no-store-refusals',
      input: transferRawInputs.packageMediaBlob,
    },
    async ({ hash }, request, reply) => {
      const row = store.db.prepare('SELECT mime, bytes FROM media_blobs WHERE hash=?').get(hash) as
        | { mime: string; bytes: Uint8Array | null }
        | undefined;
      if (!row) throw new HttpError(404, 'Package media blob not found');
      const source = await resolveExternalBlobSource(store.db, hash, row.bytes);
      if (!source) throw new HttpError(404, 'Package media blob not found');
      const total = source.byteLength;
      reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .header('Accept-Ranges', 'bytes')
        .type(row.mime);

      const rangeHeader = request.headers.range;
      if (typeof rangeHeader === 'string') {
        const parsed = parseSingleByteRange(rangeHeader, total);
        if (parsed === 'unsatisfiable') {
          return reply.code(416).header('Content-Range', `bytes */${total}`).send();
        }
        if (parsed) {
          const length = parsed.end - parsed.start + 1;
          return reply
            .code(206)
            .header('Content-Range', `bytes ${parsed.start}-${parsed.end}/${total}`)
            .header('Content-Length', String(length))
            .send(blobSourcePayload(source, parsed));
        }
      }

      return reply.header('Content-Length', String(total)).send(blobSourcePayload(source));
    }
  );
}
