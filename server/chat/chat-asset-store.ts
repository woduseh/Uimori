import { randomUUID } from 'node:crypto';
import type { ChatAssetDetails, EndpointInput, chatEndpoints } from '#contracts';
import type { Asset } from '../../core/product.js';
import { AppError, assertRevision } from '../app-errors.js';
import { readExternalBlob, resolveExternalBlobSource } from '../db/blob-store.js';
import { scheduleImageCleanup } from '../db/unused-data.js';
import { storeImage, type StoredImage } from '../illustration/image-storage.js';
import { decodeImage } from '../illustration/package-images.js';
import { parse } from '../request-validation.js';
import type { Store } from '../store.js';

const visibleAsset =
  "NOT EXISTS (SELECT 1 FROM library_hidden WHERE kind='asset' AND id=assets.id)";

export class ChatAssetStore {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  list(chatId?: string, includeHidden = false): Asset[] {
    const visible = includeHidden ? '' : ` AND ${visibleAsset}`;
    const rows = chatId
      ? this.store.stmt(`SELECT body FROM assets WHERE chat_id=?${visible}`).all(chatId)
      : this.store.stmt(`SELECT body FROM assets WHERE 1=1${visible}`).all();
    return rows.map((row) => parse(row.body) as Asset);
  }
  async getSource(id: string) {
    const r = this.store
      .stmt(
        'SELECT a.body,a.hash,i.bytes FROM assets a JOIN image_blobs i ON i.hash=a.hash WHERE a.id=?'
      )
      .get(id);
    if (!r) throw new AppError(404, 'IMAGE_NOT_FOUND');
    const source = await resolveExternalBlobSource(
      this.store.db,
      String(r.hash),
      r.bytes as Uint8Array | null
    );
    if (!source) throw new AppError(404, 'IMAGE_NOT_FOUND');
    return { asset: parse(r.body) as Asset, source };
  }
  get(id: string) {
    const r = this.store
      .stmt(
        'SELECT a.body,a.hash,i.bytes FROM assets a JOIN image_blobs i ON i.hash=a.hash WHERE a.id=?'
      )
      .get(id);
    if (!r) throw new AppError(404, 'IMAGE_NOT_FOUND');
    const bytes = readExternalBlob(this.store.db, String(r.hash), r.bytes as Uint8Array | null);
    if (!bytes) throw new AppError(404, 'IMAGE_NOT_FOUND');
    return { asset: parse(r.body) as Asset, bytes };
  }
  /** @deprecated Manual chat-scoped image upload is scheduled for removal in v2.0; internal `reuseIllustration` remains active. */
  create(
    chatId: string,
    {
      mime,
      base64,
      generationMeta,
      ...details
    }: ChatAssetDetails & {
      mime: string;
      base64: string;
      generationMeta?: StoredImage['generationMeta'];
    }
  ) {
    this.store.writableChat(chatId);
    const image = decodeImage(mime, base64);
    return this.insert(chatId, image.mime, image.hash, details, {
      ...image,
      ...(generationMeta ? { generationMeta } : {}),
    });
  }
  private writable(chatId: string, assetId: string): Asset {
    this.store.writableChat(chatId);
    const row = this.store
      .stmt(`SELECT body FROM assets WHERE id=? AND chat_id=? AND ${visibleAsset}`)
      .get(assetId, chatId);
    if (!row) throw new AppError(409, 'REVISION_CONFLICT');
    return parse(row.body) as Asset;
  }

  reuseIllustration(chatId: string, image: { hash: string; mime: string; caption: string }) {
    const row = this.store
      .stmt(`SELECT body FROM assets WHERE chat_id=? AND hash=? AND ${visibleAsset}
      ORDER BY rowid LIMIT 1`)
      .get(chatId, image.hash);
    if (row) return parse(row.body) as Asset;
    const caption = image.caption.trim();
    const asset = this.insert(chatId, image.mime, image.hash, {
      title: caption.slice(0, 200).replace(/[\uD800-\uDBFF]$/u, '') || '삽화',
      description: caption.slice(0, 2000).replace(/[\uD800-\uDBFF]$/u, ''),
      allowedUse: 'profile',
    });
    this.store.event(chatId, 'asset.created', asset.id);
    return asset;
  }

  private insert(
    chatId: string,
    mime: string,
    hash: string,
    details: ChatAssetDetails,
    upload?: StoredImage
  ) {
    const id = randomUUID();
    /** @deprecated Legacy structured asset fields (`actor`/`outfit`/`location`) are scheduled for removal in v2.0. */
    const { actor, outfit, location, ...core } = details;
    const result: Asset = {
      id,
      chatId,
      revision: 1,
      ...core,
      ...(actor ? { actor } : {}),
      ...(outfit ? { outfit } : {}),
      ...(location ? { location } : {}),
      mime,
      hash,
      url: `/api/assets/${id}`,
    };
    if (upload) storeImage(this.store.db, upload);
    this.store
      .stmt('INSERT INTO assets VALUES(?,?,?,?)')
      .run(id, chatId, JSON.stringify(result), result.hash);
    return result;
  }

  update({
    chatId,
    assetId,
    expectedRevision,
    title,
    description,
    actor,
    outfit,
    location,
    allowedUse,
  }: EndpointInput<typeof chatEndpoints.updateAsset>) {
    return this.store.transaction(() => {
      const current = this.writable(chatId, assetId);
      if (expectedRevision !== undefined) assertRevision(current.revision, expectedRevision);
      const next: Asset = {
        ...current,
        revision: current.revision + 1,
        title,
        description,
        ...(actor !== undefined ? { actor } : {}),
        ...(outfit !== undefined ? { outfit } : {}),
        ...(location !== undefined ? { location } : {}),
        ...(allowedUse !== undefined ? { allowedUse } : {}),
      };
      this.store.stmt('UPDATE assets SET body=? WHERE id=?').run(JSON.stringify(next), next.id);
      this.store.event(next.chatId, 'asset.updated', next.id);
      return next;
    });
  }

  hide(chatId: string, assetId: string) {
    this.store.transaction(() => {
      this.writable(chatId, assetId);
      this.store.stmt("INSERT INTO library_hidden(kind,id) VALUES('asset',?)").run(assetId);
      this.store.event(chatId, 'asset.deleted', assetId);
      scheduleImageCleanup(this.store);
    });
  }
}
