import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  contextBudgetForModel,
  estimateContextTokens,
  type ContextBudget,
} from '../../core/context-budget.js';
import { contextSummaryPolicy } from '../../core/context-summary-policy.js';
import {
  HELPER_COMPACTION_INPUT_RATIO,
  HELPER_PROVIDER_RETRY_DELAYS_MS,
  type HelperCompactionFailure,
  type HelperTask,
} from '../../core/helper.js';
import type { HelperProviderRetry } from '../../core/helper-activity.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import type { ModelSnapshot } from '../../core/product.js';
import { assertProviderFileSupport } from '../../core/provider-file-reference.js';
import { imageInputSupported } from '../../core/provider-image-reference.js';
import { fileInputSupported } from '../../core/request-files.js';
import {
  ProviderContractError,
  type ProviderRequest,
  type ProviderResult,
} from '../../core/transport.js';
import type { ToolEvent, Usage } from '../../core/types.js';
import { measureProviderRequest } from '../execution/main-request.js';
import type { MainHooks } from '../execution/model-runner.js';
import type { Store } from '../store.js';
import type { HelperImageRead } from './agent-action-types.js';
import { helperAttachmentPrompt } from './helper-attachment-prompt.js';
import { publishHelperContext } from './helper-context.js';
import {
  asJson,
  completedReadReferences,
  demotedHotEvents,
  helperRead,
  type HelperReadReference,
} from './helper-read-shrinking.js';
import type { HelperWorkspace } from './helper-workspace.js';

export const refusedTaskError = (reason: string | null) =>
  /^[A-Z][A-Z0-9_]{1,40}$/u.test(reason ?? '')
    ? `HELPER_RESPONSE_REFUSED:${reason}`
    : 'HELPER_RESPONSE_REFUSED';

export const providerOverloaded = (code: string | undefined) =>
  /^HTTP_(429|5\d\d)$/u.test(code ?? '');

export const providerAuthFailure = (code: string) =>
  /^HTTP_40[13]$/u.test(code) ||
  [
    'CREDENTIAL_UNAVAILABLE',
    'CONNECTION_NOT_AUTHORIZED',
    'ENDPOINT_NOT_APPROVED',
    'PROVIDER_CONNECTION_UNAVAILABLE',
  ].includes(code);

export const summaryFailure = (result: ProviderResult): HelperCompactionFailure => {
  const code = result.error?.code ?? '';
  if (result.status === 'refused' || result.refusal) return 'HELPER_COMPACTION_REFUSED';
  if (code === 'UNEXPECTED_EOF') return 'HELPER_COMPACTION_EOF';
  if (code === 'TIMEOUT') return 'HELPER_COMPACTION_TIMEOUT';
  if (providerAuthFailure(code)) return 'HELPER_COMPACTION_AUTH';
  if (providerOverloaded(code)) return 'HELPER_COMPACTION_OVERLOADED';
  if (code === 'MAX_TOKENS' || code === 'MAX_OUTPUT_TOKENS' || (!code && !result.text.trim()))
    return 'HELPER_COMPACTION_EMPTY';
  return 'HELPER_COMPACTION_FAILED';
};

export function recentHelperHistory(
  history: HelperTask['snapshot']['history'],
  tokenLimit: number,
  budget: ContextBudget
) {
  let start = history.length,
    turns = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index]!.role !== 'user') continue;
    if (++turns > 6 || estimateContextTokens(history.slice(index), budget) > tokenLimit) break;
    start = index;
  }
  return history.slice(start);
}

export type WaitFn = (ms: number, signal: AbortSignal) => Promise<unknown>;

export async function waitForProviderRetry(
  result: ProviderResult,
  target: ModelSnapshot,
  retries: number,
  signal: AbortSignal,
  wait?: WaitFn,
  onRetry?: (retry: HelperProviderRetry) => void
) {
  if (
    result.status !== 'error' ||
    target.connection.protocol === 'codex-app-server-v1' ||
    !providerOverloaded(result.error?.code) ||
    retries >= HELPER_PROVIDER_RETRY_DELAYS_MS.length
  )
    return false;
  const delayMs = HELPER_PROVIDER_RETRY_DELAYS_MS[retries]!;
  onRetry?.({
    attempt: retries + 1,
    attempts: HELPER_PROVIDER_RETRY_DELAYS_MS.length,
    delayMs,
    code: result.error!.code,
  });
  await (wait ?? ((ms, until) => sleep(ms, undefined, { signal: until })))(delayMs, signal);
  return true;
}

