import { defineEndpoint } from '../../endpoint.js';
import type { providerOperations as operations } from './operations.js';

const codex = '/agent-runtimes/codex';
const cliUpdates = '/agent-runtimes/cli-updates';
const jev = '/provider-management/jev';

export const providerEndpoints = {
  readCodexRuntime: defineEndpoint<typeof operations.readCodexRuntime>()({
    operation: 'providers.readCodexRuntime',
    method: 'GET',
    path: codex,
    cache: 'no-store',
  }),
  startCodexLogin: defineEndpoint<typeof operations.startCodexLogin>()({
    operation: 'providers.startCodexLogin',
    method: 'POST',
    path: `${codex}/login`,
    cache: 'no-store',
  }),
  cancelCodexLogin: defineEndpoint<typeof operations.cancelCodexLogin>()({
    operation: 'providers.cancelCodexLogin',
    method: 'POST',
    path: `${codex}/login/cancel`,
    cache: 'no-store',
  }),
  signOutCodex: defineEndpoint<typeof operations.signOutCodex>()({
    operation: 'providers.signOutCodex',
    method: 'DELETE',
    path: `${codex}/session`,
    cache: 'no-store',
  }),
  readAgentCliUpdates: defineEndpoint<typeof operations.readAgentCliUpdates>()({
    operation: 'providers.readAgentCliUpdates',
    method: 'GET',
    path: cliUpdates,
    cache: 'no-store',
  }),
  updateAgentCliUpdateSettings: defineEndpoint<typeof operations.updateAgentCliUpdateSettings>()({
    operation: 'providers.updateAgentCliUpdateSettings',
    method: 'PUT',
    path: `${cliUpdates}/settings`,
    cache: 'no-store',
  }),
  checkAgentCliUpdates: defineEndpoint<typeof operations.checkAgentCliUpdates>()({
    operation: 'providers.checkAgentCliUpdates',
    method: 'POST',
    path: `${cliUpdates}/check`,
    cache: 'no-store',
  }),
  readJev: defineEndpoint<typeof operations.readJev>()({
    operation: 'providers.readJev',
    method: 'GET',
    path: jev,
    cache: 'no-store',
  }),
  saveJevKey: defineEndpoint<typeof operations.saveJevKey>()({
    operation: 'providers.saveJevKey',
    method: 'PUT',
    path: jev,
    bodyLimit: 8192,
    cache: 'no-store',
  }),
  deleteJevKey: defineEndpoint<typeof operations.deleteJevKey>()({
    operation: 'providers.deleteJevKey',
    method: 'DELETE',
    path: jev,
    cache: 'no-store',
  }),
  updateJevSettings: defineEndpoint<typeof operations.updateJevSettings>()({
    operation: 'providers.updateJevSettings',
    method: 'PUT',
    path: `${jev}/settings`,
    cache: 'no-store',
  }),
  startJevTest: defineEndpoint<typeof operations.startJevTest>()({
    operation: 'providers.startJevTest',
    method: 'POST',
    path: `${jev}/test`,
    status: 202,
    cache: 'no-store',
  }),
  startModelTest: defineEndpoint<typeof operations.startModelTest>()({
    operation: 'providers.startModelTest',
    method: 'POST',
    path: '/provider-management/models/:id/test',
    status: 202,
    cache: 'no-store',
  }),
  readConnectionTest: defineEndpoint<typeof operations.readConnectionTest>()({
    operation: 'providers.readConnectionTest',
    method: 'GET',
    path: '/provider-management/tests/:id',
    cache: 'no-store',
  }),
  validateVertexCredential: defineEndpoint<typeof operations.validateVertexCredential>()({
    operation: 'providers.validateVertexCredential',
    method: 'POST',
    path: '/provider-management/vertex-credentials/validate',
    bodyLimit: 70 * 1024,
    cache: 'no-store',
  }),
  readConnection: defineEndpoint<typeof operations.readConnection>()({
    operation: 'providers.readConnection',
    method: 'GET',
    path: '/connections/:id',
  }),
  createConnection: defineEndpoint<typeof operations.createConnection>()({
    operation: 'providers.createConnection',
    method: 'POST',
    path: '/connections',
    invalidates: ['provider-settings'],
  }),
  updateConnection: defineEndpoint<typeof operations.updateConnection>()({
    operation: 'providers.updateConnection',
    method: 'PUT',
    path: '/connections/:id',
    invalidates: ['provider-settings'],
  }),
  moveConnection: defineEndpoint<typeof operations.moveConnection>()({
    operation: 'providers.moveConnection',
    method: 'POST',
    path: '/connections/:id/move',
    invalidates: ['provider-settings'],
  }),
  readConnectionCatalog: defineEndpoint<typeof operations.readConnectionCatalog>()({
    operation: 'providers.readConnectionCatalog',
    method: 'GET',
    path: '/connections/:id/catalog',
    cache: 'revalidate',
  }),
  refreshConnectionCatalog: defineEndpoint<typeof operations.refreshConnectionCatalog>()({
    operation: 'providers.refreshConnectionCatalog',
    method: 'POST',
    path: '/connections/:id/catalog',
    invalidates: ['provider-settings'],
  }),
  readModel: defineEndpoint<typeof operations.readModel>()({
    operation: 'providers.readModel',
    method: 'GET',
    path: '/model-presets/:id',
  }),
  createModel: defineEndpoint<typeof operations.createModel>()({
    operation: 'providers.createModel',
    method: 'POST',
    path: '/model-presets',
    invalidates: ['provider-settings'],
  }),
  updateModel: defineEndpoint<typeof operations.updateModel>()({
    operation: 'providers.updateModel',
    method: 'PUT',
    path: '/model-presets/:id',
    invalidates: ['provider-settings'],
  }),
  moveModel: defineEndpoint<typeof operations.moveModel>()({
    operation: 'providers.moveModel',
    method: 'POST',
    path: '/model-presets/:id/move',
    invalidates: ['provider-settings'],
  }),
};
