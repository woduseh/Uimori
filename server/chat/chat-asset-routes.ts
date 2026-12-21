import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { chatEndpoints } from '#contracts';
import { chatOperations, nonBlank } from '#contracts/operations';
import type { Asset } from '../../core/product.js';
import { assertRevision } from '../app-errors.js';
import { sendBinaryPayload } from '../binary-response.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { processImageUpload } from '../illustration/image-processing.js';
import type { Store } from '../store.js';
import { scheduleImageCleanup } from '../db/unused-data.js';

const assetBytesInput = z.strictObject({ id: nonBlank(100) });

export function chatAssetRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  registerEndpoint(
    app,
    chatEndpoints.uploadAsset,
    chatOperations.uploadAsset,
    async ({ chatId, base64, ...details }) => {
      store.writableChat(chatId);
      const image = await processImageUpload({ base64 });
      const asset = store.product.createAsset(chatId, { ...details, ...image });
      store.event(asset.chatId, 'asset.created', asset.id);
      publish(asset.chatId);
      return asset;
    }
  );
  registerEndpoint(
    app,
    chatEndpoints.updateAsset,
    chatOperations.updateAsset,
    ({
      chatId,
      assetId,
      expectedRevision,
      title,
      description,
      actor,
      outfit,
      location,
      allowedUse,
    }) => {
      const saved = store.transaction(() => {
        const current = store.product.writableAsset(chatId, assetId);
        assertRevision(current.revision, expectedRevision);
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
        store.db.prepare('UPDATE assets SET body=? WHERE id=?').run(JSON.stringify(next), next.id);
        store.event(next.chatId, 'asset.updated', next.id);
        return next;
      });
      publish(chatId);
      return saved;
    }
  );
  registerEndpoint(
    app,
    chatEndpoints.deleteAsset,
    chatOperations.deleteAsset,
    ({ chatId, assetId }) => {
      store.transaction(() => {
        store.product.writableAsset(chatId, assetId);
        store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('asset',?)").run(assetId);
        store.event(chatId, 'asset.deleted', assetId);
        scheduleImageCleanup(store);
      });
      publish(chatId);
      return { deleted: true as const, id: assetId };
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/assets/:id',
      cache: 'no-store-refusals',
      input: assetBytesInput,
    },
    async ({ id }, request, reply) => {
      const { asset, body, size } = await store.product.assetStream(id);
      reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=86400')
        .type(asset.mime);
      return sendBinaryPayload(request, reply, { body, size });
    }
  );
}
