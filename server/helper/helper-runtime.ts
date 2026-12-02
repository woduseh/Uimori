import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { autoRefusalRetryLimit } from '../../core/chat-settings.js';
import {
  contextBudgetForModel,
  estimateContextInput,
  estimateContextTokens,
} from '../../core/context-budget.js';
import {
  DEFAULT_HELPER_TASK_TIMEOUT_MINUTES,
  HELPER_TOOL_CALL_LIMIT,
  type HelperEditor,
  type HelperSelection,
} from '../../core/helper.js';
import type { HelperProviderRetry } from '../../core/helper-activity.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import type { OutlineTarget } from '../../core/outline.js';
import { isGeminiProtocol } from '../../core/product.js';
import { withNativeHostContext } from '../../core/provider-messages.js';
import type { RequestFileUpload } from '../../core/request-files.js';
import type { RequestImageUpload } from '../../core/request-images.js';
import { tokenizerInfo } from '../../core/text-tokens.js';
import type { Json, ProviderRequest } from '../../core/transport.js';
import type { ToolEvent } from '../../core/types.js';
import { AppError } from '../app-errors.js';
import { chatGenerationDefaults } from '../chat/chat-generation-defaults.js';
import { measureProviderRequest } from '../execution/main-request.js';
import type { MainHooks } from '../execution/model-runner.js';
import { readRequestImage } from '../execution/request-images.js';
import type { ResponseStreamStore } from '../execution/response-stream.js';
import type { CodexAgentExecutionOptions } from '../providers/codex-runtime.js';
import { record } from '../request-validation.js';
import type { Store } from '../store.js';
import type { HelperImageRead } from './agent-action-types.js';
import {
  enqueueHelperTask,
  enqueueHelperTaskWithAttachments,
  type HelperAttachmentAdmission,
  type HelperRequestOptions,
} from './helper-admission.js';
import {
  type HelperAssistantTurn,
  maybeCompactHelperContext,
  refusedTaskError,
  waitForProviderRetry,
  type WaitFn,
} from './helper-compaction.js';
import { helperContext, helperHistory, helperHistoryForContext } from './helper-context.js';
import {
  asJson,
  completedReadReferences,
  helperRead,
  type HelperReadReference,
} from './helper-read-shrinking.js';
import {
  buildHelperRequest,
  helperContract,
  helperWritingSnapshot,
  nativeHelperRequest,
  remainingHelperBudget,
} from './helper-request-builder.js';
import { recordedHelperExchanges } from './helper-resume.js';
import {
  executeHelperProvider,
  executeHelperToolCalls,
  type HelperProviderOptions,
} from './helper-turn-execution.js';
import { HelperWorkspace } from './helper-workspace.js';

export type { HelperServices } from './agent-action-types.js';
export type { HelperRequestOptions } from './helper-admission.js';
export { helperContract, helperWritingSnapshot };

type Options = HelperProviderOptions & {
  signal: AbortSignal;
  canStart?: () => boolean;
  track: (work: Promise<void>) => void;
  streams: ResponseStreamStore;
  owner: string;
  wait?: WaitFn;
};

const BOUND_CONTINUATION_PROTOCOLS = new Set([
  'openai-chat-v1',
  'openai-responses-v1',
  'vercel-chat-v1',
  'deepseek-chat-v1',
  'anthropic-messages-v1',
  'vertex-gemini-v1',
  'google-gemini-v1',
]);

export class HelperRuntime {
  readonly workspace: HelperWorkspace;
  private readonly controllers = new Map<string, AbortController>();
  readonly store: Store;
  readonly options: Options;

  constructor(store: Store, options: Options) {
    this.store = store;
    this.options = options;
    this.workspace = new HelperWorkspace(store);
  }

  enqueueWithAttachments(
    conversationId: string,
    requestKey: string,
    request: string,
    editor?: HelperEditor,
    selection?: HelperSelection,
    retryOf?: string,
    outlineTarget?: OutlineTarget,
    uploads: { images?: RequestImageUpload[]; files?: RequestFileUpload[] } = {},
    start = true,
    options: HelperRequestOptions = {}
  ) {
    return enqueueHelperTaskWithAttachments(
      this.store,
      this.workspace,
      () => this.pump(),
      conversationId,
      requestKey,
      request,
      editor,
      selection,
      retryOf,
      outlineTarget,
      uploads,
      start,
      options
    );
  }

