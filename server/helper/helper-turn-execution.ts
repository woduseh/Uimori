import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  HELPER_TOOL_CALL_GRACE,
  HELPER_TOOL_CALL_LIMIT,
  type HelperTask,
} from '../../core/helper.js';
import { helperActivityTarget } from '../../core/helper-activity.js';
import { boundedWebSearch, helperWebSearchCapability } from '../../core/helper-web-search.js';
import type { ModelSnapshot } from '../../core/product.js';
import { executeTool } from '../../core/provider.js';
import { imageInputSupported } from '../../core/provider-image-reference.js';
import { countTextTokens, textTokenExcerpt } from '../../core/text-tokens.js';
import {
  executeProvider,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
  transportConnection,
} from '../../core/transport.js';
import type { ToolEvent } from '../../core/types.js';
import { HelperToolError } from '../app-errors.js';
import { reportUnexpectedFailure } from '../unexpected-failure.js';
import type { MainHooks } from '../execution/model-runner.js';
import { readRequestFile } from '../execution/request-files.js';
import { readRequestImage } from '../execution/request-images.js';
import type {
  CodexAgentExecutionOptions,
  CodexRuntimeService,
} from '../providers/codex-runtime.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import { fields, record, text } from '../request-validation.js';
import type { Store } from '../store.js';
import type { HelperActionContext, HelperImageRead, HelperServices } from './agent-action-types.js';
import {
  agentToolTraits,
  executeAgentTool,
  findAgentTool,
  findAgentToolSpec,
  parseToolArgs,
} from './agent-tools.js';
import { helperConfirmationGate } from './helper-confirmations.js';
import { helperArgumentDiagnostic, helperResultDiagnostic } from './helper-diagnostics.js';
import { createHelperBatchReadFit, type HelperReadFit } from './helper-read-fit.js';
import {
  fitsHelperRead,
  helperRead,
  helperToolEvent,
  smallerHelperRead,
} from './helper-read-shrinking.js';
import {
  FINAL_CALL_GUIDANCE,
  helperWritingSnapshot,
  nativeHelperRequest,
} from './helper-request-builder.js';
import { recordHelperTaskResult } from './helper-task-results.js';
import { helperToolError } from './helper-tool-error.js';
import { geminiHelperSearchRequest } from './helper-web-search-tool.js';
import { helperCallOperationId, type HelperWorkspace } from './helper-workspace.js';

const SEQUENTIAL_READS = new Set(['helper_ask']);

export type HelperProviderOptions = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
> & {
  executeCodexAgent?: CodexRuntimeService['executeAgent'];
  services?: HelperServices;
  testMode?: boolean;
};

export async function executeHelperProvider(
  store: Store,
  workspace: HelperWorkspace,
  options: HelperProviderOptions,
  task: HelperTask | null,
  target: ModelSnapshot,
  request: ProviderRequest,
  hooks: MainHooks,
  onToolCall?: CodexAgentExecutionOptions['onToolCall'],
  onSteerReady?: CodexAgentExecutionOptions['onSteerReady']
): Promise<ProviderResult> {
  let attempt: string | undefined;
  const execution: ProviderExecutionOptions = {
    ...options,
    resolveImage: hooks.resolveImage ?? ((image) => readRequestImage(store, image)),
    resolveFile: (file) => readRequestFile(store, file),
    signal: hooks.signal,
    timeoutMs: target.timeoutMs,
    beforeTurn: () => store.product.authorize(target.connection),
    onWire: async (wire) => {
      attempt = await hooks.onAttemptStart(wire);
    },
    onProgress:
      request.role === 'helper'
        ? async (progress) => {
            if (attempt)
              await hooks.onResponseProgress?.({ ...progress, attemptId: attempt, segment: 0 });
          }
        : undefined,
    onThought:
      request.role === 'helper' ? (thought) => hooks.onResponseThought?.(thought) : undefined,
  };
  const native = !!task && onToolCall && target.connection.protocol === 'codex-app-server-v1';
  if (native && !options.executeCodexAgent) throw new Error('CODEX_NATIVE_UNAVAILABLE');
  try {
    const result = await (native
      ? options.executeCodexAgent!(
          transportConnection(target.connection),
          nativeHelperRequest(request),
          {
            ...execution,
            onToolCall,
            onSteerReady,
            onCommentary: (commentary) => {
              hooks.signal.throwIfAborted();
              workspace.assertRunning(task.id);
              workspace.event(task.conversationId, task.id, 'progress', { text: commentary });
            },
          }
        )
      : executeProvider(transportConnection(target.connection), request, execution));
    const completedAttempt = attempt;
    attempt = undefined;
    if (completedAttempt) await hooks.onAttemptFinish(completedAttempt, result);
    return result;
  } catch (error) {
    if (attempt) {
      try {
        await hooks.onAttemptFinish(attempt, uncertainAttemptResult(hooks.signal.aborted));
      } catch (finishError) {
        reportUnexpectedFailure('uncertain-attempt-finish', finishError);
      }
    }
    throw error;
  }
}

