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
  modelTimeoutMs,
  workspaceModelRef,
  type Connection,
  type ModelPreset,
} from '../../core/product.js';
import { resolveTokenizerProfile } from '../../core/tokenizer-profiles.js';
import {
  executeProvider,
  transportConnection,
  type Json,
  type ProviderExecutionOptions,
  type ProviderRequest,
  type ProviderResult,
} from '../../core/transport.js';
import type { Settings } from '../../core/types.js';
import {
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
  NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
  type NativeWorkScripts,
  type WorkScriptAuxMessage,
  type WorkScriptAuxRequest,
  type WorkScriptAuxResponse,
  type WorkScriptHookName,
} from '../../core/work-script-types.js';
import { releaseAttemptById } from '../execution/execution-retention.js';
import { promptWorkspace } from '../library/prompt-workspace.js';
import { uncertainAttemptResult } from '../providers/usage-accounting.js';
import type { Store } from '../store.js';

export type WorkScriptProviderHooks = Pick<
  ProviderExecutionOptions,
  'resolveCredential' | 'executeCodex'
>;

export function isWorkScriptAuxEnabled(
  scripts: NativeWorkScripts | undefined,
  chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>
): boolean {
  if (!scripts?.modules.length) return false;
  if (chatSettings?.workScriptAuxEnabled === false) return false;
  if (chatSettings?.workScriptAuxEnabled === true) return true;
  return scripts.aux?.enabled === true;
}

function buildAuxProviderRequest(
  model: ModelPreset,
  connection: Connection,
  request: WorkScriptAuxRequest,
  configuredMaxOutputTokens?: number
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

  const effectiveCap = configuredMaxOutputTokens ?? NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS;
  const fallbackTokens =
    configuredMaxOutputTokens ?? NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_OUTPUT_TOKENS;
  const requestedMaxTokens =
    typeof request.maxOutputTokens === 'number' && Number.isFinite(request.maxOutputTokens)
      ? Math.max(64, Math.min(effectiveCap, Math.floor(request.maxOutputTokens)))
      : fallbackTokens;
  generation.maxOutputTokens =
    typeof generation.maxOutputTokens === 'number'
      ? Math.min(generation.maxOutputTokens, requestedMaxTokens)
      : requestedMaxTokens;

  if (
    typeof request.temperature === 'number' &&
    Number.isFinite(request.temperature) &&
    request.temperature >= 0 &&
    request.temperature <= 2
  ) {
    generation.temperature = request.temperature;
  }
  validateModelOptions(generation, connection.protocol);

  const systemParts: string[] = [];
  if (typeof request.system === 'string' && request.system.trim()) {
    systemParts.push(request.system.trim());
  }
  if (request.format === 'json') {
    systemParts.push(
      'Return strictly valid JSON only with no surrounding markdown fence or prose.'
    );
  }

  let taskText = '';
  if (Array.isArray(request.messages) && request.messages.length > 0) {
    const normalized: WorkScriptAuxMessage[] = request.messages
      .filter(
        (m): m is WorkScriptAuxMessage =>
          Boolean(m) &&
          typeof m === 'object' &&
          (m.role === 'system' || m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string'
      )
      .slice(0, 24);
    for (const m of normalized) {
      if (m.role === 'system') systemParts.push(m.content);
    }
    const turns = normalized.filter((m) => m.role !== 'system');
    taskText = turns
      .map((m) => (m.role === 'assistant' ? `[Assistant]\n${m.content}` : `[User]\n${m.content}`))
      .join('\n\n');
  } else if (typeof request.prompt === 'string') {
    taskText = request.prompt;
  }

  return {
    role: 'script',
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
    stable: { contract: systemParts.join('\n\n'), tools: [] },
    input: { task: taskText.trim() || 'Respond concisely.', controls: {} },
  };
}

function tryExtractJson(text: string): Json | undefined {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate) as Json;
  } catch {
    return undefined;
  }
}

