import type { CastRole } from './cast-selection.js';
import type { ContextBudget } from './context-budget.js';
import type { TurnFrameTelemetry } from './entity-projection.js';
import type {
  CreativeMode,
  CreativePolicy,
  EpistemicMode,
  ResponseUnitPolicy,
} from './creative-policy.js';
import type {
  NarrativeCastReceiptEntry,
  NarrativeTimeAnchor,
  PerspectiveOverride,
} from './narrative-ledger.js';
import type { PrefixDiff } from './prefix-fingerprint.js';
import type { ProviderProtocol } from './product.js';
import type { PromptZone, SemanticPromptIRVersion } from './semantic-prompt-ir.js';
import type { TokenizerProfileId } from './tokenizer-profiles.js';

export type RequestPreviewCaveat =
  | 'LOCAL_TOKEN_ESTIMATE'
  | 'SNAPSHOT_MAY_CHANGE'
  | 'SNAPSHOT_CHANGED'
  | 'NATIVE_CALLBACKS_DEFERRED'
  | 'NATIVE_EDIT_REQUEST_DEFERRED'
  | 'LORE_SELECTION_PENDING'
  | 'COMPACTION_PENDING'
  | 'SUMMARY_NOT_REUSABLE'
  | 'SUMMARY_INCLUSION_UNVERIFIED'
  | 'MODEL_NOT_SELECTED'
  | 'PREVIEW_UNAVAILABLE'
  | 'TOKENIZER_FALLBACK'
  | 'HYBRID_STRICT_UNVERIFIED'
  | 'SCENE_CHECKPOINT_CORRUPT';

type Selection = { id: string; revision: number; title: string };

export type RequestPreviewDiff = {
  hasPreviousTurn: boolean;
  modelChanged: { from: string; to: string } | null;
  promptChanged: { from: string; to: string } | null;
  personaChanged: { from: string; to: string } | null;
  addedLoreTitles: string[];
  removedLoreTitles: string[];
  compactedSourcesDelta: number | null;
  inputTokensDelta: number | null;
};

export type RequestPreviewPrefixDiff = {
  previousAttemptId: string;
  diff: PrefixDiff;
};

export type RequestPreviewSemantic = {
  compilerVersion: SemanticPromptIRVersion;
  adapter?: {
    family: 'pheme' | 'uimori' | 'custom';
    edition?: string;
    dialect?: CreativeMode;
  };
  creativePolicy?: CreativePolicy;
  zones: {
    constitution: number;
    canon: number;
    workingMemory: number;
    immutableTranscript: number;
    turnFrameDirectives: number;
    turnFrameContext: number;
    currentInput: number;
  };
  cacheBreakpoints: {
    blockId: string;
    afterMessageId: string;
    zone: PromptZone;
    policy: 'prefer' | 'require';
  }[];
  diagnostics: {
    code: string;
    blockId: string;
    status: 'mapped' | 'not-applied';
  }[];
  capabilityVersion: string;
};

export type RequestPreviewNarrative = {
  frameRevision: number;
  ledgerEventCount: number;
  ledgerDigest: string;
  authorizedSecretCount: number;
  effectivePerspective?: PerspectiveOverride;
  povLabel?: string;
  epistemicMode?: EpistemicMode;
  withheldSecretCount?: number;
  cast?: readonly NarrativeCastReceiptEntry[];
  activeCast?: readonly { entityId: string; name: string; role: CastRole }[];
  factCount?: number;
  openThreadCount?: number;
  hybridStrictUnverified?: boolean;
  responseUnitNormalized?: { requested: ResponseUnitPolicy; effective: ResponseUnitPolicy };
  readScopeMode?: 'present' | 'flashback';
  timeAnchor?: NarrativeTimeAnchor;
  flashbackSceneNumber?: number;
  turnFrameTelemetry?: TurnFrameTelemetry;
};

export type RequestPreviewDeliveryStatus =
  | 'applied'
  | 'unused'
  | 'withheld'
  | 'discoverable'
  | 'fallback';

export type RequestPreviewDeliveryEntry = {
  key: string;
  label: string;
  setting: string;
  status: RequestPreviewDeliveryStatus;
  detail: string;
};

export type RequestPreviewDeliveryReceipt = {
  engine: 'semantic-ir' | 'legacy-risu';
  compilerVersion: string;
  cacheOptimization: 'enabled' | 'disabled';
  dynamicLoreIsolation: 'enabled' | 'disabled';
  entries: RequestPreviewDeliveryEntry[];
  epistemics?: {
    knownCount: number;
    dramaticIronyCount: number;
    surfaceCueCount: number;
    withheldCount: number;
    omittedByBudgetCount: number;
    /** Writer-visible known/dramatic-irony titles only; ZERO withheld secret titles or IDs. */
    deliveredTitles: { title: string; mode: 'known' | 'authorized' | 'dramatic_irony' }[];
  };
  castDelivery?: {
    preloadedCount: number;
    indexedCount: number;
    discoverableCount: number;
  };
};

export type RequestPreview = {
  scope: 'next-request-read-only';
  snapshot: {
    chatId: string;
    headRevision: string | null;
    settingsRevision: number;
    profileRevision: number;
    promptWorkspaceRevision: number;
    modelWorkspaceRevision: number;
    contextRevision: number | null;
    requestHash: string;
    loreContextReset: boolean;
    stale: boolean;
  };
  selected: {
    model: (Selection & { modelId: string; protocol: ProviderProtocol }) | null;
    prompt: Selection | null;
    persona: Selection | null;
  };
  tokens: {
    imageCount?: number;
    estimatedImageTokens?: number;
    imageEstimate?: 'conservative-dimensions-v1' | null;
    estimatedInputTokens: number | null;
    inputTokenLimit: number | null;
    estimator: ContextBudget['estimator'] | null;
    tokenizer: TokenizerProfileId | null;
    tokenizerInfo: {
      requested: TokenizerProfileId;
      effective: TokenizerProfileId;
      kind: 'local' | 'approximate';
      fallback: boolean;
    } | null;
    utilization: number | null;
    status: 'within-budget' | 'compaction-pending' | 'unknown';
  };
  lore: {
    enabled: boolean;
    resetRequested: boolean;
    retainedEntries: number | null;
    pinnedEntries: number | null;
    selectionPending: boolean;
  };
  summary: {
    available: boolean | null;
    inUse: boolean | null;
    compactedSources: number | null;
    compactionPending: boolean | null;
  };
  caveats: RequestPreviewCaveat[];
  diffFromLastTurn?: RequestPreviewDiff;
  prefixDiff?: RequestPreviewPrefixDiff;
  semantic?: RequestPreviewSemantic;
  narrative?: RequestPreviewNarrative;
  deliveryReceipt?: RequestPreviewDeliveryReceipt;
  error: 'MAIN_MODEL_REQUIRED' | 'PREVIEW_UNAVAILABLE' | null;
};
