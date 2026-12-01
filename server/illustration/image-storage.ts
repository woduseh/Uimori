import type { DatabaseSync } from 'node:sqlite';
import type { PackageImage } from '../../core/package-images.js';
import { AppError } from '../app-errors.js';
import { readExternalBlob, writeExternalBlob } from '../db/blob-store.js';
import type { ImageMetadataReport } from './image-metadata.js';

export type StoredImage = {
  hash: string;
  mime: PackageImage['mime'];
  bytes: Buffer;
  generationMeta?: ImageMetadataReport;
};

const IMAGE_META_KEY_PREFIX = 'image-meta:';

export function storeImageMetadata(
  db: DatabaseSync,
  hash: string,
  meta: ImageMetadataReport
): void {
  db.prepare('INSERT OR REPLACE INTO app_metadata(key,value) VALUES(?,?)').run(
    `${IMAGE_META_KEY_PREFIX}${hash}`,
    JSON.stringify(meta)
  );
}

export function readImageMetadata(db: DatabaseSync, hash: string): ImageMetadataReport | undefined {
  const row = db
    .prepare('SELECT value FROM app_metadata WHERE key=?')
    .get(`${IMAGE_META_KEY_PREFIX}${hash}`) as { value?: unknown } | undefined;
  if (typeof row?.value !== 'string') return undefined;
  try {
    return JSON.parse(row.value) as ImageMetadataReport;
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
  const keys = unique.map((hash) => `${IMAGE_META_KEY_PREFIX}${hash}`);
  const rows = db
    .prepare('SELECT key FROM app_metadata WHERE key IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(keys)) as { key: string }[];
  return new Set(rows.map((row) => row.key.slice(IMAGE_META_KEY_PREFIX.length)));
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
