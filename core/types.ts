export type Settings = {
  maxCalls: number;
  autoTranslate?: boolean;
  storyUi?: boolean;
  storyUiStyle?: import('#story-ui/scan').StoryUiStyleSetting;
  autoRefusalRetryEnabled?: boolean;
  autoRefusalMaxRetries?: number;
  /** @deprecated Per-chat overrides are retained for 1.x. Configure the global policy instead. */
  partialRefusalPolicy?: import('./chat-settings.js').PartialRefusalPolicy;
  botAssets?: boolean;
  webSearch?: boolean;
  /** @deprecated 1.x compat only; fine-grained asset guidance exclusion UI is retired (v2.0 removal). */
  excludedAssetGuidanceIds?: string[];
  /** @deprecated 1.x compat only; prompt cache optimization is always enabled. */
  promptCacheOptimizePrompt?: boolean;
  /** @deprecated 1.x compat only; dynamic lore tail isolation is always enabled. */
  promptCacheIsolateDynamicLore?: boolean;
  workScriptAuxEnabled?: boolean;
  /** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
  risuOnboardingDone?: boolean;
};
export type Chat = {
  id: string;
  title: string;
  titleRevision?: number;
  lastActivityAt?: string;
  headRevision: string | null;
  settingsRevision: number;
  settings: Settings;
  botId: string;
  organizationRevision?: number;
  sortPosition?: number;
  pinnedAt?: string;
  forkedFromChatId?: string;
  forkedFromSourceId?: string;
};
export type Resource = {
  risuSource?: import('./risu-context-source.js').RisuContextSource;
  nativeRisuPosition?: import('./risu-native.js').NativeRisuLorePosition;
  loreContext?: import('./lore-context.js').LorePlacement;
  id: string;
  chatId: string;
  kind: 'lore' | 'skill';
  revision: number;
  title: string;
  description: string;
  text: string;
  sourceKind?: string;
  loading?: 'pinned' | 'discoverable';
  relatedIds?: string[];
};
export type ModelInput = {
  role: 'main';
  contract: string;
  task: string;
  facts: string[];
  history: {
    revision: string;
    text: string;
    contentHash?: string;
  }[];
  catalog: Omit<Resource, 'text' | 'chatId'>[];
  prefetch: string[];
  tools: string[];
  results: ToolEvent[];
};
export type ToolEvent = {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  denied: boolean;
  errorKind?: 'recoverable';
  readBudget?: {
    tokens: number;
    tokenizer: import('./tokenizer-profiles.js').TokenizerProfileId;
    ranges?: (number | null)[];
  };
};
export type ToolEventTiming = {
  attemptId?: string;
  elapsedMs?: number;
  finishedAt?: string;
  originalResultChars?: number | null;
  diagnosticArgs?: Record<string, unknown>;
};
export type Usage = {
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
};
export const emptyUsage = (): Usage => ({
  modelCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});
export type RunPhaseSpan =
  | 'risuPrepare'
  | 'contextPlan'
  | 'loreSelect'
  | 'promptCompile'
  | 'preflightTokenize'
  | 'mainModel'
  | 'refusalJudge'
  | 'risuOutput'
  | 'txCommit';
export type RunSnapshot = {
  storyUiAction?: import('#story-ui').StoryUiAction;
  storyUiThemeChoices?: {
    themes: {
      id: `theme:${string}`;
      title: string;
      description: string;
      baseStyle: import('#story-ui/scan').StoryUiStyle;
    }[];
    botThemeId?: `theme:${string}`;
  };
  requestImages?: import('./request-images.js').RequestImage[];
  replacement?: { sourceRevision: string; sourceHash: string };
  messageChanges?: import('./message-changes.js').MessageChanges;
  webSearches?: import('#contracts').WebSearchSummary[];
  settled?: boolean;
  capturedSources?: string[];
  invalidatedBySceneDeletion?: true;
  displayModelTitle?: string;
  mainJudgmentEnabled?: boolean;
  mainJudgmentThreshold?: number;
  mainJudgmentPending?: true;
  pendingWriterWriteback?: import('./writer-writeback.js').WriterWritebackSubmission;
  mainJudgment?: {
    version: 'main-refusal-jev-v3';
    candidateHash: string;
    response: string;
    threshold: number;
  };
  nativeRisuPresetProgram?: import('./risu-native-preset.js').NativeRisuPresetExecution;
  nativeRisuExecution?: import('./risu-native-execution.js').NativeRisuExecution;
  nativeRisuAuthored?: import('./risu-native-execution.js').NativeRisuAuthored;
  contextPlan?: import('./context-plan.js').ContextPlan;
  inheritedCompaction?: {
    compacted: import('./context-plan.js').ContextPlan['compacted'];
    dependencyKey?: string;
    inputTokenLimit?: number;
  };
  loreContext?: import('./lore-context.js').LoreContextSnapshot;
  /** @deprecated 1.x compat only; UI toggle retired (v2.0 removal). */
  loreContextReset?: boolean;
  packageStart?: import('./package-start.js').PackageStartSnapshot;
  executionClock?: { iso: string; unix: number };
  logicalHistory?: import('./risu-prompt.js').PromptHistoryMessage[];
  nativeRisuHistoryRevision?: string;
  promptCompilation?: import('./risu-prompt.js').PromptCompilation;
  promptCompilerVersion?: import('./risu-prompt.js').PromptCompilerVersion;
  loreSelection?: import('./lore-selection.js').LoreSelectionReceipt;
  phaseSpans?: Partial<Record<RunPhaseSpan, number>>;
  failureLabel?: string;
  chatId: string;
  parentRevision: string | null;
  settingsRevision: number;
  settings: Settings;
  request: string;
  history: {
    revision: string;
    text: string;
    contentHash?: string;
    sceneContext?: import('./scene-context.js').SceneContext;
  }[];
  resources: Resource[];
  profile?: import('./product.js').ProfileSnapshot;
  judgmentRecovery?: true;
  translationGuide?: import('./translation-guide.js').BotTranslationGuide | null;
  transcriptImport?: { index: number; storage?: 'source-only-v1' };
  story?: import('./user-notes.js').UserNotesSnapshot;
  narrative?: import('./entity-projection.js').FrozenNarrativeInput;
  narrativeReceipt?: import('./narrative-ledger.js').NarrativeReceipt;
  visualReceipt?: import('./native-visual-scene.js').SceneVisualReceipt;
  turnDirection?: import('./narrative-ledger.js').TurnDirection;
  readScope?: import('./narrative-ledger.js').NarrativeReadScope;
  workDirection?: import('./work-fields.js').FrozenWorkDirection;
};
export type Run = {
  id: string;
  chatId: string;
  parentRevision: string | null;
  settingsRevision: number;
  snapshot: RunSnapshot;
  request: string;
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted'
    | 'refused'
    | 'partial';
  sourceRevision: string | null;
  error: string | null;
  rejection?: import('./provider-rejection.js').ProviderRejection;
  usage: Usage;
  inputs: ModelInput[];
  toolEvents: ToolEvent[];
  partialText?: string;
};
export type RunReceipt = Omit<Run, 'snapshot' | 'inputs' | 'toolEvents'>;
export type Source = {
  sceneContext?: import('./scene-context.js').SceneContext;
  editRevision?: number;
  translationRevision?: number;
  id: string;
  chatId: string;
  parentRevision: string | null;
  runId: string | null;
  requestText?: string | null;
  isOpening?: boolean;
  text: string;
  hash: string;
  blocks?: { anchor: string; index: number; text: string; start: number; end: number }[];
};
export type TranslationLayout = {
  textHash: string;
  blocks: { anchor: string; index: number; text: string; start: number; end: number }[];
};
export type Job = {
  id: string;
  chatId: string;
  sourceRevision: string;
  sourceHash: string;
  kind: 'translation' | 'status';
  executionMode?: import('./product.js').ModelExecutionMode;
  executionProtocol?: import('./product.js').ProviderProtocol;
  translationLayout?: TranslationLayout;
  /** Job details can refer to a candidate superseded since the scene was read. */
  judgmentRecoveryAvailable?: boolean;
  status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'stale'
    | 'partial'
    | 'cancelled'
    | 'interrupted';
  attempt: number;
  error: string | null;
  rejection?: import('./provider-rejection.js').ProviderRejection;
  result: {
    mock: boolean;
    manual?: boolean;
    judgmentPending?: true;
    judgmentRefused?: true;
    partial?: true;
    partialText?: string;
    text?: string;
    label?: string;
    sourceRevision: string;
    sourceHash: string;
    blocks?: { anchor: string; text: string }[];
  } | null;
  previousResult?: {
    jobId: string;
    revision: number;
    result: NonNullable<Job['result']>;
    translationLayout?: TranslationLayout;
  };
  createdAt?: string;
  updatedAt?: string;
  revision?: number;
};
export type ChatDetail = {
  chat: Chat;
  runs: Run[];
  sources: Source[];
  jobs: Job[];
  profile?: import('./product.js').ChatProfile;
  attempts?: import('./product.js').Attempt[];
  assets?: import('./product.js').Asset[];
};

