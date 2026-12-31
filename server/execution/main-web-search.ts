import { webSearchEnabled } from '../../core/chat-settings.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import {
  resolveMainWebSearchTarget,
  type ProviderWebSearch,
} from '../../core/helper-web-search.js';
import { resolveModelPricing } from '../../core/model-pricing.js';
import { lowEffortGenerationFromModel } from '../../core/model-capabilities.js';
import { isGeminiProtocol, type Connection, type ModelSnapshot } from '../../core/product.js';
import { formatProviderErrorCode } from '../../core/provider-fetch.js';
import type { ToolAction } from '../../core/provider.js';
import {
  WEB_SEARCH_CONTEXT_MAX_CHARS,
  WEB_SEARCH_QUERY_MAX_CHARS,
  WEB_SEARCH_TOOL_NAME,
} from '../../core/read-tools.js';
import { textTokenExcerpt } from '../../core/text-tokens.js';
import {
  executeProvider,
  ProviderContractError,
  transportConnection,
  type ProviderRequest,
  type ProviderResult,
} from '../../core/transport.js';
import type { RunSnapshot, ToolEvent, Usage } from '../../core/types.js';
import { finishUncertainAttempt, uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { MainHooks } from './model-runner.js';

const WEB_SEARCH_SUB_MAX_OUTPUT_TOKENS = 4_096;
const WEB_SEARCH_SUMMARY_MAX_TOKENS = 2_500;
const WEB_SEARCH_MAX_SOURCES = 20;
const WEB_SEARCH_MAX_QUERIES = 10;
const WEB_SEARCH_MAX_PAUSE_CONTINUATIONS = 2;

const WEB_SEARCH_SUB_CONTRACT = [
  'Search the web for the requested query and return concise, accurate factual notes.',
  'Focus on concrete facts, names, dates, terminology, and source-backed details relevant to the query.',
  'Do not invent facts when search results are inconclusive, and omit raw URLs from the prose summary because source links are returned separately.',
].join('\n');

export type ParsedWebSearchArgs = {
  query: string;
  context?: string;
  dedupKey: string;
};

export type MainWebSearchResult = {
  query: string;
  context?: string;
  searched: boolean;
  summary: string;
  sources: ProviderWebSearch['sources'];
  queries?: string[];
  error?: string;
};

function addProviderUsage(total: Usage, result: ProviderResult) {
  for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const) {
    total[key] =
      total[key] === null || result.usage[key] === null ? null : total[key] + result.usage[key];
  }
}

export function parseMainWebSearchArgs(args: Record<string, unknown>): ParsedWebSearchArgs | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  for (const key of Object.keys(args)) {
    if (key !== 'query' && key !== 'context') return null;
  }
  if (typeof args.query !== 'string') return null;
  const trimmedQuery = args.query.trim();
  if (!trimmedQuery || args.query.length > WEB_SEARCH_QUERY_MAX_CHARS) return null;
  let trimmedContext: string | undefined;
  if (args.context !== undefined) {
    if (typeof args.context !== 'string' || args.context.length > WEB_SEARCH_CONTEXT_MAX_CHARS)
      return null;
    if (args.context.trim()) trimmedContext = args.context.trim();
  }
  return {
    query: trimmedQuery,
    ...(trimmedContext ? { context: trimmedContext } : {}),
    dedupKey: JSON.stringify([trimmedQuery, trimmedContext ?? '']),
  };
}