function targetTask(
  store: Store,
  task: HelperTask,
  args: Record<string, unknown>,
  writing: boolean
): HelperTask {
  const chatId = text(args.chatId, 'chat ID', 100);
  store.chat(chatId);
  return {
    ...task,
    snapshot: {
      ...task.snapshot,
      scope: { kind: 'chat', chatId },
      writing: writing ? helperWritingSnapshot(store, chatId) : undefined,
    },
  };
}

async function runSeparateWebSearch(
  store: Store,
  workspace: HelperWorkspace,
  options: HelperProviderOptions,
  task: HelperTask,
  args: Record<string, unknown>,
  hooks: MainHooks,
  reserveModelCall?: () => (() => void) | null
) {
  const target = task.snapshot.model;
  if (helperWebSearchCapability(target.connection.protocol, target.modelId).mode !== 'separate')
    throw new HelperToolError(400, 'HELPER_WEB_SEARCH_UNAVAILABLE');
  fields(args, ['query']);
  const query = text(args.query, 'web search query', Infinity).trim();
  if (!query) throw new HelperToolError(400, 'WEB_SEARCH_QUERY_REQUIRED');
  let releaseReservation: (() => void) | undefined;
  if (reserveModelCall) {
    const release = reserveModelCall();
    if (!release) throw new HelperToolError(429, 'MODEL_CALL_BUDGET_EXHAUSTED');
    releaseReservation = release;
  } else if (workspace.taskState(task.id).usage.modelCalls >= task.snapshot.limits.totalCalls) {
    throw new HelperToolError(429, 'MODEL_CALL_BUDGET_EXHAUSTED');
  }
  let result: ProviderResult;
  try {
    result = await executeHelperProvider(
      store,
      workspace,
      options,
      task,
      target,
      geminiHelperSearchRequest(target, query),
      {
        ...hooks,
        onAttemptStart: async (wire) => {
          const attemptId = await hooks.onAttemptStart(wire);
          releaseReservation?.();
          return attemptId;
        },
        onResponseProgress: undefined,
        onResponseThought: undefined,
      }
    );
  } finally {
    releaseReservation?.();
  }
  hooks.signal.throwIfAborted();
  workspace.assertRunning(task.id);
  if (result.status !== 'completed')
    return { performed: false, sources: [], error: result.error?.code ?? result.status };
  const searched = result.webSearch ? boundedWebSearch(result.webSearch) : undefined;
  if (!searched?.performed || !searched.sources.length)
    return {
      performed: searched?.performed === true,
      sources: searched?.sources ?? [],
      guidance:
        'No verifiable grounded sources were returned. Do not claim the search verified anything.',
    };
  return {
    performed: true,
    sources: searched.sources,
    ...(searched.queries?.length ? { queries: searched.queries } : {}),
    answer: textTokenExcerpt(result.text, 12_000).text,
  };
}

