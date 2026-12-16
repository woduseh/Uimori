import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

const id = nonBlank(100);
const promptRole = z.enum(['main', 'translation']);
const promptValues = z.record(z.string(), z.unknown());
export const modelRefSchema = z.strictObject({ id });
const modelRef = modelRefSchema;

const templateSummary = { id: z.string(), title: z.string(), role: promptRole };
export const promptTemplateSummary = z.strictObject(templateSummary);
export const promptTemplate = z.strictObject({
  ...templateSummary,
  program: z.unknown(),
  values: promptValues,
});

const promptWorkspace = z.looseObject({ revision });
const modelWorkspace = z.looseObject({ revision });

export const updatePromptWorkspaceInput = z.strictObject({
  expectedRevision: revision,
  main: z.unknown().optional(),
  translation: z.unknown().optional(),
  translationPolicy: z.unknown().optional(),
  mainJudgmentEnabled: z.boolean().optional(),
  mainJudgmentThreshold: z.unknown().optional(),
});
export type UpdatePromptWorkspace = z.infer<typeof updatePromptWorkspaceInput>;

export const applyPromptPresetInput = z.strictObject({
  expectedRevision: revision,
  role: promptRole,
  presetId: id,
});
export type ApplyPromptPreset = z.infer<typeof applyPromptPresetInput>;

export const applyPromptCombinationInput = z.strictObject({
  expectedRevision: revision,
  role: promptRole,
  combinationId: id,
});
export type ApplyPromptCombination = z.infer<typeof applyPromptCombinationInput>;

export const updatePromptCombinationInput = z.strictObject({
  id,
  expectedRevision: revision,
  sourceRevision: revision,
  title: nonBlank(200),
  values: promptValues,
});
export type UpdatePromptCombination = z.infer<typeof updatePromptCombinationInput>;

export const movePromptCombinationInput = z.strictObject({
  id,
  targetId: id,
  position: z.enum(['before', 'after']),
});
export type MovePromptCombination = z.infer<typeof movePromptCombinationInput>;

const optionalModel = modelRef.nullable().optional();
export const updateModelWorkspaceInput = z.strictObject({
  expectedRevision: revision,
  routes: z.strictObject({ main: modelRef.nullable(), translation: modelRef.nullable() }),
  translationPolicy: z.unknown(),
  mainJudgmentEnabled: z.boolean().optional(),
  mainJudgmentThreshold: z.unknown().optional(),
  judgment: z.unknown().optional(),
  judgmentPricing: z.unknown().optional(),
  titleModel: optionalModel,
  helperModel: optionalModel,
  illustrationPromptModel: optionalModel,
  helperTaskTimeoutMinutes: z.unknown().optional(),
  contextModel: optionalModel,
  scriptModel: optionalModel,
  summaryLength: z.unknown().optional(),
});
export type UpdateModelWorkspace = z.infer<typeof updateModelWorkspaceInput>;

const count = z.int().nonnegative();
export const loreContextDefaults = z.strictObject({
  revision,
  enabled: z.boolean(),
  tokenEstimator: z.literal('o200k_base-text-v1'),
  maxRetainedTokens: count,
  maxRetainedEntries: count,
  maxPinnedTokens: count,
  judgment: z.strictObject({
    threshold: z.number(),
    maxSelectedTokens: count,
    maxInputTokens: count,
  }),
});
export const updateLoreContextDefaultsInput = z.strictObject({
  expectedRevision: revision,
  enabled: z.unknown().optional(),
  tokenEstimator: z.unknown().optional(),
  maxRetainedTokens: z.unknown().optional(),
  maxRetainedEntries: z.unknown().optional(),
  maxPinnedTokens: z.unknown().optional(),
  judgment: z.unknown().optional(),
});
export type UpdateLoreContextDefaults = z.infer<typeof updateLoreContextDefaultsInput>;