export function buildMainWebSearchSubRequest(
  target: ModelSnapshot,
  parsed: Pick<ParsedWebSearchArgs, 'query' | 'context'>
): ProviderRequest {
  const protocol = target.connection.protocol;
  const generation = lowEffortGenerationFromModel(target, protocol);
  delete generation.stopSequences;
  delete generation.cacheMode;
  delete generation.cacheTtl;
  generation.maxOutputTokens = Math.max(
    1,
    Math.min(
      generation.maxOutputTokens || WEB_SEARCH_SUB_MAX_OUTPUT_TOKENS,
      WEB_SEARCH_SUB_MAX_OUTPUT_TOKENS
    )
  );
  const task = parsed.context ? `Query: ${parsed.query}\nContext: ${parsed.context}` : parsed.query;
  const pricingSnapshot =
    target.executionMode === 'batch' && target.pricing !== undefined
      ? resolveModelPricing({ ...target, executionMode: 'realtime' }, target.connection)
      : target.pricingSnapshot
        ? structuredClone(target.pricingSnapshot)
        : undefined;
  return {
    role: 'main',
    webSearch: true,
    modelId: target.modelId,
    ...(pricingSnapshot ? { pricingSnapshot } : {}),
    stable: {
      contract: WEB_SEARCH_SUB_CONTRACT,
      tools: [],
    },
    generation,
    contextBudget: contextBudgetForModel(target),
    input: {
      task,
      controls: {
        purpose: 'web-search',
        inlineCitations: false,
      },
    },
  };
}

function mergeSources(
  a: ProviderWebSearch['sources'],
  b: ProviderWebSearch['sources']
): ProviderWebSearch['sources'] {
  const seen = new Set<string>();
  const merged: ProviderWebSearch['sources'] = [];
  for (const item of [...a, ...b]) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    merged.push(item);
    if (merged.length >= WEB_SEARCH_MAX_SOURCES) break;
  }
  return merged;
}