function createHelperActionContext(params: {
  store: Store;
  workspace: HelperWorkspace;
  options: HelperProviderOptions;
  task: HelperTask;
  hooks: MainHooks;
  operationId: string;
  readFit: HelperReadFit;
  collectImage: (read: HelperImageRead) => void;
}): HelperActionContext {
  const { store, workspace, options, task, hooks, operationId, readFit, collectImage } = params;
  const receiptId = `${task.id}:${operationId}`;
  const scope = task.snapshot.scope;
  const scopedChatId = scope.kind === 'chat' ? scope.chatId : null;
  const receiptInput = (toolName: string, rawArgs: Record<string, unknown>, chatId?: string) =>
    chatId !== undefined
      ? { name: toolName, args: rawArgs, chatId }
      : { name: toolName, args: rawArgs };

  return {
    mode: 'helper',
    store,
    workspace,
    task,
    hooks,
    signal: hooks.signal,
    operationId,
    receiptId,
    readFit,
    schedulePlacement: true,
    testMode: options.testMode === true,
    services: options.services,
    effects: {
      chatChanged: (chatId) => options.services?.chatChanged?.(chatId),
      chatDeleted: (chatId) => options.services?.chatDeleted?.(chatId),
      sceneChanged: (sourceId) => options.services?.sceneUpdated?.(sourceId),
      chatCreated: (chatId, autoTitle) => options.services?.chatCreated?.(chatId, autoTitle),
      storyStarted: (work) => options.services?.story?.started(work),
      illustrationsUpdated: (chatId, queued) =>
        options.services?.illustrationsUpdated?.(chatId, queued),
      emitEvent: (kind, data) => workspace.event(task.conversationId, task.id, kind, data),
      recordResult: (result) => recordHelperTaskResult(workspace, task, result),
    },
    requireChatId: () => {
      if (!scopedChatId) throw new HelperToolError(400, 'CHAT_SCOPE_REQUIRED');
      return scopedChatId;
    },
    optionalChatId: (args) =>
      args.chatId === undefined ? (scopedChatId ?? undefined) : text(args.chatId, 'chat ID', 100),
    assertImageInputSupported: () => {
      const model = task.snapshot.model;
      if (imageInputSupported(model.connection.protocol, model.modelId) === false)
        throw new HelperToolError(400, 'IMAGE_INPUT_UNSUPPORTED_MODEL');
    },
    deliverImage: (read) => {
      workspace.assertRunning(task.id);
      collectImage(read);
      return read.result;
    },
    runMutation: (toolName, rawArgs, chatId, apply) => {
      workspace.assertRunning(task.id);
      return workspace.operation(
        task.id,
        receiptId,
        receiptInput(toolName, rawArgs, chatId),
        apply
      );
    },
    replayResult: (toolName, rawArgs, chatId) =>
      workspace.operationResult(task.id, receiptId, receiptInput(toolName, rawArgs, chatId)),
  };
}

export async function invokeHelperOperation(params: {
  store: Store;
  workspace: HelperWorkspace;
  options: HelperProviderOptions;
  task: HelperTask;
  name: string;
  args: Record<string, unknown>;
  hooks: MainHooks;
  operationId: string;
  collectImage: (read: HelperImageRead) => void;
  readFit: HelperReadFit;
  reserveModelCall?: () => (() => void) | null;
}): Promise<{ result: unknown; denied?: boolean; errorKind?: ToolEvent['errorKind'] }> {
  const {
    store,
    workspace,
    options,
    task,
    name,
    args,
    hooks,
    operationId,
    collectImage,
    readFit,
    reserveModelCall,
  } = params;
  hooks.signal.throwIfAborted();
  workspace.assertRunning(task.id);
  const tool = findAgentTool(name);
  const validatedArgs = tool ? (parseToolArgs(tool.schema, args) as Record<string, unknown>) : args;
  const traits = agentToolTraits(name, validatedArgs);
  if (task.snapshot.outline?.target.purpose === 'review' && !traits.reviewAllowed)
    throw new HelperToolError(403, 'OUTLINE_REVIEW_READ_ONLY');
  const targeted =
    traits.chatScoped && validatedArgs.chatId !== undefined
      ? targetTask(store, task, validatedArgs, traits.writing)
      : task;
  const confirmation = helperConfirmationGate(
    store,
    workspace,
    targeted,
    name,
    validatedArgs,
    `${task.id}:${operationId}`
  );
  if (confirmation) return { result: confirmation, denied: true };

  if (targeted.snapshot.writing && traits.writingRead) {
    const { chatId: _chatId, ...readArgs } = validatedArgs;
    const read = executeTool(
      targeted.snapshot.writing,
      { callId: operationId, name, args: readArgs },
      hooks.signal
    );
    return { result: read.result, denied: read.denied, errorKind: read.errorKind };
  }
  if (traits.writingRead) {
    throw new HelperToolError(
      400,
      'CHAT_SCOPE_REQUIRED',
      'This operation reads one chat and this conversation has none selected. Pass chatId in its arguments.'
    );
  }
  if (name === 'web_search') {
    const result = await runSeparateWebSearch(
      store,
      workspace,
      options,
      targeted,
      validatedArgs,
      hooks,
      reserveModelCall
    );
    return { result };
  }

  const ctx = createHelperActionContext({
    store,
    workspace,
    options,
    task: targeted,
    hooks,
    operationId,
    readFit,
    collectImage,
  });
  const result = await executeAgentTool(name, args, ctx, tool ? validatedArgs : undefined);
  const denied =
    name === 'outline_manage' &&
    validatedArgs.action === 'read' &&
    !!result &&
    typeof result === 'object' &&
    'error' in result;
  return { result, ...(denied ? { denied: true, errorKind: 'recoverable' as const } : {}) };
}