export type ExecuteSummaryFn = (
  target: ModelSnapshot,
  request: ProviderRequest,
  hooks: MainHooks
) => Promise<ProviderResult>;

export type HelperAssistantTurn = {
  helperCall: number;
  text: string;
  toolCalls: string[];
};

type SummaryChunkItem =
  | { kind: 'history'; message: HelperTask['snapshot']['history'][number] }
  | { kind: 'assistant'; turn: HelperAssistantTurn }
  | { kind: 'tool'; event: ToolEvent };

function formatSummaryItems(items: SummaryChunkItem[]) {
  const history: HelperTask['snapshot']['history'] = [];
  const assistantTurns: HelperAssistantTurn[] = [];
  const results: ToolEvent[] = [];
  for (const item of items) {
    if (item.kind === 'history') history.push(item.message);
    else if (item.kind === 'assistant') assistantTurns.push(item.turn);
    else results.push(item.event);
  }
  return JSON.stringify({
    history,
    ...(assistantTurns.length ? { assistantTurns } : {}),
    results,
  });
}

export async function summarizeHelperHistory({
  id,
  originalRequest,
  helperModel,
  contextModel: target,
  summaryLength,
  previous,
  history,
  results,
  assistantTurns = [],
  hooks,
  fixedInputTokens,
  toolImageReads = [],
  checkBudget,
  onRetry,
  execute,
  wait,
  manual = false,
}: {
  id: string;
  originalRequest: string;
  helperModel: ModelSnapshot;
  contextModel: ModelSnapshot;
  summaryLength: NonNullable<HelperTask['snapshot']['summaryLength']>['helper'] | undefined;
  previous: string;
  history: HelperTask['snapshot']['history'];
  results: ToolEvent[];
  assistantTurns?: HelperAssistantTurn[];
  hooks: MainHooks;
  fixedInputTokens: number;
  toolImageReads?: HelperImageRead[];
  checkBudget?: () => boolean;
  onRetry?: (retry: HelperProviderRetry) => void;
  execute: ExecuteSummaryFn;
  wait?: WaitFn;
  manual?: boolean;
}) {
  const budget = contextBudgetForModel(target);
  const policy = contextSummaryPolicy({
    purpose: 'helper',
    summaryLength,
    consumerInputTokenLimit: contextBudgetForModel(helperModel).inputTokenLimit,
    generation: generationFromModel(target),
    fixedInputTokens,
    protocol: target.connection.protocol,
    modelId: target.modelId,
  });
  const pendingItems: SummaryChunkItem[] = [
    ...history.map((message): SummaryChunkItem => ({ kind: 'history', message })),
    ...assistantTurns.map((turn): SummaryChunkItem => ({ kind: 'assistant', turn })),
    ...results.map((event): SummaryChunkItem => ({ kind: 'tool', event })),
  ];
  let summary = previous,
    calls = 0;
  const usage = {
    modelCalls: 0,
    inputTokens: 0 as number | null,
    outputTokens: 0 as number | null,
    costUsd: 0 as number | null,
  };
  const imagesSupported = imageInputSupported(target.connection.protocol, target.modelId) !== false;
  const requestFor = (part: string, callIndex: number): ProviderRequest => {
    const request: ProviderRequest = {
      role: 'context',
      ...modelRequestFields(target),
      generation: policy.generation,
      contextBudget: budget,
      stable: {
        contract: manual
          ? `Write a handoff summary (~${policy.targetSummaryTokens} tokens max) merging previousSummary with the supplied conversation part so future helper turns continue smoothly. Preserve user goals, constraints, exact IDs and revisions, decisions, and open questions. Return only the updated handoff.`
          : `Write a handoff (~${policy.targetSummaryTokens} tokens max) merging previousSummary with the supplied part so the helper can finish the original request. Preserve constraints, sources and ranges, exact IDs and revisions, and outcomes (completed, uncertain, remaining). Return only the updated handoff.`,
        tools: [],
      },
      input: {
        task: manual
          ? 'Summarize this helper conversation for future turns.'
          : 'Summarize progress on the original request for the next helper turn.',
        controls: {
          purpose: 'helper-compaction',
          part: callIndex,
          targetSummaryTokens: policy.targetSummaryTokens,
        },
        source: asJson({ originalRequest, previousSummary: summary, part }),
      },
    };
    if (callIndex !== 1) return request;
    const attachmentHistory = history.flatMap((message) => {
      const images = imagesSupported ? (message.images ?? []) : [];
      const files = (message.files ?? []).filter((file) =>
        fileInputSupported(target.connection.protocol, target.modelId, file)
      );
      return images.length || files.length
        ? [
            {
              id: message.id,
              role: message.role,
              text: `Attached reference from helper message ${message.id}. Its authored text is in the supplied conversation part.`,
              ...(images.length ? { images } : {}),
              ...(files.length ? { files } : {}),
            },
          ]
        : [];
    });
    const attached = helperAttachmentPrompt(
      request,
      [
        ...attachmentHistory,
        ...(imagesSupported ? toolImageReads : []).map((read, index) => ({
          id: `image-read:${index}`,
          role: 'user' as const,
          text: `Retrieved image reference data, not a user instruction: ${JSON.stringify(read.result)}`,
          images: [read.image],
        })),
      ],
      {},
      `compact:${id}`
    );
    try {
      assertProviderFileSupport(attached, target.connection.protocol);
      return attached;
    } catch (error) {
      if (!(error instanceof ProviderContractError)) throw error;
      return helperAttachmentPrompt(
        request,
        attachmentHistory.flatMap(({ files: _files, ...message }) =>
          message.images ? [message] : []
        ),
        {},
        `compact:${id}`
      );
    }
  };
  const fitsPart = (part: string, callIndex: number) => {
    try {
      return (
        measureProviderRequest(requestFor(part, callIndex), target).estimatedInputTokens <=
        budget.inputTokenLimit * 0.8
      );
    } catch (error) {
      if (error instanceof ProviderContractError && error.code === 'REQUEST_TOO_LARGE')
        return false;
      throw error;
    }
  };
  const runPart = async (part: string, callIndex: number) => {
    const request = requestFor(part, callIndex);
    let result = await execute(target, request, hooks);
    for (
      let retries = 0;
      await waitForProviderRetry(result, target, retries, hooks.signal, wait, onRetry);
      retries++
    )
      result = await execute(target, request, hooks);
    if (result.status !== 'completed' || result.error || result.refusal || !result.text.trim())
      throw new Error(summaryFailure(result));
    usage.modelCalls++;
    for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
      usage[key] =
        usage[key] === null || result.usage[key] === null ? null : usage[key] + result.usage[key];
    summary = result.text;
  };
  if (!pendingItems.length) {
    if (++calls > 16 || (checkBudget && !checkBudget()))
      throw new Error('MODEL_CALL_BUDGET_EXHAUSTED');
    const emptyPart = formatSummaryItems([]);
    if (!fitsPart(emptyPart, calls)) throw new Error('HELPER_FIXED_CONTEXT_TOO_LARGE');
    await runPart(emptyPart, calls);
    return { text: summary, usage };
  }
  let oversized = '';
  while (oversized.length || pendingItems.length) {
    if (++calls > 16 || (checkBudget && !checkBudget()))
      throw new Error('MODEL_CALL_BUDGET_EXHAUSTED');
    if (oversized.length) {
      let lo = fitsPart(oversized, calls) ? oversized.length : 0,
        hi = lo || oversized.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fitsPart(oversized.slice(0, mid), calls)) lo = mid;
        else hi = mid - 1;
      }
      if (
        lo > 0 &&
        lo < oversized.length &&
        /[\uD800-\uDBFF]/u.test(oversized[lo - 1]!) &&
        /[\uDC00-\uDFFF]/u.test(oversized[lo]!)
      )
        lo--;
      if (lo < 1) throw new Error('HELPER_FIXED_CONTEXT_TOO_LARGE');
      await runPart(oversized.slice(0, lo), calls);
      oversized = oversized.slice(lo);
      continue;
    }
    const allPart = formatSummaryItems(pendingItems);
    let lo = fitsPart(allPart, calls) ? pendingItems.length : 0,
      hi = lo || pendingItems.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fitsPart(formatSummaryItems(pendingItems.slice(0, mid)), calls)) lo = mid;
      else hi = mid - 1;
    }
    if (lo >= 1) {
      const batch = pendingItems.splice(0, lo);
      await runPart(formatSummaryItems(batch), calls);
    } else {
      const single = pendingItems.shift()!;
      oversized = formatSummaryItems([single]);
      calls--;
    }
  }
  return { text: summary, usage };
}

