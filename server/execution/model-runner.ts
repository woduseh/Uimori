import { buildCodexNativeRequest } from '../../core/codex-protocol.js';
import { isSemanticProviderPrompt } from '../../core/provider-prompt.js';
import {
  appendSemanticTurnDirective,
  SEMANTIC_LAST_CALL_BLOCK_ID,
} from '../../core/semantic-prompt-ir.js';
import { ProviderContractError, type ProviderExecutionOptions } from '../../core/transport.js';
import type { CodexAgentExecutionOptions } from '../providers/codex-runtime.js';
import { toolCorrectionOutcome, toolResultChars } from '../../core/tool-outcome.js';
import { estimateContextTokens, MIN_INPUT_TOKEN_LIMIT } from '../../core/context-budget.js';
import { tokenizerInfo } from '../../core/text-tokens.js';
import { WEB_SEARCH_TOOL_NAME } from '../../core/read-tools.js';
import {
  executeTool,
  KNOWLEDGE_READ_TOKENS,
  KNOWLEDGE_READ_MAX_TOKENS,
} from '../../core/writer-tools.js';
import {
  precheckMainWebSearchAction,
  runMainWebSearchSubcall,
  type MainWebSearchResult,
} from './main-web-search.js';
import { executeFixtureMain, type FixtureGeneration } from '../../core/fixture-provider.js';
import { isGeminiProtocol, type Connection } from '../../core/product.js';
import { formatProviderErrorCode } from '../../core/provider-fetch.js';
import {
  executeProvider,
  type Json,
  type ProviderResult,
  type WireRecord,
  type ProviderProgress,
  type ProviderRequest,
  transportConnection,
} from '../../core/transport.js';
import type {
  ModelInput,
  RunSnapshot,
  ToolEvent,
  ToolEventTiming,
  Usage,
} from '../../core/types.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { attachMainHostContext } from './main-host-context.js';
import {
  buildMainProviderRequest,
  measureProviderRequest,
  storySubmissionEnabled,
  STORY_SUBMIT_MAX_CHARS,
} from './main-request.js';
import { compactableRead, compactToolReads } from '../story/context-tool-compaction.js';
import { requestLore } from './request-lore.js';
import type { MainContextParts, WriterUsage } from '../../core/scene-usage.js';
import { continuedContextParts, mainContextParts } from '../story/context-parts.js';
import { requestReceipt, writerToolUsage } from './request-receipt.js';
import { finishUncertainAttempt, uncertainAttemptResult } from '../providers/usage-accounting.js';
import {
  extractTrailingNarrativeWriteback,
  parseWriterWritebackArg,
  type WriterWritebackSubmission,
} from '../../core/writer-writeback.js';
import { contextFailureCode } from '../story/context-failure.js';

export type MainResult = {
  status: 'completed' | 'refused' | 'partial' | 'error' | 'cancelled';
  text: string;
  error: string | null;
  usage: Usage;
  writeback?: WriterWritebackSubmission;
};
export type MainHooks = {
  fixture?: FixtureGeneration;
  retry?: boolean;
  prepareRequest?: (request: ProviderRequest, usage: Usage) => Promise<ProviderRequest>;
  initialUsage?: Usage;
  reserveCalls?: number;
  peekRecordedBatch?: import('../../core/transport.js').ProviderExecutionOptions['peekRecordedBatch'];
  executeBatch?: import('../../core/transport.js').ProviderExecutionOptions['executeBatch'];
  executeCodex?: import('../../core/transport.js').ProviderExecutionOptions['executeCodex'];
  executeCodexAgent?: import('../providers/codex-runtime.js').CodexRuntimeService['executeAgent'];
  resolveCredential?: import('../../core/transport.js').ProviderExecutionOptions['resolveCredential'];
  resolveImage?: import('../../core/transport.js').ProviderExecutionOptions['resolveImage'];
  signal: AbortSignal;
  onInput: (input: ModelInput) => void | Promise<void>;
  onToolStart?: (
    event: Pick<ToolEvent, 'callId' | 'name' | 'args'> & { attemptId?: string }
  ) => void | Promise<void>;
  onToolEvent: (event: ToolEvent, timing?: ToolEventTiming) => void | Promise<void>;
  onToolDiagnostic?: (event: ToolEvent, timing?: ToolEventTiming) => void | Promise<void>;
  replayToolEvents?: readonly ToolEvent[];
  timeoutMs?: number;
  authorize: (connection: Connection) => Connection | Promise<Connection>;
  onAttemptStart: (request: WireRecord, resumeAttemptId?: string) => string | Promise<string>;
  onAttemptFinish: (id: string, result: ProviderResult) => void | Promise<void>;
  cancelRemoteOnAbort?: () => boolean;
  onPhaseSpan?: (phase: 'preflightTokenize', elapsedMs: number) => void;
  onResponseProgress?: (
    progress: ProviderProgress & { attemptId: string; segment: number }
  ) => void | Promise<void>;
  onResponseThought?: (text: string | null) => void;
};