  enqueue(
    conversationId: string,
    requestKey: string,
    request: string,
    editor?: HelperEditor,
    selection?: HelperSelection,
    retryOf?: string,
    outlineTarget?: OutlineTarget,
    start = true,
    admission?: HelperAttachmentAdmission,
    options: HelperRequestOptions = {}
  ) {
    return enqueueHelperTask(
      this.store,
      this.workspace,
      () => this.pump(),
      conversationId,
      requestKey,
      request,
      editor,
      selection,
      retryOf,
      outlineTarget,
      start,
      admission,
      options
    );
  }

  cancel(id: string) {
    const task = this.workspace.cancel(id);
    this.controllers.get(id)?.abort();
    this.pump();
    return task;
  }

  deleteConversation(id: string) {
    return this.store.transaction(() => {
      const workerActive = [...this.controllers.keys()].some((taskId) =>
        this.store.db
          .prepare('SELECT 1 FROM helper_tasks WHERE id=? AND conversation_id=?')
          .get(taskId, id)
      );
      if (workerActive) throw new AppError(409, 'HELPER_TASK_ACTIVE');
      return this.workspace.delete(id);
    });
  }

  pump() {
    if (
      this.options.signal.aborted ||
      this.options.canStart?.() === false ||
      this.controllers.size >= 2
    )
      return;
    if (
      Number(
        this.store.db.prepare("SELECT COUNT(*) AS n FROM helper_tasks WHERE status='running'").get()
          ?.n
      ) >= 2
    )
      return;
    const occupied = new Set(
      [...this.controllers.keys()].map(
        (taskId) =>
          this.store.db.prepare('SELECT conversation_id FROM helper_tasks WHERE id=?').get(taskId)
            ?.conversation_id
      )
    );
    const queued = this.store.db
      .prepare(
        "SELECT t.id,t.conversation_id FROM helper_tasks t WHERE t.status='queued' AND NOT EXISTS (SELECT 1 FROM helper_tasks running WHERE running.conversation_id=t.conversation_id AND running.status='running') ORDER BY t.rowid"
      )
      .all();
    for (const task of queued) {
      if (this.controllers.size >= 2) break;
      if (occupied.has(task.conversation_id)) continue;
      occupied.add(task.conversation_id);
      this.start(String(task.id));
    }
  }

  private start(id: string) {
    if (this.controllers.has(id) || this.options.signal.aborted) return;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.options.track(
      this.run(id, controller)
        .catch((error) => {
          const task = this.workspace.taskState(id);
          this.workspace.finish(
            id,
            this.options.owner,
            task.generation,
            'failed',
            '',
            error instanceof Error ? error.message : 'HELPER_START_FAILED'
          );
        })
        .finally(() => {
          this.controllers.delete(id);
          this.pump();
        })
    );
  }