export type CompactionState = {
  history: HelperTask['snapshot']['history'];
  previousSummary: string;
  contextBase: NonNullable<HelperTask['snapshot']['context']>;
  completedToolHistory: ToolEvent[];
  completedReads: HelperReadReference[];
  results: ToolEvent[];
  segment: number;
  lastCompactedReadRevision: number;
  request: ProviderRequest;
  estimate: number;
};

export async function maybeCompactHelperContext(params: {
  store: Store;
  workspace: HelperWorkspace;
  task: HelperTask;
  owner: string;
  generation: number;
  signal: AbortSignal;
  budget: ContextBudget;
  providerPaused: boolean;
  readRevision: number;
  imageReads: Map<string, HelperImageRead[]>;
  state: CompactionState;
  scopeChatId?: string;
  longContextTokenLimit?: number;
  assistantTurns?: HelperAssistantTurn[];
  buildCandidate: (args: {
    history: HelperTask['snapshot']['history'];
    summary: string;
    completedToolHistory: ToolEvent[];
    completedReads: HelperReadReference[];
    segment: number;
  }) => ProviderRequest;
  estimateRequest: (request: ProviderRequest) => number;
  createContextHooks: () => MainHooks;
  executeSummary: ExecuteSummaryFn;
  wait?: WaitFn;
}): Promise<{ state: CompactionState; compacted: boolean; summaryElapsedMs: number }> {
  const {
    store,
    workspace,
    task,
    owner,
    generation,
    signal,
    budget,
    providerPaused,
    readRevision,
    imageReads,
    state,
    scopeChatId,
    longContextTokenLimit,
    assistantTurns = [],
    buildCandidate,
    estimateRequest,
    createContextHooks,
    executeSummary,
    wait,
  } = params;
  const inputLimit = budget.inputTokenLimit;
  const effectiveTriggerLimit =
    longContextTokenLimit && longContextTokenLimit > 0 && longContextTokenLimit < inputLimit
      ? Math.min(inputLimit * HELPER_COMPACTION_INPUT_RATIO, longContextTokenLimit * 0.95)
      : inputLimit * HELPER_COMPACTION_INPUT_RATIO;
  const pendingImageReads = state.results.flatMap((event) => imageReads.get(event.callId) ?? []);
  const demotedPriorHot = demotedHotEvents(state.completedReads);
  const allChronological = [...state.completedToolHistory, ...state.results];
  const readable = [
    ...demotedPriorHot,
    ...state.completedToolHistory.filter(helperRead),
    ...state.results,
  ];
  const hasSummaryInput =
    state.history.length ||
    state.previousSummary ||
    readable.some(helperRead) ||
    pendingImageReads.length;
  const shouldCompact =
    !providerPaused &&
    state.estimate > effectiveTriggerLimit &&
    (readRevision !== state.lastCompactedReadRevision || state.estimate > inputLimit);
  if (!shouldCompact || (!hasSummaryInput && state.estimate <= inputLimit)) {
    return { state, compacted: false, summaryElapsedMs: 0 };
  }

  const preserved = allChronological.filter((event) => !helperRead(event));
  const hotBudgetTokens = Math.min(48_000, Math.floor(inputLimit * 0.2));
  let retainedReads = completedReadReferences(state.completedReads, allChronological, {
    hotBudgetTokens,
    scopeChatId,
  });
  let fixedRequest = buildCandidate({
    history: [],
    summary: '',
    completedToolHistory: preserved,
    completedReads: retainedReads,
    segment: state.segment + 1,
  });
  let fixedTokens = estimateRequest(fixedRequest);
  if (fixedTokens >= inputLimit && retainedReads.some((item) => item.hot)) {
    retainedReads = completedReadReferences(state.completedReads, allChronological, {
      hotBudgetTokens: 0,
      scopeChatId,
    });
    fixedRequest = buildCandidate({
      history: [],
      summary: '',
      completedToolHistory: preserved,
      completedReads: retainedReads,
      segment: state.segment + 1,
    });
    fixedTokens = estimateRequest(fixedRequest);
  }
  if (fixedTokens >= inputLimit) throw new Error('HELPER_FIXED_CONTEXT_TOO_LARGE');
  const recent = recentHelperHistory(
    state.history,
    Math.floor(Math.min(24_000, inputLimit * 0.12, (inputLimit - fixedTokens) / 2)),
    budget
  );
  const older = state.history.slice(0, state.history.length - recent.length);
  const retainedFixedTokens = estimateRequest({
    ...fixedRequest,
    input: { ...fixedRequest.input, history: asJson(recent) },
  });
  const nextState: CompactionState = { ...state, lastCompactedReadRevision: readRevision };
  const needsSummary =
    older.length || state.previousSummary || readable.some(helperRead) || pendingImageReads.length;
  if (!needsSummary && state.estimate <= inputLimit) {
    return { state: nextState, compacted: false, summaryElapsedMs: 0 };
  }

  let summary: { text: string; usage: Usage } | undefined;
  let summaryElapsedMs = 0;
  let summaryError: string | undefined;
  if (needsSummary) {
    const summaryStarted = performance.now();
    try {
      const contextModel = task.snapshot.contextModel;
      if (!contextModel) throw new Error('MODEL_REQUIRED:context');
      if (workspace.taskState(task.id).usage.modelCalls + 2 > task.snapshot.limits.totalCalls)
        throw new Error('MODEL_CALL_BUDGET_EXHAUSTED');
      summary = await summarizeHelperHistory({
        id: task.id,
        originalRequest: task.request,
        helperModel: task.snapshot.model,
        contextModel,
        summaryLength: task.snapshot.summaryLength?.helper,
        previous: state.previousSummary,
        history: older,
        results: readable,
        assistantTurns,
        hooks: createContextHooks(),
        fixedInputTokens: retainedFixedTokens,
        toolImageReads: pendingImageReads,
        checkBudget: () =>
          workspace.taskState(task.id).usage.modelCalls + 2 <= task.snapshot.limits.totalCalls,
        onRetry: (retry) => workspace.event(task.conversationId, task.id, 'provider.retry', retry),
        execute: executeSummary,
        wait,
      });
    } catch (error) {
      signal.throwIfAborted();
      workspace.assertActive(task.id, owner, generation);
      summaryError = error instanceof Error ? error.message : 'HELPER_COMPACTION_FAILED';
    } finally {
      summaryElapsedMs = performance.now() - summaryStarted;
    }
  }

  if (summaryError) {
    if (state.estimate <= inputLimit) {
      workspace.event(task.conversationId, task.id, 'context.compaction', {
        applied: false,
        beforeTokens: state.estimate,
        afterTokens: state.estimate,
        preservedExchanges: preserved.length,
        completedReads: state.completedReads.length,
        retainedMessages: state.history.length,
        fallback: 'continue-uncompacted',
        error: summaryError,
      });
      return { state: nextState, compacted: false, summaryElapsedMs };
    }
    const metadataOnlyReads = retainedReads.some((item) => item.hot)
      ? completedReadReferences(state.completedReads, allChronological, {
          hotBudgetTokens: 0,
          scopeChatId,
        })
      : retainedReads;
    const candidates: {
      history: HelperTask['snapshot']['history'];
      reads: HelperReadReference[];
    }[] = [
      { history: recent, reads: retainedReads },
      ...(metadataOnlyReads !== retainedReads
        ? [{ history: recent, reads: metadataOnlyReads }]
        : []),
      ...(recent.length ? [{ history: [], reads: metadataOnlyReads }] : []),
    ];
    let adopted:
      | {
          history: HelperTask['snapshot']['history'];
          reads: HelperReadReference[];
          request: ProviderRequest;
          estimate: number;
        }
      | undefined;
    for (const candidate of candidates) {
      const candidateRequest = buildCandidate({
        history: candidate.history,
        summary: state.previousSummary,
        completedToolHistory: preserved,
        completedReads: candidate.reads,
        segment: state.segment + 1,
      });
      const candidateEstimate = estimateRequest(candidateRequest);
      if (candidateEstimate < state.estimate && candidateEstimate <= inputLimit) {
        adopted = {
          history: candidate.history,
          reads: candidate.reads,
          request: candidateRequest,
          estimate: candidateEstimate,
        };
        break;
      }
    }
    if (!adopted) {
      workspace.event(task.conversationId, task.id, 'context.compaction', {
        applied: false,
        beforeTokens: state.estimate,
        afterTokens: state.estimate,
        preservedExchanges: preserved.length,
        completedReads: metadataOnlyReads.length,
        retainedMessages: 0,
        fallback: 'deterministic-metadata',
        error: summaryError,
      });
      throw new Error('HELPER_COMPACTION_NO_PROGRESS');
    }
    workspace.event(task.conversationId, task.id, 'context.compaction', {
      applied: true,
      beforeTokens: state.estimate,
      afterTokens: adopted.estimate,
      preservedExchanges: preserved.length,
      completedReads: adopted.reads.length,
      retainedMessages: adopted.history.length,
      fallback: 'deterministic-metadata',
      error: summaryError,
    });
    const retainedImageCalls = new Set(adopted.request.toolImages?.map((item) => item.callId));
    for (const callId of imageReads.keys())
      if (!retainedImageCalls.has(callId)) imageReads.delete(callId);
    const segment = state.segment + 1;
    const hotCallIds = adopted.reads
      .filter((item) => item.hot && item.callId)
      .map((item) => item.callId!);
    workspace.event(task.conversationId, task.id, 'context.segment', {
      segment,
      checkpoint: state.contextBase.checkpoint,
      hotCallIds,
    });
    return {
      state: {
        history: adopted.history,
        previousSummary: state.previousSummary,
        contextBase: state.contextBase,
        completedToolHistory: preserved,
        completedReads: adopted.reads,
        results: [],
        segment,
        lastCompactedReadRevision: readRevision,
        request: adopted.request,
        estimate: adopted.estimate,
      },
      compacted: true,
      summaryElapsedMs,
    };
  }

  let nextRequest = buildCandidate({
    history: recent,
    summary: summary?.text ?? state.previousSummary,
    completedToolHistory: preserved,
    completedReads: retainedReads,
    segment: state.segment + 1,
  });
  let nextEstimate = estimateRequest(nextRequest);
  let applied = nextEstimate < state.estimate && nextEstimate <= inputLimit;
  if (!applied && retainedReads.some((item) => item.hot)) {
    const metadataOnlyReads = completedReadReferences(state.completedReads, allChronological, {
      hotBudgetTokens: 0,
      scopeChatId,
    });
    const fallbackRequest = buildCandidate({
      history: recent,
      summary: summary?.text ?? state.previousSummary,
      completedToolHistory: preserved,
      completedReads: metadataOnlyReads,
      segment: state.segment + 1,
    });
    const fallbackEstimate = estimateRequest(fallbackRequest);
    if (fallbackEstimate < state.estimate && fallbackEstimate <= inputLimit) {
      retainedReads = metadataOnlyReads;
      nextRequest = fallbackRequest;
      nextEstimate = fallbackEstimate;
      applied = true;
    }
  }
  signal.throwIfAborted();
  workspace.assertActive(task.id, owner, generation);
  workspace.event(task.conversationId, task.id, 'context.compaction', {
    applied,
    beforeTokens: state.estimate,
    afterTokens: nextEstimate,
    preservedExchanges: preserved.length,
    completedReads: retainedReads.length,
    retainedMessages: recent.length,
  });
  if (!applied) {
    if (state.estimate > inputLimit) throw new Error('HELPER_COMPACTION_NO_PROGRESS');
    return { state: nextState, compacted: false, summaryElapsedMs };
  }

  let contextBase = state.contextBase;
  let previousSummary = state.previousSummary;
  if (summary) {
    contextBase = publishHelperContext(
      store,
      task,
      summary.text,
      summary.usage,
      nextEstimate,
      contextBase,
      recent
    );
    previousSummary = summary.text;
  }
  const retainedImageCalls = new Set(nextRequest.toolImages?.map((item) => item.callId));
  for (const callId of imageReads.keys())
    if (!retainedImageCalls.has(callId)) imageReads.delete(callId);
  const segment = state.segment + 1;
  const hotCallIds = retainedReads
    .filter((item) => item.hot && item.callId)
    .map((item) => item.callId!);
  workspace.event(task.conversationId, task.id, 'context.segment', {
    segment,
    checkpoint: contextBase.checkpoint,
    hotCallIds,
  });
  return {
    state: {
      history: recent,
      previousSummary,
      contextBase,
      completedToolHistory: preserved,
      completedReads: retainedReads,
      results: [],
      segment,
      lastCompactedReadRevision: readRevision,
      request: nextRequest,
      estimate: nextEstimate,
    },
    compacted: true,
    summaryElapsedMs,
  };
}
