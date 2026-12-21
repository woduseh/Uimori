import type { DatabaseSync } from 'node:sqlite';
import type { PackageImage } from '../../core/package-images.js';
import { AppError } from '../app-errors.js';
import {
  type ExternalBlobStream,
  openExternalBlobStream,
  readExternalBlob,
  readExternalBlobAsync,
  writeExternalBlob,
  writeExternalBlobAsync,
} from '../db/blob-store.js';
import type { ImageMetadataReport } from './image-metadata.js';

export type StoredImage = {
  hash: string;
  mime: PackageImage['mime'];
  bytes: Buffer;
  generationMeta?: ImageMetadataReport;
};

export function storeImageMetadata(
  db: DatabaseSync,
  hash: string,
  meta: ImageMetadataReport
): void {
  db.prepare('INSERT OR REPLACE INTO image_metadata(hash,body) VALUES(?,?)').run(
    hash,
    JSON.stringify(meta)
  );
}

export function readImageMetadata(db: DatabaseSync, hash: string): ImageMetadataReport | undefined {
  const row = db.prepare('SELECT body FROM image_metadata WHERE hash=?').get(hash) as
    | { body?: unknown }
    | undefined;
  if (typeof row?.body !== 'string') return undefined;
  try {
    return JSON.parse(row.body) as ImageMetadataReport;
  } catch {
    return undefined;
  }
}

export function storedImageMetadataHashes(
  db: DatabaseSync,
  hashes: readonly string[]
): Set<string> {
  const unique = [...new Set(hashes.filter(Boolean))];
  if (!unique.length) return new Set();
  const rows = db
    .prepare('SELECT hash FROM image_metadata WHERE hash IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(unique)) as { hash: string }[];
  return new Set(rows.map((row) => row.hash));
}

export function storeImage(db: DatabaseSync, image: StoredImage): void {
  const externalized = writeExternalBlob(db, image.hash, image.bytes);
  db.prepare(
    'INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?) ON CONFLICT(hash) DO NOTHING'
  ).run(image.hash, image.mime, externalized ? null : image.bytes, image.bytes.byteLength);
  if (image.generationMeta) {
    storeImageMetadata(db, image.hash, image.generationMeta);
  }
}

export async function storeImageAsync(db: DatabaseSync, image: StoredImage): Promise<void> {
  const externalized = await writeExternalBlobAsync(db, image.hash, image.bytes);
  db.prepare(
    'INSERT INTO image_blobs(hash,mime,bytes,byte_length) VALUES(?,?,?,?) ON CONFLICT(hash) DO NOTHING'
  ).run(image.hash, image.mime, externalized ? null : image.bytes, image.bytes.byteLength);
  if (image.generationMeta) {
    storeImageMetadata(db, image.hash, image.generationMeta);
  }
}

export function readImage(db: DatabaseSync, hash: string): StoredImage {
  const row = db.prepare('SELECT hash,mime,bytes FROM image_blobs WHERE hash=?').get(hash);
  if (!row) throw new AppError(404, 'IMAGE_NOT_FOUND');
  const bytes = readExternalBlob(db, String(row.hash), row.bytes as Uint8Array | null);
  if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
  return {
    hash: String(row.hash),
    mime: row.mime as StoredImage['mime'],
    bytes,
  };
}

export async function readImageAsync(db: DatabaseSync, hash: string): Promise<StoredImage> {
  const row = db.prepare('SELECT hash,mime,bytes FROM image_blobs WHERE hash=?').get(hash);
  if (!row) throw new AppError(404, 'IMAGE_NOT_FOUND');
  const bytes = await readExternalBlobAsync(db, String(row.hash), row.bytes as Uint8Array | null);
  if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
  return {
    hash: String(row.hash),
    mime: row.mime as StoredImage['mime'],
    bytes,
  };
}

export async function openImageStream(
  db: DatabaseSync,
  hash: string
): Promise<ExternalBlobStream & { hash: string; mime: StoredImage['mime'] }> {
  const row = db.prepare('SELECT hash,mime,bytes FROM image_blobs WHERE hash=?').get(hash);
  if (!row) throw new AppError(404, 'IMAGE_NOT_FOUND');
  const blob = await openExternalBlobStream(db, String(row.hash), row.bytes as Uint8Array | null);
  if (!blob) throw new AppError(404, 'IMAGE_NOT_FOUND');
  return {
    hash: String(row.hash),
    mime: row.mime as StoredImage['mime'],
    ...blob,
  };
}
