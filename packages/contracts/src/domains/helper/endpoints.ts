import { defineEndpoint } from '../../endpoint.js';
import { HELPER_MESSAGE_BODY_LIMIT } from './limits.js';
import type { helperOperations as operations } from './operations.js';

export const helperEndpoints = {
  listConversations: defineEndpoint<typeof operations.listConversations>()({
    operation: 'helper.listConversations',
    method: 'GET',
    path: '/helper/conversations',
    cache: 'no-store',
  }),
  openConversation: defineEndpoint<typeof operations.openConversation>()({
    operation: 'helper.openConversation',
    method: 'POST',
    path: '/helper/conversations',
    cache: 'no-store',
  }),
  createConversation: defineEndpoint<typeof operations.createConversation>()({
    operation: 'helper.createConversation',
    method: 'POST',
    path: '/helper/conversations/new',
    cache: 'no-store',
  }),
  readConversation: defineEndpoint<typeof operations.readConversation>()({
    operation: 'helper.readConversation',
    method: 'GET',
    path: '/helper/conversations/:id',
    cache: 'no-store',
  }),
  updateConversation: defineEndpoint<typeof operations.updateConversation>()({
    operation: 'helper.updateConversation',
    method: 'PATCH',
    path: '/helper/conversations/:id',
    cache: 'no-store',
  }),
  markConversationRead: defineEndpoint<typeof operations.markConversationRead>()({
    operation: 'helper.markConversationRead',
    method: 'POST',
    path: '/helper/conversations/:id/read',
    cache: 'no-store',
  }),
  deleteConversation: defineEndpoint<typeof operations.deleteConversation>()({
    operation: 'helper.deleteConversation',
    method: 'DELETE',
    path: '/helper/conversations/:id',
    cache: 'no-store',
  }),
  readConversationView: defineEndpoint<typeof operations.readConversationView>()({
    operation: 'helper.readConversationView',
    method: 'GET',
    path: '/helper/conversations/:id/view',
  }),
  searchReferences: defineEndpoint<typeof operations.searchReferences>()({
    operation: 'helper.searchReferences',
    method: 'GET',
    path: '/helper/conversations/:id/references',
  }),
  listMessages: defineEndpoint<typeof operations.listMessages>()({
    operation: 'helper.listMessages',
    method: 'GET',
    path: '/helper/conversations/:id/messages',
  }),
  listTasks: defineEndpoint<typeof operations.listTasks>()({
    operation: 'helper.listTasks',
    method: 'GET',
    path: '/helper/conversations/:id/tasks',
  }),
  sendMessage: defineEndpoint<typeof operations.sendMessage>()({
    operation: 'helper.sendMessage',
    method: 'POST',
    path: '/helper/conversations/:id/messages',
    bodyLimit: HELPER_MESSAGE_BODY_LIMIT,
  }),
  readTask: defineEndpoint<typeof operations.readTask>()({
    operation: 'helper.readTask',
    method: 'GET',
    path: '/helper/tasks/:id',
  }),
  readTaskActivity: defineEndpoint<typeof operations.readTaskActivity>()({
    operation: 'helper.readTaskActivity',
    method: 'GET',
    path: '/helper/tasks/:id/activity',
  }),
  readTaskResults: defineEndpoint<typeof operations.readTaskResults>()({
    operation: 'helper.readTaskResults',
    method: 'GET',
    path: '/helper/tasks/:id/results',
  }),
  cancelTask: defineEndpoint<typeof operations.cancelTask>()({
    operation: 'helper.cancelTask',
    method: 'POST',
    path: '/helper/tasks/:id/cancel',
    admission: 'always',
  }),
  listConversationEvents: defineEndpoint<typeof operations.listConversationEvents>()({
    operation: 'helper.listConversationEvents',
    method: 'GET',
    path: '/helper/conversations/:id/events',
  }),
};