export class ModelRunError extends Error {
  readonly usage: Usage;
  constructor(cause: unknown, usage: Usage) {
    super('MODEL_EXECUTION_FAILED', { cause });
    this.usage = usage;
    this.name = 'ModelRunError';
  }
}

function addUsage(total: Usage, result: ProviderResult) {
  for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const) {
    total[key] =
      total[key] === null || result.usage[key] === null ? null : total[key] + result.usage[key];
  }
}

export async function runMain(snapshot: RunSnapshot, hooks: MainHooks): Promise<MainResult> {
  const fixed = attachMainHostContext(structuredClone(snapshot));
  if (hooks.reserveCalls) fixed.settings.maxCalls -= hooks.reserveCalls;
  const target = fixed.profile?.models.main;
  if (!target) {
    const result = await executeFixtureMain(fixed, hooks, hooks.fixture);
    return { status: 'completed', ...result, error: null };
  }
  let completedToolHistory: ToolEvent[] = [];
  let lastUnhelpfulRead: string | undefined;
  const results: ToolEvent[] = [];
  let precedingTools: WriterUsage['tools'];
  const maxCalls = fixed.settings.maxCalls;
  let mainCalls = 0;
  const completedCallIds = new Set<string>();
  const usage: Usage = structuredClone(
    hooks.initialUsage ?? { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  );
  let opaqueState: Json | undefined;
  let continuationPrompt: ProviderRequest['prompt'];
  let firstContextParts: MainContextParts | undefined;
  let readHeadroomTokens = 0;
  const readTokens = (event: ToolEvent) => estimateContextTokens(event, fixed.contextPlan?.budget);
  const executeMainTool = async (
    action: Parameters<typeof executeTool>[1],
    offered: readonly string[],
    signal: AbortSignal = hooks.signal
  ) => {
    let event = executeTool(fixed, action, signal, 'main', undefined, offered);
    const hasTruncatedRead = (ev: ToolEvent) => {
      const data = ev.result as {
        nextIndex?: number | null;
        items?: { denied?: boolean; read?: { nextOffset?: number | null } }[];
      };
      return (
        (data?.nextIndex !== undefined && data.nextIndex !== null) ||
        Boolean(data?.items?.some((item) => !item.denied && item.read?.nextOffset != null))
      );
    };
    const canExpandKnowledgeRead =
      !event.denied &&
      action.name === 'knowledge.read' &&
      Array.isArray(action.args.ids) &&
      action.args.ids.length >= 1 &&
      (action.args.ids.length > 1 ||
        Number(action.args.tokenLimit) > KNOWLEDGE_READ_TOKENS ||
        (action.args.tokenLimit === undefined && hasTruncatedRead(event))) &&
      fixed.contextPlan !== undefined &&
      fixed.contextPlan.budget.inputTokenLimit > MIN_INPUT_TOKEN_LIMIT &&
      readTokens(event) < readHeadroomTokens;
    if (canExpandKnowledgeRead) {
      const tokenizer =
        fixed.contextPlan && 'tokenizer' in fixed.contextPlan.budget
          ? fixed.contextPlan.budget.tokenizer
          : 'openai-o200k';
      const largest = executeTool(
        fixed,
        action,
        signal,
        'main',
        { tokens: KNOWLEDGE_READ_MAX_TOKENS, tokenizer },
        offered
      );
      if (readTokens(largest) <= readHeadroomTokens) return largest;
      let low = KNOWLEDGE_READ_TOKENS;
      let high = KNOWLEDGE_READ_MAX_TOKENS;
      while (low < high) {
        const tokens = Math.ceil((low + high) / 2);
        const candidate = executeTool(
          fixed,
          action,
          signal,
          'main',
          { tokens, tokenizer },
          offered
        );
        if (readTokens(candidate) <= readHeadroomTokens) {
          low = tokens;
          event = candidate;
        } else high = tokens - 1;
      }
    }
    return event;
  };
  const fail = (
    error: string,
    text = '',
    status: MainResult['status'] = hooks.signal.aborted ? 'cancelled' : text ? 'partial' : 'error'
  ): MainResult => ({ status, error, text, usage });
  const replayEvents = new Map<string, ToolEvent>();
  let replayInvalid = false;
  for (const event of hooks.replayToolEvents ?? []) {
    const key = JSON.stringify([event.callId, event.name]);
    if (replayEvents.has(key)) replayInvalid = true;
    replayEvents.set(key, structuredClone(event));
  }
  const takeReplay = (callId: string, name: string) => {
    const key = JSON.stringify([callId, name]);
    const event = replayEvents.get(key);
    if (event) replayEvents.delete(key);
    return event ? structuredClone(event) : undefined;
  };
  const persistOrReplay = async (
    expected: ToolEvent,
    timing?: ToolEventTiming
  ): Promise<boolean> => {
    const saved = takeReplay(expected.callId, expected.name);
    if (!saved) {
      await hooks.onToolEvent(structuredClone(expected), timing);
      return true;
    }
    return isDeepStrictEqual(saved, expected);
  };
  if (replayInvalid) return fail('BATCH_RECOVERY_TOOL_MISMATCH');
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) return fail('MODEL_CALL_BUDGET_EXHAUSTED');
  const executeCalls = async (
    offered: ProviderRequest['stable']['tools'],
    result: ProviderResult,
    attemptId: string | undefined,
    signal: AbortSignal = hooks.signal
  ): Promise<MainResult | undefined> => {
    const callIds = new Set(results.map((event) => event.callId));
    for (const call of result.toolCalls) {
      if (callIds.has(call.id) || completedCallIds.has(call.id)) return fail('DUPLICATE_TOOL_ID');
      callIds.add(call.id);
      completedCallIds.add(call.id);
    }
    const terminals = result.toolCalls.filter((call) => call.name === 'story.submit');
    if (terminals.length) {
      const started = performance.now();
      const call = terminals[0],
        content = call.arguments.content;
      const fresh = !replayEvents.has(JSON.stringify([call.id, call.name]));
      if (fresh)
        await hooks.onToolStart?.({
          callId: call.id,
          name: call.name,
          args: call.arguments,
          attemptId,
        });
      if (
        !storySubmissionEnabled(fixed) ||
        terminals.length !== 1 ||
        result.toolCalls.length !== 1 ||
        result.refusal ||
        result.error ||
        Object.keys(call.arguments).some((key) => key !== 'content' && key !== 'writeback') ||
        typeof content !== 'string' ||
        !content.trim() ||
        content.length > STORY_SUBMIT_MAX_CHARS
      ) {
        if (fresh)
          await hooks.onToolDiagnostic?.(
            {
              callId: call.id,
              name: call.name,
              args: {},
              denied: true,
              result: { code: 'INVALID_STORY_SUBMISSION' },
            },
            { attemptId, elapsedMs: performance.now() - started, diagnosticArgs: call.arguments }
          );
        return fail('INVALID_STORY_SUBMISSION');
      }
      if (signal.aborted) return fail('CANCELLED');
      const parsedWriteback = parseWriterWritebackArg(call.arguments.writeback);
      const preset = fixed.profile?.promptPresets?.main;
      const event: ToolEvent = {
        callId: call.id,
        name: call.name,
        args: {
          content,
          ...(call.arguments.writeback !== undefined
            ? { writeback: call.arguments.writeback }
            : {}),
        },
        denied: false,
        result: {
          accepted: true,
          contentHash: createHash('sha256').update(content).digest('hex'),
          characters: content.length,
          ...(parsedWriteback.submission || parsedWriteback.droppedCount > 0
            ? {
                writebackAccepted: Boolean(parsedWriteback.submission),
                ...(parsedWriteback.droppedCount > 0
                  ? { writebackDroppedCount: parsedWriteback.droppedCount }
                  : {}),
              }
            : {}),
          host: {
            chatId: fixed.chatId,
            parentRevision: fixed.parentRevision,
            settingsRevision: fixed.settingsRevision,
            profileRevision: fixed.profile?.revision ?? null,
            promptPreset: preset ? { id: preset.id, revision: preset.revision } : null,
          },
        },
      };
      if (
        !(await persistOrReplay(event, {
          attemptId,
          elapsedMs: performance.now() - started,
          diagnosticArgs: call.arguments,
        }))
      )
        return fail('BATCH_RECOVERY_TOOL_MISMATCH');
      return {
        status: 'completed',
        text: content,
        error: null,
        usage,
        ...(parsedWriteback.submission ? { writeback: parsedWriteback.submission } : {}),
      };
    }
    opaqueState = result.opaqueState;
    const offeredNames = offered.map((tool) => tool.name);
    type PendingCallEntry = {
      action: { callId: string; name: string; args: Record<string, unknown> };
      saved: ToolEvent | undefined;
      started: number;
      promise: Promise<ToolEvent>;
    };
    const sharedWebSearches = new Map<string, Promise<MainWebSearchResult>>();
    const entries: PendingCallEntry[] = [];
    for (const call of result.toolCalls) {
      if (signal.aborted) return fail('CANCELLED');
      const action = { callId: call.id, name: call.name, args: call.arguments };
      const saved = takeReplay(call.id, call.name);
      const started = performance.now();
      if (!saved) await hooks.onToolStart?.({ ...action, attemptId });
      if (saved) {
        entries.push({ action, saved, started, promise: Promise.resolve(saved) });
        continue;
      }
      if (call.name === WEB_SEARCH_TOOL_NAME) {
        const checked = precheckMainWebSearchAction(fixed, action, offeredNames);
        if (!checked.ok) {
          entries.push({
            action,
            saved: undefined,
            started,
            promise: Promise.resolve(checked.event),
          });
          continue;
        }
        const { parsed } = checked;
        let inFlight = sharedWebSearches.get(parsed.dedupKey);
        if (!inFlight) {
          inFlight = runMainWebSearchSubcall(fixed, parsed, hooks, usage, signal);
          sharedWebSearches.set(parsed.dedupKey, inFlight);
        }
        const normalizedArgs = {
          query: parsed.query,
          ...(parsed.context ? { context: parsed.context } : {}),
        };
        entries.push({
          action,
          saved: undefined,
          started,
          promise: inFlight.then((searchResult) => ({
            callId: action.callId,
            name: WEB_SEARCH_TOOL_NAME,
            args: normalizedArgs,
            denied: false,
            result: structuredClone(searchResult),
          })),
        });
        continue;
      }
      entries.push({
        action,
        saved: undefined,
        started,
        promise: executeMainTool(action, offeredNames, signal),
      });
    }
    const resolvedEvents = await Promise.all(entries.map((entry) => entry.promise));
    for (let i = 0; i < entries.length; i++) {
      const { saved, started } = entries[i]!;
      const event = resolvedEvents[i]!;
      if (signal.aborted) return fail('CANCELLED');
      const originalResultChars = toolResultChars(event.result);
      readHeadroomTokens = Math.max(0, readHeadroomTokens - readTokens(event));
      results.push(event);
      if (!saved)
        await hooks.onToolEvent(structuredClone(event), {
          attemptId,
          elapsedMs: performance.now() - started,
          originalResultChars,
        });
      const outcome = toolCorrectionOutcome(event);
      if (outcome === 'denied') return fail('READ_TOOL_DENIED');
    }
    return undefined;
  };
  while (true) {
    if (hooks.signal.aborted) return fail('CANCELLED');
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || mainCalls >= maxCalls)
      return fail('MODEL_CALL_BUDGET_EXHAUSTED');
    let authorized: Connection;
    try {
      authorized = await hooks.authorize(structuredClone(target.connection));
    } catch {
      return fail('CONNECTION_NOT_AUTHORIZED');
    }
    if (
      !authorized.enabled ||
      authorized.id !== target.connectionId ||
      authorized.endpoint !== target.connection.endpoint ||
      authorized.protocol !== target.connection.protocol
    )
      return fail('CONNECTION_NOT_AUTHORIZED');
    const native =
      authorized.protocol === 'codex-app-server-v1' && hooks.executeCodexAgent
        ? hooks.executeCodexAgent
        : undefined;
    const build = (freshHistory?: ToolEvent[], projectedResults: ToolEvent[] = results) => {
      const fresh = freshHistory !== undefined;
      const history = freshHistory ?? completedToolHistory;
      return buildMainProviderRequest(fixed, {
        results: fresh ? [] : projectedResults,
        ...(!fresh && opaqueState !== undefined ? { opaqueState } : {}),
        ...(history.length ? { completedToolHistory: history } : {}),
      });
    };
    const measure = (request: ProviderRequest) =>
      measureProviderRequest(
        request.opaqueState != null ? { ...request, prompt: continuationPrompt } : request,
        target,
        { codexNative: !!native }
      ).estimatedInputTokens;
    let built = build();
    const latestRead = results.findLast(compactableRead)?.callId;
    if (!native && fixed.contextPlan && latestRead) {
      const before = measure(built.request);
      const inputLimit = fixed.contextPlan.budget.inputTokenLimit;
      if (latestRead === lastUnhelpfulRead && before > inputLimit)
        return fail('CONTEXT_TOOL_COMPACTION_NO_PROGRESS');
      if (before > inputLimit * 0.85 && latestRead !== lastUnhelpfulRead) {
        try {
          const started = performance.now();
          const history = [...completedToolHistory, ...results];
          const compacted = await compactToolReads(fixed, history, hooks, usage, (projection) => {
            const projected = build(projection).request;
            return measure(projected);
          });
          const candidate = build(compacted);
          const after = measure(candidate.request);
          const applied = after < before && after <= inputLimit;
          await hooks.onToolEvent(
            {
              callId: `host-compaction-${usage.modelCalls}`,
              name: 'context.compact',
              args: {},
              denied: false,
              result: {
                reason: 'tool-results',
                applied,
                beforeTokens: before,
                afterTokens: after,
                compactedReads: results.filter(compactableRead).length,
              },
            },
            { elapsedMs: performance.now() - started }
          );
          if (applied) {
            opaqueState = undefined;
            results.length = 0;
            completedToolHistory = compacted;
            lastUnhelpfulRead = undefined;
            built = candidate;
          } else {
            lastUnhelpfulRead = latestRead;
            if (before > inputLimit) return fail('CONTEXT_TOOL_COMPACTION_NO_PROGRESS');
          }
          try {
            authorized = await hooks.authorize(structuredClone(target.connection));
          } catch {
            return fail('CONNECTION_NOT_AUTHORIZED');
          }
          if (
            !authorized.enabled ||
            authorized.id !== target.connectionId ||
            authorized.endpoint !== target.connection.endpoint ||
            authorized.protocol !== target.connection.protocol ||
            authorized.credentialRef !== target.connection.credentialRef
          )
            return fail('CONNECTION_NOT_AUTHORIZED');
        } catch (error) {
          return fail(
            hooks.signal.aborted
              ? 'CANCELLED'
              : contextFailureCode(error, 'CONTEXT_TOOL_COMPACTION_FAILED')
          );
        }
      }
    }
    const { input } = built;
    let { request } = built;
    let requestMutated = false;
    if (hooks.prepareRequest) {
      requestMutated = true;
      try {
        request = await hooks.prepareRequest(request, usage);
      } catch (error) {
        throw new ModelRunError(error, structuredClone(usage));
      }
    }
    if (mainCalls >= maxCalls) return fail('MODEL_CALL_BUDGET_EXHAUSTED');
    const terminalSubmit = storySubmissionEnabled(fixed);
    if (
      !native &&
      mainCalls + 1 >= maxCalls &&
      request.stable.tools.length > 0 &&
      authorized.protocol !== 'codex-app-server-v1'
    ) {
      if (!terminalSubmit) {
        requestMutated = true;
        request = { ...request, toolChoice: 'none' };
      } else if (request.stable.tools.length > 1) {
        requestMutated = true;
        const guidance =
          'This is the last call. Finish with story.submit alone or plain final text, using the material already available.';
        request =
          request.opaqueState != null
            ? { ...request, continuationInput: guidance }
            : isSemanticProviderPrompt(request.prompt)
              ? {
                  ...request,
                  prompt: appendSemanticTurnDirective(
                    request.prompt,
                    guidance,
                    SEMANTIC_LAST_CALL_BLOCK_ID
                  ),
                }
              : {
                  ...request,
                  stable: {
                    ...request.stable,
                    contract: request.stable.contract + '\n' + guidance,
                  },
                };
      }
    }
    const reusableInitialTokens =
      !requestMutated &&
      mainCalls === 0 &&
      results.length === 0 &&
      completedToolHistory.length === 0 &&
      opaqueState === undefined &&
      authorized.protocol !== 'codex-app-server-v1' &&
      fixed.promptCompilation !== undefined &&
      fixed.contextPlan?.status === 'ready' &&
      typeof fixed.contextPlan.estimatedInputTokens === 'number' &&
      Number.isFinite(fixed.contextPlan.estimatedInputTokens) &&
      request.contextBudget !== undefined &&
      JSON.stringify(fixed.contextPlan.budget) === JSON.stringify(request.contextBudget)
        ? fixed.contextPlan.estimatedInputTokens
        : undefined;
    await hooks.onInput(structuredClone(input));
    let attemptId: string | undefined;
    let streamedAttemptText = '';
    let emittedCleanLen = 0;
    let streamWritebackStarted = false;
    const WRITEBACK_TAG_PREFIX = '<narrative_writeback';
    const trailingWritebackPrefixLen = (text: string): number => {
      const maxLen = Math.min(WRITEBACK_TAG_PREFIX.length - 1, text.length);
      for (let len = maxLen; len >= 1; len--) {
        const tail = text.slice(text.length - len);
        if (
          /^[<a-z_]+$/iu.test(tail) &&
          WRITEBACK_TAG_PREFIX.slice(0, len) === tail.toLowerCase()
        ) {
          return len;
        }
      }
      return 0;
    };
    const execution: ProviderExecutionOptions = {
      signal: hooks.signal,
      resolveCredential: hooks.resolveCredential,
      resolveImage: hooks.resolveImage,
      peekRecordedBatch: hooks.peekRecordedBatch,
      executeBatch: hooks.executeBatch,
      executeCodex: hooks.executeCodex,
      executionMode: target.executionMode,
      cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
      timeoutMs:
        hooks.timeoutMs ??
        target.timeoutMs ??
        (isGeminiProtocol(target.connection.protocol) ? 300_000 : undefined),
      onWire: async (wire, resumeAttemptId) => {
        const tokenizeStarted = performance.now();
        const estimatedInputTokens =
          !wire.requestContext && request.contextBudget
            ? (reusableInitialTokens ?? estimateContextTokens(wire.body, request.contextBudget))
            : 0;
        const split =
          !wire.requestContext && request.contextBudget
            ? mainContextParts(fixed, request, estimatedInputTokens)
            : undefined;
        if (split) firstContextParts = split;
        const parts =
          split ??
          (!wire.requestContext &&
          request.contextBudget &&
          request.opaqueState != null &&
          firstContextParts
            ? continuedContextParts(firstContextParts, estimatedInputTokens)
            : undefined);
        const requestContext =
          wire.requestContext ??
          (request.contextBudget && {
            estimatedInputTokens,
            inputTokenLimit: request.contextBudget.inputTokenLimit,
            estimator: request.contextBudget.estimator,
            ...(request.contextBudget.estimator === 'model-local-v1' && {
              tokenizer: request.contextBudget.tokenizer,
              tokenizerFallback: tokenizerInfo(request.contextBudget.tokenizer).fallback,
            }),
            ...(parts && { parts }),
          });
        if (requestContext && !wire.requestContext)
          hooks.onPhaseSpan?.('preflightTokenize', performance.now() - tokenizeStarted);
        readHeadroomTokens =
          !native && request.contextBudget && requestContext
            ? Math.max(
                0,
                (request.contextBudget.inputTokenLimit * 0.85 -
                  requestContext.estimatedInputTokens) /
                  2
              )
            : 0;
        attemptId = await hooks.onAttemptStart(
          {
            ...wire,
            requestReceipt: requestReceipt(fixed, wire, {
              retry: hooks.retry,
              tools: precedingTools,
            }),
            ...(requestContext && { requestContext }),
            requestLore: requestLore(fixed, request, wire, {
              pinned: input.pinnedSources ?? [],
              ...(completedToolHistory.length ? { completedToolHistory } : {}),
            }),
          },
          resumeAttemptId
        );
        usage.modelCalls++;
        mainCalls++;
        return attemptId;
      },
      onProgress: async (progress) => {
        if (attemptId === undefined || hooks.signal.aborted) return;
        streamedAttemptText += progress.text;
        if (streamWritebackStarted) return;
        const searchStart = Math.max(0, emittedCleanLen - WRITEBACK_TAG_PREFIX.length);
        const tagMatch = /<narrative_writeback\b/iu.exec(streamedAttemptText.slice(searchStart));
        let safeEmitEnd: number;
        if (tagMatch) {
          streamWritebackStarted = true;
          safeEmitEnd = searchStart + tagMatch.index;
        } else {
          safeEmitEnd =
            streamedAttemptText.length - trailingWritebackPrefixLen(streamedAttemptText);
        }
        if (safeEmitEnd > emittedCleanLen) {
          const allowedSlice = streamedAttemptText.slice(emittedCleanLen, safeEmitEnd);
          emittedCleanLen = safeEmitEnd;
          await hooks.onResponseProgress?.({
            text: allowedSlice,
            offset: safeEmitEnd,
            attemptId,
            segment: 0,
          });
        }
      },
    };
    let nativeHostError: unknown;
    let nativeFinished = false;
    let nativeTerminalWriteback: WriterWritebackSubmission | undefined;
    let pendingTools = Promise.resolve();
    const onToolCall: CodexAgentExecutionOptions['onToolCall'] = (call, nativeSignal) => {
      const pending = pendingTools
        .then(async () => {
          const signal = AbortSignal.any([hooks.signal, nativeSignal]);
          signal.throwIfAborted();
          if (nativeFinished) throw new ProviderContractError('CODEX_TURN_FINISHED');
          if (
            !call.arguments ||
            typeof call.arguments !== 'object' ||
            Array.isArray(call.arguments)
          )
            throw new ProviderContractError('CODEX_INVALID_TOOL_ARGUMENTS');
          const prior = results.length;
          const terminal = await executeCalls(
            request.stable.tools,
            {
              status: 'tool_calls',
              text: '',
              toolCalls: [{ id: call.callId, name: call.name, arguments: call.arguments }],
              refusal: null,
              error: null,
              opaqueState: null,
              usage: {
                inputTokens: null,
                outputTokens: null,
                costUsd: null,
                raw: null,
                priceRevision: null,
              },
            },
            attemptId,
            signal
          );
          if (terminal) {
            nativeFinished = true;
            if (terminal.status !== 'completed')
              throw new ProviderContractError(terminal.error ?? 'CODEX_TOOL_FAILED');
            nativeTerminalWriteback = terminal.writeback;
            return { complete: true as const, success: true as const, text: terminal.text };
          }
          const event = results[prior];
          if (!event) throw new ProviderContractError('CODEX_TOOL_RESULT_MISSING');
          return { success: !event.denied, text: JSON.stringify(event.result) };
        })
        .catch((error) => {
          if (
            !(error instanceof ProviderContractError) &&
            !hooks.signal.aborted &&
            !nativeSignal.aborted
          )
            nativeHostError = error;
          throw error;
        });
      pendingTools = pending.then(
        () => {},
        () => {}
      );
      return pending;
    };
    let result: ProviderResult;
    try {
      result = native
        ? await native(transportConnection(authorized), buildCodexNativeRequest(request), {
            ...execution,
            onProgress: undefined,
            onToolCall,
          })
        : await executeProvider(transportConnection(authorized), request, execution);
    } catch (error) {
      if (attemptId === undefined && error instanceof ProviderContractError)
        return fail(error.code);
      if (attemptId !== undefined) {
        addUsage(usage, uncertainAttemptResult(hooks.signal.aborted));
        await finishUncertainAttempt(hooks.onAttemptFinish, attemptId, hooks.signal.aborted);
      }
      throw new ModelRunError(error, structuredClone(usage));
    }
    await pendingTools;
    if (
      !native &&
      attemptId !== undefined &&
      !hooks.signal.aborted &&
      !streamWritebackStarted &&
      emittedCleanLen < streamedAttemptText.length &&
      !/<narrative_writeback\b/iu.test(streamedAttemptText)
    ) {
      const tail = streamedAttemptText.slice(emittedCleanLen);
      emittedCleanLen = streamedAttemptText.length;
      await hooks.onResponseProgress?.({
        text: tail,
        offset: emittedCleanLen,
        attemptId,
        segment: 0,
      });
    }
    if (attemptId !== undefined) await hooks.onAttemptFinish(attemptId, structuredClone(result));
    addUsage(usage, result);
    if (nativeHostError) throw new ModelRunError(nativeHostError, structuredClone(usage));
    continuationPrompt = request.prompt;
    if (result.status !== 'tool_calls') {
      if (result.status === 'completed' && result.text) {
        const extracted = extractTrailingNarrativeWriteback(result.text);
        if (extracted.hadTag) {
          const combinedWriteback = extracted.submission ?? nativeTerminalWriteback;
          return {
            status: result.status,
            text: extracted.proseText,
            error: result.refusal ?? formatProviderErrorCode(result.error),
            usage,
            ...(combinedWriteback ? { writeback: combinedWriteback } : {}),
          };
        }
      }
      return {
        status: result.status,
        text: result.text,
        error: result.refusal ?? formatProviderErrorCode(result.error),
        usage,
        ...(nativeTerminalWriteback ? { writeback: nativeTerminalWriteback } : {}),
      };
    }
    if (
      mainCalls >= maxCalls &&
      !(terminalSubmit && result.toolCalls.some((call) => call.name === 'story.submit'))
    )
      return fail('MODEL_CALL_BUDGET_EXHAUSTED');
    const start = results.length;
    const terminal = await executeCalls(request.stable.tools, result, attemptId);
    if (terminal) return terminal;
    // The next request may replay all earlier results or compact them away.
    // Attribute just this round to the next wire, once even for parallel calls.
    precedingTools = writerToolUsage(results.slice(start));
  }
}
