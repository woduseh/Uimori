import type { GeminiSafetySettings } from './gemini-safety.js';
import type { ProviderOptions } from './provider-options.js';
import { DEFAULT_LORE_CONTEXT } from './lore-context.js';
import { isBlockedCloudMetadataHostname } from './outbound-policy.js';
import { parseVertexEndpoint, vertexModelsEndpoint } from './vertex-location.js';
export const PROVIDER_PROTOCOLS = [
  'fixture-sse-v1',
  'vertex-gemini-v1',
  'google-gemini-v1',
  'openai-responses-v1',
  'anthropic-messages-v1',
  'vercel-chat-v1',
  'deepseek-chat-v1',
  'openai-chat-v1',
  'codex-app-server-v1',
  'typesafe-systemone-v1',
] as const;
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];
export const TYPESAFE_API_ENDPOINT = 'https://api.typesafe.ai/v1';
export function isJudgmentOnlyProtocol(
  protocol: string | undefined
): protocol is 'typesafe-systemone-v1' {
  return protocol === 'typesafe-systemone-v1';
}
export type OpenAIProtocol = Extract<ProviderProtocol, 'openai-responses-v1' | 'openai-chat-v1'>;
export function isOpenAIProtocol(protocol: string | undefined): protocol is OpenAIProtocol {
  return protocol === 'openai-responses-v1' || protocol === 'openai-chat-v1';
}
export type BatchProviderProtocol = Extract<
  ProviderProtocol,
  'anthropic-messages-v1' | 'vertex-gemini-v1' | 'openai-responses-v1'
>;
export function isGeminiProtocol(
  protocol: string | undefined
): protocol is 'vertex-gemini-v1' | 'google-gemini-v1' {
  return protocol === 'vertex-gemini-v1' || protocol === 'google-gemini-v1';
}
export function isBatchProtocol(protocol: string | undefined): protocol is BatchProviderProtocol {
  return (
    protocol === 'anthropic-messages-v1' ||
    protocol === 'vertex-gemini-v1' ||
    protocol === 'openai-responses-v1'
  );
}
export const OPENAI_API_ENDPOINT = 'https://api.openai.com/v1';
export function supportsBatchExecution(
  connection: Pick<Connection, 'protocol' | 'endpoint'> | undefined
): boolean {
  return (
    connection?.protocol === 'anthropic-messages-v1' ||
    connection?.protocol === 'vertex-gemini-v1' ||
    (connection?.protocol === 'openai-responses-v1' &&
      connection.endpoint.replace(/\/$/u, '') === OPENAI_API_ENDPOINT)
  );
}
export const MODEL_FAMILIES = ['openai', 'anthropic', 'google', 'deepseek', 'xai'] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];
export type ModelExecutionMode = 'realtime' | 'batch';
export type ModelGeneration = {
  modelFamily?: ModelFamily;
  maxOutputTokens: number;
  temperature: number | null;
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';
  structuredOutput?: boolean;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  outputEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  thinkingMode?: 'disabled' | 'adaptive';
  verbosity?: 'low' | 'medium' | 'high';
  reasoningMode?: 'standard' | 'pro';
  reasoningContext?: 'auto' | 'all_turns' | 'current_turn';
  topP?: number;
  stopSequences?: string[];
  safetySettings?: GeminiSafetySettings;
  serviceTier?: string;
  cacheMode?: 'disabled' | 'explicit' | 'automatic';
  cacheTtl?: '5m' | '30m' | '1h';
  longContext?: boolean;
};
export {
  NATIVE_WORK_FORMAT,
  NATIVE_PERSONA_FORMAT,
  NATIVE_MODULE_FORMAT,
  type NativeWorkFormat,
  type NativePersonaFormat,
  type NativeModuleFormat,
  type LegacyRisuContent,
  type NativeWorkContent,
  type NativePersonaContent,
  type NativeModuleContent,
  type AnyNativeContent,
  type LibraryContent,
  isNativeWorkContent,
  isNativePersonaContent,
  isNativeModuleContent,
  isAnyNativeContent,
  isLegacyRisuContent,
  canUseContentAs,
  contentImages,
  contentPortraitImageId,
  contentModuleRefs,
  contentExplicitTranslationGuide,
  contentExplicitAppearanceProfiles,
  projectContentAttachmentPackage,
} from './content-model.js';
export type ContentKind = 'bot' | 'persona' | 'module';
export type ContentRef = { id: string; revision: number };
export type ModelRef = { id: string };
export type Content = import('./content-model.js').LibraryContent;
export type { ContentListItem } from './content-model.js';
export type PromptCombinationOwner =
  | { kind: 'preset'; id: string }
  | { kind: 'workspace'; role: PromptRole };