export async function executeHelperToolCalls(params: {
  store: Store;
  workspace: HelperWorkspace;
  options: HelperProviderOptions;
  task: HelperTask;
  calls: ProviderResult['toolCalls'];
  callIds: Set<string>;
  imageReads: Map<string, HelperImageRead[]>;
  toolBudgetController: AbortController;
  onToolBudgetError: (error: Error) => void;
  createContextHooks: (signal: AbortSignal) => MainHooks;
  toolSignal: AbortSignal;
  queueMs?: number;
}): Promise<ToolEvent[]> {
  const {
    store,
    workspace,
    options,
    task,
    calls,
    callIds,
    imageReads,
    toolBudgetController,
    onToolBudgetError,
    createContextHooks,
    toolSignal,
    queueMs = 0,
  } = params;
  const id = task.id;
  const returned: ToolEvent[] = [];
  if (callIds.size + calls.length > HELPER_TOOL_CALL_LIMIT + HELPER_TOOL_CALL_GRACE) {
    const err = new Error('HELPER_TOOL_CALL_BUDGET_EXHAUSTED');
    onToolBudgetError(err);
    toolBudgetController.abort(err);
    throw err;
  }
  const overBudget = new Set(
    calls.slice(Math.max(0, HELPER_TOOL_CALL_LIMIT - callIds.size)).map((call) => call.id)
  );
  for (const call of calls) {
    if (callIds.has(call.id)) throw new Error('DUPLICATE_TOOL_ID');
    callIds.add(call.id);
  }
  const readBudget = contextBudgetForModel(task.snapshot.model);
  const batchReadFit = createHelperBatchReadFit(readBudget);
  let reservedModelCalls = 0;
  const reserveModelCall = () => {
    if (
      workspace.taskState(task.id).usage.modelCalls + reservedModelCalls >=
      task.snapshot.limits.totalCalls
    )
      return null;
    reservedModelCalls++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        reservedModelCalls--;
      }
    };
  };
  const executeCall = async (
    wireCall: ProviderResult['toolCalls'][number],
    pendingInGroup?: () => number
  ) => {
    toolSignal.throwIfAborted();
    const args = helperArgumentDiagnostic(wireCall.arguments);
    const startedAt = new Date().toISOString();
    const callArgs = wireCall.arguments;
    const target = helperActivityTarget(callArgs);
    workspace.event(task.conversationId, id, 'tool.started', {
      callId: wireCall.id,
      name: wireCall.name,
      ...(target && { target }),
      ...(typeof callArgs.chatId === 'string' && { chatId: callArgs.chatId }),
      startedAt,
      queueMs,
      ...args,
    });
    const toolStarted = performance.now();
    const collected: HelperImageRead[] = [];
    const collectImage = (read: HelperImageRead) => {
      toolSignal.throwIfAborted();
      collected.push(read);
    };
    const call = wireCall;
    toolSignal.throwIfAborted();
    if (overBudget.has(wireCall.id))
      return {
        wireCall,
        call,
        output: {
          error: 'HELPER_TOOL_CALL_BUDGET_EXHAUSTED',
          guidance: `This tool was not run: this task used its ${HELPER_TOOL_CALL_LIMIT} tool calls. Do not call more tools. ${FINAL_CALL_GUIDANCE}`,
        },
        denied: true,
        errorKind: 'recoverable' as const,
        elapsedMs: 0,
        finishedAt: new Date().toISOString(),
      };
    if (
      task.snapshot.model.connection.protocol !== 'codex-app-server-v1' &&
      workspace.instructions(id).some((item) => item.status === 'pending')
    )
      return {
        wireCall,
        call,
        output: {
          error: 'USER_INSTRUCTION_UPDATED',
          guidance: 'This tool was not run. Reconsider it using the additional user instruction.',
        },
        denied: true,
        errorKind: 'recoverable' as const,
        elapsedMs: 0,
        finishedAt: new Date().toISOString(),
      };
    let output: unknown,
      denied = false,
      errorKind: ToolEvent['errorKind'],
      fatalError: unknown;
    const {
      fit: callReadFit,
      commit: commitReadFit,
      release: releaseReadFit,
    } = batchReadFit.callFit(pendingInGroup);
    try {
      const execution = await invokeHelperOperation({
        store,
        workspace,
        options,
        task,
        name: call.name,
        args: record(call.arguments),
        hooks: createContextHooks(toolSignal),
        operationId: helperCallOperationId(task.id, wireCall.id),
        collectImage,
        readFit: (result) => callReadFit(helperToolEvent(wireCall, result, false)),
        reserveModelCall,
      });
      output = execution.result;
      denied = execution.denied ?? false;
      errorKind = execution.errorKind;
      if (!denied && !errorKind) {
        const readEvent = helperToolEvent(wireCall, output, false);
        if (helperRead(readEvent)) commitReadFit(readEvent);
        if (collected.length) imageReads.set(wireCall.id, collected);
      }
    } catch (error) {
      toolSignal.throwIfAborted();
      denied = true;
      const readOnly = helperRead({
        callId: call.id,
        name: call.name,
        args: call.arguments,
        result: null,
        denied: false,
      });
      output = helperToolError(error, readOnly, call.name);
      if ((output as { recoverable: boolean }).recoverable) errorKind = 'recoverable';
      if (!readOnly && (output as { outcome: string }).outcome === 'unknown') fatalError = error;
    } finally {
      releaseReadFit();
    }
    return {
      wireCall,
      call,
      output,
      denied,
      errorKind,
      fatalError,
      elapsedMs: Math.round(performance.now() - toolStarted),
      finishedAt: new Date().toISOString(),
    };
  };
  const isDataRead = (call: ProviderResult['toolCalls'][number]) => {
    const spec = findAgentToolSpec(call.name);
    if (spec?.returnsImage?.(call.arguments)) return false;
    return !SEQUENTIAL_READS.has(call.name) && agentToolTraits(call.name, call.arguments).readOnly;
  };
  const readConcurrency = Math.min(4, availableParallelism());
  for (let index = 0; index < calls.length; ) {
    const group = [calls[index++]!];
    while (isDataRead(group[0]!) && index < calls.length && isDataRead(calls[index]!))
      group.push(calls[index++]!);
    const completed: Awaited<ReturnType<typeof executeCall>>[] = [];
    let next = 0;
    let remainingInGroup = isDataRead(group[0]!) ? group.length : 1;
    const workers = await Promise.allSettled(
      Array.from({ length: Math.min(readConcurrency, group.length) }, async () => {
        while (next < group.length) {
          toolSignal.throwIfAborted();
          const position = next++;
          try {
            completed[position] = await executeCall(group[position]!, () => remainingInGroup);
          } finally {
            remainingInGroup = Math.max(0, remainingInGroup - 1);
          }
        }
      })
    );
    const failed = workers.find((worker) => worker.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    for (const completion of completed) {
      const preparationStarted = performance.now();
      const { wireCall, call, fatalError, elapsedMs, finishedAt } = completion;
      let { output, denied, errorKind } = completion;
      const originalDiagnostics = helperResultDiagnostic(call.name, output);
      const event = helperToolEvent(wireCall, output, denied, errorKind);
      const originalResultChars = JSON.stringify(event.result).length;
      if (helperRead(event)) {
        if (!fitsHelperRead(call.name, event, readBudget)) {
          const providedTokens = countTextTokens(JSON.stringify(event));
          const args = record(call.arguments);
          const nextRead = smallerHelperRead(
            call.name,
            args,
            typeof args.chatId === 'string'
              ? args.chatId
              : task.snapshot.scope.kind === 'chat'
                ? task.snapshot.scope.chatId
                : undefined
          );
          event.result = {
            error: 'HELPER_READ_TOO_LARGE',
            returned: false,
            originalResultChars,
            originalResultTokens: providedTokens,
            guidance:
              'This result exceeded the model input budget and was not supplied. Retry with a narrower path, smaller limit/textLimit, or use nextRead.',
            nextRead,
          };
          event.denied = denied = true;
          event.errorKind = errorKind = 'recoverable';
          output = event.result;
        }
      }
      if (event.denied || event.errorKind) imageReads.delete(wireCall.id);
      returned.push(event);
      workspace.event(task.conversationId, id, 'tool.finished', {
        callId: wireCall.id,
        name: call.name,
        denied,
        result: output,
        ...originalDiagnostics,
        ...helperResultDiagnostic(call.name, output),
        originalResultChars,
        providedResultChars: JSON.stringify(output).length,
        elapsedMs: elapsedMs + Math.round(performance.now() - preparationStarted),
        finishedAt,
        queueMs,
        ...(errorKind ? { errorKind } : {}),
      });
      if (fatalError) throw fatalError;
    }
  }
  return returned;
}
