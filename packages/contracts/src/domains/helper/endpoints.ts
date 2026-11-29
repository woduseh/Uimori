import { defineEndpoint } from '../../endpoint.js';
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
};