export type SavedPromptCombination = ContentRef & {
  owner: PromptCombinationOwner;
  controls?: import('./risu-prompt.js').PromptControl[];
  title: string;
  role: PromptRole;
  values: Record<string, import('./risu-prompt.js').PromptValue>;
  displayOrder?: number;
};
export type PromptRole = 'main' | 'translation';
export type PromptPreset = ContentRef & {
  title: string;
  role: PromptRole;
  program: import('./creative-preset.js').MainWritingProgram;
  values?: Record<string, import('./risu-prompt.js').PromptValue>;
};
export type CurrentPrompt = {
  presetId?: string;
  presetRevision?: number;
  title: string;
  program: import('./creative-preset.js').MainWritingProgram;
  values: Record<string, import('./risu-prompt.js').PromptValue>;
  optionValues?: Record<string, import('./risu-prompt.js').PromptValue>;
  defaultValues?: Record<string, import('./risu-prompt.js').PromptValue>;
};
export type ModelWorkspace = {
  judgment?: import('./judgment-settings.js').JudgmentSelection;
  judgmentPricing?: import('./judgment-settings.js').JudgmentPriceEntry[];
  mainJudgmentThreshold?: number;
  mainJudgmentEnabled?: boolean;
  auxiliaryModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  titleModel?: ModelRef | null;
  /** @deprecated Selection AI revision (`selectionRevisionModel`) is scheduled for removal in v2.0. */
  selectionRevisionModel?: ModelRef | null;
  illustrationPromptModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  contextModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  scriptModel?: ModelRef | null;
  revision: number;
  routes: Record<TaskModelRole, ModelRef | null>;
  translationPolicy: PromptWorkspace['translationPolicy'];
};
export type PromptWorkspace = {
  judgment?: import('./judgment-settings.js').JudgmentSelection;
  judgmentPricing?: import('./judgment-settings.js').JudgmentPriceEntry[];
  mainJudgmentThreshold?: number;
  mainJudgmentEnabled?: boolean;
  auxiliaryModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  titleModel?: ModelRef | null;
  /** @deprecated Selection AI revision (`selectionRevisionModel`) is scheduled for removal in v2.0. */
  selectionRevisionModel?: ModelRef | null;
  illustrationPromptModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  contextModel?: ModelRef | null;
  /** @deprecated Unified into `auxiliaryModel` (scheduled for v2.0 removal). */
  scriptModel?: ModelRef | null;
  modelRoutes: Record<TaskModelRole, ModelRef | null>;
  revision: number;
  main: CurrentPrompt;
  translation: CurrentPrompt;
  translationPolicy: import('./translation-settings.js').TranslationPolicy;
};
export type TaskRole = 'main' | 'translation';
export type TaskModelRole = TaskRole;
export const MODEL_ROLES = [
  'main',
  'translation',
  'inputSuggestion',
  'auxiliary',
  'script',
  'context',
  'selectionRevision',
  'illustrationPrompt',
  'title',
  'illustration',
] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export type WorkspaceModelRole = Exclude<ModelRole, 'illustration' | 'inputSuggestion'>;
export function resolveAuxiliaryModel(
  workspace: Pick<PromptWorkspace, 'auxiliaryModel' | 'scriptModel' | 'contextModel' | 'titleModel'>
): ModelRef | null {
  if (workspace.auxiliaryModel !== undefined) return workspace.auxiliaryModel;
  return workspace.scriptModel ?? workspace.contextModel ?? workspace.titleModel ?? null;
}
export function workspaceModelRef(
  workspace: PromptWorkspace,
  role: WorkspaceModelRole
): ModelRef | null {
  switch (role) {
    case 'selectionRevision':
      return workspace.selectionRevisionModel ?? null;
    case 'illustrationPrompt':
      return workspace.illustrationPromptModel ?? null;
    case 'auxiliary':
      return resolveAuxiliaryModel(workspace);
    case 'context':
      return workspace.auxiliaryModel !== undefined
        ? workspace.auxiliaryModel
        : (workspace.contextModel ?? null);
    case 'script':
      return workspace.auxiliaryModel !== undefined
        ? workspace.auxiliaryModel
        : (workspace.scriptModel ?? null);
    case 'title':
      return workspace.auxiliaryModel !== undefined
        ? workspace.auxiliaryModel
        : (workspace.titleModel ?? null);
    default:
      return workspace.modelRoutes[role];
  }
}
export type Connection = ContentRef & {
  title: string;
  protocol: ProviderProtocol;
  endpoint: string;
  credentialRef?: string;
  enabled: boolean;
  displayOrder?: number;
  catalog: {
    id: string;
    name: string;
    capabilities: Record<string, boolean | null>;
    priceRevision: string | null;
    limits?: { maxOutputTokens?: number; inputTokenLimit?: number };
    options?: { thinking?: string[]; thinkingModes?: string[] };
    pricing?: {
      rates: import('./pricing-types.js').TokenRates;
      longContext?: { aboveInputTokens: number; rates: import('./pricing-types.js').TokenRates };
      serviceTiers?: Record<
        string,
        {
          rates: import('./pricing-types.js').TokenRates;
          longContext?: {
            aboveInputTokens: number;
            rates: import('./pricing-types.js').TokenRates;
          };
        }
      >;
    };
  }[];
  catalogError: string | null;
  catalogUpdatedAt?: string | null;
};

