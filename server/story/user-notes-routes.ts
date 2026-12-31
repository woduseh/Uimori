import type { FastifyInstance } from 'fastify';
import { readerEndpoints, storyEndpoints } from '#contracts';
import { readerOperations, storyOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';

export function userNotesRoutes(app: FastifyInstance, store: Store) {
  registerEndpoint(
    app,
    readerEndpoints.readChatStory,
    readerOperations.readChatStory,
    ({ chatId }) => store.userNotes.detail(chatId)
  );
  registerEndpoint(
    app,
    storyEndpoints.writeNote,
    storyOperations.writeNote,
    ({ chatId, ...body }) => store.userNotes.write(chatId, body)
  );
}
