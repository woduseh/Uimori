import type { ContextBudget } from './context-budget.js';
import type { ProviderProtocol } from './product.js';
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
  | 'TOKENIZER_FALLBACK';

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
  error: 'MAIN_MODEL_REQUIRED' | 'PREVIEW_UNAVAILABLE' | null;
};
