import { defineEndpoint } from '../../endpoint.js';
import type { personalWorkspaceOperations as operations } from './operations.js';

export const personalWorkspaceEndpoints = {
  readUsage: defineEndpoint<typeof operations.readUsage>()({
    operation: 'personal-workspace.readUsage',
    method: 'GET',
    path: '/usage',
    cache: 'no-store',
  }),
  readBackups: defineEndpoint<typeof operations.readBackups>()({
    operation: 'personal-workspace.readBackups',
    method: 'GET',
    path: '/backups',
  }),
  updateBackupSettings: defineEndpoint<typeof operations.updateBackupSettings>()({
    operation: 'personal-workspace.updateBackupSettings',
    method: 'PUT',
    path: '/backups/settings',
  }),
  startBackup: defineEndpoint<typeof operations.startBackup>()({
    operation: 'personal-workspace.startBackup',
    method: 'POST',
    path: '/backups',
    status: 202,
  }),
  readReadingPositions: defineEndpoint<typeof operations.readReadingPositions>()({
    operation: 'personal-workspace.readReadingPositions',
    method: 'GET',
    path: '/chats/:chatId/reading-position',
  }),
  saveReadingPosition: defineEndpoint<typeof operations.saveReadingPosition>()({
    operation: 'personal-workspace.saveReadingPosition',
    method: 'PUT',
    path: '/chats/:chatId/reading-position',
  }),
  listBookmarks: defineEndpoint<typeof operations.listBookmarks>()({
    operation: 'personal-workspace.listBookmarks',
    method: 'GET',
    path: '/chats/:chatId/bookmarks',
  }),
  addBookmark: defineEndpoint<typeof operations.addBookmark>()({
    operation: 'personal-workspace.addBookmark',
    method: 'POST',
    path: '/chats/:chatId/bookmarks',
  }),
  updateBookmark: defineEndpoint<typeof operations.updateBookmark>()({
    operation: 'personal-workspace.updateBookmark',
    method: 'PATCH',
    path: '/bookmarks/:id',
  }),
  deleteBookmark: defineEndpoint<typeof operations.deleteBookmark>()({
    operation: 'personal-workspace.deleteBookmark',
    method: 'DELETE',
    path: '/bookmarks/:id',
  }),
  readPush: defineEndpoint<typeof operations.readPush>()({
    operation: 'personal-workspace.readPush',
    method: 'GET',
    path: '/push',
    cache: 'no-store',
  }),
  preparePush: defineEndpoint<typeof operations.preparePush>()({
    operation: 'personal-workspace.preparePush',
    method: 'POST',
    path: '/push/prepare',
  }),
  subscribePush: defineEndpoint<typeof operations.subscribePush>()({
    operation: 'personal-workspace.subscribePush',
    method: 'POST',
    path: '/push/subscription',
  }),
  updatePush: defineEndpoint<typeof operations.updatePush>()({
    operation: 'personal-workspace.updatePush',
    method: 'PUT',
    path: '/push/subscription',
  }),
  unsubscribePush: defineEndpoint<typeof operations.unsubscribePush>()({
    operation: 'personal-workspace.unsubscribePush',
    method: 'DELETE',
    path: '/push/subscription',
  }),
  testPush: defineEndpoint<typeof operations.testPush>()({
    operation: 'personal-workspace.testPush',
    method: 'POST',
    path: '/push/test',
    status: 202,
  }),
  searchManuscripts: defineEndpoint<typeof operations.searchManuscripts>()({
    operation: 'personal-workspace.searchManuscripts',
    method: 'POST',
    path: '/search',
    admission: 'always',
  }),
  readActivityFeed: defineEndpoint<typeof operations.readActivityFeed>()({
    operation: 'personal-workspace.readActivityFeed',
    method: 'GET',
    path: '/activity-feed',
    cache: 'revalidate',
  }),
  acknowledgeChatActivity: defineEndpoint<typeof operations.acknowledgeChatActivity>()({
    operation: 'personal-workspace.acknowledgeChatActivity',
    method: 'POST',
    path: '/chats/:chatId/activity-acknowledgements',
  }),
  readChatActivityAcknowledgements: defineEndpoint<
    typeof operations.readChatActivityAcknowledgements
  >()({
    operation: 'personal-workspace.readChatActivityAcknowledgements',
    method: 'GET',
    path: '/chats/:chatId/activity-acknowledgements',
  }),
  readHealth: defineEndpoint<typeof operations.readHealth>()({
    operation: 'personal-workspace.readHealth',
    method: 'GET',
    path: '/health',
  }),
  readSession: defineEndpoint<typeof operations.readSession>()({
    operation: 'personal-workspace.readSession',
    method: 'GET',
    path: '/session',
    cache: 'no-store',
    admission: 'always',
  }),
  loginSession: defineEndpoint<typeof operations.loginSession>()({
    operation: 'personal-workspace.loginSession',
    method: 'POST',
    path: '/session',
    cache: 'no-store',
    admission: 'always',
  }),
  logoutSession: defineEndpoint<typeof operations.logoutSession>()({
    operation: 'personal-workspace.logoutSession',
    method: 'DELETE',
    path: '/session',
    cache: 'no-store',
    admission: 'always',
  }),
  readDiagnosticsMetrics: defineEndpoint<typeof operations.readDiagnosticsMetrics>()({
    operation: 'personal-workspace.readDiagnosticsMetrics',
    method: 'GET',
    path: '/diagnostics/metrics',
    cache: 'no-store',
  }),
  readUpdateStatus: defineEndpoint<typeof operations.readUpdateStatus>()({
    operation: 'personal-workspace.readUpdateStatus',
    method: 'GET',
    path: '/update-status',
    cache: 'no-store',
  }),
  checkUpdateStatus: defineEndpoint<typeof operations.checkUpdateStatus>()({
    operation: 'personal-workspace.checkUpdateStatus',
    method: 'POST',
    path: '/update-status/check',
    cache: 'no-store',
    admission: 'always',
  }),
  readInputSuggestionSettings: defineEndpoint<typeof operations.readInputSuggestionSettings>()({
    operation: 'personal-workspace.readInputSuggestionSettings',
    method: 'GET',
    path: '/input-suggestions/settings',
    cache: 'no-store',
  }),
  updateInputSuggestionSettings: defineEndpoint<typeof operations.updateInputSuggestionSettings>()({
    operation: 'personal-workspace.updateInputSuggestionSettings',
    method: 'PUT',
    path: '/input-suggestions/settings',
  }),
  readInputSuggestionStats: defineEndpoint<typeof operations.readInputSuggestionStats>()({
    operation: 'personal-workspace.readInputSuggestionStats',
    method: 'GET',
    path: '/input-suggestions/stats',
    cache: 'no-store',
  }),
  recordInputSuggestionEvent: defineEndpoint<typeof operations.recordInputSuggestionEvent>()({
    operation: 'personal-workspace.recordInputSuggestionEvent',
    method: 'POST',
    path: '/input-suggestions/stats',
  }),
  readUserPreferences: defineEndpoint<typeof operations.readUserPreferences>()({
    operation: 'personal-workspace.readUserPreferences',
    method: 'GET',
    path: '/user-preferences',
  }),
  updateUserPreferences: defineEndpoint<typeof operations.updateUserPreferences>()({
    operation: 'personal-workspace.updateUserPreferences',
    method: 'PUT',
    path: '/user-preferences',
  }),
};
