import type { FastifyInstance } from 'fastify';
import { readerEndpoints, storyEndpoints } from '#contracts';
import { readerOperations, storyOperations } from '#contracts/operations';
import { searchAssets, resolveAsset } from '../../core/asset-manifest.js';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';

export function storyRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    readerEndpoints.readChatStory,
    readerOperations.readChatStory,
    ({ chatId }) => store.story.detail(chatId)
  );
  registerEndpoint(
    app,
    storyEndpoints.searchAssetManifest,
    storyOperations.searchAssetManifest,
    ({ chatId, ...query }) => {
      store.chat(chatId);
      return searchAssets(store.product.assets(chatId), {
        ...query,
        chatId,
      });
    }
  );
  registerEndpoint(
    app,
    storyEndpoints.resolveAssetManifest,
    storyOperations.resolveAssetManifest,
    ({ chatId, ...body }) => {
      store.chat(chatId);
      return resolveAsset(store.product.assets(chatId), {
        ...body,
        chatId,
      } as Parameters<typeof resolveAsset>[1]);
    }
  );
}
