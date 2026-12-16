import { sha256Hex } from '../../core/sha256.js';
import {
  projectVisibleLogicalHistory,
  visibleStoryHistory,
} from '../../core/narrative-visibility.js';
import { numberedContextScenes } from '../../core/scene-context.js';
import { modelRequestFields } from '../../core/model-request-fields.js';
import { contextBudgetForModel, validateContextBudget } from '../../core/context-budget.js';
import type { ContextFailureCode, ContextPlan } from '../../core/context-plan.js';
import { SOURCE_TEXT_MAX_CHARS } from '../../core/content-limits.js';
import { CONTEXT_COMPACTION_TRIGGER_RATIO } from '../../core/context-compaction.js';
import {
  CONTEXT_SUMMARY_SEMANTICS,
  contextSummaryPolicy,
} from '../../core/context-summary-policy.js';
import { sourceSceneScope } from '../../core/source-history.js';
import { generationFromModel } from '../../core/model-capabilities.js';
import type { Connection, ModelSnapshot } from '../../core/product.js';
import type { PromptHistoryMessage } from '../../core/risu-prompt.js';
import {
  executeProvider,
  ProviderContractError,
  type Json,
  type ProviderRequest,
  type ProviderResult,
  transportConnection,
} from '../../core/transport.js';
import { emptyUsage, type RunSnapshot, type Usage } from '../../core/types.js';
import {
  contextDependencyKey,
  contextSourceRefs,
  fitFixedLoreContext,
  measureMainContext,
  withContextProjection,
} from './context-planning.js';
import { measureProviderRequest } from '../execution/main-request.js';
import type { MainHooks } from '../execution/model-runner.js';
import { modelAuthorNotes } from '../../core/notes.js';
import { resetCompactedLore } from '../../core/lore-context.js';
import { projectStoryUiText } from '#story-ui';
import { contextFailureCode } from './context-failure.js';

export type ContextCompactionHooks = MainHooks & {
  onProgress: (plan: ContextPlan) => void | Promise<void>;
  measureInput?: (snapshot: RunSnapshot) => { snapshot: RunSnapshot; estimatedInputTokens: number };
  summaryModel?: ModelSnapshot;
  reason?: 'automatic' | 'manual';
  priorities?: string;
  keepRecentScenes?: number;
  reserveCalls?: number;
  reserveInputTokens?: number;
};
export class ContextCompactionError extends Error {
  readonly code: ContextFailureCode;
  readonly usage: Usage;
  readonly plan: ContextPlan;
  constructor(code: ContextFailureCode, usage: Usage, plan: ContextPlan) {
    super(code);
    this.code = code;
    this.usage = usage;
    this.plan = plan;
    this.name = 'ContextCompactionError';
  }
}

function fail(code: ContextFailureCode): never {
  throw new Error(code);
}
const TARGET_RATIO = 0.75,
  SUMMARY_INPUT_RATIO = 0.85;
const SUMMARY_CONTRACT = `Update working memory for the next scene in the story's language by merging previousSummary and the supplied fragments in order. Preserve current situation, relationships, explicit user constraints, commitments, and unresolved threads.
${CONTEXT_SUMMARY_SEMANTICS}
Honor controls.priorities if given, keep compact [scene N] anchors from sourceSceneNumber/previousSummary, and return only the merged summary within controls.targetSummaryTokens.`;

type SourceUnit = {
  ref: ContextPlan['compacted'][number];
  sourceSceneNumber: number;
  requestExcluded: boolean;
  restricted?: boolean;
  messages: PromptHistoryMessage[];
};
type Fragment = {
  sourceRevision: string;
  sourceHash: string;
  sourceSceneNumber: number;
  messageId: string;
  role: 'user' | 'assistant';
  offsetUtf16: number;
  totalUtf16: number;
  text: string;
};
const fragment = (
  unit: SourceUnit,
  message: PromptHistoryMessage,
  start = 0,
  end = message.text.length
): Fragment => ({
  sourceRevision: unit.ref.revision,
  sourceHash: unit.ref.hash,
  sourceSceneNumber: unit.sourceSceneNumber,
  messageId: message.id,
  role: message.role,
  offsetUtf16: start,
  totalUtf16: message.text.length,
  text: message.text.slice(start, end),
});
const wholeFragments = (units: SourceUnit[]) =>
  units.flatMap((unit) => unit.messages.map((message) => fragment(unit, message)));
