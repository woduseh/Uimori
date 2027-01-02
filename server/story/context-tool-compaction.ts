import { modelRequestFields } from '../../core/model-request-fields.js';
import { contextBudgetForModel } from '../../core/context-budget.js';
import { ASSET_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from '../../core/read-tools.js';
import { STORY_READ_NAMES } from '../../core/story-context.js';
import { contextSummaryPolicy } from '../../core/context-summary-policy.js';
import { generationWithDefaultAutomaticCache } from '../../core/model-capabilities.js';
import {
  executeProvider,
  ProviderContractError,
  transportConnection,
  type Json,
  type ProviderRequest,
} from '../../core/transport.js';
import {
  profileAuxiliaryModel,
  profileAuxiliaryModelUnavailable,
  type Connection,
} from '../../core/product.js';
import type { RunSnapshot, ToolEvent, Usage } from '../../core/types.js';
import { measureProviderRequest } from '../execution/main-request.js';
import type { MainHooks } from '../execution/model-runner.js';
import { finishUncertainAttempt } from '../providers/usage-accounting.js';

const READ_TOOLS = new Set<string>([
  ...STORY_READ_NAMES,
  'knowledge.search',
  'knowledge.read',
  'skills.list',
  'skills.load',
  ASSET_SEARCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
]);
export const compactableRead = (event: ToolEvent) => !event.denied && READ_TOOLS.has(event.name);

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function returnedReadMetadata(event: ToolEvent): Json | undefined {
  const result = record(event.result);
  if (!result) return undefined;
  const pick = (value: Record<string, unknown>, keys: string[]): Record<string, Json> =>
    Object.fromEntries(
      keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key] as Json])
    );
  if (event.name === 'story.read')
    return pick(result, [
      'sceneNumber',
      'sceneScope',
      'source',
      'keptRanges',
      'excludedRanges',
      'rangeSemantics',
      'totalChars',
      'truncated',
      'nextOffset',
    ]);
  if (event.name === 'story.search' && Array.isArray(result.results))
    return {
      ...pick(result, ['sceneScope', 'total', 'nextOffset']),
      results: result.results.flatMap((item) => {
        const found = record(item);
        return found ? [pick(found, ['sceneNumber', 'source', 'truncated', 'nextOffset'])] : [];
      }),
    };
  if (event.name === 'knowledge.read' && Array.isArray(result.items))
    return {
      ...pick(result, ['total', 'nextIndex']),
      items: result.items.flatMap((item) => {
        const entry = record(item),
          read = record(entry?.read);
        return entry
          ? [
              {
                ...pick(entry, ['id', 'denied', 'error']),
                ...(read ? pick(read, ['source', 'range', 'totalChars', 'nextOffset']) : {}),
              },
            ]
          : [];
      }),
    };
  if (event.name === 'skills.load')
    return pick(result, ['source', 'range', 'totalChars', 'nextOffset']);
  if (event.name === ASSET_SEARCH_TOOL_NAME)
    return pick(result, ['total', 'matched', 'offset', 'limit', 'nextOffset']);
  if (event.name === WEB_SEARCH_TOOL_NAME)
    return pick(result, ['query', 'context', 'searched', 'sources', 'error']);
  return undefined;
}