export type RunPhase = 'context' | 'lore' | 'writing';
export type ReaderRun = Omit<Run, 'snapshot' | 'inputs' | 'toolEvents'> & {
  createdAt: string;
  updatedAt: string;
  /** Only evaluated for the current head. Older readers may omit this hint. */
  hasWriterWriteback?: boolean;
  /** Illustration jobs generated for the current source text, including off-page scenes. */
  hasCurrentIllustrations?: boolean;
  phase?: RunPhase;
  sceneUsage?: import('./scene-usage.js').SceneUsageReceipt;
  canRejudge?: boolean;
  canAcceptPartial?: boolean;
  requestOrder?: number;
  retryOf?: string | null;
  supersededBy?: string | null;
  /** @deprecated 1.x reader dismissal compatibility. Use the task panel for notifications. */
  readerDismissed?: boolean;
  estimatedCost?: import('./task-trace.js').TraceCostTotal;
  sceneTokens?: import('./task-trace.js').SceneTokens;
  sceneCost?: import('./task-trace.js').TraceCostTotal;
  snapshot: Pick<
    RunSnapshot,
    'loreContextReset' | 'requestImages' | 'replacement' | 'readScope' | 'webSearches'
  > & {
    narrativeReceipt?: {
      consumedDirection?: {
        revealAuthorizations?: import('./narrative-ledger.js').RevealAuthorization[];
      };
      cast?: readonly Pick<
        import('./narrative-ledger.js').NarrativeCastReceiptEntry,
        'entityId' | 'role'
      >[];
    };
  };
  imageAliases?: Record<string, string>;
  contextSummary?: {
    status: 'pending' | 'ready' | 'failed';
    inputTokenLimit: number;
    estimatedInputTokens: number | null;
    compactedSources: number;
    /** @deprecated 1.x compat only; always omitted or 0 in new runs. */
    summaryCalls?: number;
    error: string | null;
  };
  modelTitle?: string;
  opening?: true;
  executionMode?: import('./product.js').ModelExecutionMode;
  executionProtocol?: import('./product.js').ProviderProtocol;
  rejection?: import('./provider-rejection.js').ProviderRejection;
  packageStart?: Pick<
    import('./package-start.js').PackageStartSnapshot,
    'mode' | 'title' | 'startId' | 'packageId' | 'packageRevision'
  >;
  hasPackages?: boolean;
};
export type ReaderActivitySummary = {
  subject?: string;
  modelTitle?: string;
  executionMode?: import('./product.js').ModelExecutionMode;
  executionProtocol?: import('./product.js').ProviderProtocol;
  illustrationTask?: 'plan' | 'render' | 'placement';
  generator?: 'codex' | 'comfyui' | 'novelai' | 'fixture';
  stage?: string;
  presetTitle?: string;
  attempt?: number;
  errorDetail?: string;
};
export type ReaderActivity = {
  sourceHash?: string | null;
  superseded?: boolean;
  executionUncertain?: boolean;
  error?: string | null;
  summary?: ReaderActivitySummary;
  id: string;
  kind: 'main' | 'translation' | 'illustration';
  status: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  finishedAt: string | null;
  sourceRevision: string | null;
  generation: number;
};
export type ReaderNavigationItem = {
  id: string;
  number: number;
  label: string;
  title?: string;
  requestLabel?: string;
  opening?: true;
  sourceHash?: string;
};

