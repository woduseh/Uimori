import type { FastifyInstance } from 'fastify';
import { outlineEndpoints, readerEndpoints, storyEndpoints } from '#contracts';
import { outlineOperations, readerOperations, storyOperations } from '#contracts/operations';
import { searchAssets, resolveAsset } from '../../core/asset-manifest.js';
import type { RunSnapshot } from '../../core/types.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { registerEndpoint } from '../endpoint.js';
import { runResponse } from '../execution/run-projections.js';
import type { Store } from '../store.js';

export function storyRoutes(
  app: FastifyInstance,
  store: Store,
  hooks: {
    publish: (chatId: string) => void;
    execute: (runId: string) => void;
  }
) {
  registerEndpoint(
    app,
    readerEndpoints.readChatStory,
    readerOperations.readChatStory,
    ({ chatId }) => store.story.detail(chatId)
  );
  registerEndpoint(
    app,
    outlineEndpoints.runSceneCommand,
    outlineOperations.runSceneCommand,
    (
      {
        commandId,
        expectedRevision,
        expectedSettingsRevision,
        expectedProfileRevision,
        idempotencyKey,
      },
      request
    ) => {
      const scene = store.story.command(commandId);
      const command = {
        request: scene.request,
        expectedRevision,
        expectedSettingsRevision,
        idempotencyKey,
        sceneCommandId: scene.id,
        ...(expectedProfileRevision === undefined ? {} : { expectedProfileRevision }),
      };
      const result = store.createRun(scene.chatId, command, (chat) => {
        const profile = store.product.snapshot(chat.id);
        return {
          chatId: chat.id,
          parentRevision: chat.headRevision,
          settingsRevision: chat.settingsRevision,
          settings: resolveRunSettings(store.db, chat.settings),
          request: scene.request,
          history: store.history(chat.headRevision),
          resources: store.product.resources(chat.id, profile),
          ...(profile ? { profile } : {}),
        } satisfies RunSnapshot;
      });
      if (result.created) {
        hooks.publish(scene.chatId);
        if (result.run.status === 'queued') hooks.execute(result.run.id);
      }
      return runResponse(request.headers.prefer, result.run);
    }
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
