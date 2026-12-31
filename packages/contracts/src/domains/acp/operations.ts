import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { REQUEST_TEXT_MAX_CHARS } from '../limits.js';
import { nonBlank } from '../text.js';
import {
  ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS,
  ACP_MAX_IMAGE_BASE64_CHARS,
  ACP_MAX_IMAGES_PER_MESSAGE,
} from './limits.js';

const id = nonBlank(120);
const boundedPositiveInt = z.int().min(1).max(1e9);

export const acpScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat'), chatId: id }),
  z.strictObject({ kind: z.literal('library'), workId: id }),
]);

const storedAcpScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat'), chatId: z.string() }),
  z.strictObject({ kind: z.literal('library'), workId: z.string() }),
]);

export const acpConfigChoiceSchema = z.strictObject({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
  secondary: z.boolean().optional(),
});

export const acpConfigOptionSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  category: z.string().optional(),
  currentValue: z.string(),
  options: z.array(acpConfigChoiceSchema),
});

export const acpQuotaBucketSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  window: z.string(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().nullable(),
});

export const acpQuotaGroupSchema = z.strictObject({
  name: z.string(),
  description: z.string().nullable(),
  buckets: z.array(acpQuotaBucketSchema),
});

export const acpQuotaSnapshotSchema = z.strictObject({
  groups: z.array(acpQuotaGroupSchema),
  credits: z
    .strictObject({
      remaining: z.number().nonnegative(),
    })
    .nullable(),
  checkedAt: z.string(),
});

export const acpStatusSchema = z.strictObject({
  state: z.enum(['idle', 'running', 'login_required', 'missing', 'error']),
  executable: z.string(),
  version: z.string().nullable(),
  accountTier: z.string().nullable(),
  idleShutdownMs: z.int().nonnegative(),
  activeSessions: z.int().nonnegative(),
  configOptions: z.array(acpConfigOptionSchema),
  loginCommand: z.string(),
  customInstructions: z.string(),
  quota: acpQuotaSnapshotSchema.nullable().optional(),
  modelsPending: z.boolean().optional(),
  quotaPending: z.boolean().optional(),
  error: z.string().nullable(),
});

export const acpSessionSchema = z.strictObject({
  id: z.string(),
  scopeKey: z.string(),
  chatId: z.string().nullable(),
  scope: storedAcpScopeSchema,
  title: z.string(),
  modelId: z.string().nullable(),
  thoughtLevel: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const acpSessionSummarySchema = acpSessionSchema.extend({
  chatTitle: z.string().optional(),
  running: z.boolean(),
  pendingPermissions: z.int().nonnegative(),
});

export const acpImageAttachmentSchema = z.strictObject({
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(1).max(ACP_MAX_IMAGE_BASE64_CHARS),
  name: z.string().max(200).optional(),
});

export const acpGeneratedImageSchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  caption: z.string().optional(),
  targetLabel: z.string().optional(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
});

export const acpToolCallStateSchema = z.strictObject({
  toolCallId: z.string(),
  name: z.string(),
  title: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'rejected']),
  summary: z.string().optional(),
  error: z.string().optional(),
  risk: z.enum(['delete', 'paid']).optional(),
});

export const acpPermissionRequestSchema = z.strictObject({
  requestId: z.string(),
  sessionId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  action: z.string().optional(),
  risk: z.enum(['delete', 'paid']),
  title: z.string(),
  summary: z.string(),
  createdAt: z.string(),
});

export const acpUsageStateSchema = z.strictObject({
  used: z.number().nonnegative(),
  size: z.number().nonnegative(),
});

export const acpMessageSchema = z.strictObject({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  thought: z.string().optional(),
  images: z.array(acpImageAttachmentSchema).optional(),
  generatedImages: z.array(acpGeneratedImageSchema).optional(),
  toolCalls: z.array(acpToolCallStateSchema).optional(),
  stopReason: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  createdAt: z.string(),
});

export const acpSessionDetailSchema = z.strictObject({
  session: acpSessionSchema,
  messages: z.array(acpMessageSchema),
  running: z.boolean(),
  pendingPermissions: z.array(acpPermissionRequestSchema),
  configOptions: z.array(acpConfigOptionSchema),
  usage: acpUsageStateSchema.nullable(),
  loadedFromAcp: z.boolean(),
});

const acpEditorInput = z
  .strictObject({
    targetId: nonBlank(100).nullable(),
    revision: boundedPositiveInt.nullable(),
    title: z.string().max(200),
    kind: z.enum(['content', 'prompt-preset', 'prompt-workspace', 'theme', 'illustration-preset']),
    source: z.enum(['saved', 'unsaved']).optional(),
    location: z
      .strictObject({
        path: z
          .string()
          .max(1024)
          .regex(/^(\/|$)/u),
        label: z.string().max(200).optional(),
      })
      .optional(),
    focus: z.unknown().optional(),
    model: z.unknown().optional(),
  })
  .refine((editor) => !(editor.source === 'saved' && editor.model !== undefined), {
    message: 'A saved editor is sent by ID and revision, without a model',
  })
  .refine((editor) => !(editor.source === 'unsaved' && editor.model === undefined), {
    message: 'An unsaved editor needs its model',
  });

