import { defineEndpoint } from '../../endpoint.js';
import { PROMPT_HTTP_BODY_MAX_BYTES } from '../limits.js';
import type { promptOperations as operations } from './operations.js';

export const promptEndpoints = {
  listTemplates: defineEndpoint<typeof operations.listTemplates>()({
    operation: 'prompts.listTemplates',
    method: 'GET',
    path: '/prompt-templates',
  }),
  readTemplate: defineEndpoint<typeof operations.readTemplate>()({
    operation: 'prompts.readTemplate',
    method: 'GET',
    path: '/prompt-templates/:id',
  }),
  readWorkspace: defineEndpoint<typeof operations.readWorkspace>()({
    operation: 'prompts.readWorkspace',
    method: 'GET',
    path: '/prompt-workspace',
    cache: 'revalidate',
  }),
  updateWorkspace: defineEndpoint<typeof operations.updateWorkspace>()({
    operation: 'prompts.updateWorkspace',
    method: 'PUT',
    path: '/prompt-workspace',
    bodyLimit: PROMPT_HTTP_BODY_MAX_BYTES,
    invalidates: ['library', 'prompt-workspace'],
  }),
  applyPreset: defineEndpoint<typeof operations.applyPreset>()({
    operation: 'prompts.applyPreset',
    method: 'POST',
    path: '/prompt-workspace/apply',
    invalidates: ['library', 'prompt-workspace'],
  }),
  applyCombination: defineEndpoint<typeof operations.applyCombination>()({
    operation: 'prompts.applyCombination',
    method: 'POST',
    path: '/prompt-workspace/apply-options',
    invalidates: ['library', 'prompt-workspace'],
  }),
  updateCombination: defineEndpoint<typeof operations.updateCombination>()({
    operation: 'prompts.updateCombination',
    method: 'PUT',
    path: '/prompt-combinations/:id',
    invalidates: ['library'],
  }),
  moveCombination: defineEndpoint<typeof operations.moveCombination>()({
    operation: 'prompts.moveCombination',
    method: 'POST',
    path: '/prompt-combinations/:id/move',
    invalidates: ['library'],
  }),
  readModelWorkspace: defineEndpoint<typeof operations.readModelWorkspace>()({
    operation: 'prompts.readModelWorkspace',
    method: 'GET',
    path: '/model-workspace',
  }),
  updateModelWorkspace: defineEndpoint<typeof operations.updateModelWorkspace>()({
    operation: 'prompts.updateModelWorkspace',
    method: 'PUT',
    path: '/model-workspace',
    invalidates: ['library', 'prompt-workspace'],
  }),
  readLoreContextDefaults: defineEndpoint<typeof operations.readLoreContextDefaults>()({
    operation: 'prompts.readLoreContextDefaults',
    method: 'GET',
    path: '/lore-context-defaults',
    cache: 'no-store',
  }),
  updateLoreContextDefaults: defineEndpoint<typeof operations.updateLoreContextDefaults>()({
    operation: 'prompts.updateLoreContextDefaults',
    method: 'PUT',
    path: '/lore-context-defaults',
  }),
  readAgentPermissions: defineEndpoint<typeof operations.readAgentPermissions>()({
    operation: 'prompts.readAgentPermissions',
    method: 'GET',
    path: '/agent-permissions',
    cache: 'no-store',
  }),
  updateAgentPermissions: defineEndpoint<typeof operations.updateAgentPermissions>()({
    operation: 'prompts.updateAgentPermissions',
    method: 'PUT',
    path: '/agent-permissions',
    cache: 'no-store',
  }),
  readMcpStatus: defineEndpoint<typeof operations.readMcpStatus>()({
    operation: 'prompts.readMcpStatus',
    method: 'GET',
    path: '/mcp-status',
    cache: 'no-store',
  }),
  readPreset: defineEndpoint<typeof operations.readPreset>()({
    operation: 'prompts.readPreset',
    method: 'GET',
    path: '/prompt-presets/:id',
  }),
  createPreset: defineEndpoint<typeof operations.createPreset>()({
    operation: 'prompts.createPreset',
    method: 'POST',
    path: '/prompt-presets',
    bodyLimit: PROMPT_HTTP_BODY_MAX_BYTES,
    invalidates: ['library'],
  }),
  updatePreset: defineEndpoint<typeof operations.updatePreset>()({
    operation: 'prompts.updatePreset',
    method: 'PUT',
    path: '/prompt-presets/:id',
    bodyLimit: PROMPT_HTTP_BODY_MAX_BYTES,
    invalidates: ['library'],
  }),
  cloneNativePreset: defineEndpoint<typeof operations.cloneNativePreset>()({
    operation: 'prompts.cloneNativePreset',
    method: 'POST',
    path: '/prompt-presets/:id/clone-native',
    invalidates: ['library'],
  }),
  createCombination: defineEndpoint<typeof operations.createCombination>()({
    operation: 'prompts.createCombination',
    method: 'POST',
    path: '/prompt-combinations',
    invalidates: ['library'],
  }),
};
