import type { FastifyInstance } from 'fastify';
import {
  type OutlineApplyResult,
  outlineEndpoints,
  type OutlineFocus,
  type OutlineOperation,
} from '#contracts';
import { outlineOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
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

export function outlineRoutes(
  app: FastifyInstance,
  store: Store,
  hooks: { publish: (chatId: string) => void }
) {
  registerEndpoint(app, outlineEndpoints.readOutline, outlineOperations.readOutline, ({ chatId }) =>
    store.outline.detail(chatId)
  );
  registerEndpoint(app, outlineEndpoints.readFocus, outlineOperations.readFocus, ({ chatId }) =>
    store.outline.focus(chatId)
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
  registerEndpoint(app, outlineEndpoints.readBrief, outlineOperations.readBrief, ({ nodeId }) =>
    store.outline.preview(nodeId)
  );
  registerEndpoint(app, outlineEndpoints.apply, outlineOperations.apply, (input) => {
    const { result, replayed } = applyOutlineBatch(store, input);
    if (!replayed) hooks.publish(input.chatId);
    return result;
  });
  registerEndpoint(
    app,
    outlineEndpoints.createSceneCommand,
    outlineOperations.createSceneCommand,
    ({ nodeId, ...body }) => {
      const command = store.outline.sceneCommand(nodeId, body);
      hooks.publish(command.chatId);
      return command;
    }
  );
}
