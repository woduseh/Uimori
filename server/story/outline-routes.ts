import type { FastifyInstance } from 'fastify';
import {
  type OutlineApplyResult,
  outlineEndpoints,
  type OutlineFocus,
  type OutlineOperation,
} from '#contracts';
import { nonBlank, outlineOperations } from '#contracts/operations';
import { z } from 'zod/v4';
import { registerEndpoint, registerRawRoute } from '../endpoint.js';
import type { Store } from '../store.js';

export function setOutlineFocus(store: Store, chatId: string, nodeId: string | null): OutlineFocus {
  return store.transaction(() => {
    store.writableChat(chatId);
    return store.outline.setFocus(chatId, nodeId);
  });
}

export function applyOutlineBatch(
  store: Store,
  input: {
    chatId: string;
    idempotencyKey?: string;
    operations: readonly OutlineOperation[];
  }
): { result: OutlineApplyResult; replayed: boolean } {
  const { chatId, operations } = input;
  return store.transaction(() => {
    store.writableChat(chatId);
    const created = store.outline.applyBatch(chatId, operations);
    return {
      result: { detail: store.outline.detail(chatId), created },
      replayed: false,
    };
  });
}

const idParam = z.strictObject({ id: nonBlank(100) });

export function outlineRoutes(
  app: FastifyInstance,
  store: Store,
  hooks: { publish: (chatId: string) => void }
) {
  registerRawRoute(
    app,
    { method: 'GET', url: '/api/chats/:id/outline', cache: 'no-store-refusals', input: idParam },
    ({ id }) => store.outline.detail(id)
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/chats/:id/outline/focus',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => store.outline.focus(id)
  );
  registerEndpoint(
    app,
    outlineEndpoints.setFocus,
    outlineOperations.setFocus,
    ({ chatId, nodeId }) => {
      const focus = setOutlineFocus(store, chatId, nodeId);
      hooks.publish(chatId);
      return focus;
    }
  );
  registerRawRoute(
    app,
    {
      method: 'GET',
      url: '/api/outline-nodes/:id/brief',
      cache: 'no-store-refusals',
      input: idParam,
    },
    ({ id }) => store.outline.preview(id)
  );
  registerEndpoint(app, outlineEndpoints.apply, outlineOperations.apply, (input) => {
    const { result, replayed } = applyOutlineBatch(store, input);
    if (!replayed) hooks.publish(input.chatId);
    return result;
  });
  registerRawRoute(
    app,
    {
      method: 'POST',
      url: '/api/outline-nodes/:id/scene-command',
      cache: 'no-store-refusals',
      bodyLimit: 16 * 1024 * 1024,
    },
    (_input, request) => {
      const command = store.outline.sceneCommand(
        (request.params as { id: string }).id,
        request.body
      );
      hooks.publish(command.chatId);
      return command;
    }
  );
}
