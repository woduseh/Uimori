import type { FastifyInstance } from 'fastify';
import {
  type OutlineApplyResult,
  type OutlineCreatedNode,
  outlineEndpoints,
  type OutlineFocus,
  type OutlineOperation,
} from '#contracts';
import { outlineOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import { canonicalPayloadHash } from '../json-hash.js';
import { HttpError } from '../request-validation.js';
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
    idempotencyKey: string;
    operations: readonly OutlineOperation[];
  }
): { result: OutlineApplyResult; replayed: boolean } {
  const { chatId, idempotencyKey, operations } = input;
  const digest = canonicalPayloadHash({ operations });
  return store.transaction(() => {
    const prior = store.db
      .prepare(
        'SELECT authority,operations,created FROM outline_batches WHERE chat_id=? AND request_key=?'
      )
      .get(chatId, idempotencyKey) as
      | { authority: string; operations: string; created: string }
      | undefined;
    if (prior) {
      const savedOperations = JSON.parse(prior.operations) as OutlineOperation[];
      if (
        prior.authority !== 'user' ||
        canonicalPayloadHash({ operations: savedOperations }) !== digest
      )
        throw new HttpError(409, 'Outline idempotency key was used for a different batch');
      return {
        result: {
          detail: store.outline.detail(chatId),
          created: [...(JSON.parse(prior.created) as OutlineCreatedNode[])],
        },
        replayed: true,
      };
    }
    store.writableChat(chatId);
    const created = store.outline.applyBatch(chatId, operations);
    store.db
      .prepare(
        'INSERT INTO outline_batches(chat_id,request_key,authority,operations,created,created_at) VALUES(?,?,?,?,?,?)'
      )
      .run(
        chatId,
        idempotencyKey,
        'user',
        JSON.stringify(operations),
        JSON.stringify(created),
        new Date().toISOString()
      );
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
  app.get<{ Params: { id: string } }>('/api/chats/:id/outline', async (request) =>
    store.outline.detail(request.params.id)
  );
  app.get<{ Params: { id: string } }>('/api/chats/:id/outline/focus', async (request) =>
    store.outline.focus(request.params.id)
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
  app.get<{ Params: { id: string } }>('/api/outline-nodes/:id/brief', (request) =>
    store.outline.preview(request.params.id)
  );
  registerEndpoint(app, outlineEndpoints.apply, outlineOperations.apply, (input) => {
    const { result, replayed } = applyOutlineBatch(store, input);
    if (!replayed) hooks.publish(input.chatId);
    return result;
  });
  app.post<{ Params: { id: string } }>(
    '/api/outline-nodes/:id/scene-command',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request) => {
      const command = store.outline.sceneCommand(request.params.id, request.body);
      hooks.publish(command.chatId);
      return command;
    }
  );
}