export function createWorkScriptAuxBridge(
  store: Store,
  params: {
    chatId: string;
    runId?: string | null;
    hookName: WorkScriptHookName;
    scripts: NativeWorkScripts;
    chatSettings?: Pick<Settings, 'workScriptAuxEnabled'>;
    providerHooks?: WorkScriptProviderHooks;
    signal?: AbortSignal;
  }
): (request: WorkScriptAuxRequest, callSignal?: AbortSignal) => Promise<WorkScriptAuxResponse> {
  const enabled = isWorkScriptAuxEnabled(params.scripts, params.chatSettings);
  const maxCalls = Math.min(
    NATIVE_WORK_SCRIPT_AUX_HARD_MAX_CALLS,
    Math.max(1, params.scripts.aux?.maxCallsPerHook ?? NATIVE_WORK_SCRIPT_AUX_DEFAULT_MAX_CALLS)
  );
  const configuredMaxOutputTokens =
    params.scripts.aux?.maxOutputTokens !== undefined
      ? Math.min(
          NATIVE_WORK_SCRIPT_AUX_HARD_MAX_OUTPUT_TOKENS,
          Math.max(64, params.scripts.aux.maxOutputTokens)
        )
      : undefined;
  let callCount = 0;

  return async (
    request: WorkScriptAuxRequest,
    callSignal?: AbortSignal
  ): Promise<WorkScriptAuxResponse> => {
    if (!enabled) {
      return { ok: false, error: 'SCRIPT_AUX_DISABLED' };
    }
    if (callSignal?.aborted || params.signal?.aborted) {
      return { ok: false, error: 'SCRIPT_AUX_TIMEOUT' };
    }
    if (callCount >= maxCalls) {
      return { ok: false, error: 'SCRIPT_AUX_CALL_LIMIT' };
    }
    const workspace = promptWorkspace(store);
    // Dedicated auxiliary model ONLY: scriptModel -> contextModel; NEVER falls back to main!
    const selectedRef =
      workspaceModelRef(workspace, 'script') ?? workspaceModelRef(workspace, 'context');
    if (!selectedRef) {
      return { ok: false, error: 'SCRIPT_AUX_MODEL_UNAVAILABLE' };
    }
    let model: ModelPreset;
    let connection: Connection;
    try {
      const snap = store.product.modelSnapshot(selectedRef.id, undefined, false);
      if (snap.enabled === false || snap.connection.enabled === false) {
        return { ok: false, error: 'SCRIPT_AUX_MODEL_DISABLED' };
      }
      model = snap;
      connection = store.product.authorize(snap.connection);
    } catch {
      return { ok: false, error: 'SCRIPT_AUX_MODEL_UNAVAILABLE' };
    }

    callCount++;
    const providerRequest = buildAuxProviderRequest(
      model,
      connection,
      request,
      configuredMaxOutputTokens
    );
    const timeoutMs = Math.min(modelTimeoutMs(model), 40_000);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onAbort, { once: true });
    callSignal?.addEventListener('abort', onAbort, { once: true });
    if (params.signal?.aborted || callSignal?.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let attemptId: string | undefined;
    let result: ProviderResult | undefined;
    try {
      result = await executeProvider(transportConnection(connection), providerRequest, {
        resolveCredential: params.providerHooks?.resolveCredential,
        executeCodex: params.providerHooks?.executeCodex,
        signal: controller.signal,
        timeoutMs,
        beforeTurn: () => {
          controller.signal.throwIfAborted();
          store.product.authorize(connection);
        },
        onWire: (wire) => {
          attemptId = store.attempts.start(
            params.chatId,
            params.runId ?? null,
            null,
            {
              ...wire,
              nativeScript: {
                method: 'axLLM',
                event: `native-work:${params.hookName}`,
                mode: 'otherAx',
              },
            },
            {
              kind: 'script',
              retainContent: false,
            }
          );
        },
      });
      if (attemptId) {
        store.attempts.finish(attemptId, result);
        releaseAttemptById(store.db, attemptId);
      }
    } catch (error) {
      if (attemptId && !result) {
        store.attempts.finish(attemptId, uncertainAttemptResult(controller.signal.aborted));
        releaseAttemptById(store.db, attemptId);
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: controller.signal.aborted ? 'SCRIPT_AUX_TIMEOUT' : message,
      };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      callSignal?.removeEventListener('abort', onAbort);
    }

    if (!result || result.status !== 'completed') {
      return {
        ok: false,
        error: result?.error?.code ?? result?.status ?? 'SCRIPT_AUX_FAILED',
      };
    }
    const parsedJson = request.format === 'json' ? tryExtractJson(result.text) : undefined;
    return {
      ok: true,
      text: result.text,
      ...(parsedJson !== undefined ? { json: parsedJson } : {}),
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costUsd: result.usage.costUsd,
      },
    };
  };
}
