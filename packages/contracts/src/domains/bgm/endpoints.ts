import { defineEndpoint } from '../../endpoint.js';
import type { bgmOperations as operations } from './operations.js';

export const bgmEndpoints = {
  readSettings: defineEndpoint<typeof operations.readSettings>()({
    operation: 'bgm.readSettings',
    method: 'GET',
    path: '/bgm/settings',
  }),
  updateSettings: defineEndpoint<typeof operations.updateSettings>()({
    operation: 'bgm.updateSettings',
    method: 'PUT',
    path: '/bgm/settings',
  }),
  saveCredential: defineEndpoint<typeof operations.saveCredential>()({
    operation: 'bgm.saveCredential',
    method: 'PUT',
    path: '/bgm/credentials/:provider',
  }),
  blockTrack: defineEndpoint<typeof operations.blockTrack>()({
    operation: 'bgm.blockTrack',
    method: 'POST',
    path: '/bgm/block',
  }),
  unblockTrack: defineEndpoint<typeof operations.unblockTrack>()({
    operation: 'bgm.unblockTrack',
    method: 'DELETE',
    path: '/bgm/block/:provider/:trackId',
  }),
  readChatState: defineEndpoint<typeof operations.readChatState>()({
    operation: 'bgm.readChatState',
    method: 'GET',
    path: '/chats/:chatId/bgm',
  }),
  updateChatState: defineEndpoint<typeof operations.updateChatState>()({
    operation: 'bgm.updateChatState',
    method: 'PATCH',
    path: '/chats/:chatId/bgm',
  }),
  selectChatBgm: defineEndpoint<typeof operations.selectChatBgm>()({
    operation: 'bgm.selectChatBgm',
    method: 'POST',
    path: '/chats/:chatId/bgm/select',
  }),
  advanceChatBgm: defineEndpoint<typeof operations.advanceChatBgm>()({
    operation: 'bgm.advanceChatBgm',
    method: 'POST',
    path: '/chats/:chatId/bgm/next',
  }),
};
