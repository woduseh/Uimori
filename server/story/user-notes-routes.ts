import type { FastifyInstance } from 'fastify';
import { storyEndpoints } from '#contracts';
import { storyOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';

export function userNotesRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(app, storyEndpoints.readUserNotes, storyOperations.readUserNotes, ({ chatId }) =>
    store.userNotes.detail(chatId)
  );
  registerEndpoint(
    app,
    storyEndpoints.writeNote,
    storyOperations.writeNote,
    ({ chatId, ...body }) => store.userNotes.write(chatId, body)
  );
}