export const agentPermissions = z.strictObject({
  helperConfirmPaidGeneration: z.boolean(),
  mcpAllowDelete: z.boolean(),
});
export type AgentPermissions = z.infer<typeof agentPermissions>;
export const updateAgentPermissionsInput = agentPermissions.partial();
export type UpdateAgentPermissions = z.infer<typeof updateAgentPermissionsInput>;

export const mcpAuditEntry = z.strictObject({
  id: z.int().positive(),
  at: z.string(),
  tool: z.string(),
  action: z.string().nullable(),
  targetId: z.string().nullable(),
  readOnly: z.boolean(),
  ok: z.boolean(),
  errorCode: z.string().nullable(),
  elapsedMs: z.int().nonnegative(),
});
export type McpAuditEntry = z.infer<typeof mcpAuditEntry>;

export const mcpStatus = z.strictObject({
  enabled: z.boolean(),
  endpoint: z.string(),
  recentCalls: z.array(mcpAuditEntry),
});
export type McpStatus = z.infer<typeof mcpStatus>;

export const promptOperations = {
  listTemplates: defineOperation(
    'prompts.listTemplates',
    z.strictObject({}),
    z.array(promptTemplateSummary)
  ),
  readTemplate: defineOperation('prompts.readTemplate', z.strictObject({ id }), promptTemplate),
  readWorkspace: defineOperation('prompts.readWorkspace', z.strictObject({}), promptWorkspace),
  updateWorkspace: defineOperation(
    'prompts.updateWorkspace',
    updatePromptWorkspaceInput,
    promptWorkspace
  ),
  applyPreset: defineOperation('prompts.applyPreset', applyPromptPresetInput, promptWorkspace),
  applyCombination: defineOperation(
    'prompts.applyCombination',
    applyPromptCombinationInput,
    promptWorkspace
  ),
  updateCombination: defineOperation(
    'prompts.updateCombination',
    updatePromptCombinationInput,
    z.looseObject({ id: z.string(), revision })
  ),
  moveCombination: defineOperation(
    'prompts.moveCombination',
    movePromptCombinationInput,
    z.strictObject({ moved: z.boolean() })
  ),
  readModelWorkspace: defineOperation(
    'prompts.readModelWorkspace',
    z.strictObject({}),
    modelWorkspace
  ),
  updateModelWorkspace: defineOperation(
    'prompts.updateModelWorkspace',
    updateModelWorkspaceInput,
    modelWorkspace
  ),
  readLoreContextDefaults: defineOperation(
    'prompts.readLoreContextDefaults',
    z.strictObject({}),
    loreContextDefaults
  ),
  updateLoreContextDefaults: defineOperation(
    'prompts.updateLoreContextDefaults',
    updateLoreContextDefaultsInput,
    loreContextDefaults
  ),
  readAgentPermissions: defineOperation(
    'prompts.readAgentPermissions',
    z.strictObject({}),
    agentPermissions
  ),
  updateAgentPermissions: defineOperation(
    'prompts.updateAgentPermissions',
    updateAgentPermissionsInput,
    agentPermissions
  ),
  readMcpStatus: defineOperation('prompts.readMcpStatus', z.strictObject({}), mcpStatus),
  readPreset: defineOperation(
    'prompts.readPreset',
    z.strictObject({ id }),
    z.looseObject({ id: z.string(), revision })
  ),
  createPreset: defineOperation(
    'prompts.createPreset',
    z.looseObject({}),
    z.looseObject({ id: z.string(), revision })
  ),
  updatePreset: defineOperation(
    'prompts.updatePreset',
    z.looseObject({ id }),
    z.looseObject({ id: z.string(), revision })
  ),
  cloneNativePreset: defineOperation(
    'prompts.cloneNativePreset',
    z.strictObject({ id, title: nonBlank(200).optional() }),
    z.looseObject({ id: z.string(), revision })
  ),
  createCombination: defineOperation(
    'prompts.createCombination',
    z.looseObject({}),
    z.looseObject({ id: z.string(), revision })
  ),
};
