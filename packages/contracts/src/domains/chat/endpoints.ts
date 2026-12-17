import { defineEndpoint } from '../../endpoint.js';
import type { chatOperations as operations } from './operations.js';

const CHAT_ASSET_BODY_MAX_BYTES = 90 * 1024 * 1024;

export const chatEndpoints = {
  readBotDefaults: defineEndpoint<typeof operations.readBotDefaults>()({
    operation: 'chat.readBotDefaults',
    method: 'GET',
    path: '/bots/:botId/defaults',
  }),
  updateBotDefaults: defineEndpoint<typeof operations.updateBotDefaults>()({
    operation: 'chat.updateBotDefaults',
    method: 'PATCH',
    path: '/bots/:botId/defaults',
  }),
  pinChat: defineEndpoint<typeof operations.pinChat>()({
    operation: 'chat.pinChat',
    method: 'PUT',
    path: '/chats/:chatId/pin',
  }),
  moveChat: defineEndpoint<typeof operations.moveChat>()({
    operation: 'chat.moveChat',
    method: 'PATCH',
    path: '/chats/:chatId/organization',
  }),
  forkChat: defineEndpoint<typeof operations.forkChat>()({
    operation: 'chat.forkChat',
    method: 'POST',
    path: '/chats/:chatId/fork',
  }),
  selectBranch: defineEndpoint<typeof operations.selectBranch>()({
    operation: 'chat.selectBranch',
    method: 'POST',
    path: '/chats/:chatId/branch/select',
  }),
  rewindBranch: defineEndpoint<typeof operations.rewindBranch>()({
    operation: 'chat.rewindBranch',
    method: 'POST',
    path: '/chats/:chatId/branch/rewind',
  }),
  deleteChat: defineEndpoint<typeof operations.deleteChat>()({
    operation: 'chat.deleteChat',
    method: 'DELETE',
    path: '/chats/:chatId',
  }),
  readProfile: defineEndpoint<typeof operations.readProfile>()({
    operation: 'chat.readProfile',
    method: 'GET',
    path: '/chats/:chatId/profile',
  }),
  updateProfile: defineEndpoint<typeof operations.updateProfile>()({
    operation: 'chat.updateProfile',
    method: 'PUT',
    path: '/chats/:chatId/profile',
  }),
  readWorkControls: defineEndpoint<typeof operations.readWorkControls>()({
    operation: 'chat.readWorkControls',
    method: 'GET',
    path: '/chats/:chatId/work-controls',
  }),
  updateWorkControls: defineEndpoint<typeof operations.updateWorkControls>()({
    operation: 'chat.updateWorkControls',
    method: 'PUT',
    path: '/chats/:chatId/work-controls',
  }),
  readGenerationDefaults: defineEndpoint<typeof operations.readGenerationDefaults>()({
    operation: 'chat.readGenerationDefaults',
    method: 'GET',
    path: '/chat-generation-defaults',
  }),
  updateGenerationDefaults: defineEndpoint<typeof operations.updateGenerationDefaults>()({
    operation: 'chat.updateGenerationDefaults',
    method: 'PUT',
    path: '/chat-generation-defaults',
  }),
  uploadAsset: defineEndpoint<typeof operations.uploadAsset>()({
    operation: 'chat.uploadAsset',
    method: 'POST',
    path: '/chats/:chatId/assets',
    bodyLimit: CHAT_ASSET_BODY_MAX_BYTES,
  }),
  updateAsset: defineEndpoint<typeof operations.updateAsset>()({
    operation: 'chat.updateAsset',
    method: 'PATCH',
    path: '/chats/:chatId/assets/:assetId',
  }),
  deleteAsset: defineEndpoint<typeof operations.deleteAsset>()({
    operation: 'chat.deleteAsset',
    method: 'DELETE',
    path: '/chats/:chatId/assets/:assetId',
  }),
  listChats: defineEndpoint<typeof operations.listChats>()({
    operation: 'chat.listChats',
    method: 'GET',
    path: '/chats',
    cache: 'revalidate',
  }),
  createChat: defineEndpoint<typeof operations.createChat>()({
    operation: 'chat.createChat',
    method: 'POST',
    path: '/chats',
  }),
  readChat: defineEndpoint<typeof operations.readChat>()({
    operation: 'chat.readChat',
    method: 'GET',
    path: '/chats/:chatId',
  }),
  renameChat: defineEndpoint<typeof operations.renameChat>()({
    operation: 'chat.renameChat',
    method: 'PATCH',
    path: '/chats/:chatId/title',
  }),
  updateSettings: defineEndpoint<typeof operations.updateSettings>()({
    operation: 'chat.updateSettings',
    method: 'PATCH',
    path: '/chats/:chatId/settings',
  }),
  listAssetGuidanceTargets: defineEndpoint<typeof operations.listAssetGuidanceTargets>()({
    operation: 'chat.listAssetGuidanceTargets',
    method: 'GET',
    path: '/chats/:chatId/asset-guidance-targets',
  }),
  previewBulkReplace: defineEndpoint<typeof operations.previewBulkReplace>()({
    operation: 'chat.previewBulkReplace',
    method: 'POST',
    path: '/chats/:chatId/bulk-replace/preview',
  }),
  applyBulkReplace: defineEndpoint<typeof operations.applyBulkReplace>()({
    operation: 'chat.applyBulkReplace',
    method: 'POST',
    path: '/chats/:chatId/bulk-replace/apply',
  }),
  previewEpisodeHandover: defineEndpoint<typeof operations.previewEpisodeHandover>()({
    operation: 'chat.previewEpisodeHandover',
    method: 'POST',
    path: '/chats/:chatId/episode-handover/preview',
  }),
  applyEpisodeHandover: defineEndpoint<typeof operations.applyEpisodeHandover>()({
    operation: 'chat.applyEpisodeHandover',
    method: 'POST',
    path: '/chats/:chatId/episode-handover/apply',
    invalidates: ['library'],
  }),
};