export type SceneBranchInfo = {
  index: number;
  total: number;
  prevHeadRevision: string | null;
  nextHeadRevision: string | null;
  prevSiblingId: string | null;
  nextSiblingId: string | null;
  branchLeafRevision: string;
  hiddenChildCount?: number;
  latestChildHeadRevision?: string;
  latestChildId?: string;
};

export type ReaderDetail = Omit<ChatDetail, 'runs' | 'attempts'> & {
  runs: ReaderRun[];
  illustrations?: import('./illustration.js').Illustration[];
  reader: {
    navigation: ReaderNavigationItem[];
    navigationUnchanged?: boolean;
    /** Replace these scenes' entire illustration lists, including lists that became empty. */
    illustrationSourceIds?: string[];
    pendingRunIds?: string[];
    activity?: ReaderActivity[];
    responseActivity?: ReaderActivity[];
    presentationRevisions: Record<string, string>;
    branchTree?: Record<string, SceneBranchInfo>;
    headSourceHash?: string | null;
    canChangePackageStart?: boolean;
    /** @deprecated 1.x Risu onboarding compatibility. The reader no longer opens the wizard. */
    risuOnboarding?: import('./risu-onboarding.js').ReaderRisuOnboarding;
    isNativeWork?: boolean;
    hasLoreDocuments?: boolean;
    hasNarrativeGraph?: boolean;
    workPresentation?: import('./native-work.js').ReaderWorkPresentation;
    workPresentationHash?: string;
    imageAliases?: Record<string, string>;
    activeJobs: number;
    cursor: number;
    order: string[];
    start: number;
    total: number;
    previous: string | null;
    next: string | null;
    latest: string | null;
    projection: true;
  };
};
