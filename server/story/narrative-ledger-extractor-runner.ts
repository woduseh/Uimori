import { isNativeWorkContent } from '../../core/content-model.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  generationFromModel,
  modelCapability,
  PROTOCOL_OPTION_VALUES,
  protocolOptionKeys,
  validateModelOptions,
} from '../../core/model-capabilities.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import {
  buildNarrativeExtractionPrompt,
  NARRATIVE_EXTRACTOR_VERSION,
  parseAndValidateExtractedCandidates,
  shouldRunNarrativeLedgerExtraction,
  type NarrativeExtractorEntity,
  type NarrativeExtractorEpistemicHint,
  type NarrativeExtractorSecretTruthGuard,
} from '../../core/narrative-ledger-extractor.js';
import type { NarrativeLedgerEvent, NarrativeReceipt } from '../../core/narrative-ledger.js';
import {
  modelTimeoutMs,
  workspaceModelRef,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import {
  executeProvider,
  ProviderContractError,
  transportConnection,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
} from '../../core/transport.js';
import { AppError } from '../app-errors.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { hasNarrativeGraph, readNarrativeGraph } from '../library/narrative-graph-store.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';

export const DEFAULT_NARRATIVE_EXTRACT_IDLE_DEBOUNCE_MS = 12_000;
const MAX_ATTEMPTED_KEYS = 2_000;

export type NarrativeLedgerExtractorOptions = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
> & {
  signal: AbortSignal;
  track: (work: Promise<void>) => void;
  publish: (chatId: string) => void;
  admitted?: () => boolean;
  idleDebounceMs?: number;
};

export type ManualNarrativeExtractionResult = {
  chatId: string;
  sourceId: string;
  status:
    | 'extracted'
    | 'no-candidates'
    | 'skipped-prefilter'
    | 'skipped-flashback'
    | 'skipped-opening';
  events: NarrativeLedgerEvent[];
  rejectedCount: number;
  duplicateCount: number;
};

type PendingTimerEntry = {
  sourceId: string;
  sourceHash: string;
  timer: ReturnType<typeof setTimeout>;
};

type InFlightEntry = {
  sourceId: string;
  sourceHash: string;
  controller: AbortController;
};

type SceneRunMetadata = {
  runId: string;
  isOpening: boolean;
  isFlashback: boolean;
  receipt?: NarrativeReceipt;
};

function buildExtractionProviderRequest(
  model: ModelPreset,
  connection: Connection,
  input: { contract: string; task: string }
): ProviderRequest {
  const generation = generationFromModel(model);
  const keys = protocolOptionKeys(connection.protocol);
  if (keys.includes('cacheMode')) {
    generation.cacheMode = 'disabled';
    delete generation.cacheTtl;
  }
  const capability = modelCapability(connection.protocol, model.modelId);
  const lowest = <T extends string>(supported: readonly T[] | undefined, order: readonly T[]) =>
    order.find((value) => supported?.includes(value));
  const thinkingLevel = lowest(capability?.thinkingLevels, PROTOCOL_OPTION_VALUES.thinkingLevel);
  if (thinkingLevel && keys.includes('thinkingLevel')) generation.thinkingLevel = thinkingLevel;
  const reasoningEffort = lowest(
    capability?.reasoningEfforts,
    PROTOCOL_OPTION_VALUES.reasoningEffort
  );
  if (reasoningEffort && keys.includes('reasoningEffort')) {
    generation.reasoningEffort = reasoningEffort;
  }
  const outputEffort = lowest(capability?.outputEfforts, PROTOCOL_OPTION_VALUES.outputEffort);
  if (outputEffort && keys.includes('outputEffort')) generation.outputEffort = outputEffort;
  if (typeof generation.maxOutputTokens === 'number') {
    generation.maxOutputTokens = Math.min(generation.maxOutputTokens, 4_096);
  }
  validateModelOptions(generation, connection.protocol);
  return {
    role: 'context',
    modelId: model.modelId,
    pricingSnapshot: resolveModelPricing(
      model.executionMode === 'batch' ? { ...model, executionMode: 'realtime' } : model,
      connection
    ),
    ...(model.providerOptions !== undefined
      ? { providerOptions: structuredClone(model.providerOptions) }
      : {}),
    generation,
    contextBudget: contextBudgetForModel({
      ...model,
      connection,
      tokenizer: resolveTokenizerProfile({ ...model, connection }),
    }),
    stable: { contract: input.contract, tools: [] },
    input: { task: input.task, controls: {} },
  };
}

export class NarrativeLedgerExtractorRunner {
  private readonly store: Store;
  private readonly options: NarrativeLedgerExtractorOptions;
  private readonly idleDebounceMs: number;
  private readonly pendingTimers = new Map<string, PendingTimerEntry>();
  private readonly inFlightByChat = new Map<string, InFlightEntry>();
  private readonly attemptedKeys = new Set<string>();
  private closed = false;

  constructor(store: Store, options: NarrativeLedgerExtractorOptions) {
    this.store = store;
    this.options = options;
    this.idleDebounceMs = options.idleDebounceMs ?? DEFAULT_NARRATIVE_EXTRACT_IDLE_DEBOUNCE_MS;
  }

  private attemptKey(chatId: string, sourceId: string, sourceHash: string): string {
    return `${chatId}:${sourceId}:${sourceHash}:v${NARRATIVE_EXTRACTOR_VERSION}`;
  }

  private rememberAttempted(key: string): void {
    if (this.attemptedKeys.size >= MAX_ATTEMPTED_KEYS) {
      const oldest = this.attemptedKeys.values().next().value;
      if (oldest !== undefined) this.attemptedKeys.delete(oldest);
    }
    this.attemptedKeys.add(key);
  }

  private isAdmitted(): boolean {
    return !this.closed && !this.options.signal.aborted && (this.options.admitted?.() ?? true);
  }

  private clearTimer(chatId: string, expectedSourceId?: string): void {
    const entry = this.pendingTimers.get(chatId);
    if (!entry) return;
    if (expectedSourceId !== undefined && entry.sourceId !== expectedSourceId) return;
    clearTimeout(entry.timer);
    this.pendingTimers.delete(chatId);
  }

  private abortInFlight(chatId: string, expectedSourceId?: string): void {
    const entry = this.inFlightByChat.get(chatId);
    if (!entry) return;
    if (expectedSourceId !== undefined && entry.sourceId !== expectedSourceId) return;
    entry.controller.abort();
  }

  /**
   * Resolves ONLY `contextModel`. Strictly forbids falling back to `scriptModel` or `main`.
   */
  private resolveContextModel(): { model: ModelPreset; connection: Connection } | null {
    const ref = workspaceModelRef(promptWorkspace(this.store), 'context');
    if (!ref) return null;
    try {
      const model = structuredClone(this.store.product.available('model', ref.id));
      if (model.enabled === false) return null;
      const connection = structuredClone(
        this.store.product.stored('connection', model.connectionId)
      );
      if (!connection.enabled) return null;
      return { model, connection };
    } catch {
      return null;
    }
  }

  private readSceneRunMetadata(runId: string): SceneRunMetadata {
    const row = this.store.db.prepare('SELECT id, snapshot FROM runs WHERE id=?').get(runId) as
      | { id: string; snapshot: string }
      | undefined;
    if (!row) return { runId, isOpening: false, isFlashback: false };
    try {
      const snap = JSON.parse(String(row.snapshot)) as {
        packageStart?: unknown;
        transcriptImport?: unknown;
        nativeRisuAuthored?: unknown;
        readScope?: { mode?: string };
        narrativeReceipt?: NarrativeReceipt;
      };
      return {
        runId,
        isOpening: Boolean(snap.packageStart || snap.transcriptImport || snap.nativeRisuAuthored),
        isFlashback: snap.readScope?.mode === 'flashback',
        ...(snap.narrativeReceipt ? { receipt: snap.narrativeReceipt } : {}),
      };
    } catch {
      return { runId, isOpening: false, isFlashback: false };
    }
  }

  private isChatAutoExtractEligible(chatId: string): boolean {
    try {
      const chat = this.store.chat(chatId);
      const frame = this.store.narrativeLedger.peekTurnFrame(chatId, chat.headRevision);
      if (frame.defaults.autoExtract !== true) return false;
      const bot = this.store.product.stored('content', chat.botId);
      return isNativeWorkContent(bot) || hasNarrativeGraph(this.store.db, chat.botId);
    } catch {
      return false;
    }
  }

  private hasActiveRun(chatId: string): boolean {
    return Boolean(
      this.store.db
        .prepare("SELECT 1 FROM runs WHERE chat_id=? AND status IN ('queued','running') LIMIT 1")
        .get(chatId)
    );
  }

  /**
   * Called when a new run or retry/reroll is queued.
   * - Reroll (`replacementSourceId`): cancels pending/in-flight extraction for the replaced scene ($0 reroll cost).
   * - Next turn (`parentRevision !== null` and no replacement): triggers immediate async extraction of the accepted scene N.
   */
  onRunQueued(
    chatId: string,
    parentRevision: string | null,
    replacementSourceId?: string | null
  ): void {
    try {
      if (replacementSourceId) {
        this.clearTimer(chatId, replacementSourceId);
        this.abortInFlight(chatId, replacementSourceId);
        return;
      }
      this.clearTimer(chatId);
      if (!parentRevision || !this.isAdmitted()) return;
      if (!this.isChatAutoExtractEligible(chatId)) return;
      if (!this.resolveContextModel()) return;
      this.scheduleAutoExtractionNow(chatId, parentRevision);
    } catch {}
  }

  /**
   * Called asynchronously after a scene source commits.
   * - Cancels extraction for any replaced scene.
   * - If the parent scene N wasn't extracted yet (e.g., direct turn progression), extracts N immediately.
   * - Schedules an idle debounce extraction for the new head scene N+1 so fast rerolls cost $0.
   */
  afterSource(_runId: string, sourceId: string, replacedSourceId?: string): void {
    try {
      const source = this.store.source(sourceId);
      const chatId = source.chatId;
      if (replacedSourceId) {
        this.clearTimer(chatId, replacedSourceId);
        this.abortInFlight(chatId, replacedSourceId);
      }
      if (!this.isAdmitted()) return;
      if (!this.isChatAutoExtractEligible(chatId)) return;
      if (!this.resolveContextModel()) return;

      const meta = this.readSceneRunMetadata(source.runId);
      if (meta.isOpening || meta.isFlashback) return;

      // If previous scene N had a pending idle debounce (e.g., N+1 arrived via Story UI without onRunQueued), extract N now.
      const pending = this.pendingTimers.get(chatId);
      if (
        !replacedSourceId &&
        source.parentRevision &&
        pending?.sourceId === source.parentRevision
      ) {
        this.clearTimer(chatId, source.parentRevision);
        this.scheduleAutoExtractionNow(chatId, source.parentRevision);
      }

      // Schedule idle debounce for the newly completed head scene
      this.clearTimer(chatId);
      const expectedHash = source.hash;
      const timer = setTimeout(() => {
        const currentTimer = this.pendingTimers.get(chatId);
        if (!currentTimer || currentTimer.sourceId !== sourceId) return;
        this.pendingTimers.delete(chatId);
        if (!this.isAdmitted()) return;
        try {
          const chat = this.store.chat(chatId);
          if (chat.headRevision !== sourceId) return;
          if (this.hasActiveRun(chatId)) return;
          const latestSource = this.store.source(sourceId);
          if (latestSource.hash !== expectedHash) return;
          if (!this.isChatAutoExtractEligible(chatId)) return;
          this.scheduleAutoExtractionNow(chatId, sourceId);
        } catch {}
      }, this.idleDebounceMs);
      timer.unref?.();
      this.pendingTimers.set(chatId, { sourceId, sourceHash: expectedHash, timer });
    } catch {}
  }

  onSceneUpdated(sourceId: string): void {
    for (const [chatId, entry] of this.pendingTimers) {
      if (entry.sourceId === sourceId) this.clearTimer(chatId, sourceId);
    }
    for (const [chatId, entry] of this.inFlightByChat) {
      if (entry.sourceId === sourceId) this.abortInFlight(chatId, sourceId);
    }
  }

  cancelChat(chatId: string): void {
    this.clearTimer(chatId);
    this.abortInFlight(chatId);
  }

  close(): void {
    this.closed = true;
    for (const entry of this.pendingTimers.values()) clearTimeout(entry.timer);
    this.pendingTimers.clear();
    for (const entry of this.inFlightByChat.values()) entry.controller.abort();
    this.inFlightByChat.clear();
  }

  private scheduleAutoExtractionNow(chatId: string, sourceId: string): void {
    if (!this.isAdmitted()) return;
    let source: { id: string; chatId: string; hash: string; runId: string };
    try {
      source = this.store.source(sourceId);
    } catch {
      return;
    }
    if (source.chatId !== chatId) return;

    const key = this.attemptKey(chatId, source.id, source.hash);
    if (this.attemptedKeys.has(key)) return;
    const active = this.inFlightByChat.get(chatId);
    if (active) {
      if (active.sourceId === source.id && active.sourceHash === source.hash) return;
      // At most 1 concurrent auto-extraction per chat to keep costs bounded
      return;
    }

    const meta = this.readSceneRunMetadata(source.runId);
    if (meta.isOpening || meta.isFlashback) {
      this.rememberAttempted(key);
      return;
    }

    const controller = new AbortController();
    this.inFlightByChat.set(chatId, { sourceId: source.id, sourceHash: source.hash, controller });
    const work = this.runExtraction({
      chatId,
      sourceId: source.id,
      mode: 'auto',
      controller,
    })
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        if (this.inFlightByChat.get(chatId)?.controller === controller) {
          this.inFlightByChat.delete(chatId);
        }
      });
    this.options.track(work);
  }

  /**
   * Manual 1-click extraction for `POST /api/chats/:chatId/narrative-ledger/extract`.
   * Works even when `autoExtract` is disabled, requires `contextModel` (never falls back to main).
   */
  async extractNow(
    chatId: string,
    options: { sourceId?: string; signal?: AbortSignal } = {}
  ): Promise<ManualNarrativeExtractionResult> {
    const chat = this.store.chat(chatId);
    const targetSourceId = options.sourceId ?? chat.headRevision;
    if (!targetSourceId) {
      throw new AppError(409, 'NARRATIVE_EXTRACT_NO_SCENE');
    }
    let sourceMeta: { chatId: string };
    try {
      sourceMeta = this.store.sourceMetadata(targetSourceId);
    } catch {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    if (sourceMeta.chatId !== chatId) {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }

    // Require contextModel upfront with clear Korean guidance; NEVER fall back to main model.
    if (!this.resolveContextModel()) {
      throw new AppError(409, 'NARRATIVE_EXTRACT_CONTEXT_MODEL_REQUIRED');
    }

    this.clearTimer(chatId, targetSourceId);

    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const work = this.runExtraction({
      chatId,
      sourceId: targetSourceId,
      mode: 'manual',
      controller,
    });
    this.options.track(
      work.then(
        () => {},
        () => {}
      )
    );
    try {
      return await work;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async runExtraction({
    chatId,
    sourceId,
    mode,
    controller,
  }: {
    chatId: string;
    sourceId: string;
    mode: 'auto' | 'manual';
    controller: AbortController;
  }): Promise<ManualNarrativeExtractionResult> {
    const chat = this.store.chat(chatId);
    const source = this.store.source(sourceId);
    if (source.chatId !== chatId) {
      throw new AppError(404, 'READING_SCENE_NOT_FOUND');
    }
    const originalHash = source.hash;
    const dedupKey = this.attemptKey(chatId, source.id, originalHash);

    const runMeta = this.readSceneRunMetadata(source.runId);
    if (runMeta.isOpening) {
      this.rememberAttempted(dedupKey);
      return {
        chatId,
        sourceId,
        status: 'skipped-opening',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }
    if (runMeta.isFlashback) {
      this.rememberAttempted(dedupKey);
      return {
        chatId,
        sourceId,
        status: 'skipped-flashback',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }

    const graph = readNarrativeGraph(this.store.db, chat.botId);
    const activeEntities = graph.entities.filter((entity) => !entity.archived);
    const extractorEntities: NarrativeExtractorEntity[] = activeEntities.map((entity) => ({
      id: entity.id,
      slug: entity.slug,
      kind: entity.kind,
      name: entity.name,
      aliases: entity.aliases,
    }));

    const replayed = this.store.narrativeLedger.readReplayedState(chatId, source.id);
    const authorizedSecretSet = new Set(runMeta.receipt?.authorizedSecretIds ?? []);
    const authorizedRecipientsBySecret = new Map<string, string[]>();
    for (const auth of runMeta.receipt?.consumedDirection?.revealAuthorizations ?? []) {
      if (auth.intendedRecipients?.length) {
        authorizedRecipientsBySecret.set(auth.secretId, auth.intendedRecipients);
      }
    }

    // Build spoiler-safe hints (NEVER include truthMd or revealConditionMd!)
    const epistemicHints: NarrativeExtractorEpistemicHint[] = graph.epistemics.map((ep) => {
      const stateByHolder = replayed.state.epistemicStates[ep.id] ?? {};
      const holders = ep.holders.map((holder) => ({
        holderEntityId: holder.holderEntityId,
        state: stateByHolder[holder.holderEntityId]?.state ?? holder.state,
      }));
      const authorizedRecipients = authorizedRecipientsBySecret.get(ep.id);
      return {
        id: ep.id,
        slug: ep.slug,
        title: ep.title,
        ...(ep.subjectEntityId !== undefined ? { subjectEntityId: ep.subjectEntityId } : {}),
        defaultRevealed: ep.defaultRevealed,
        holders,
        ...(authorizedSecretSet.has(ep.id) ? { authorizedInScene: true } : {}),
        ...(authorizedRecipients ? { authorizedRecipientIds: authorizedRecipients } : {}),
      };
    });

    // Server-local-only truth guard list (never sent to LLM!)
    const secretTruths: NarrativeExtractorSecretTruthGuard[] = graph.epistemics.map((ep) => ({
      epistemicId: ep.id,
      truthMd: ep.truthMd,
      defaultRevealed: ep.defaultRevealed,
    }));

    // In auto mode, run 0.2ms local prefilter to skip ordinary scenes at $0
    if (mode === 'auto') {
      const prefilter = shouldRunNarrativeLedgerExtraction({
        sceneText: source.text,
        entities: activeEntities,
        epistemicHints,
        openThreads: replayed.state.openThreads,
        authorizedSecretIds: runMeta.receipt?.authorizedSecretIds,
      });
      if (!prefilter.shouldExtract) {
        this.rememberAttempted(dedupKey);
        return {
          chatId,
          sourceId,
          status: 'skipped-prefilter',
          events: [],
          rejectedCount: 0,
          duplicateCount: 0,
        };
      }
    }

    const resolvedModel = this.resolveContextModel();
    if (!resolvedModel) {
      if (mode === 'manual') {
        throw new AppError(409, 'NARRATIVE_EXTRACT_CONTEXT_MODEL_REQUIRED');
      }
      return {
        chatId,
        sourceId,
        status: 'no-candidates',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }
    const { model, connection } = resolvedModel;

    // Optional short tail of previous scene for continuity (skip if omitted by sceneOverrides)
    let previousSceneText: string | undefined;
    if (source.parentRevision) {
      try {
        const frame = this.store.narrativeLedger.peekTurnFrame(chatId, chat.headRevision);
        const override = frame.defaults.sceneOverrides?.[source.parentRevision];
        if (override?.kind !== 'omitted') {
          previousSceneText =
            override?.kind === 'restricted'
              ? override.visibleText
              : this.store.source(source.parentRevision).text;
        }
      } catch {}
    }

    const prompt = buildNarrativeExtractionPrompt({
      sceneText: source.text,
      ...(previousSceneText ? { previousSceneText } : {}),
      entities: extractorEntities,
      epistemicHints,
      ...(replayed.state.currentLocationId
        ? { activeLocationId: replayed.state.currentLocationId }
        : {}),
      activeFacts: replayed.state.facts,
      openThreads: replayed.state.openThreads,
    });

    const providerRequest = buildExtractionProviderRequest(model, connection, prompt);
    const timeoutMs = modelTimeoutMs(model);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, this.options.signal, timeout]);

    const authorize = () => {
      if (signal.aborted) {
        throw new ProviderContractError(
          timeout.aborted ? 'NARRATIVE_EXTRACT_TIMEOUT' : 'NARRATIVE_EXTRACT_CANCELLED'
        );
      }
      const currentSource = this.store.source(source.id);
      if (currentSource.hash !== originalHash) {
        throw new ProviderContractError('NARRATIVE_EXTRACT_SOURCE_CHANGED');
      }
      const currentModel = this.store.product.available('model', model.id);
      if (currentModel.enabled === false) {
        throw new ProviderContractError('NARRATIVE_EXTRACT_MODEL_DISABLED');
      }
      this.store.product.authorize(connection);
    };

    let attemptId: string | undefined;
    let result: ProviderResult | undefined;
    try {
      authorize();
      // Mark attempted once we commit to calling the provider (no automatic paid retries on failure)
      this.rememberAttempted(dedupKey);

      result = await executeProvider(transportConnection(connection), providerRequest, {
        resolveCredential: this.options.resolveCredential,
        executeCodex: this.options.executeCodex,
        signal,
        timeoutMs,
        beforeTurn: authorize,
        onWire: (wire) => {
          authorize();
          if (attemptId) throw new ProviderContractError('NARRATIVE_EXTRACT_DUPLICATE_SEND');
          attemptId = this.store.product.startAttempt(chatId, source.runId, null, wire, {
            kind: 'summary',
            retainContent: false,
          });
        },
      });
      if (attemptId) {
        this.store.product.finishAttempt(attemptId, result);
        releaseAttemptById(this.store.db, attemptId);
      }
    } catch (error) {
      if (attemptId && !result) {
        this.store.product.finishAttempt(attemptId, uncertainAttemptResult(signal.aborted));
        releaseAttemptById(this.store.db, attemptId);
      }
      if (mode === 'auto') {
        return {
          chatId,
          sourceId,
          status: 'no-candidates',
          events: [],
          rejectedCount: 0,
          duplicateCount: 0,
        };
      }
      if (timeout.aborted) throw new AppError(504, 'NARRATIVE_EXTRACT_TIMEOUT');
      if (signal.aborted) throw new AppError(408, 'NARRATIVE_EXTRACT_CANCELLED');
      if (error instanceof AppError) throw error;
      throw new AppError(502, 'NARRATIVE_EXTRACT_FAILED');
    }

    if (result.status !== 'completed' || !result.text.trim()) {
      if (mode === 'manual') throw new AppError(502, 'NARRATIVE_EXTRACT_FAILED');
      return {
        chatId,
        sourceId,
        status: 'no-candidates',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }

    // Re-check source integrity before persisting (discard stale results if edited/deleted mid-flight)
    let latestSource: { id: string; hash: string; text: string };
    try {
      this.store.chat(chatId);
      latestSource = this.store.source(source.id);
    } catch {
      return {
        chatId,
        sourceId,
        status: 'no-candidates',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }
    if (latestSource.hash !== originalHash) {
      return {
        chatId,
        sourceId,
        status: 'no-candidates',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }

    // Re-read current ledger state right before validation so concurrent author confirmations deduplicate cleanly
    const latestReplayed = this.store.narrativeLedger.readReplayedState(chatId, source.id);
    const latestSourceEvents = this.store.narrativeLedger.listSourceEvents(chatId, source.id);
    const existingProposedOnBranch = [
      ...latestReplayed.state.proposedEvents,
      ...latestSourceEvents.filter((ev) => ev.status === 'proposed'),
    ];

    const validation = parseAndValidateExtractedCandidates(result.text, {
      sceneText: latestSource.text,
      entities: extractorEntities,
      epistemicHints,
      secretTruths,
      replayedState: latestReplayed.state,
      existingProposedEvents: existingProposedOnBranch,
    });

    if (validation.parseError && mode === 'manual') {
      throw new AppError(502, 'NARRATIVE_EXTRACT_FAILED');
    }

    const savedEvents: NarrativeLedgerEvent[] = [];
    for (const proposal of validation.proposals) {
      try {
        // Strictly persist ALL extracted candidates as `status: 'proposed', origin: 'extracted'`
        const inserted = this.store.narrativeLedger.appendEvent(chatId, {
          sourceId: source.id,
          kind: proposal.kind,
          op: proposal.op,
          claimId: proposal.claimId,
          supersedesEventId: proposal.supersedesEventId,
          status: 'proposed',
          origin: 'extracted',
          payload: proposal.payload,
        });
        savedEvents.push(inserted);
      } catch {
        // Skip individual candidate if an entity/epistemic was deleted concurrently
      }
    }

    if (savedEvents.length > 0) {
      this.options.publish(chatId);
    }

    return {
      chatId,
      sourceId: source.id,
      status: savedEvents.length > 0 ? 'extracted' : 'no-candidates',
      events: savedEvents,
      rejectedCount: validation.rejected.length,
      duplicateCount: validation.duplicates.length,
    };
  }
}
