import type { FastifyInstance } from 'fastify';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';

export function contextRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    storyEndpoints.writeNote,
    storyOperations.writeNote,
    ({ chatId, ...body }) => store.story.notes.write(chatId, body)
  );
}