  private async run(id: string, controller: AbortController) {
    const owner = this.options.owner;
    if (!this.workspace.start(id, owner)) return;
    const task = this.workspace.task(id),
      generation = task.generation;
    const ownMessage = this.store.db
      .prepare("SELECT id FROM helper_messages WHERE task_id=? AND role='user'")
      .get(id);
    const currentHistory = helperHistory(this.store, task.conversationId);
    task.snapshot.history = currentHistory.slice(
      0,
      currentHistory.findIndex((message) => message.id === ownMessage?.id)
    );
    task.snapshot.context = helperContext(this.store, task.conversationId, task.snapshot.history);
    const resumed =
      task.snapshot.resume && task.snapshot.retryOf
        ? recordedHelperExchanges(this.store.db, task.snapshot.retryOf)
        : undefined;
    if (task.snapshot.resume && !resumed) throw new Error('HELPER_RESUME_UNAVAILABLE');
    this.store.db
      .prepare('UPDATE helper_tasks SET snapshot=? WHERE id=?')
      .run(JSON.stringify(task.snapshot), id);

    const toolBudgetController = new AbortController();
    let toolBudgetError: Error | undefined;
    const timeLimit = AbortSignal.timeout(
      (task.snapshot.taskTimeoutMinutes ?? DEFAULT_HELPER_TASK_TIMEOUT_MINUTES) * 60_000
    );
    const signal = AbortSignal.any([
      controller.signal,
      this.options.signal,
      toolBudgetController.signal,
      timeLimit,
    ]);
    const timeLimitReached = () => timeLimit.aborted && signal.reason === timeLimit.reason;
    const scope = task.snapshot.scope;
    const writer = this.options.streams.createWriter({
      taskKind: 'helper',
      taskId: id,
      chatId: scope.kind === 'chat' ? scope.chatId : null,
      signal,
      isActive: () => this.workspace.active(id, owner, generation),
    });

    let segment = 0,
      helperCalls = 0,
      providerRetries = 0,
      refusalRetries = 0;
    let thoughtSummaries = isGeminiProtocol(task.snapshot.model.connection.protocol);
    let results: ToolEvent[] = [],
      opaqueState: Json | undefined;
    let segmentInput:
      | { input: Omit<ProviderRequest['input'], 'results'>; prompt: ProviderRequest['prompt'] }
      | undefined;
    let segmentAssistantTurns: HelperAssistantTurn[] = [];
    let providerPaused = false;
    const scopeChatId = scope.kind === 'chat' ? scope.chatId : undefined;
    let completedToolHistory: ToolEvent[] = resumed
      ? [...resumed.compacted.filter((event) => !helperRead(event)), ...resumed.current]
      : [];
    let completedReads: HelperReadReference[] = resumed
      ? completedReadReferences([], resumed.compacted, {
          scopeChatId,
          ...(resumed.hotCallIds !== undefined ? { forceHotCallIds: resumed.hotCallIds } : {}),
        })
      : [];
    const imageReads = new Map<string, HelperImageRead[]>();
    const withToolImages = (request: ProviderRequest): ProviderRequest => {
      const events = [
        ...(request.bootstrap ?? []),
        ...((request.input.results ?? []) as unknown as ToolEvent[]),
      ];
      const toolImages = events.flatMap((event) => {
        const reads = !event.denied ? imageReads.get(event.callId) : undefined;
        return reads?.length
          ? [{ callId: event.callId, images: reads.map((read) => read.image) }]
          : [];
      });
      return toolImages.length ? { ...request, toolImages } : request;
    };
    const callIds = new Set<string>(),
      readData = new Set<string>();
    let readRevision = 0,
      lastCompactedReadRevision = -1;
    let contextBase = task.snapshot.context ?? { activeRevision: 0, checkpoint: null };
    const selected = helperHistoryForContext(this.store, task.snapshot.history, contextBase);
    let history = selected.history;
    let previousSummary = selected.summary;

    const hooks = (purpose: string, executionSignal = signal): MainHooks => ({
      ...this.options,
      resolveImage: (image) => {
        for (const reads of imageReads.values()) {
          const read = reads.find((item) => item.image.input.hash === image.input.hash);
          if (read) return read.resolved;
        }
        return readRequestImage(this.store, image);
      },
      executeCodexAgent: undefined,
      signal: executionSignal,
      authorize: (connection) => this.store.product.authorize(connection),
      onInput: () => {},
      onToolEvent: (event) =>
        this.workspace.event(task.conversationId, id, 'tool.finished', {
          name: event.name,
          denied: event.denied,
        }),
      onAttemptStart: (wire) =>
        this.workspace.startAttempt(id, owner, generation, purpose, segment, wire),
      onAttemptFinish: (attempt, result) => this.workspace.finishAttempt(id, attempt, result),
      onResponseProgress: (progress) => writer.progress({ ...progress, segment }),
      onResponseThought: (thought) => writer.thought(thought),
    });

    const runToolBatch = (
      calls: Parameters<typeof executeHelperToolCalls>[0]['calls'],
      toolSignal = signal,
      queueMs = 0
    ) =>
      executeHelperToolCalls({
        store: this.store,
        workspace: this.workspace,
        options: this.options,
        task,
        calls,
        callIds,
        imageReads,
        toolBudgetController,
        onToolBudgetError: (err) => {
          toolBudgetError = err;
        },
        createContextHooks: (sig) => hooks('context', sig),
        toolSignal,
        queueMs,
      });

    try {
      for (;;) {
        const prepareStarted = performance.now();
        signal.throwIfAborted();
        this.workspace.assertActive(id, owner, generation);
        if (
          helperCalls >= task.snapshot.limits.helperCalls ||
          this.workspace.taskState(id).usage.modelCalls >= task.snapshot.limits.totalCalls
        )
          throw new Error('MODEL_CALL_BUDGET_EXHAUSTED');

        const target = task.snapshot.model,
          budget = contextBudgetForModel(target);
        const boundContinuation = BOUND_CONTINUATION_PROTOCOLS.has(target.connection.protocol);
        const instructions = this.workspace
          .instructions(id)
          .filter((item) => item.status === 'pending' || item.status === 'delivered');
        const requestText = [
          task.request,
          ...instructions.map((item) => `Additional user instruction:\n${item.text}`),
        ].join('\n\n');
        const estimateRequest = (value: ProviderRequest) =>
          target.connection.protocol === 'codex-app-server-v1'
            ? estimateContextTokens(nativeHelperRequest(value), value.contextBudget)
            : measureProviderRequest(value, target).estimatedInputTokens;

        let request = withToolImages(
          buildHelperRequest(
            this.store,
            this.workspace,
            task,
            history,
            previousSummary,
            results,
            opaqueState,
            completedToolHistory,
            completedReads,
            segment,
            helperCalls,
            requestText
          )
        );
        let finalCall = false;
        const continuationInput = () =>
          JSON.stringify({
            controls: remainingHelperBudget(this.workspace, task, helperCalls, finalCall),
            additionalUserInstructions: instructions
              .filter((item) => item.status === 'pending')
              .map((item) => item.text),
          });
        if (boundContinuation && opaqueState && segmentInput) {
          request.input = {
            ...structuredClone(segmentInput.input),
            ...(request.input.results !== undefined ? { results: request.input.results } : {}),
          };
          if (segmentInput.prompt !== undefined)
            request.prompt = structuredClone(segmentInput.prompt);
          else delete request.prompt;
          request.continuationInput = continuationInput();
        }
        let estimate = estimateRequest(request);
        let longContextTokenLimit: number | undefined;
        try {
          const storedModel = this.store.product.stored('model', target.id);
          const storedConnection = this.store.product.stored('connection', target.connectionId);
          longContextTokenLimit = resolveModelPricing(storedModel, storedConnection)?.longContext
            ?.aboveInputTokens;
        } catch {}

        const compacted = await maybeCompactHelperContext({
          store: this.store,
          workspace: this.workspace,
          task,
          owner,
          generation,
          signal,
          budget,
          providerPaused,
          readRevision,
          imageReads,
          scopeChatId,
          longContextTokenLimit,
          assistantTurns: segmentAssistantTurns,
          state: {
            history,
            previousSummary,
            contextBase,
            completedToolHistory,
            completedReads,
            results,
            segment,
            lastCompactedReadRevision,
            request,
            estimate,
          },
          buildCandidate: (next) =>
            withToolImages(
              buildHelperRequest(
                this.store,
                this.workspace,
                task,
                next.history,
                next.summary,
                [],
                undefined,
                next.completedToolHistory,
                next.completedReads,
                next.segment,
                helperCalls,
                requestText
              )
            ),
          estimateRequest,
          createContextHooks: () => hooks('context'),
          executeSummary: (ctxModel, ctxReq, ctxHooks) =>
            executeHelperProvider(
              this.store,
              this.workspace,
              this.options,
              null,
              ctxModel,
              ctxReq,
              ctxHooks
            ),
          wait: this.options.wait,
        });
        history = compacted.state.history;
        previousSummary = compacted.state.previousSummary;
        contextBase = compacted.state.contextBase;
        completedToolHistory = compacted.state.completedToolHistory;
        completedReads = compacted.state.completedReads;
        results = compacted.state.results;
        segment = compacted.state.segment;
        lastCompactedReadRevision = compacted.state.lastCompactedReadRevision;
        request = compacted.state.request;
        estimate = compacted.state.estimate;
        if (compacted.compacted) {
          opaqueState = undefined;
          segmentInput = undefined;
          segmentAssistantTurns = [];
        }
        const summaryElapsedMs = compacted.summaryElapsedMs;

        finalCall =
          helperCalls + 1 >= task.snapshot.limits.helperCalls ||
          this.workspace.taskState(id).usage.modelCalls + 1 >= task.snapshot.limits.totalCalls ||
          callIds.size >= HELPER_TOOL_CALL_LIMIT;
        if (boundContinuation && request.opaqueState) {
          request.continuationInput = continuationInput();
          if (
            finalCall &&
            request.stable.tools.length > 0 &&
            target.connection.protocol !== 'codex-app-server-v1'
          ) {
            request.toolChoice = 'none';
          }
        } else {
          request.input.controls = remainingHelperBudget(
            this.workspace,
            task,
            helperCalls,
            finalCall
          );
          if (finalCall && target.connection.protocol !== 'codex-app-server-v1') {
            request = { ...request, stable: { ...request.stable, tools: [] } };
          }
          request = withNativeHostContext(request);
          const { results: _results, ...frozenInput } = request.input;
          segmentInput = {
            input: structuredClone(frozenInput),
            prompt: structuredClone(request.prompt),
          };
        }

        const metrics = {
          segment,
          helperCall: helperCalls + 1,
          estimatedInputTokens: estimate,
          componentEstimates: {
            instructions: estimateContextTokens(request.stable.contract, budget),
            toolSchemas: estimateContextTokens(request.stable.tools, budget),
            history: estimateContextTokens(request.input.history ?? [], budget),
            source: estimateContextTokens(request.input.source ?? {}, budget),
            toolResults: estimateContextTokens(request.input.results ?? [], budget),
          },
          preparationMs: Math.round(performance.now() - prepareStarted - summaryElapsedMs),
          compactionMs: Math.round(summaryElapsedMs),
          estimator: budget.estimator,
          ...(budget.estimator === 'model-local-v1'
            ? {
                tokenizer: budget.tokenizer,
                tokenizerFallback: tokenizerInfo(budget.tokenizer).fallback,
              }
            : {}),
        };
        const helperHooks = hooks('helper');
        const startAttempt = helperHooks.onAttemptStart;
        helperHooks.onAttemptStart = async (wire) => {
          const attemptId = await startAttempt(wire);
          for (const instruction of instructions)
            if (instruction.status === 'pending')
              this.workspace.instructionStatus(id, instruction.id, 'delivered');
          const wireEstimate = estimateContextInput(wire.body, budget);
          this.workspace.event(task.conversationId, id, 'input.measured', {
            attemptId,
            ...metrics,
            estimatedInputTokens: wireEstimate.fileTokensUnknown
              ? null
              : (wire.requestContext?.estimatedInputTokens ?? wireEstimate.totalTokens),
            ...(wireEstimate.fileTokensUnknown
              ? {
                  knownInputTokens: wireEstimate.totalTokens,
                  unmeasuredFileCount: wireEstimate.unknownFileCount,
                }
              : {}),
            inputTokenLimit: budget.inputTokenLimit,
            execution:
              target.connection.protocol === 'codex-app-server-v1'
                ? 'codex-native'
                : 'provider-tool-loop',
          });
          return attemptId;
        };

        let nativeCalls = Promise.resolve();
        const nativeTool: CodexAgentExecutionOptions['onToolCall'] = (call, nativeSignal) => {
          const queuedAt = performance.now();
          const pending = nativeCalls.then(async () => {
            nativeSignal.throwIfAborted();
            signal.throwIfAborted();
            this.workspace.assertActive(id, owner, generation);
            const [event] = await runToolBatch(
              [
                {
                  id: call.callId,
                  name: call.name,
                  arguments: asJson(record(call.arguments)) as Record<string, Json>,
                },
              ],
              AbortSignal.any([signal, nativeSignal]),
              Math.round(performance.now() - queuedAt)
            );
            const images = imageReads.get(event!.callId)?.map((read) => read.resolved);
            imageReads.delete(event!.callId);
            return {
              success: !event!.denied && !event!.errorKind,
              text: JSON.stringify(event!.result),
              ...(images?.length ? { images } : {}),
            };
          });
          nativeCalls = pending.then(
            () => {},
            () => {}
          );
          return pending;
        };

        const result = await executeHelperProvider(
          this.store,
          this.workspace,
          this.options,
          task,
          target,
          thoughtSummaries ? { ...request, thoughtSummary: true } : request,
          helperHooks,
          nativeTool
        );
        writer.thought(null);
        signal.throwIfAborted();
        if (thoughtSummaries && result.status === 'error' && result.error?.code === 'HTTP_400') {
          thoughtSummaries = false;
          continue;
        }
        if (
          await waitForProviderRetry(
            result,
            target,
            providerRetries,
            signal,
            this.options.wait,
            (retry) => this.workspace.event(task.conversationId, id, 'provider.retry', retry)
          )
        ) {
          providerRetries++;
          continue;
        }
        providerRetries = 0;
        const refusalRetryLimit =
          result.status === 'refused' &&
          target.connection.protocol !== 'codex-app-server-v1' &&
          this.workspace.taskState(id).usage.modelCalls < task.snapshot.limits.totalCalls
            ? autoRefusalRetryLimit({}, chatGenerationDefaults(this.store.db))
            : 0;
        if (refusalRetries < refusalRetryLimit) {
          this.workspace.event(task.conversationId, id, 'provider.retry', {
            attempt: ++refusalRetries,
            attempts: refusalRetryLimit,
            delayMs: 0,
            code: refusedTaskError(result.refusal),
          } satisfies HelperProviderRetry);
          continue;
        }
        refusalRetries = 0;
        helperCalls++;
        if (
          target.connection.protocol === 'anthropic-messages-v1' &&
          request.webSearch === true &&
          result.status === 'partial' &&
          result.continuation === 'web-search-pause' &&
          !result.error &&
          result.opaqueState &&
          !result.toolCalls.length
        ) {
          opaqueState = result.opaqueState;
          providerPaused = true;
          continue;
        }
        providerPaused = false;
        if (result.status !== 'tool_calls') {
          writer.flush();
          const timedOut = result.status !== 'completed' && timeLimitReached();
          const status =
            result.status === 'completed'
              ? 'completed'
              : signal.aborted && !timedOut
                ? 'cancelled'
                : 'failed';
          this.workspace.finish(
            id,
            owner,
            generation,
            status,
            result.text,
            timedOut
              ? 'HELPER_TASK_TIMEOUT'
              : (result.error?.code ??
                  (result.status === 'refused' ? refusedTaskError(result.refusal) : result.refusal))
          );
          writer.finish(status);
          return;
        }
        if (finalCall)
          throw new Error(
            callIds.size >= HELPER_TOOL_CALL_LIMIT
              ? 'HELPER_TOOL_CALL_BUDGET_EXHAUSTED'
              : 'MODEL_CALL_BUDGET_EXHAUSTED'
          );
        opaqueState = result.opaqueState ?? undefined;
        if (result.text.trim() || result.toolCalls.length) {
          segmentAssistantTurns.push({
            helperCall: helperCalls,
            text: result.text.trim().slice(0, 2000),
            toolCalls: result.toolCalls.map((call) => call.name),
          });
        }
        const completed = await runToolBatch(result.toolCalls);
        const frozenCompleted = asJson(completed) as unknown as ToolEvent[];
        results.push(...frozenCompleted);
        for (const event of frozenCompleted) {
          if (!helperRead(event)) continue;
          const hash = createHash('sha256')
            .update(JSON.stringify([event.name, event.args, event.result]))
            .digest('hex');
          if (!readData.has(hash)) {
            readData.add(hash);
            readRevision++;
          }
        }
      }
    } catch (error) {
      writer.flush();
      const timedOut = !toolBudgetError && !this.options.signal.aborted && timeLimitReached();
      const status = toolBudgetError
        ? 'failed'
        : this.options.signal.aborted
          ? 'interrupted'
          : signal.aborted && !timedOut
            ? 'cancelled'
            : 'failed';
      this.workspace.finish(
        id,
        owner,
        generation,
        status,
        '',
        toolBudgetError?.message ??
          (timedOut
            ? 'HELPER_TASK_TIMEOUT'
            : error instanceof Error
              ? error.message
              : 'HELPER_FAILED')
      );
      writer.finish(status);
    }
  }
}
