import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { appearanceEndpoints, type StoredThemeAsset } from '#contracts';
import { appearanceOperations } from '#contracts/operations';
import { BUILTIN_THEME_ASSET_FILES } from '../../core/builtin-theme-assets.js';
import type { ThemeAsset, ThemeAssetKind } from '../../core/themes.js';
import { fontFileFormat } from './fonts.js';
import { processImage } from '../illustration/image-processing.js';
import {
  blobSourcePayload,
  deleteExternalBlobs,
  readExternalBlob,
  resolveExternalBlobSource,
  writeExternalBlob,
} from '../db/blob-store.js';
import { parseUndoModel } from '../db/undo-codec.js';
import { RESOURCE_CHECKPOINT_KEY_PREFIX } from '../db/resource-checkpoint-storage.js';
import { AppError, HelperToolError } from '../app-errors.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import type { Store } from '../store.js';

const MAX_STORED_BYTES = 200 * 1024 * 1024;
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

export type PreparedThemeAsset = {
  kind: ThemeAssetKind;
  mime: string;
  bytes: Buffer;
  hash: string;
};

export async function prepareThemeAssetBytes(
  kind: ThemeAssetKind,
  bytes: Buffer
): Promise<PreparedThemeAsset> {
  const normalized =
    kind === 'image'
      ? await (async () => {
          const image = await processImage(bytes);
          return { bytes: image.bytes, mime: image.mime };
        })()
      : { bytes, mime: `font/${fontFileFormat(bytes)}` };
  const hash = createHash('sha256').update(normalized.bytes).digest('hex');
  return {
    kind,
    mime: normalized.mime,
    bytes: normalized.bytes,
    hash,
  };
}

export function storePreparedThemeAsset(
  db: DatabaseSync,
  prepared: PreparedThemeAsset
): StoredThemeAsset {
  const { hash, kind, mime, bytes } = prepared;
  const existing = db.prepare('SELECT kind,mime FROM theme_assets WHERE hash=?').get(hash);
  if (existing) {
    if (existing.kind !== kind) throw new Error('THEME_ASSET_KIND_CONFLICT');
    return { hash, kind, mime: String(existing.mime), byteLength: bytes.length };
  }
  const total = Number(
    db
      .prepare(
        'SELECT coalesce(sum(coalesce(byte_length,length(bytes))),0) AS total FROM theme_assets'
      )
      .get()!.total
  );
  if (total + bytes.length > MAX_STORED_BYTES)
    throw new AppError(400, 'THEME_ASSET_STORAGE_FULL', { maxBytes: MAX_STORED_BYTES });
  const externalized = writeExternalBlob(db, hash, bytes);
  db.prepare(
    'INSERT INTO theme_assets(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
  ).run(hash, kind, mime, externalized ? null : bytes, bytes.length, new Date().toISOString());
  return { hash, kind, mime, byteLength: bytes.length };
}

export async function storeThemeAsset(
  db: DatabaseSync,
  kind: ThemeAssetKind,
  input: Buffer
): Promise<StoredThemeAsset> {
  const prepared = await prepareThemeAssetBytes(kind, input);
  return storePreparedThemeAsset(db, prepared);
}

const builtinRoot = resolve('third_party/theme-assets');
const builtinBytes = new Map<string, Buffer>();
function builtinThemeAsset(hash: string) {
  const entry = BUILTIN_THEME_ASSET_FILES.find((item) => item.hash === hash);
  if (!entry) return null;
  let bytes = builtinBytes.get(hash);
  if (!bytes) {
    bytes = readFileSync(join(builtinRoot, entry.file));
    builtinBytes.set(hash, bytes);
  }
  return { kind: entry.kind, mime: entry.mime, bytes };
}

export function readThemeAsset(db: DatabaseSync, hash: string) {
  const builtin = builtinThemeAsset(hash);
  if (builtin) return builtin;
  const row = db.prepare('SELECT kind,mime,bytes FROM theme_assets WHERE hash=?').get(hash);
  if (!row) throw new AppError(404, 'THEME_ASSET_NOT_FOUND');
  const bytes = readExternalBlob(db, hash, row.bytes as Uint8Array | null);
  if (!bytes) throw new AppError(404, 'THEME_ASSET_NOT_FOUND');
  return {
    kind: String(row.kind) as ThemeAssetKind,
    mime: String(row.mime),
    bytes,
  };
}

