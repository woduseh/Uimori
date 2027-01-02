import { defineEndpoint } from '../../endpoint.js';
import type { risuOperations } from './operations.js';
import { RISU_IMPORT_BODY_LIMIT } from '../limits.js';

export const risuEndpoints = {
  discard: defineEndpoint<typeof risuOperations.discard>()({
    operation: 'risu.import.discard',
    method: 'POST',
    path: '/risu-imports/discard',
  }),
  prepare: defineEndpoint<typeof risuOperations.prepare>()({
    operation: 'risu.import.prepare',
    method: 'POST',
    path: '/risu-imports/prepare',
    bodyLimit: RISU_IMPORT_BODY_LIMIT,
  }),
  apply: defineEndpoint<typeof risuOperations.apply>()({
    operation: 'risu.import.apply',
    method: 'POST',
    path: '/risu-imports/apply',
    bodyLimit: RISU_IMPORT_BODY_LIMIT,
    invalidates: ['library'],
  }),
  listInteractions: defineEndpoint<typeof risuOperations.listInteractions>()({
    operation: 'risu.interactions.list',
    method: 'GET',
    path: '/chats/:id/risu-interactions',
  }),
  answerInteraction: defineEndpoint<typeof risuOperations.answerInteraction>()({
    operation: 'risu.interactions.answer',
    method: 'POST',
    path: '/chats/:id/risu-interactions/:interactionId',
  }),
  /** @deprecated 1.x Risu onboarding API only. Edit starting values in chat variables. */
  renderOnboarding: defineEndpoint<typeof risuOperations.renderOnboarding>()({
    operation: 'risu.onboarding.render',
    method: 'POST',
    path: '/chats/:chatId/risu-onboarding/render',
  }),
  /** @deprecated 1.x Risu onboarding API only. Edit starting values in chat variables. */
  applyOnboarding: defineEndpoint<typeof risuOperations.applyOnboarding>()({
    operation: 'risu.onboarding.apply',
    method: 'POST',
    path: '/chats/:chatId/risu-onboarding/apply',
  }),
};
