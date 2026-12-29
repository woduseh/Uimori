import { z } from 'zod/v4';
import { defineOperation } from '../../endpoint.js';
import { revision } from '../revision.js';
import { nonBlank } from '../text.js';

export const REJECTED_OPTIONS = [
  'thinking',
  'temperature',
  'topP',
  'maxOutputTokens',
  'stopSequences',
  'serviceTier',
  'cache',
  'structuredOutput',
  'verbosity',
  'reasoningMode',
  'reasoningContext',
  'model',
  'tools',
  'input',
] as const;

export const providerRejection = z.strictObject({
  httpStatus: z.int(),
  providerCode: z.string().optional(),
  options: z.array(z.enum(REJECTED_OPTIONS)),
  unmappedFields: z.array(z.string()).optional(),
  message: z.string().optional(),
});
export type ProviderRejection = z.infer<typeof providerRejection>;
export type RejectedOption = ProviderRejection['options'][number];

export const pricingLine = z.strictObject({
  kind: z.enum(['input', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'output']),
  tokens: z.number().nullable(),
  rate: z.number().nullable(),
  usd: z.number().nullable(),
});
export type PricingLine = z.infer<typeof pricingLine>;

export const costEstimate = z.strictObject({
  status: z.enum(['estimated', 'partial', 'unavailable']),
  usd: z.number().nullable(),
  subtotalUsd: z.number(),
  lines: z.array(pricingLine),
  notes: z.array(z.string()),
});
export type CostEstimate = z.infer<typeof costEstimate>;

