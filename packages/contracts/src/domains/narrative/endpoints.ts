import { defineEndpoint } from '../../endpoint.js';
import type { narrativeOperations as operations } from './operations.js';

export const narrativeEndpoints = {
  readGraph: defineEndpoint<typeof operations.readGraph>()({
    operation: 'narrative.readGraph',
    method: 'GET',
    path: '/content/:id/narrative-graph',
  }),
  readEntity: defineEndpoint<typeof operations.readEntity>()({
    operation: 'narrative.readEntity',
    method: 'GET',
    path: '/content/:id/narrative-entities/:entityId',
  }),
  createEntity: defineEndpoint<typeof operations.createEntity>()({
    operation: 'narrative.createEntity',
    method: 'POST',
    path: '/content/:id/narrative-entities',
    invalidates: ['library'],
  }),
  updateEntity: defineEndpoint<typeof operations.updateEntity>()({
    operation: 'narrative.updateEntity',
    method: 'PATCH',
    path: '/content/:id/narrative-entities/:entityId',
    invalidates: ['library'],
  }),
  deleteEntity: defineEndpoint<typeof operations.deleteEntity>()({
    operation: 'narrative.deleteEntity',
    method: 'DELETE',
    path: '/content/:id/narrative-entities/:entityId',
    invalidates: ['library'],
  }),
  createRelation: defineEndpoint<typeof operations.createRelation>()({
    operation: 'narrative.createRelation',
    method: 'POST',
    path: '/content/:id/narrative-relations',
    invalidates: ['library'],
  }),
  updateRelation: defineEndpoint<typeof operations.updateRelation>()({
    operation: 'narrative.updateRelation',
    method: 'PATCH',
    path: '/content/:id/narrative-relations/:relationId',
    invalidates: ['library'],
  }),
  deleteRelation: defineEndpoint<typeof operations.deleteRelation>()({
    operation: 'narrative.deleteRelation',
    method: 'DELETE',
    path: '/content/:id/narrative-relations/:relationId',
    invalidates: ['library'],
  }),
  createVoiceSeed: defineEndpoint<typeof operations.createVoiceSeed>()({
    operation: 'narrative.createVoiceSeed',
    method: 'POST',
    path: '/content/:id/narrative-voice-seeds',
    invalidates: ['library'],
  }),
  updateVoiceSeed: defineEndpoint<typeof operations.updateVoiceSeed>()({
    operation: 'narrative.updateVoiceSeed',
    method: 'PATCH',
    path: '/content/:id/narrative-voice-seeds/:seedId',
    invalidates: ['library'],
  }),
  deleteVoiceSeed: defineEndpoint<typeof operations.deleteVoiceSeed>()({
    operation: 'narrative.deleteVoiceSeed',
    method: 'DELETE',
    path: '/content/:id/narrative-voice-seeds/:seedId',
    invalidates: ['library'],
  }),
  readEpistemic: defineEndpoint<typeof operations.readEpistemic>()({
    operation: 'narrative.readEpistemic',
    method: 'GET',
    path: '/content/:id/narrative-epistemics/:epistemicId',
  }),
  createEpistemic: defineEndpoint<typeof operations.createEpistemic>()({
    operation: 'narrative.createEpistemic',
    method: 'POST',
    path: '/content/:id/narrative-epistemics',
    invalidates: ['library'],
  }),
  updateEpistemic: defineEndpoint<typeof operations.updateEpistemic>()({
    operation: 'narrative.updateEpistemic',
    method: 'PATCH',
    path: '/content/:id/narrative-epistemics/:epistemicId',
    invalidates: ['library'],
  }),
  deleteEpistemic: defineEndpoint<typeof operations.deleteEpistemic>()({
    operation: 'narrative.deleteEpistemic',
    method: 'DELETE',
    path: '/content/:id/narrative-epistemics/:epistemicId',
    invalidates: ['library'],
  }),
  upsertEpistemicHolder: defineEndpoint<typeof operations.upsertEpistemicHolder>()({
    operation: 'narrative.upsertEpistemicHolder',
    method: 'PUT',
    path: '/content/:id/narrative-epistemics/:epistemicId/holders/:holderEntityId',
    invalidates: ['library'],
  }),
  deleteEpistemicHolder: defineEndpoint<typeof operations.deleteEpistemicHolder>()({
    operation: 'narrative.deleteEpistemicHolder',
    method: 'DELETE',
    path: '/content/:id/narrative-epistemics/:epistemicId/holders/:holderEntityId',
    invalidates: ['library'],
  }),
  readLedger: defineEndpoint<typeof operations.readLedger>()({
    operation: 'narrative.readLedger',
    method: 'GET',
    path: '/chats/:chatId/narrative-ledger',
  }),
  listSourceEvents: defineEndpoint<typeof operations.listSourceEvents>()({
    operation: 'narrative.listSourceEvents',
    method: 'GET',
    path: '/chats/:chatId/sources/:sourceId/narrative-events',
  }),
  appendLedgerEvent: defineEndpoint<typeof operations.appendLedgerEvent>()({
    operation: 'narrative.appendLedgerEvent',
    method: 'POST',
    path: '/chats/:chatId/narrative-ledger/events',
  }),
  updateLedgerEvent: defineEndpoint<typeof operations.updateLedgerEvent>()({
    operation: 'narrative.updateLedgerEvent',
    method: 'PATCH',
    path: '/chats/:chatId/narrative-ledger/events/:eventId',
  }),
  deleteLedgerEvent: defineEndpoint<typeof operations.deleteLedgerEvent>()({
    operation: 'narrative.deleteLedgerEvent',
    method: 'DELETE',
    path: '/chats/:chatId/narrative-ledger/events/:eventId',
  }),
  readTurnFrame: defineEndpoint<typeof operations.readTurnFrame>()({
    operation: 'narrative.readTurnFrame',
    method: 'GET',
    path: '/chats/:chatId/narrative-frame',
  }),
  updateTurnFrame: defineEndpoint<typeof operations.updateTurnFrame>()({
    operation: 'narrative.updateTurnFrame',
    method: 'PUT',
    path: '/chats/:chatId/narrative-frame',
  }),
  readNarrativeEyes: defineEndpoint<typeof operations.readNarrativeEyes>()({
    operation: 'narrative.readNarrativeEyes',
    method: 'GET',
    path: '/chats/:chatId/narrative-eyes',
  }),
  extractLedgerEvents: defineEndpoint<typeof operations.extractLedgerEvents>()({
    operation: 'narrative.extractLedgerEvents',
    method: 'POST',
    path: '/chats/:chatId/narrative-ledger/extract',
  }),
  undoWriterWriteback: defineEndpoint<typeof operations.undoWriterWriteback>()({
    operation: 'narrative.undoWriterWriteback',
    method: 'POST',
    path: '/chats/:chatId/narrative-ledger/writeback-undo',
  }),
};