export type ModelPreset = ContentRef &
  ModelGeneration & {
    title: string;
    connectionId: string;
    modelId: string;
    inputTokenLimit?: number;
    tokenizer?: import('./tokenizer-profiles.js').TokenizerProfileId;
    capabilityProtocol?: ProviderProtocol;
    executionMode?: ModelExecutionMode;
    timeoutMs?: number;
    enabled?: boolean;
    displayOrder?: number;
    providerOptions?: ProviderOptions;
    pricing?: import('./pricing-types.js').ModelPricing;
    source?: { kind: 'catalog' | 'manual'; catalogUpdatedAt: string | null };
  };
export type ModelSnapshot = ModelPreset & {
  connection: Connection;
  pricingSnapshot?: import('./pricing-types.js').PricingSnapshot;
};
export type ChatProfile = {
  pinned?: { mainPromptPresetId?: string; mainModel?: ModelRef };
  authorNote?: string;
  optionAdjustments?: string[];
  loreContext?: import('./lore-context.js').LoreContextPolicy;
  workSession?: import('./work-fields.js').WorkSession;
  chatId: string;
  revision: number;
  routes: Record<TaskModelRole, ModelRef | null>;
  packageAttachments?: import('./risu-content.js').ContentAttachment[];
};
export type ProfileSnapshot = ChatProfile & {
  variableState?: import('./chat-variables.js').ChatVariableState;
  chatOptions?: import('./chat-options.js').ChatOptionResolution;
  auxiliaryModel?: ModelSnapshot;
  auxiliaryModelUnavailable?: true;
  /** @deprecated Unified into `auxiliaryModel` (retained optional for 1.x stored snapshots). */
  contextModel?: ModelSnapshot;
  /** @deprecated Unified into `auxiliaryModelUnavailable` (retained optional for 1.x stored snapshots). */
  contextModelUnavailable?: true;
  selectionRevisionModel?: ModelSnapshot;
  selectionRevisionModelUnavailable?: true;
  /** @deprecated Unified into `auxiliaryModel` (retained optional for 1.x stored snapshots). */
  scriptModel?: ModelSnapshot;
  /** @deprecated Unified into `auxiliaryModelUnavailable` (retained optional for 1.x stored snapshots). */
  scriptModelUnavailable?: true;
  prompts?: Partial<Record<PromptRole, ContentRef | null>>;
  promptControls?: Record<string, import('./risu-prompt.js').ChatPromptControls>;
  promptWorkspaceRevision?: number;
  promptOptionOwner?: string;
  packages?: import('./risu-content.js').AttachmentPackage[];
  nativeWork?: import('./content-model.js').NativeWorkContent;
  models: Partial<Record<TaskRole, ModelSnapshot>>;
  promptPresets?: Partial<Record<PromptRole, PromptPreset>>;
};
export function profileAuxiliaryModel(
  profile?: Pick<
    ProfileSnapshot,
    'auxiliaryModel' | 'auxiliaryModelUnavailable' | 'scriptModel' | 'contextModel'
  >,
  legacyRole: 'script' | 'context' = 'script'
): ModelSnapshot | undefined {
  if (!profile) return undefined;
  if (profile.auxiliaryModel !== undefined || profile.auxiliaryModelUnavailable) {
    return profile.auxiliaryModel;
  }
  if (legacyRole === 'context') return profile.contextModel;
  return profile.scriptModel ?? profile.contextModel;
}
export function profileAuxiliaryModelUnavailable(
  profile?: Pick<
    ProfileSnapshot,
    | 'auxiliaryModel'
    | 'auxiliaryModelUnavailable'
    | 'scriptModel'
    | 'scriptModelUnavailable'
    | 'contextModel'
    | 'contextModelUnavailable'
  >,
  legacyRole: 'script' | 'context' = 'script'
): boolean {
  if (!profile) return false;
  if (profile.auxiliaryModel !== undefined || profile.auxiliaryModelUnavailable) {
    return Boolean(profile.auxiliaryModelUnavailable);
  }
  if (legacyRole === 'context') return Boolean(profile.contextModelUnavailable);
  if (profile.scriptModelUnavailable) return true;
  if (profile.scriptModel) return false;
  return Boolean(profile.contextModelUnavailable);
}
export type Asset = {
  hidden?: true;
  packageOwner?: {
    id: string;
    revision: number;
    role: import('./risu-content.js').ContentRole;
    title: string;
    imageId: string;
  };
  id: string;
  chatId: string;
  revision: number;
  title: string;
  mime: string;
  hash: string;
  description: string;
  actor?: string;
  outfit?: string;
  location?: string;
  allowedUse: 'profile' | 'inline' | 'both';
  url: string;
};
export type Attempt = {
  id: string;
  runId: string | null;
  jobId: string | null;
  role: ModelRole | 'helper' | 'image' | 'status';
  connectionId: string;
  modelId: string;
  status: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  estimatedCost?: import('./pricing-types.js').CostEstimate;
  pricingSnapshot?: import('./pricing-types.js').PricingSnapshot;
  pricingStartedAt?: string;
  rawUsage: unknown;
  priceRevision: string | null;
  error: string | null;
  request: unknown;
  response: unknown;
};
export type PromptPresetSummary = Pick<PromptPreset, 'id' | 'revision' | 'title' | 'role'> & {
  programKind?: 'risu' | 'native-semantic' | 'native-translation-v1';
  semanticCompatible?: boolean;
};
export type Library = {
  organization?: import('./library-organization.js').LibraryOrganization;
  contentBodiesOmitted?: boolean;
  assetsOmitted?: boolean;
  promptPresets?: PromptPresetSummary[];
  promptCombinations?: SavedPromptCombination[];
  contents: Content[];
  connections: LibraryConnection[];
  models: ModelPreset[];
  assets: Asset[];
};
export type LibraryConnection = Omit<Connection, 'catalog'> & {
  catalog?: Connection['catalog'];
  catalogCount?: number;
};
export { CHAT_AUTHOR_NOTE_MAX_CHARS } from '#contracts';
export const defaultProfile = (chatId: string): ChatProfile => ({
  chatId,
  revision: 1,
  loreContext: structuredClone(DEFAULT_LORE_CONTEXT),
  packageAttachments: [],
  routes: { main: null, translation: null },
});

