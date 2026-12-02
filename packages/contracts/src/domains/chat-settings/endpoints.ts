import { defineEndpoint } from '../../endpoint.js';
import type { chatSettingsOperations as operations } from './operations.js';

export const chatSettingsEndpoints = {
  readOptions: defineEndpoint<typeof operations.readOptions>()({
    operation: 'chat-settings.readOptions',
    method: 'GET',
    path: '/chats/:chatId/options',
  }),
  fixOptions: defineEndpoint<typeof operations.fixOptions>()({
    operation: 'chat-settings.fixOptions',
    method: 'POST',
    path: '/chats/:chatId/options/fixed',
  }),
  stageOptions: defineEndpoint<typeof operations.stageOptions>()({
    operation: 'chat-settings.stageOptions',
    method: 'POST',
    path: '/chats/:chatId/options/oneoff',
  }),
  cancelStagedOptions: defineEndpoint<typeof operations.cancelStagedOptions>()({
    operation: 'chat-settings.cancelStagedOptions',
    method: 'POST',
    path: '/chats/:chatId/options/pending/:pendingId/cancel',
  }),
  readVariables: defineEndpoint<typeof operations.readVariables>()({
    operation: 'chat-settings.readVariables',
    method: 'GET',
    path: '/chats/:chatId/variables',
  }),
  writeVariables: defineEndpoint<typeof operations.writeVariables>()({
    operation: 'chat-settings.writeVariables',
    method: 'PUT',
    path: '/chats/:chatId/variables',
  }),
  readStoryGuide: defineEndpoint<typeof operations.readStoryGuide>()({
    operation: 'chat-settings.readStoryGuide',
    method: 'GET',
    path: '/chats/:chatId/story-guide',
  }),
  updateStoryGuide: defineEndpoint<typeof operations.updateStoryGuide>()({
    operation: 'chat-settings.updateStoryGuide',
    method: 'PUT',
    path: '/chats/:chatId/story-guide',
    bodyLimit: 256 * 1024,
  }),
  saveStoryGuideCards: defineEndpoint<typeof operations.saveStoryGuideCards>()({
    operation: 'chat-settings.saveStoryGuideCards',
    method: 'PUT',
    path: '/chats/:chatId/story-guide/cards',
  }),
  generateStoryGuideCards: defineEndpoint<typeof operations.generateStoryGuideCards>()({
    operation: 'chat-settings.generateStoryGuideCards',
    method: 'POST',
    path: '/chats/:chatId/story-guide/cards/generate',
  }),
  previewStoryGuideBrief: defineEndpoint<typeof operations.previewStoryGuideBrief>()({
    operation: 'chat-settings.previewStoryGuideBrief',
    method: 'POST',
    path: '/chats/:chatId/story-guide/preview',
  }),
  clearStoryGuidePreview: defineEndpoint<typeof operations.clearStoryGuidePreview>()({
    operation: 'chat-settings.clearStoryGuidePreview',
    method: 'DELETE',
    path: '/chats/:chatId/story-guide/preview',
  }),
};
