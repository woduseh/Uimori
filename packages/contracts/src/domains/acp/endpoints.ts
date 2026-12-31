import { defineEndpoint } from '../../endpoint.js';
import { ACP_MESSAGE_BODY_LIMIT } from './limits.js';
import type { acpOperations as operations } from './operations.js';

export const acpEndpoints = {
  readAgentPermissions: defineEndpoint<typeof operations.readAgentPermissions>()({
    operation: 'acp.readAgentPermissions',
    method: 'GET',
    path: '/agent-permissions',
    cache: 'no-store',
  }),
  updateAgentPermissions: defineEndpoint<typeof operations.updateAgentPermissions>()({
    operation: 'acp.updateAgentPermissions',
    method: 'PUT',
    path: '/agent-permissions',
    cache: 'no-store',
  }),
  readMcpStatus: defineEndpoint<typeof operations.readMcpStatus>()({
    operation: 'acp.readMcpStatus',
    method: 'GET',
    path: '/mcp-status',
    cache: 'no-store',
  }),
  readStatus: defineEndpoint<typeof operations.readStatus>()({
    operation: 'acp.readStatus',
    method: 'GET',
    path: '/acp/status',
    cache: 'no-store',
  }),
  refreshQuota: defineEndpoint<typeof operations.refreshQuota>()({
    operation: 'acp.refreshQuota',
    method: 'POST',
    path: '/acp/quota/refresh',
    cache: 'no-store',
  }),
  reconnect: defineEndpoint<typeof operations.reconnect>()({
    operation: 'acp.reconnect',
    method: 'POST',
    path: '/acp/reconnect',
    cache: 'no-store',
  }),
  startLogin: defineEndpoint<typeof operations.startLogin>()({
    operation: 'acp.startLogin',
    method: 'POST',
    path: '/acp/login/start',
    cache: 'no-store',
  }),
  completeLogin: defineEndpoint<typeof operations.completeLogin>()({
    operation: 'acp.completeLogin',
    method: 'POST',
    path: '/acp/login/complete',
    cache: 'no-store',
  }),
  cancelLogin: defineEndpoint<typeof operations.cancelLogin>()({
    operation: 'acp.cancelLogin',
    method: 'POST',
    path: '/acp/login/cancel',
    cache: 'no-store',
  }),
  updateInstructions: defineEndpoint<typeof operations.updateInstructions>()({
    operation: 'acp.updateInstructions',
    method: 'PUT',
    path: '/acp/instructions',
    cache: 'no-store',
  }),
  listSessions: defineEndpoint<typeof operations.listSessions>()({
    operation: 'acp.listSessions',
    method: 'GET',
    path: '/acp/sessions',
    cache: 'no-store',
  }),
  createSession: defineEndpoint<typeof operations.createSession>()({
    operation: 'acp.createSession',
    method: 'POST',
    path: '/acp/sessions',
    cache: 'no-store',
  }),
  readSession: defineEndpoint<typeof operations.readSession>()({
    operation: 'acp.readSession',
    method: 'GET',
    path: '/acp/sessions/:id',
    cache: 'no-store',
  }),
  updateSession: defineEndpoint<typeof operations.updateSession>()({
    operation: 'acp.updateSession',
    method: 'PATCH',
    path: '/acp/sessions/:id',
    cache: 'no-store',
  }),
  deleteSession: defineEndpoint<typeof operations.deleteSession>()({
    operation: 'acp.deleteSession',
    method: 'DELETE',
    path: '/acp/sessions/:id',
    cache: 'no-store',
  }),
  sendMessage: defineEndpoint<typeof operations.sendMessage>()({
    operation: 'acp.sendMessage',
    method: 'POST',
    path: '/acp/sessions/:id/messages',
    bodyLimit: ACP_MESSAGE_BODY_LIMIT,
  }),
  cancelTurn: defineEndpoint<typeof operations.cancelTurn>()({
    operation: 'acp.cancelTurn',
    method: 'POST',
    path: '/acp/sessions/:id/cancel',
    admission: 'always',
  }),
  respondPermission: defineEndpoint<typeof operations.respondPermission>()({
    operation: 'acp.respondPermission',
    method: 'POST',
    path: '/acp/sessions/:id/permissions/:requestId',
    admission: 'always',
  }),
};