export function assertThemeAssetsStored(db: DatabaseSync, assets: ThemeAsset[] = []) {
  const read = db.prepare('SELECT kind FROM theme_assets WHERE hash=?');
  const copy = db.prepare(
    'INSERT INTO theme_assets(hash,kind,mime,bytes,byte_length,created_at) VALUES(?,?,?,?,?,?)'
  );
  for (const asset of assets) {
    let row = read.get(asset.hash);
    const builtin = row ? null : builtinThemeAsset(asset.hash);
    if (builtin) {
      const externalized = writeExternalBlob(db, asset.hash, builtin.bytes);
      copy.run(
        asset.hash,
        builtin.kind,
        builtin.mime,
        externalized ? null : builtin.bytes,
        builtin.bytes.length,
        new Date().toISOString()
      );
      row = { kind: builtin.kind };
    }
    if (!row) throw new AppError(400, 'THEME_ASSET_MISSING', { name: asset.name });
    if (row.kind !== asset.kind)
      throw new HelperToolError(400, 'THEME_ASSET_KIND_MISMATCH', asset.name);
  }
}

export function themeAssetHashes(body: unknown): string[] {
  const assets = (body as { assets?: unknown } | null)?.assets;
  return Array.isArray(assets)
    ? assets.flatMap((asset) =>
        typeof asset?.hash === 'string' && /^[a-f0-9]{64}$/u.test(asset.hash) ? [asset.hash] : []
      )
    : [];
}

export function pruneThemeAssets(db: DatabaseSync, candidates: Iterable<string> | 'abandoned') {
  const pending =
    candidates === 'abandoned'
      ? db
          .prepare('SELECT hash FROM theme_assets WHERE created_at < ?')
          .all(new Date(Date.now() - ABANDONED_AFTER_MS).toISOString())
          .map((row) => String(row.hash))
      : [...candidates];
  if (!pending.length) return [];
  const referenced = new Set<string>();
  for (const row of db.prepare("SELECT body FROM versions WHERE kind='theme'").all())
    for (const hash of themeAssetHashes(JSON.parse(String(row.body)))) referenced.add(hash);
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='resource_undo_entries'")
      .get()
  ) {
    for (const row of db
      .prepare("SELECT model FROM resource_undo_entries WHERE kind='theme'")
      .iterate())
      for (const hash of themeAssetHashes(parseUndoModel(row.model))) referenced.add(hash);
  }
  const themeCpPrefix = `${RESOURCE_CHECKPOINT_KEY_PREFIX}theme:`;
  for (const row of db
    .prepare('SELECT value FROM app_metadata WHERE key >= ? AND key < ?')
    .iterate(themeCpPrefix, `${themeCpPrefix}\uffff`)) {
    try {
      const stored = JSON.parse(String(row.value)) as { payload?: unknown };
      if (typeof stored?.payload === 'string') {
        for (const hash of themeAssetHashes(parseUndoModel(stored.payload))) referenced.add(hash);
      }
    } catch {}
  }
  const remove = db.prepare('DELETE FROM theme_assets WHERE hash=?');
  const removed: string[] = [];
  for (const hash of pending) {
    if (!referenced.has(hash)) {
      if (remove.run(hash).changes > 0) removed.push(hash);
    }
  }
  if (removed.length && !db.isTransaction) deleteExternalBlobs(db, removed);
  return removed;
}

const themeAssetInput = z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/u) });

export function themeAssetRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    appearanceEndpoints.uploadThemeAsset,
    appearanceOperations.uploadThemeAsset,
    ({ kind, data }) => storeThemeAsset(store.db, kind, Buffer.from(data, 'base64'))
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/theme-assets/:hash',
      cache: 'no-store-refusals',
      input: themeAssetInput,
    },
    async ({ hash }, _request, reply) => {
      const builtin = builtinThemeAsset(hash);
      if (builtin) {
        return reply
          .type(builtin.mime)
          .header('Cache-Control', 'private, max-age=31536000, immutable')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Length', String(builtin.bytes.byteLength))
          .send(builtin.bytes);
      }
      const row = store.db.prepare('SELECT mime,bytes FROM theme_assets WHERE hash=?').get(hash);
      if (!row) throw new AppError(404, 'THEME_ASSET_NOT_FOUND');
      const source = await resolveExternalBlobSource(
        store.db,
        hash,
        row.bytes as Uint8Array | null
      );
      if (!source) throw new AppError(404, 'THEME_ASSET_NOT_FOUND');
      return reply
        .type(String(row.mime))
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Length', String(source.byteLength))
        .send(blobSourcePayload(source));
    }
  );
}
