import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { chatEndpoints } from '#contracts';
import { chatOperations, nonBlank } from '#contracts/operations';
import {
  type ChatAssetPort,
  type ChatAssetPorts,
  deleteChatAssetCommand,
  updateChatAssetCommand,
} from './commands/chat-assets.js';
import { registerCommand, registerEndpoint, registerRawRoute } from './endpoint.js';
import { processImageUpload } from './image-processing.js';
import { createStorePorts } from './store-ports.js';
import type { Store } from './store.js';
import { assertTx } from './tx.js';
import { pruneUnusedData } from './unused-data.js';

const assetBytesInput = z.strictObject({ id: nonBlank(100) });

export function chatAssetPort(store: Store): ChatAssetPort {
  return {
    writable(tx, chatId, assetId) {
      assertTx(tx, store.db);
      return store.product.writableAsset(chatId, assetId);
    },
    save(tx, asset) {
      assertTx(tx, store.db);
      store.db.prepare('UPDATE assets SET body=? WHERE id=?').run(JSON.stringify(asset), asset.id);
      store.event(asset.chatId, 'asset.updated', asset.id);
    },
    hide(tx, chatId, assetId) {
      assertTx(tx, store.db);
      store.db.prepare("INSERT INTO library_hidden(kind,id) VALUES('asset',?)").run(assetId);
      store.event(chatId, 'asset.deleted', assetId);
      pruneUnusedData(store.db);
    },
  };
}

export function chatAssetPorts(store: Store, publish?: (chatId: string) => void): ChatAssetPorts {
  return { ...createStorePorts(store, { publish }), chatAssets: chatAssetPort(store) };
}

export function chatAssetRoutes(
  app: FastifyInstance,
  store: Store,
  publish: (chatId: string) => void
) {
  const ports = chatAssetPorts(store, publish);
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
  registerCommand(app, chatEndpoints.updateAsset, updateChatAssetCommand, ports);
  registerCommand(app, chatEndpoints.deleteAsset, deleteChatAssetCommand, ports);
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/assets/:id',
      cache: 'no-store-refusals',
      input: assetBytesInput,
    },
    ({ id }, _request, reply) => {
      const { asset, bytes } = store.product.asset(id);
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=86400')
        .type(asset.mime)
        .send(bytes);
    }
  );
}