export async function compactToolReads(
  snapshot: RunSnapshot,
  events: ToolEvent[],
  hooks: MainHooks,
  usage: Usage,
  estimateProjectedInputTokens: (events: ToolEvent[]) => number
): Promise<ToolEvent[]> {
  const reads = events.filter(compactableRead);
  if (!reads.length) throw new Error('CONTEXT_TOOL_RESULTS_TOO_LARGE');
  const target = profileAuxiliaryModelUnavailable(snapshot.profile, 'context')
    ? undefined
    : profileAuxiliaryModel(snapshot.profile, 'context');
  if (!target || target.enabled === false) throw new Error('MODEL_REQUIRED:auxiliary');
  const last = reads.at(-1)!;
  const references = Array.from(
    new Map(
      reads
        .flatMap((event) => {
          const result = event.result as { kind?: string; references?: Json[] } | null;
          if (result?.kind === 'host-compacted-reads' && Array.isArray(result.references))
            return result.references;
          const returned = returnedReadMetadata(event);
          return [
            {
              name: event.name,
              args: event.args,
              ...(returned !== undefined ? { returned } : {}),
            } as Json,
          ];
        })
        .map((reference) => [JSON.stringify(reference), reference])
    ).values()
  );
  const project = (summary: string): ToolEvent[] => {
    const compacted: ToolEvent = {
      ...last,
      result: {
        kind: 'host-compacted-reads',
        summary,
        references,
        guidance:
          'This summary covers earlier reads. Use references to revisit the original sources.',
      } satisfies Record<string, Json>,
    };
    return events.flatMap((event) =>
      event === last ? [compacted] : compactableRead(event) ? [] : [event]
    );
  };
  const fixedInputTokens = estimateProjectedInputTokens(project(''));
  let remaining = JSON.stringify(reads),
    summary = '';
  const budget = contextBudgetForModel(target);
  const { targetSummaryTokens, generation } = contextSummaryPolicy({
    purpose: 'tool-results',
    consumerInputTokenLimit: snapshot.contextPlan!.budget.inputTokenLimit,
    generation: generationWithDefaultAutomaticCache(target, target.connection.protocol),
    fixedInputTokens,
    protocol: target.connection.protocol,
    modelId: target.modelId,
  });
  const requestFor = (part: string): ProviderRequest => ({
    role: 'context',
    ...modelRequestFields(target),
    generation,
    contextBudget: budget,
    stable: {
      contract: `Merge previousSummary and these read-only tool exchanges into a handoff for the ongoing request (~${targetSummaryTokens} tokens max). Preserve findings with sources, exact IDs, returned ranges, failures, and open questions, distinguishing observed evidence from inference. Return only the merged summary.`,
      tools: [],
    },
    input: {
      task: 'Summarize the evidence relevant to the original request.',
      controls: { purpose: 'tool-result-compaction', targetSummaryTokens },
      source: { originalRequest: snapshot.request, previousSummary: summary, part },
    },
  });
  const fits = (part: string): boolean => {
    try {
      return (
        measureProviderRequest(requestFor(part), target).estimatedInputTokens <=
        budget.inputTokenLimit * 0.8
      );
    } catch (error) {
      if (error instanceof ProviderContractError && error.code === 'REQUEST_TOO_LARGE')
        return false;
      throw error;
    }
  };
  while (remaining.length) {
    hooks.signal.throwIfAborted();
    if (usage.modelCalls + 2 > Math.max(snapshot.settings.maxCalls, 6))
      throw new Error('CONTEXT_TOOL_COMPACTION_CALL_LIMIT');
    let lo = 0,
      hi = remaining.length;
    if (fits(remaining)) lo = hi;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(remaining.slice(0, mid))) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0 && lo < remaining.length && /[\uD800-\uDBFF]/u.test(remaining[lo - 1])) lo--;
    if (!lo) throw new Error('CONTEXT_TOOL_COMPACTION_FIXED_INPUT_TOO_LARGE');
    const authorize = async () => {
      hooks.signal.throwIfAborted();
      let authorized: Connection;
      try {
        authorized = await hooks.authorize(structuredClone(target.connection));
      } catch {
        throw new Error('CONNECTION_NOT_AUTHORIZED');
      }
      if (
        !authorized.enabled ||
        authorized.id !== target.connectionId ||
        authorized.protocol !== target.connection.protocol ||
        authorized.endpoint !== target.connection.endpoint ||
        authorized.credentialRef !== target.connection.credentialRef
      )
        throw new Error('CONNECTION_NOT_AUTHORIZED');
      return authorized;
    };
    const authorized = await authorize();
    let attempt: string | undefined;
    let result: Awaited<ReturnType<typeof executeProvider>>;
    try {
      result = await executeProvider(
        transportConnection(authorized),
        requestFor(remaining.slice(0, lo)),
        {
          signal: hooks.signal,
          resolveCredential: hooks.resolveCredential,
          executeCodex: hooks.executeCodex,
          timeoutMs: hooks.timeoutMs ?? target.timeoutMs,
          onWire: async (wire) => {
            await authorize();
            attempt = await hooks.onAttemptStart(wire);
            usage.modelCalls++;
            await authorize();
          },
        }
      );
    } catch (error) {
      if (attempt !== undefined) {
        usage.inputTokens = usage.outputTokens = usage.costUsd = null;
        await finishUncertainAttempt(hooks.onAttemptFinish, attempt, hooks.signal.aborted);
      }
      throw error;
    }
    if (attempt !== undefined) {
      for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
        usage[key] =
          usage[key] === null || result.usage[key] === null ? null : usage[key] + result.usage[key];
      await hooks.onAttemptFinish(attempt, { ...structuredClone(result), opaqueState: null });
    }
    hooks.signal.throwIfAborted();
    if (result.status !== 'completed' || result.error || result.refusal || !result.text.trim())
      throw new Error(
        result.error?.code === 'UNEXPECTED_EOF'
          ? 'CONTEXT_TOOL_COMPACTION_EOF'
          : 'CONTEXT_TOOL_COMPACTION_FAILED'
      );
    if (!attempt) throw new Error('CONTEXT_ATTEMPT_MISSING');
    summary = result.text;
    remaining = remaining.slice(lo);
  }
  return project(summary);
}
