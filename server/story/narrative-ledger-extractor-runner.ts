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
  sameProposedCandidate,
  shouldRunNarrativeLedgerExtraction,
  type NarrativeExtractorEntity,
  type NarrativeExtractorEpistemicHint,
  type NarrativeExtractorSecretTruthGuard,
} from '../../core/narrative-ledger-extractor.js';
import type { NarrativeLedgerEvent, NarrativeReceipt } from '../../core/narrative-ledger.js';
import { evaluateNarrativeVisibility } from '../../core/narrative-visibility.js';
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
import type { RunSnapshot } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { isAuthoredOpening } from '../chat/authored-opening.js';
import { readSceneCheckpoint } from '../chat/scene-tree.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { hasNarrativeGraph, readNarrativeGraph } from '../library/narrative-graph-store.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';

export const DEFAULT_NARRATIVE_EXTRACT_IDLE_DEBOUNCE_MS = 12_000;
const MAX_ATTEMPTED_KEYS = 2_000;
const MAX_PENDING_AUTO_QUEUE_PER_CHAT = 16;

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
    | 'skipped-opening'
    | 'skipped-omitted';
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
  mode: 'auto' | 'manual';
  controller: AbortController;
  promise: Promise<ManualNarrativeExtractionResult>;
};

type SceneRunMetadata = {
  runId: string | null;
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
  private readonly pendingAutoQueue = new Map<string, string[]>();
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

  private enqueueAutoSource(chatId: string, sourceId: string): void {
    const queue = this.pendingAutoQueue.get(chatId) ?? [];
    if (queue.includes(sourceId)) return;
    if (queue.length >= MAX_PENDING_AUTO_QUEUE_PER_CHAT) {
      queue.shift();
    }
    queue.push(sourceId);
    this.pendingAutoQueue.set(chatId, queue);
  }

  private removeQueuedSource(chatId: string, sourceId: string): void {
    const queue = this.pendingAutoQueue.get(chatId);
    if (!queue) return;
    const idx = queue.indexOf(sourceId);
    if (idx < 0) return;
    queue.splice(idx, 1);
    if (queue.length === 0) this.pendingAutoQueue.delete(chatId);
  }

  private removeQueuedSourceAcrossChats(sourceId: string): void {
    for (const [chatId] of this.pendingAutoQueue) {
      this.removeQueuedSource(chatId, sourceId);
    }
  }

  private drainPendingAutoQueue(chatId: string): void {
    if (!this.isAdmitted()) {
      this.pendingAutoQueue.delete(chatId);
      return;
    }
    if (this.inFlightByChat.has(chatId)) return;
    const queue = this.pendingAutoQueue.get(chatId);
    if (!queue || queue.length === 0) {
      this.pendingAutoQueue.delete(chatId);
      return;
    }
    if (!this.isChatAutoExtractEligible(chatId) || !this.resolveContextModel()) {
      this.pendingAutoQueue.delete(chatId);
      return;
    }
    let activeAncestry: Set<string>;
    try {
      const chat = this.store.chat(chatId);
      activeAncestry = new Set(
        this.store.historyMeta(chat.headRevision).map((entry) => entry.revision)
      );
    } catch {
      this.pendingAutoQueue.delete(chatId);
      return;
    }
    while (queue.length > 0 && !this.inFlightByChat.has(chatId)) {
      const nextSourceId = queue.shift()!;
      if (!activeAncestry.has(nextSourceId)) continue;
      this.scheduleAutoExtractionNow(chatId, nextSourceId);
    }
    if (queue.length === 0) {
      this.pendingAutoQueue.delete(chatId);
    }
  }

  private awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new AppError(408, 'NARRATIVE_EXTRACT_CANCELLED'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new AppError(408, 'NARRATIVE_EXTRACT_CANCELLED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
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

  private readSceneRunMetadata(
    runId: string | null,
    parentRevision: string | null,
    isOpeningFlag = false
  ): SceneRunMetadata {
    if (!runId) return { runId: null, isOpening: isOpeningFlag, isFlashback: false };
    const row = this.store.db.prepare('SELECT id, snapshot FROM runs WHERE id=?').get(runId) as
      | { id: string; snapshot: string }
      | undefined;
    if (!row) return { runId, isOpening: isOpeningFlag, isFlashback: false };
    try {
      const snap = JSON.parse(String(row.snapshot)) as Pick<
        RunSnapshot,
        | 'packageStart'
        | 'transcriptImport'
        | 'nativeRisuAuthored'
        | 'readScope'
        | 'narrativeReceipt'
      >;
      const isRootTranscriptOpening = !parentRevision && snap.transcriptImport?.index === 0;
      return {
        runId,
        isOpening: isAuthoredOpening(snap) || isRootTranscriptOpening,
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

  private hasActiveWriterWriteback(chatId: string, sourceId: string): boolean {
    const wb = readSceneCheckpoint(this.store, chatId, sourceId)?.writerWriteback;
    return Boolean(wb && !wb.undoneAt);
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
        this.removeQueuedSource(chatId, replacementSourceId);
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
        this.removeQueuedSource(chatId, replacedSourceId);
        this.abortInFlight(chatId, replacedSourceId);
      }
      if (!this.isAdmitted()) return;
      if (!this.isChatAutoExtractEligible(chatId)) return;
      if (!this.resolveContextModel()) return;

      const meta = this.readSceneRunMetadata(
        source.runId,
        source.parentRevision,
        Boolean(source.isOpening)
      );
      if (meta.isOpening || meta.isFlashback) return;
      if (this.hasActiveWriterWriteback(chatId, sourceId)) return;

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
    this.removeQueuedSourceAcrossChats(sourceId);
    for (const [chatId, entry] of this.inFlightByChat) {
      if (entry.sourceId === sourceId) this.abortInFlight(chatId, sourceId);
    }
  }

  cancelChat(chatId: string): void {
    this.clearTimer(chatId);
    this.pendingAutoQueue.delete(chatId);
    this.abortInFlight(chatId);
  }

  close(): void {
    this.closed = true;
    for (const entry of this.pendingTimers.values()) clearTimeout(entry.timer);
    this.pendingTimers.clear();
    this.pendingAutoQueue.clear();
    for (const entry of this.inFlightByChat.values()) entry.controller.abort();
    this.inFlightByChat.clear();
  }

  private scheduleAutoExtractionNow(chatId: string, sourceId: string): void {
    if (!this.isAdmitted()) return;
    let source: {
      id: string;
      chatId: string;
      hash: string;
      runId: string | null;
      isOpening?: boolean;
      parentRevision: string | null;
    };
    try {
      source = this.store.source(sourceId);
    } catch {
      return;
    }
    if (source.chatId !== chatId) return;
    if (this.hasActiveWriterWriteback(chatId, source.id)) return;

    const key = this.attemptKey(chatId, source.id, source.hash);
    if (this.attemptedKeys.has(key)) return;
    const active = this.inFlightByChat.get(chatId);
    if (active) {
      if (active.sourceId === source.id && active.sourceHash === source.hash) return;
      // Keep at most 1 concurrent extraction per chat, but queue accepted intermediate scenes
      // so fast multi-turn progression (e.g. 2->3->4) never drops scene 3.
      this.enqueueAutoSource(chatId, source.id);
      return;
    }

    const meta = this.readSceneRunMetadata(
      source.runId,
      source.parentRevision,
      Boolean(source.isOpening)
    );
    if (meta.isOpening || meta.isFlashback) {
      this.rememberAttempted(key);
      return;
    }

    const controller = new AbortController();
    const promise = this.runExtraction({
      chatId,
      sourceId: source.id,
      mode: 'auto',
      controller,
    });
    this.inFlightByChat.set(chatId, {
      sourceId: source.id,
      sourceHash: source.hash,
      mode: 'auto',
      controller,
      promise,
    });
    const work = promise
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        if (this.inFlightByChat.get(chatId)?.controller === controller) {
          this.inFlightByChat.delete(chatId);
          this.drainPendingAutoQueue(chatId);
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
    let sourceMeta: { chatId: string; hash: string };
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
    this.removeQueuedSource(chatId, targetSourceId);

    // Join in-flight extraction for the exact same (chatId, sourceId, sourceHash) to avoid 2x billing;
    // abort any in-flight extraction for a different scene or stale hash.
    const active = this.inFlightByChat.get(chatId);
    if (active && !active.controller.signal.aborted) {
      if (active.sourceId === targetSourceId && active.sourceHash === sourceMeta.hash) {
        const joined = await this.awaitWithSignal(active.promise, options.signal);
        if (joined.status !== 'skipped-prefilter') {
          return joined;
        }
      } else {
        active.controller.abort();
      }
    }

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
    this.inFlightByChat.set(chatId, {
      sourceId: targetSourceId,
      sourceHash: sourceMeta.hash,
      mode: 'manual',
      controller,
      promise: work,
    });
    const tracked = work
      .then(
        () => {},
        () => {}
      )
      .finally(() => {
        if (this.inFlightByChat.get(chatId)?.controller === controller) {
          this.inFlightByChat.delete(chatId);
          this.drainPendingAutoQueue(chatId);
        }
      });
    this.options.track(tracked);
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

    const runMeta = this.readSceneRunMetadata(
      source.runId,
      source.parentRevision,
      Boolean(source.isOpening)
    );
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

    const bot = this.store.product.stored('content', chat.botId);
    const defaultLocationId = isNativeWorkContent(bot) ? bot.work.defaultLocationId : undefined;
    const graph = readNarrativeGraph(this.store.db, chat.botId);
    const replayed = this.store.narrativeLedger.readReplayedState(chatId, source.id);
    const frame = this.store.narrativeLedger.peekTurnFrame(chatId, source.id);
    const history = this.store.history(source.id);

    // Gate EVERY extractor input through evaluateNarrativeVisibility('extractor'):
    // excludes author-only / private facts, open threads, private locations, omitted scenes,
    // and stale/empty restricted scene projections (fail-closed to omitted).
    const visible = evaluateNarrativeVisibility(
      graph,
      replayed.state,
      {
        audience: 'extractor',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: source.id,
      },
      history,
      frame.defaults.sceneOverrides,
      defaultLocationId
    );

    const projectedTarget = visible.history.find((entry) => entry.sourceId === source.id);
    if (!projectedTarget || projectedTarget.kind === 'omitted') {
      return {
        chatId,
        sourceId,
        status: 'skipped-omitted',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }
    const visibleSceneText =
      projectedTarget.kind === 'restricted' ? projectedTarget.visibleText : projectedTarget.text;

    const visibleEntityIds = new Set(visible.entities.map((entity) => entity.id));
    const extractorEntities: NarrativeExtractorEntity[] = visible.entities.map((entity) => ({
      id: entity.id,
      slug: entity.slug,
      kind: entity.kind,
      name: entity.name,
      aliases: entity.aliases,
    }));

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
      const holders = ep.holders
        .filter((holder) => visibleEntityIds.has(holder.holderEntityId))
        .map((holder) => ({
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
        sceneText: visibleSceneText,
        entities: visible.entities.map((entity) => ({
          id: entity.id,
          kind: entity.kind,
          name: entity.name,
          aliases: [...entity.aliases],
          archived: false,
        })),
        epistemicHints,
        openThreads: visible.openThreads,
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

    // Optional short tail of previous scene strictly from the visibility-projected history
    const projectedPrevious = source.parentRevision
      ? visible.history.find((entry) => entry.sourceId === source.parentRevision)
      : undefined;
    const previousSceneText =
      projectedPrevious?.kind === 'verbatim'
        ? projectedPrevious.text
        : projectedPrevious?.kind === 'restricted'
          ? projectedPrevious.visibleText
          : undefined;

    const prompt = buildNarrativeExtractionPrompt({
      sceneText: visibleSceneText,
      ...(previousSceneText ? { previousSceneText } : {}),
      entities: extractorEntities,
      epistemicHints,
      ...(visible.currentLocationId ? { activeLocationId: visible.currentLocationId } : {}),
      activeFacts: visible.facts,
      openThreads: visible.openThreads,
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

    if (signal.aborted) {
      if (mode === 'manual') {
        throw timeout.aborted
          ? new AppError(504, 'NARRATIVE_EXTRACT_TIMEOUT')
          : new AppError(408, 'NARRATIVE_EXTRACT_CANCELLED');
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

    // Re-check chat, source integrity, branch ancestry, and target visibility before persisting
    let latestChat: { headRevision: string | null };
    let latestSource: { id: string; hash: string; text: string };
    try {
      latestChat = this.store.chat(chatId);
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
    if (mode === 'auto') {
      const activeAncestry = new Set(
        this.store.historyMeta(latestChat.headRevision).map((entry) => entry.revision)
      );
      if (!activeAncestry.has(source.id)) {
        return {
          chatId,
          sourceId,
          status: 'no-candidates',
          events: [],
          rejectedCount: 0,
          duplicateCount: 0,
        };
      }
    }

    // Re-read current ledger & visibility state right before validation and persistence
    const latestReplayed = this.store.narrativeLedger.readReplayedState(chatId, source.id);
    const latestFrame = this.store.narrativeLedger.peekTurnFrame(chatId, source.id);
    const latestVisible = evaluateNarrativeVisibility(
      graph,
      latestReplayed.state,
      {
        audience: 'extractor',
        narration: 'limited',
        epistemicMode: 'strict',
        authorizedSecretIds: [],
        branchHead: source.id,
      },
      this.store.history(source.id),
      latestFrame.defaults.sceneOverrides,
      defaultLocationId
    );
    const latestProjectedTarget = latestVisible.history.find(
      (entry) => entry.sourceId === source.id
    );
    if (!latestProjectedTarget || latestProjectedTarget.kind === 'omitted') {
      return {
        chatId,
        sourceId,
        status: 'skipped-omitted',
        events: [],
        rejectedCount: 0,
        duplicateCount: 0,
      };
    }
    const latestVisibleSceneText =
      latestProjectedTarget.kind === 'restricted'
        ? latestProjectedTarget.visibleText
        : latestProjectedTarget.text;

    const latestSourceEvents = this.store.narrativeLedger.listSourceEvents(chatId, source.id);
    const staleEventIds = new Set(latestReplayed.state.staleAuthorEventIds);
    for (const ev of latestSourceEvents) {
      if (
        ev.status === 'proposed' &&
        ev.sourceId === source.id &&
        ev.sourceHash !== null &&
        ev.origin !== 'reanchored' &&
        ev.sourceHash !== latestSource.hash
      ) {
        staleEventIds.add(ev.id);
      }
    }
    const freshProposedOnBranch = [
      ...latestReplayed.state.proposedEvents,
      ...latestSourceEvents.filter((ev) => ev.status === 'proposed'),
    ].filter((ev) => !staleEventIds.has(ev.id));

    const validation = parseAndValidateExtractedCandidates(result.text, {
      sceneText: latestVisibleSceneText,
      entities: extractorEntities,
      epistemicHints,
      secretTruths,
      replayedState: latestReplayed.state,
      existingProposedEvents: freshProposedOnBranch,
    });

    if (validation.parseError && mode === 'manual') {
      throw new AppError(502, 'NARRATIVE_EXTRACT_FAILED');
    }

    const staleExtractedOnSource = latestSourceEvents.filter(
      (ev) => ev.status === 'proposed' && ev.origin === 'extracted' && staleEventIds.has(ev.id)
    );
    const removedStaleIds = new Set<string>();
    const savedEvents: NarrativeLedgerEvent[] = [];
    for (const proposal of validation.proposals) {
      if (signal.aborted) break;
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
        for (const staleEv of staleExtractedOnSource) {
          if (removedStaleIds.has(staleEv.id)) continue;
          if (staleEv.claimId === proposal.claimId || sameProposedCandidate(staleEv, proposal)) {
            try {
              this.store.narrativeLedger.deleteEvent(chatId, staleEv.id, {
                onlyIfProposed: true,
              });
              removedStaleIds.add(staleEv.id);
            } catch {
              // Ignore if already confirmed or deleted concurrently
            }
          }
        }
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