function addUsage(total: Usage, result: ProviderResult) {
  for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const)
    total[key] =
      total[key] === null || result.usage[key] === null ? null : total[key] + result.usage[key];
}
function summaryRequest(
  target: ModelSnapshot,
  previousSummary: string | null,
  fragments: Fragment[],
  sceneScope: ReturnType<typeof sourceSceneScope>,
  policy: ReturnType<typeof contextSummaryPolicy>,
  userNotes: import('../../core/notes.js').AuthorNote[] = [],
  priorities?: string
): ProviderRequest {
  const { generation, targetSummaryTokens } = policy;
  return {
    role: 'context',
    ...modelRequestFields(target),
    stable: {
      contract: SUMMARY_CONTRACT,
      tools: [],
    },
    generation,
    contextBudget: contextBudgetForModel(target),
    input: {
      task: 'Merge all supplied conversation fragments into the complete previous summary. Return only the merged summary.',
      controls: {
        purpose: 'input-context-compaction',
        targetSummaryTokens,
        ...(priorities?.trim() ? { priorities } : {}),
      },
      source: {
        kind: 'derived-conversation-summary',
        sceneScope,
        previousSummary,
        userNotes: modelAuthorNotes(userNotes) as unknown as Json,
        fragments: fragments as unknown as Json,
      },
    },
  };
}
function summaryInputTokens(request: ProviderRequest, target: ModelSnapshot): number {
  return measureProviderRequest(request, target).estimatedInputTokens;
}
function utf16End(text: string, start: number, size: number): number {
  let end = Math.min(text.length, start + size);
  if (
    end < text.length &&
    end > start &&
    /[\uD800-\uDBFF]/u.test(text[end - 1]) &&
    /[\uDC00-\uDFFF]/u.test(text[end])
  )
    end--;
  return end;
}