export const VERTEX_GEMINI_DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MODEL_TIMEOUT_MS = 300_000;
export function modelTimeoutMs(model: Pick<ModelPreset, 'timeoutMs'>): number {
  return model.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
}

export function validateVertexEndpoint(value: string): string {
  const endpoint = parseVertexEndpoint(value);
  if (!endpoint) throw new Error('INVALID_VERTEX_ENDPOINT');
  return vertexModelsEndpoint(endpoint.projectId, endpoint.location);
}

export function validateProviderEndpoint(protocol: ProviderProtocol, value: string): string {
  if (protocol === 'codex-app-server-v1') {
    if (value !== 'codex://local') throw new Error('INVALID_CODEX_ENDPOINT');
    return value;
  }
  if (protocol === 'vertex-gemini-v1') return validateVertexEndpoint(value);
  if (protocol === 'google-gemini-v1') {
    if (!value.trim()) return 'https://generativelanguage.googleapis.com/v1beta';
    const geminiUrl = new URL(value);
    if (geminiUrl.username || geminiUrl.password || geminiUrl.search || geminiUrl.hash)
      throw new Error('INVALID_GEMINI_ENDPOINT');
    if (!['http:', 'https:'].includes(geminiUrl.protocol))
      throw new Error('INVALID_GEMINI_ENDPOINT');
    if (isBlockedCloudMetadataHostname(geminiUrl.hostname))
      throw new Error('BLOCKED_METADATA_ENDPOINT');
    return geminiUrl.href.replace(/\/$/u, '');
  }
  if (protocol === 'typesafe-systemone-v1' && !value.trim()) return TYPESAFE_API_ENDPOINT;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new Error('INVALID_ENDPOINT');
  if (protocol === 'fixture-sse-v1') {
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname))
      throw new Error('FIXTURE_REQUIRES_LOOPBACK');
    return value;
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP_ENDPOINT_REQUIRED');
  if (isBlockedCloudMetadataHostname(url.hostname)) throw new Error('BLOCKED_METADATA_ENDPOINT');
  const normalized = url.href.replace(/\/$/u, '');
  if (protocol === 'typesafe-systemone-v1') return normalized.replace(/\/systemone$/u, '');
  return normalized;
}