export const listAcpSessionsInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['library', 'all']) }),
  z.strictObject({ kind: z.literal('chat'), chatId: id }),
]);

export const createAcpSessionInput = z.strictObject({
  scope: acpScopeSchema,
  title: nonBlank(200).optional(),
  modelId: nonBlank(120).optional(),
  thoughtLevel: nonBlank(60).optional(),
});

export const updateAcpSessionInput = z
  .strictObject({
    id,
    title: nonBlank(200).optional(),
    modelId: nonBlank(120).optional(),
    thoughtLevel: nonBlank(60).optional(),
  })
  .refine(
    (input) =>
      input.title !== undefined || input.modelId !== undefined || input.thoughtLevel !== undefined
  );

export const sendAcpMessageInput = z.strictObject({
  id,
  text: z.string().max(REQUEST_TEXT_MAX_CHARS),
  images: z.array(acpImageAttachmentSchema).max(ACP_MAX_IMAGES_PER_MESSAGE).optional(),
  editor: acpEditorInput.optional(),
  selection: z
    .strictObject({
      sourceId: nonBlank(100),
      sourceHash: nonBlank(64),
      text: nonBlank(REQUEST_TEXT_MAX_CHARS),
    })
    .optional(),
});

export const respondAcpPermissionInput = z.strictObject({
  id,
  requestId: id,
  decision: z.enum(['allow', 'deny']),
});

export const updateAcpInstructionsInput = z.strictObject({
  instructions: z.string().max(ACP_CUSTOM_INSTRUCTIONS_MAX_CHARS),
});

export const agentPermissions = z.strictObject({
  helperConfirmPaidGeneration: z.boolean(),
  mcpAllowDelete: z.boolean(),
  mcpAllowPaidGeneration: z.boolean(),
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

export const acpOperations = {
  readAgentPermissions: defineOperation(
    'acp.readAgentPermissions',
    z.strictObject({}),
    agentPermissions
  ),
  updateAgentPermissions: defineOperation(
    'acp.updateAgentPermissions',
    updateAgentPermissionsInput,
    agentPermissions
  ),
  readMcpStatus: defineOperation('acp.readMcpStatus', z.strictObject({}), mcpStatus),
  readStatus: defineOperation(
    'acp.readStatus',
    z.strictObject({
      quota: z.enum(['1', '0']).optional(),
    }),
    acpStatusSchema
  ),
  refreshQuota: defineOperation('acp.refreshQuota', z.strictObject({}), acpStatusSchema),
  reconnect: defineOperation('acp.reconnect', z.strictObject({}), acpStatusSchema),
  startLogin: defineOperation(
    'acp.startLogin',
    z.strictObject({}),
    z.strictObject({ authUrl: z.string() })
  ),
  completeLogin: defineOperation(
    'acp.completeLogin',
    z.strictObject({ code: nonBlank(4096) }),
    z.strictObject({
      ok: z.boolean(),
      error: z.string().nullable(),
      status: acpStatusSchema,
    })
  ),
  cancelLogin: defineOperation(
    'acp.cancelLogin',
    z.strictObject({}),
    z.strictObject({ cancelled: z.boolean() })
  ),
  updateInstructions: defineOperation(
    'acp.updateInstructions',
    updateAcpInstructionsInput,
    z.strictObject({ instructions: z.string() })
  ),
  listSessions: defineOperation(
    'acp.listSessions',
    listAcpSessionsInput,
    z.array(acpSessionSummarySchema)
  ),
  createSession: defineOperation('acp.createSession', createAcpSessionInput, acpSessionSchema),
  readSession: defineOperation('acp.readSession', z.strictObject({ id }), acpSessionDetailSchema),
  updateSession: defineOperation('acp.updateSession', updateAcpSessionInput, acpSessionSchema),
  deleteSession: defineOperation(
    'acp.deleteSession',
    z.strictObject({ id }),
    z.strictObject({ deleted: z.literal(true) })
  ),
  sendMessage: defineOperation(
    'acp.sendMessage',
    sendAcpMessageInput,
    z.strictObject({ accepted: z.literal(true), message: acpMessageSchema })
  ),
  cancelTurn: defineOperation(
    'acp.cancelTurn',
    z.strictObject({ id }),
    z.strictObject({ cancelled: z.boolean() })
  ),
  respondPermission: defineOperation(
    'acp.respondPermission',
    respondAcpPermissionInput,
    z.strictObject({ resolved: z.literal(true) })
  ),
};