export async function prepareInputContext(
  snapshot: RunSnapshot,
  hooks: ContextCompactionHooks,
  previous?: ContextPlan
): Promise<{ snapshot: RunSnapshot; usage: Usage }> {
  if (!snapshot.contextPlan) throw new Error('CONTEXT_PLAN_REQUIRED');
  const fixed = structuredClone(snapshot),
    usage = emptyUsage();
  const measureInput = hooks.measureInput ?? measureMainContext;
  let reservedInputTokens = 0;
  const plan: ContextPlan = {
    ...structuredClone(snapshot.contextPlan),
    status: 'pending',
    estimatedInputTokens: null,
    error: null,
    summaryCalls: 0,
    usage,
    ...(previous
      ? {
          compacted: structuredClone(previous.compacted),
          summary: previous.summary,
          dependencyKey: contextDependencyKey(
            fixed,
            previous.compacted.length > 0
              ? { compactedCount: previous.compacted.length }
              : undefined
          ),
        }
      : {}),
  };
  plan.recentSourceRevisions = fixed.history
    .slice(plan.compacted.length)
    .map((source) => source.revision);
  let estimate = Infinity;
  const progress = async () => {
    plan.summaryCalls = usage.modelCalls;
    plan.estimatedInputTokens = Number.isFinite(estimate) ? estimate : null;
    try {
      await hooks.onProgress(structuredClone(plan));
    } catch {
      fail('CONTEXT_PROGRESS_SAVE_FAILED');
    }
    if (hooks.signal.aborted) fail('CANCELLED');
  };
  const projected = () => ({
    ...withContextProjection(fixed, plan.compacted, plan.summary),
    contextPlan: structuredClone({ ...plan, status: 'ready' as const }),
  });
  const measure = () => {
    const measured = measureInput(projected());
    estimate = measured.estimatedInputTokens + reservedInputTokens;
    return measured.snapshot;
  };
  try {
    const budget = validateContextBudget(plan.budget),
      limit = budget.inputTokenLimit;
    if (hooks.signal.aborted) fail('CANCELLED');
    for (const source of fixed.history) {
      const hash = sha256Hex(source.text);
      if (source.contentHash !== undefined && source.contentHash !== hash)
        fail('CONTEXT_SOURCE_HASH_MISMATCH');
    }
    const allRefs = contextSourceRefs(fixed);
    const sceneScope = sourceSceneScope(fixed);
    if (
      JSON.stringify(plan.compacted) !== JSON.stringify(allRefs.slice(0, plan.compacted.length)) ||
      plan.compacted.length > allRefs.length ||
      (plan.compacted.length > 0 && !plan.summary?.trim())
    )
      fail('CONTEXT_CHECKPOINT_INVALID');
    if (!hooks.measureInput && fixed.loreContext)
      fixed.loreContext = fitFixedLoreContext(
        withContextProjection(fixed, allRefs, plan.summary)
      ).loreContext;
    if (hooks.reserveInputTokens) {
      const fixedTokens = measureInput(
        withContextProjection(fixed, allRefs, null)
      ).estimatedInputTokens;
      const fixedWithSummary = plan.summary
        ? measureInput(withContextProjection(fixed, allRefs, plan.summary)).estimatedInputTokens
        : fixedTokens;
      reservedInputTokens = Math.min(
        hooks.reserveInputTokens,
        Math.max(0, Math.floor(limit * TARGET_RATIO - fixedTokens)),
        Math.max(0, Math.floor(limit * CONTEXT_COMPACTION_TRIGGER_RATIO - fixedWithSummary))
      );
      const summaryModel = hooks.summaryModel ?? fixed.profile?.contextModel;
      const ordinaryInputTokens = measureInput(projected()).estimatedInputTokens;
      if (
        ordinaryInputTokens <= limit * CONTEXT_COMPACTION_TRIGGER_RATIO ||
        !summaryModel ||
        summaryModel.enabled === false ||
        fixed.settings.maxCalls <= (hooks.reserveCalls ?? 1)
      )
        reservedInputTokens = Math.min(
          reservedInputTokens,
          Math.max(0, Math.floor(limit * CONTEXT_COMPACTION_TRIGGER_RATIO - ordinaryInputTokens))
        );
    }
    let prepared = measure();
    const keepRecentScenes =
      typeof hooks.keepRecentScenes === 'number' && Number.isSafeInteger(hooks.keepRecentScenes)
        ? Math.min(10, Math.max(1, hooks.keepRecentScenes))
        : 2;
    const visibleHistory = visibleStoryHistory(fixed);
    const restrictedRevisions = new Set(
      (fixed.narrative?.visibleHistory ?? [])
        .filter((scene) => scene.kind === 'restricted')
        .map((scene) => scene.sourceId)
    );
    const scenes = numberedContextScenes(visibleHistory);
    const manualTarget =
      hooks.reason === 'manual' ? (scenes.at(-keepRecentScenes - 1)?.sceneNumber ?? 0) : 0;
    if (
      estimate <= limit * CONTEXT_COMPACTION_TRIGGER_RATIO &&
      plan.compacted.length >= manualTarget
    ) {
      plan.status = 'ready';
      await progress();
      return {
        snapshot: { ...prepared, contextPlan: structuredClone(plan) },
        usage: structuredClone(usage),
      };
    }
    if (fixed.loreContext) fixed.loreContext = resetCompactedLore(fixed.loreContext);
    const fixedEstimate =
      measureInput(withContextProjection(fixed, allRefs, plan.summary)).estimatedInputTokens +
      reservedInputTokens;
    if (fixedEstimate > limit) fail('CONTEXT_FIXED_INPUT_TOO_LARGE');
    const target = structuredClone(hooks.summaryModel ?? fixed.profile?.contextModel);
    if (!target) fail('MODEL_REQUIRED:context');
    if (target.enabled === false) fail('CONTEXT_SUMMARY_MODEL_DISABLED');
    const fixedWithoutSummary = plan.summary
      ? measureInput(withContextProjection(fixed, allRefs, null)).estimatedInputTokens +
        reservedInputTokens
      : fixedEstimate;
    if (
      !Number.isFinite(fixedWithoutSummary) ||
      fixedWithoutSummary >= limit * CONTEXT_COMPACTION_TRIGGER_RATIO
    )
      fail('CONTEXT_FIXED_INPUT_TOO_LARGE');
    const summaryPolicy = contextSummaryPolicy({
      purpose: 'conversation',
      summaryLength: fixed.profile?.summaryLength?.conversation,
      consumerInputTokenLimit: limit,
      generation: generationFromModel(target),
      fixedInputTokens: fixedWithoutSummary,
      protocol: target.connection.protocol,
      modelId: target.modelId,
    });
    const summaryLimit = contextBudgetForModel(target).inputTokenLimit * SUMMARY_INPUT_RATIO;
    const fits = (summary: string | null, fragments: Fragment[]) => {
      try {
        return (
          summaryInputTokens(
            summaryRequest(
              target,
              summary,
              fragments,
              sceneScope,
              summaryPolicy,
              fixed.story?.notes ?? [],
              hooks.reason === 'manual' ? hooks.priorities : undefined
            ),
            target
          ) <= summaryLimit
        );
      } catch (error) {
        if (error instanceof ProviderContractError && error.code === 'REQUEST_TOO_LARGE')
          return false;
        throw error;
      }
    };
    const logical = projectVisibleLogicalHistory(
      fixed,
      structuredClone(fixed.nativeRisuExecution?.history ?? fixed.logicalHistory ?? []).map(
        (message) => ({ ...message, text: projectStoryUiText(message.text) })
      )
    );
    const messagesBySource = new Map<string, PromptHistoryMessage[]>();
    for (const message of logical) {
      if (message.current || !message.sourceRevision) continue;
      const group = messagesBySource.get(message.sourceRevision) ?? [];
      group.push(message);
      messagesBySource.set(message.sourceRevision, group);
    }
    const units: SourceUnit[] = scenes.map(({ source, sceneNumber }) => {
      const restricted = restrictedRevisions.has(source.revision);
      const requestExcluded = source.sceneContext?.requestEnabled === false || restricted;
      const messages = messagesBySource.get(source.revision) ?? [];
      return {
        ref: allRefs[sceneNumber - 1],
        sourceSceneNumber: sceneNumber,
        requestExcluded,
        ...(restricted ? { restricted: true } : {}),
        messages: requestExcluded
          ? messages.filter((message) => message.role !== 'user')
          : messages,
      };
    });
    const check = async (): Promise<Connection> => {
      if (hooks.signal.aborted) fail('CANCELLED');
      let connection: Connection;
      try {
        connection = await hooks.authorize(structuredClone(target.connection));
      } catch {
        return fail('CONNECTION_NOT_AUTHORIZED');
      }
      if (hooks.signal.aborted) fail('CANCELLED');
      if (
        !connection.enabled ||
        connection.id !== target.connectionId ||
        connection.protocol !== target.connection.protocol ||
        connection.endpoint !== target.connection.endpoint ||
        connection.credentialRef !== target.connection.credentialRef
      )
        fail('CONNECTION_NOT_AUTHORIZED');
      return connection;
    };
    const summarize = async (summary: string | null, fragments: Fragment[]): Promise<string> => {
      if (
        !Number.isSafeInteger(fixed.settings.maxCalls) ||
        usage.modelCalls >= fixed.settings.maxCalls - (hooks.reserveCalls ?? 1)
      )
        fail('CONTEXT_COMPACTION_CALL_LIMIT');
      const authorized = await check();
      let attempt: string | undefined,
        boundaryError: ContextFailureCode | undefined,
        result: ProviderResult;
      try {
        result = await executeProvider(
          transportConnection(authorized),
          summaryRequest(
            target,
            summary,
            fragments,
            sceneScope,
            summaryPolicy,
            fixed.story?.notes ?? [],
            hooks.reason === 'manual' ? hooks.priorities : undefined
          ),
          {
            signal: hooks.signal,
            resolveCredential: hooks.resolveCredential,
            executeCodex: hooks.executeCodex,
            timeoutMs: hooks.timeoutMs ?? target.timeoutMs,
            onWire: async (wire) => {
              try {
                await check();
              } catch (error) {
                boundaryError = contextFailureCode(error, 'CONNECTION_NOT_AUTHORIZED');
                throw error;
              }
              try {
                attempt = await hooks.onAttemptStart(wire);
              } catch (error) {
                boundaryError = 'CONTEXT_ATTEMPT_START_FAILED';
                throw error;
              }
              usage.modelCalls++;
              plan.summaryCalls = usage.modelCalls;
              try {
                await check();
              } catch (error) {
                boundaryError = contextFailureCode(error, 'CONNECTION_NOT_AUTHORIZED');
                throw error;
              }
            },
          }
        );
      } catch {
        result = {
          status: hooks.signal.aborted ? 'cancelled' : 'error',
          text: '',
          toolCalls: [],
          refusal: null,
          error: { code: hooks.signal.aborted ? 'CANCELLED' : 'CONTEXT_PROVIDER_EXECUTION_FAILED' },
          usage: {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            raw: null,
            priceRevision: null,
          },
          opaqueState: null,
        };
      }
      if (attempt !== undefined) {
        addUsage(usage, result);
        try {
          await hooks.onAttemptFinish(attempt, { ...structuredClone(result), opaqueState: null });
        } catch {
          fail('CONTEXT_ATTEMPT_FINISH_FAILED');
        }
      }
      if (hooks.signal.aborted || result.status === 'cancelled') fail('CANCELLED');
      if (boundaryError) fail(boundaryError);
      if (result.status === 'refused' || result.refusal) fail('CONTEXT_COMPACTION_REFUSED');
      if (result.error?.code === 'UNEXPECTED_EOF') fail('CONTEXT_COMPACTION_EOF');
      if (result.status === 'partial') fail('CONTEXT_COMPACTION_PARTIAL');
      if (result.status === 'tool_calls' || result.toolCalls.length)
        fail('CONTEXT_COMPACTION_UNEXPECTED_TOOLS');
      if (result.error?.code === 'EMPTY_COMPLETION' || result.error?.code === 'EMPTY_RESPONSE')
        fail('CONTEXT_COMPACTION_EMPTY');
      if (result.status !== 'completed' || result.error)
        fail(
          result.error?.code === 'TIMEOUT'
            ? 'CONTEXT_COMPACTION_TIMEOUT'
            : 'CONTEXT_COMPACTION_PROVIDER_ERROR'
        );
      if (attempt === undefined) fail('CONTEXT_ATTEMPT_MISSING');
      if (!result.text.trim()) fail('CONTEXT_COMPACTION_EMPTY');
      if (result.text.length > SOURCE_TEXT_MAX_CHARS) fail('CONTEXT_SUMMARY_TOO_LARGE');
      return result.text;
    };
    const validateUnit = (unit: SourceUnit) => {
      const pair =
        unit.messages.length === 2 &&
        unit.messages[0].role === 'user' &&
        unit.messages[1].role === 'assistant' &&
        unit.messages.every((message) => message.sourceKind === undefined);
      const nativeGroup =
        unit.messages.length > 0 &&
        unit.messages.every(
          (message, index) =>
            message.id === `native:${unit.ref.revision}:${index}` &&
            message.sourceHash === unit.ref.hash &&
            message.role === (index === unit.messages.length - 1 ? 'assistant' : 'user')
        );
      const assistantOnly =
        unit.messages.length === 1 &&
        unit.messages[0].role === 'assistant' &&
        (unit.requestExcluded || unit.messages[0].sourceKind === 'authored-start');
      if (
        (!pair && !assistantOnly && !nativeGroup) ||
        (!unit.restricted &&
          unit.messages.some(
            (message) => message.sourceHash !== undefined && message.sourceHash !== unit.ref.hash
          ))
      )
        fail('CONTEXT_LOGICAL_PAIR_MISSING');
    };
    await progress();
    while (estimate > limit * TARGET_RATIO || plan.compacted.length < manualTarget) {
      if (hooks.signal.aborted) fail('CANCELLED');
      const remaining = units.filter((unit) => unit.sourceSceneNumber > plan.compacted.length);
      if (!remaining.length) {
        if (estimate <= limit * CONTEXT_COMPACTION_TRIGGER_RATIO) break;
        fail('CONTEXT_FIXED_INPUT_TOO_LARGE');
      }
      const candidates = remaining.slice(0, Math.max(1, remaining.length - keepRecentScenes));
      const batch: SourceUnit[] = [];
      if (hooks.reason === 'manual') {
        let low = 0,
          high = candidates.length;
        if (fits(plan.summary, wholeFragments(candidates))) low = high;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (fits(plan.summary, wholeFragments(candidates.slice(0, middle)))) low = middle;
          else high = middle - 1;
        }
        batch.push(...candidates.slice(0, low));
        for (const unit of batch) validateUnit(unit);
      } else {
        for (const unit of candidates) {
          validateUnit(unit);
          if (!fits(plan.summary, wholeFragments([...batch, unit]))) break;
          batch.push(unit);
          const projectedEstimate = measureInput(
            withContextProjection(fixed, allRefs.slice(0, unit.sourceSceneNumber), plan.summary)
          ).estimatedInputTokens;
          if (
            projectedEstimate + reservedInputTokens <= limit * TARGET_RATIO &&
            unit.sourceSceneNumber >= manualTarget
          )
            break;
        }
      }
      let nextSummary: string;
      if (batch.length) nextSummary = await summarize(plan.summary, wholeFragments(batch));
      else {
        const unit = candidates[0];
        validateUnit(unit);
        batch.push(unit);
        let stagedSummary = plan.summary,
          messageIndex = 0,
          offset = 0;
        while (messageIndex < unit.messages.length) {
          const fragments: Fragment[] = [];
          while (messageIndex < unit.messages.length) {
            const message = unit.messages[messageIndex],
              whole = fragment(unit, message, offset);
            if (fits(stagedSummary, [...fragments, whole])) {
              fragments.push(whole);
              messageIndex++;
              offset = 0;
              continue;
            }
            let low = 1,
              high = message.text.length - offset,
              end = offset;
            while (low <= high) {
              const size = Math.floor((low + high) / 2),
                trialEnd = utf16End(message.text, offset, size);
              if (
                trialEnd > offset &&
                fits(stagedSummary, [...fragments, fragment(unit, message, offset, trialEnd)])
              ) {
                end = trialEnd;
                low = size + 1;
              } else high = size - 1;
            }
            if (end > offset) {
              fragments.push(fragment(unit, message, offset, end));
              offset = end;
            }
            if (!fragments.length) fail('CONTEXT_SUMMARY_TARGET_TOO_SMALL');
            break;
          }
          stagedSummary = await summarize(stagedSummary, fragments);
          await progress();
        }
        nextSummary = stagedSummary!;
      }
      plan.summary = nextSummary;
      // Checkpoints validate a contiguous ancestry prefix, including skipped scenes.
      plan.compacted = allRefs.slice(0, batch.at(-1)!.sourceSceneNumber);
      plan.dependencyKey = contextDependencyKey(fixed, {
        compactedCount: plan.compacted.length,
      });
      plan.recentSourceRevisions = fixed.history
        .slice(plan.compacted.length)
        .map((source) => source.revision);
      prepared = measure();
      await progress();
    }
    plan.status = 'ready';
    await progress();
    return {
      snapshot: { ...prepared, contextPlan: structuredClone(plan) },
      usage: structuredClone(usage),
    };
  } catch (error) {
    plan.status = 'failed';
    let code: ContextFailureCode = hooks.signal.aborted ? 'CANCELLED' : contextFailureCode(error);
    plan.error = code;
    plan.summaryCalls = usage.modelCalls;
    plan.estimatedInputTokens = Number.isFinite(estimate) ? estimate : null;
    try {
      await hooks.onProgress(structuredClone(plan));
    } catch {
      code = 'CONTEXT_PROGRESS_SAVE_FAILED';
      plan.error = code;
    }
    throw new ContextCompactionError(code, structuredClone(usage), structuredClone(plan));
  }
}