export const providerConnectionTest = z.strictObject({
  id: z.string(),
  modelId: z.string(),
  modelRevision: revision,
  providerModelId: z.string(),
  connectionId: z.string(),
  location: z.string().optional(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  status: z.enum([
    'running',
    'completed',
    'refused',
    'partial',
    'error',
    'cancelled',
    'interrupted',
  ]),
  text: z.string(),
  truncated: z.boolean(),
  latencyMs: z.number().nullable(),
  error: z.string().nullable(),
  transportCause: z.string().optional(),
  rejection: providerRejection.optional(),
  usage: z.strictObject({
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    costUsd: z.number().nullable(),
  }),
  estimatedCost: costEstimate.optional(),
});
export type ProviderConnectionTest = z.infer<typeof providerConnectionTest>;

export const jevSettings = z.strictObject({
  revision,
  images: z.boolean(),
  longContext: z.boolean(),
});
export type JevSettings = z.infer<typeof jevSettings>;

export const jevProviderStatus = z.strictObject({
  revision,
  configured: z.boolean(),
  credentialSource: z.enum(['saved', 'environment', 'missing']),
  hasSavedKey: z.boolean(),
  modelId: z.string(),
  endpoint: z.string(),
  latestTest: providerConnectionTest.nullable(),
  settings: jevSettings,
});
export type JevProviderStatus = z.infer<typeof jevProviderStatus>;

export const codexRuntimeStatus = z.strictObject({
  available: z.boolean(),
  authenticated: z.boolean(),
  authMode: z.enum(['chatgpt', 'apikey']).nullable(),
  version: z.string().nullable().optional(),
  error: z.string().nullable(),
  login: z
    .strictObject({ id: z.string(), verificationUrl: z.string(), userCode: z.string() })
    .nullable(),
  planType: z.string().nullable(),
  credits: z
    .strictObject({
      balance: z.number().nullable(),
      hasCredits: z.boolean(),
      unlimited: z.boolean(),
    })
    .nullable()
    .optional(),
  limits: z.array(
    z.strictObject({
      name: z.string(),
      usedPercent: z.number(),
      resetsAt: z.number().nullable(),
      windowDurationMins: z.number().nullable(),
    })
  ),
});
export type CodexRuntimeStatus = z.infer<typeof codexRuntimeStatus>;

export const agentCliToolUpdateStatus = z.strictObject({
  enabled: z.boolean(),
  canAutoUpdate: z.boolean(),
  reason: z.string().nullable(),
  source: z.enum(['managed', 'system', 'custom', 'missing']),
  currentVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  state: z.enum([
    'idle',
    'checking',
    'updating',
    'up-to-date',
    'update-available',
    'updated',
    'pending-restart',
    'error',
  ]),
  lastCheckedAt: z.string().nullable(),
  lastUpdatedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type AgentCliToolUpdateStatus = z.infer<typeof agentCliToolUpdateStatus>;

export const agentCliUpdateStatus = z.strictObject({
  autoUpdateEnabled: z.boolean(),
  envDisabled: z.boolean(),
  checkIntervalHours: z.int().positive(),
  running: z.boolean(),
  lastCheckedAt: z.string().nullable(),
  tools: z.strictObject({
    agy: agentCliToolUpdateStatus,
    codex: agentCliToolUpdateStatus,
  }),
});
export type AgentCliUpdateStatus = z.infer<typeof agentCliUpdateStatus>;

export const updateAgentCliUpdateSettingsInput = z.strictObject({
  autoUpdateEnabled: z.boolean(),
});

export const checkAgentCliUpdatesInput = z.strictObject({
  apply: z.boolean().optional(),
  tool: z.enum(['agy', 'codex']).optional(),
});

const none = z.strictObject({});
const expected = z.strictObject({ expectedRevision: revision.optional() });
const idempotencyKey = nonBlank(200);

export const startModelTestInput = z.strictObject({
  id: nonBlank(100),
  expectedRevision: revision.optional(),
  idempotencyKey,
  location: nonBlank(40).optional(),
});
export type StartModelTest = z.infer<typeof startModelTestInput>;

export const providerOperations = {
  readCodexRuntime: defineOperation('providers.readCodexRuntime', none, codexRuntimeStatus),
  startCodexLogin: defineOperation('providers.startCodexLogin', none, codexRuntimeStatus),
  cancelCodexLogin: defineOperation('providers.cancelCodexLogin', none, codexRuntimeStatus),
  signOutCodex: defineOperation('providers.signOutCodex', none, codexRuntimeStatus),
  readAgentCliUpdates: defineOperation('providers.readAgentCliUpdates', none, agentCliUpdateStatus),
  updateAgentCliUpdateSettings: defineOperation(
    'providers.updateAgentCliUpdateSettings',
    updateAgentCliUpdateSettingsInput,
    agentCliUpdateStatus
  ),
  checkAgentCliUpdates: defineOperation(
    'providers.checkAgentCliUpdates',
    checkAgentCliUpdatesInput,
    agentCliUpdateStatus
  ),
  readJev: defineOperation('providers.readJev', none, jevProviderStatus),
  saveJevKey: defineOperation(
    'providers.saveJevKey',
    z.strictObject({ expectedRevision: revision.optional(), apiKey: nonBlank(4096) }),
    jevProviderStatus
  ),
  deleteJevKey: defineOperation('providers.deleteJevKey', expected, jevProviderStatus),
  updateJevSettings: defineOperation(
    'providers.updateJevSettings',
    z.strictObject({
      expectedRevision: revision.optional(),
      images: z.boolean(),
      longContext: z.boolean(),
    }),
    jevProviderStatus
  ),
  startJevTest: defineOperation(
    'providers.startJevTest',
    z.strictObject({ expectedRevision: revision.optional(), idempotencyKey }),
    providerConnectionTest
  ),
  startModelTest: defineOperation(
    'providers.startModelTest',
    startModelTestInput,
    providerConnectionTest
  ),
  readConnectionTest: defineOperation(
    'providers.readConnectionTest',
    z.strictObject({ id: nonBlank(200) }),
    providerConnectionTest
  ),
  validateVertexCredential: defineOperation(
    'providers.validateVertexCredential',
    z.strictObject({ serviceAccount: z.unknown() }),
    z.strictObject({ projectId: z.string(), clientEmail: z.string() })
  ),
  readConnection: defineOperation(
    'providers.readConnection',
    z.strictObject({ id: nonBlank(100) }),
    z.looseObject({ id: z.string(), revision })
  ),
  createConnection: defineOperation(
    'providers.createConnection',
    z.looseObject({}),
    z.looseObject({ id: z.string(), revision })
  ),
  updateConnection: defineOperation(
    'providers.updateConnection',
    z.looseObject({ id: nonBlank(100) }),
    z.looseObject({ id: z.string(), revision })
  ),
  moveConnection: defineOperation(
    'providers.moveConnection',
    z.looseObject({ id: nonBlank(100) }),
    z.looseObject({})
  ),
  readConnectionCatalog: defineOperation(
    'providers.readConnectionCatalog',
    z.strictObject({ id: nonBlank(100) }),
    z.strictObject({ catalog: z.array(z.looseObject({ id: z.string(), name: z.string() })) })
  ),
  refreshConnectionCatalog: defineOperation(
    'providers.refreshConnectionCatalog',
    z.looseObject({ id: nonBlank(100) }),
    z.looseObject({ id: z.string(), revision })
  ),
  readModel: defineOperation(
    'providers.readModel',
    z.strictObject({ id: nonBlank(100) }),
    z.looseObject({ id: z.string(), revision })
  ),
  createModel: defineOperation(
    'providers.createModel',
    z.looseObject({}),
    z.looseObject({ id: z.string(), revision })
  ),
  updateModel: defineOperation(
    'providers.updateModel',
    z.looseObject({ id: nonBlank(100) }),
    z.looseObject({ id: z.string(), revision })
  ),
  moveModel: defineOperation(
    'providers.moveModel',
    z.looseObject({ id: nonBlank(100) }),
    z.looseObject({})
  ),
};
