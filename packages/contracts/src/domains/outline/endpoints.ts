import { defineEndpoint } from '../../endpoint.js';
import type { outlineOperations as operations } from './operations.js';

export const outlineEndpoints = {
  readOutline: defineEndpoint<typeof operations.readOutline>()({
    operation: 'outline.readOutline',
    method: 'GET',
    path: '/chats/:chatId/outline',
  }),
  readFocus: defineEndpoint<typeof operations.readFocus>()({
    operation: 'outline.readFocus',
    method: 'GET',
    path: '/chats/:chatId/outline/focus',
  }),
  setFocus: defineEndpoint<typeof operations.setFocus>()({
    operation: 'outline.setFocus',
    method: 'PUT',
    path: '/chats/:chatId/outline/focus',
  }),
  readBrief: defineEndpoint<typeof operations.readBrief>()({
    operation: 'outline.readBrief',
    method: 'GET',
    path: '/outline-nodes/:nodeId/brief',
  }),
  apply: defineEndpoint<typeof operations.apply>()({
    operation: 'outline.apply',
    method: 'POST',
    path: '/chats/:chatId/outline',
    bodyLimit: 16 * 1024 * 1024,
  }),
  createSceneCommand: defineEndpoint<typeof operations.createSceneCommand>()({
    operation: 'outline.createSceneCommand',
    method: 'POST',
    path: '/outline-nodes/:nodeId/scene-command',
    bodyLimit: 16 * 1024 * 1024,
  }),
  runSceneCommand: defineEndpoint<typeof operations.runSceneCommand>()({
    operation: 'outline.runSceneCommand',
    method: 'POST',
    path: '/scene-commands/:commandId/run',
    preferMinimal: true,
  }),
};
