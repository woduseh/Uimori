import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { chatEndpoints } from '#contracts';
import { chatOperations, nonBlank } from '#contracts/operations';
import { blobSourcePayload } from '../db/blob-store.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { processImageUpload } from '../illustration/image-processing.js';
import type { Store } from '../store.js';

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
      const asset = store.assets.create(chatId, { ...details, ...image });
      store.event(asset.chatId, 'asset.created', asset.id);
      publish(asset.chatId);
      return asset;
    }
  );
  registerEndpoint(app, chatEndpoints.updateAsset, chatOperations.updateAsset, (input) => {
    const saved = store.assets.update(input);
    publish(input.chatId);
    return saved;
  });
  registerEndpoint(
    app,
    chatEndpoints.deleteAsset,
    chatOperations.deleteAsset,
    ({ chatId, assetId }) => {
      store.assets.hide(chatId, assetId);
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
    async ({ id }, _request, reply) => {
      const { asset, source } = await store.assets.getSource(id);
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=86400')
        .header('Content-Length', String(source.byteLength))
        .type(asset.mime)
        .send(blobSourcePayload(source));
    }
  );
}
