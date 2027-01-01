import { defineEndpoint } from '../../endpoint.js';
import type { chatSettingsOperations as operations } from './operations.js';

export const chatSettingsEndpoints = {
  readOptions: defineEndpoint<typeof operations.readOptions>()({
    operation: 'chat-settings.readOptions',
    method: 'GET',
    path: '/chats/:chatId/options',
  }),
  saveFixedOptions: defineEndpoint<typeof operations.saveFixedOptions>()({
    operation: 'chat-settings.saveFixedOptions',
    method: 'POST',
    path: '/chats/:chatId/options/fixed',
  }),
  /** @deprecated One-off option staging is scheduled for removal in v2.0. */
  stageOptions: defineEndpoint<typeof operations.stageOptions>()({
    operation: 'chat-settings.stageOptions',
    method: 'POST',
    path: '/chats/:chatId/options/oneoff',
  }),
  /** @deprecated One-off option staging is scheduled for removal in v2.0. */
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
};
