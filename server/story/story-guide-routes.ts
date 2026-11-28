import type { FastifyInstance } from 'fastify';
import { chatSettingsEndpoints } from '#contracts';
import { chatSettingsOperations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';

export function storyGuideRoutes(
  app: FastifyInstance,
  store: Store,
  options: { publish: (chatId: string) => void }
) {
  registerEndpoint(
    app,
    chatSettingsEndpoints.readStoryGuide,
    chatSettingsOperations.readStoryGuide,
    ({ chatId }) => store.storyGuide.detail(chatId)
  );
  registerEndpoint(
    app,
    chatSettingsEndpoints.updateStoryGuide,
    chatSettingsOperations.updateStoryGuide,
    (input) => {
      const { detail, changed } = store.storyGuide.applyUpdate(input);
      if (changed) options.publish(input.chatId);
      return detail;
    }
  );
}
