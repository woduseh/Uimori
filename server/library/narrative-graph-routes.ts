import type { FastifyInstance } from 'fastify';
import { narrativeEndpoints as endpoints } from '#contracts';
import { narrativeOperations as operations } from '#contracts/operations';
import { registerEndpoint } from '../endpoint.js';
import type { Store } from '../store.js';
import {
  createEntity,
  createEpistemic,
  createRelation,
  createVoiceSeed,
  deleteEntity,
  deleteEpistemic,
  deleteEpistemicHolder,
  deleteRelation,
  deleteVoiceSeed,
  readContentNarrativeGraph,
  updateEntity,
  updateEpistemic,
  updateRelation,
  updateVoiceSeed,
  upsertEpistemicHolder,
} from './narrative-graph-store.js';

export function narrativeGraphRoutes(
  app: FastifyInstance,
  store: Store,
  publishAll: () => void
): void {
  const published = <T>(result: T) => {
    publishAll();
    return result;
  };

  registerEndpoint(app, endpoints.readGraph, operations.readGraph, ({ id }) =>
    readContentNarrativeGraph(store, id)
  );
  registerEndpoint(app, endpoints.createEntity, operations.createEntity, ({ id, ...input }) =>
    published(createEntity(store, id, input))
  );
  registerEndpoint(
    app,
    endpoints.updateEntity,
    operations.updateEntity,
    ({ id, entityId, ...patch }) => published(updateEntity(store, id, entityId, patch))
  );
  registerEndpoint(
    app,
    endpoints.deleteEntity,
    operations.deleteEntity,
    ({ id, entityId, expectedRevision }) =>
      published(deleteEntity(store, id, entityId, expectedRevision))
  );

  registerEndpoint(app, endpoints.createRelation, operations.createRelation, ({ id, ...input }) =>
    published(createRelation(store, id, input))
  );
  registerEndpoint(
    app,
    endpoints.updateRelation,
    operations.updateRelation,
    ({ id, relationId, ...patch }) => published(updateRelation(store, id, relationId, patch))
  );
  registerEndpoint(
    app,
    endpoints.deleteRelation,
    operations.deleteRelation,
    ({ id, relationId, expectedRevision }) =>
      published(deleteRelation(store, id, relationId, expectedRevision))
  );

  registerEndpoint(app, endpoints.createVoiceSeed, operations.createVoiceSeed, ({ id, ...input }) =>
    published(createVoiceSeed(store, id, input))
  );
  registerEndpoint(
    app,
    endpoints.updateVoiceSeed,
    operations.updateVoiceSeed,
    ({ id, seedId, ...patch }) => published(updateVoiceSeed(store, id, seedId, patch))
  );
  registerEndpoint(
    app,
    endpoints.deleteVoiceSeed,
    operations.deleteVoiceSeed,
    ({ id, seedId, expectedRevision }) =>
      published(deleteVoiceSeed(store, id, seedId, expectedRevision))
  );

  registerEndpoint(app, endpoints.createEpistemic, operations.createEpistemic, ({ id, ...input }) =>
    published(createEpistemic(store, id, input))
  );
  registerEndpoint(
    app,
    endpoints.updateEpistemic,
    operations.updateEpistemic,
    ({ id, epistemicId, ...patch }) => published(updateEpistemic(store, id, epistemicId, patch))
  );
  registerEndpoint(
    app,
    endpoints.deleteEpistemic,
    operations.deleteEpistemic,
    ({ id, epistemicId, expectedRevision }) =>
      published(deleteEpistemic(store, id, epistemicId, expectedRevision))
  );
  registerEndpoint(
    app,
    endpoints.upsertEpistemicHolder,
    operations.upsertEpistemicHolder,
    ({ id, epistemicId, holderEntityId, ...input }) =>
      published(upsertEpistemicHolder(store, id, epistemicId, holderEntityId, input))
  );
  registerEndpoint(
    app,
    endpoints.deleteEpistemicHolder,
    operations.deleteEpistemicHolder,
    ({ id, epistemicId, holderEntityId, expectedRevision }) =>
      published(deleteEpistemicHolder(store, id, epistemicId, holderEntityId, expectedRevision))
  );
}
