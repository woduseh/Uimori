import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { readerEndpoints } from '#contracts';
import { nonBlank, queryInt, readerOperations } from '#contracts/operations';
import { searchAssets, resolveAsset } from '../../core/asset-manifest.js';
import type { RunSnapshot } from '../../core/types.js';
import { resolveRunSettings } from '../chat/chat-generation-defaults.js';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import { runResponse } from '../execution/run-projections.js';
import type { Store } from '../store.js';

const runSceneCommandInput = z.strictObject({
  id: nonBlank(100),
  expectedRevision: nonBlank(100).nullable(),
  expectedSettingsRevision: z.int().min(1).max(1e9),
  expectedProfileRevision: z.int().min(1).max(1e9).optional(),
  idempotencyKey: nonBlank(120),
});
const assetManifestQuery = z.strictObject({
  id: nonBlank(100),
  query: z.string().optional(),
  actor: z.string().optional(),
  outfit: z.string().optional(),
  location: z.string().optional(),
  allowedUse: z.enum(['inline', 'profile']).optional(),
  offset: queryInt(z.int()).optional(),
  limit: queryInt(z.int()).optional(),
});
const resolveAssetInput = z.strictObject({
  id: nonBlank(100),
  ref: z.unknown().optional(),
  use: z.unknown().optional(),
  actor: z.unknown().optional(),
  outfit: z.unknown().optional(),
  location: z.unknown().optional(),
});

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
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/scene-commands/:id/run',
      cache: 'no-store-refusals',
      input: runSceneCommandInput,
    },
    (
      { id, expectedRevision, expectedSettingsRevision, expectedProfileRevision, idempotencyKey },
      request
    ) => {
      const scene = store.story.command(id);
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
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/asset-manifest',
      cache: 'no-store-refusals',
      input: assetManifestQuery,
    },
    ({ id, ...query }) => {
      store.chat(id);
      return searchAssets(store.product.assets(id), {
        ...query,
        chatId: id,
      });
    }
  );
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/chats/:id/asset-manifest/resolve',
      cache: 'no-store-refusals',
      input: resolveAssetInput,
    },
    ({ id, ...body }) => {
      store.chat(id);
      return resolveAsset(store.product.assets(id), {
        ...body,
        chatId: id,
      } as Parameters<typeof resolveAsset>[1]);
    }
  );
}