export async function runMainWebSearchSubcall(
  snapshot: RunSnapshot,
  parsed: ParsedWebSearchArgs,
  hooks: MainHooks,
  usage: Usage,
  signal: AbortSignal
): Promise<MainWebSearchResult> {
  const baseArgs = {
    query: parsed.query,
    ...(parsed.context ? { context: parsed.context } : {}),
  };
  const target = resolveMainWebSearchTarget(snapshot.profile);
  if (!target) {
    return {
      ...baseArgs,
      searched: false,
      summary: '',
      sources: [],
      error: 'WEB_SEARCH_UNSUPPORTED',
    };
  }
  let authorized: Connection;
  try {
    authorized = await hooks.authorize(structuredClone(target.connection));
  } catch {
    return {
      ...baseArgs,
      searched: false,
      summary: '',
      sources: [],
      error: 'CONNECTION_NOT_AUTHORIZED',
    };
  }
  if (
    !authorized.enabled ||
    authorized.id !== target.connectionId ||
    authorized.endpoint !== target.connection.endpoint ||
    authorized.protocol !== target.connection.protocol
  ) {
    return {
      ...baseArgs,
      searched: false,
      summary: '',
      sources: [],
      error: 'CONNECTION_NOT_AUTHORIZED',
    };
  }

  let request = buildMainWebSearchSubRequest(target, parsed);
  let collectedSources: ProviderWebSearch['sources'] = [];
  const collectedQueries = new Set<string>();
  let performed = false;
  let lastResult: ProviderResult | undefined;

  for (let step = 0; step <= WEB_SEARCH_MAX_PAUSE_CONTINUATIONS; step++) {
    if (signal.aborted) {
      return {
        ...baseArgs,
        searched: false,
        summary: '',
        sources: collectedSources,
        error: 'CANCELLED',
      };
    }
    let attemptId: string | undefined;
    try {
      const subResult = await executeProvider(transportConnection(authorized), request, {
        signal,
        resolveCredential: hooks.resolveCredential,
        resolveImage: hooks.resolveImage,
        executeCodex: hooks.executeCodex,
        executionMode: 'realtime',
        cancelRemoteOnAbort: hooks.cancelRemoteOnAbort,
        timeoutMs:
          hooks.timeoutMs ??
          target.timeoutMs ??
          (isGeminiProtocol(authorized.protocol) ? 300_000 : undefined),
        onWire: async (wire, resumeAttemptId) => {
          attemptId = await hooks.onAttemptStart(
            {
              ...wire,
              webSearch: true,
            },
            resumeAttemptId
          );
          usage.modelCalls++;
          return attemptId;
        },
      });
      if (attemptId !== undefined) {
        await hooks.onAttemptFinish(attemptId, structuredClone(subResult));
      }
      addProviderUsage(usage, subResult);
      lastResult = subResult;
      if (subResult.webSearch) {
        performed ||= subResult.webSearch.performed;
        collectedSources = mergeSources(collectedSources, subResult.webSearch.sources);
        for (const q of subResult.webSearch.queries ?? []) {
          if (q.trim() && collectedQueries.size < WEB_SEARCH_MAX_QUERIES) {
            collectedQueries.add(q.trim());
          }
        }
      }
      if (
        subResult.continuation === 'web-search-pause' &&
        subResult.opaqueState != null &&
        step < WEB_SEARCH_MAX_PAUSE_CONTINUATIONS
      ) {
        request = { ...request, opaqueState: subResult.opaqueState };
        continue;
      }
      break;
    } catch (error) {
      if (attemptId !== undefined) {
        addProviderUsage(usage, uncertainAttemptResult(signal.aborted));
        await finishUncertainAttempt(hooks.onAttemptFinish, attemptId, signal.aborted);
      }
      if (signal.aborted) {
        return {
          ...baseArgs,
          searched: false,
          summary: '',
          sources: collectedSources,
          error: 'CANCELLED',
        };
      }
      const code =
        error instanceof ProviderContractError ? error.code : 'WEB_SEARCH_EXECUTION_FAILED';
      return {
        ...baseArgs,
        searched: false,
        summary: '',
        sources: collectedSources,
        error: code,
      };
    }
  }

  if (!lastResult) {
    return {
      ...baseArgs,
      searched: false,
      summary: '',
      sources: collectedSources,
      error: 'WEB_SEARCH_FAILED',
    };
  }

  const rawText = lastResult.text.trim();
  if (lastResult.status === 'completed' || (lastResult.status === 'partial' && rawText)) {
    const tokenizer =
      snapshot.contextPlan && 'tokenizer' in snapshot.contextPlan.budget
        ? snapshot.contextPlan.budget.tokenizer
        : undefined;
    const excerpt = textTokenExcerpt(rawText, WEB_SEARCH_SUMMARY_MAX_TOKENS, {
      profile: tokenizer,
      marker: '…',
    });
    return {
      ...baseArgs,
      searched: performed || collectedSources.length > 0,
      summary: excerpt.text,
      sources: collectedSources,
      ...(collectedQueries.size ? { queries: [...collectedQueries] } : {}),
    };
  }

  return {
    ...baseArgs,
    searched: false,
    summary: '',
    sources: collectedSources,
    ...(collectedQueries.size ? { queries: [...collectedQueries] } : {}),
    error:
      lastResult.refusal ??
      formatProviderErrorCode(lastResult.error) ??
      (signal.aborted ? 'CANCELLED' : 'WEB_SEARCH_FAILED'),
  };
}

export function deniedMainWebSearchEvent(
  callId: string,
  code: 'TOOL_NOT_ALLOWED' | 'INVALID_ARGUMENTS'
): ToolEvent {
  return {
    callId,
    name: WEB_SEARCH_TOOL_NAME,
    args: {},
    denied: true,
    errorKind: 'recoverable',
    result: { code },
  };
}

export function precheckMainWebSearchAction(
  snapshot: RunSnapshot,
  action: ToolAction,
  offered: readonly string[]
): { ok: true; parsed: ParsedWebSearchArgs } | { ok: false; event: ToolEvent } {
  if (
    !offered.includes(WEB_SEARCH_TOOL_NAME) ||
    !webSearchEnabled(snapshot.settings) ||
    !resolveMainWebSearchTarget(snapshot.profile)
  ) {
    return { ok: false, event: deniedMainWebSearchEvent(action.callId, 'TOOL_NOT_ALLOWED') };
  }
  const parsed = parseMainWebSearchArgs(action.args);
  if (!parsed) {
    return { ok: false, event: deniedMainWebSearchEvent(action.callId, 'INVALID_ARGUMENTS') };
  }
  return { ok: true, parsed };
}
