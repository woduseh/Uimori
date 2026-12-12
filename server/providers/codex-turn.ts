import { sha256Hex } from '../../core/sha256.js';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { CODEX_ENDPOINT } from '../../core/codex-protocol.js';
import {
  DEFAULT_HELPER_TASK_TIMEOUT_MINUTES,
  DEFAULT_MODEL_TIMEOUT_MS,
} from '../../core/product.js';
import {
  assertContextBudget,
  DEFAULT_INPUT_TOKEN_LIMIT,
  estimateContextTokens,
} from '../../core/context-budget.js';
import {
  materializeProviderImages,
  PROVIDER_REQUEST_MAX_BYTES,
} from '../../core/provider-images.js';
import { materializeProviderFiles } from '../../core/provider-files.js';
import {
  type Json,
  type ProviderConnection,
  ProviderContractError,
  type ProviderUsage,
} from '../../core/transport.js';
import type { CodexProcess } from './codex-process.js';
import {
  boundedString,
  CODEX_HOST_TOOL_NAMESPACE,
  type CodexExecutionOptions,
  contractError,
  emptyCodexUsage,
  isRecord,
  nonNegativeInt,
  type SessionState,
  type Slots,
  safeCodexError,
  type TurnOutcome,
  type TurnPlan,
  tokenUsageBreakdown,
} from './codex-runtime-primitives.js';

export type CodexTurnHost = {
  getRevision(): number;
  isClosed(): boolean;
  hasAuthAction(): boolean;
  getWorkDir(): string | undefined;
  hostToolContext: AsyncLocalStorage<{ active: boolean }>;
  activeProcesses: Set<CodexProcess>;
  spawnProcess(
    config: Record<string, unknown>,
    maxLineBytes?: number,
    maxWriteBytes?: number
  ): Promise<CodexProcess>;
  readAccount(
    process: CodexProcess,
    signal?: AbortSignal
  ): Promise<{ type: 'chatgpt' | 'apikey' | null; plan: string | null }>;
  closeSession(session: SessionState): Promise<void>;
};

type NativeActivity = {
  id: string;
  type: string;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
};

const TRACKED_NATIVE_ACTIVITY_TYPES = new Set([
  'webSearch',
  'functionCallOutput',
  'imageGeneration',
  'plan',
  'sleep',
  'contextCompaction',
]);

const HANDLED_NOTIFICATION_METHODS = new Set([
  'turn/started',
  'turn/completed',
  'thread/tokenUsage/updated',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
]);

function turnSignature(plan: TurnPlan): string {
  return JSON.stringify([
    plan.modelId,
    plan.baseInstructions,
    plan.developerInstructions,
    plan.dynamicTools,
    plan.config,
    plan.role,
  ]);
}

function validateSessionPreconditions(
  session: SessionState | undefined,
  signature: string,
  plan: TurnPlan
): string | null {
  if (!session) return null;
  if (session.closed) return 'CODEX_SESSION_CLOSED';
  if (session.busy) return 'CODEX_SESSION_BUSY';
  if (
    session.signature &&
    (session.signature !== signature || (plan.maxWriteBytes ?? 0) > (session.maxWriteBytes ?? 0))
  )
    return 'CODEX_SESSION_MISMATCH';
  if (session.unmeasuredContext) return 'CODEX_SESSION_FULL';
  if (session.history.length) {
    try {
      assertContextBudget([...session.history, plan.descriptor], plan.contextBudget);
      if (
        session.reportedTokens !== undefined &&
        session.reportedTokens + estimateContextTokens(plan.descriptor, plan.contextBudget) >
          (plan.contextBudget?.inputTokenLimit ?? DEFAULT_INPUT_TOKEN_LIMIT)
      )
        return 'CODEX_SESSION_FULL';
    } catch {
      return 'CODEX_SESSION_FULL';
    }
  }
  return null;
}

function createNativeActivityTracker(completedItems: Set<string>) {
  const nativeActivities: NativeActivity[] = [];
  const nativeCompactions: NativeActivity[] = [];
  const activityStarted = new Map<string, number>();
  let omittedActivities = 0;
  let omittedCompactions = 0;

  return {
    record(item: Record<string, unknown>, method: string) {
      const type = String(item.type);
      if (!TRACKED_NATIVE_ACTIVITY_TYPES.has(type) || !boundedString(item.id)) return;
      const compaction = type === 'contextCompaction';
      const activities = compaction ? nativeCompactions : nativeActivities;
      let activity = activities.find((entry) => entry.id === item.id);
      if (activity?.finishedAt || (method === 'item/completed' && completedItems.has(item.id)))
        return;
      if (!activity) {
        if (activities.length >= (compaction ? 16 : 64)) {
          if (method === 'item/completed') {
            if (compaction) omittedCompactions++;
            else omittedActivities++;
          }
          return;
        }
        activity = { id: item.id, type, status: 'running' };
        activities.push(activity);
      }
      if (method === 'item/started') {
        if (!activity.startedAt) {
          activity.startedAt = new Date().toISOString();
          activityStarted.set(item.id, performance.now());
        }
        return;
      }
      activity.finishedAt = new Date().toISOString();
      const started = activityStarted.get(item.id);
      if (started !== undefined) {
        activity.elapsedMs = Math.max(0, Math.round(performance.now() - started));
        activityStarted.delete(item.id);
      }
      activity.status =
        item.success === false ||
        item.error != null ||
        item.failure != null ||
        ['failed', 'error'].includes(String(item.status))
          ? 'failed'
          : ['cancelled', 'interrupted'].includes(String(item.status))
            ? 'cancelled'
            : 'completed';
    },
    attachDiagnostics(usage: ProviderUsage, userAborted: boolean) {
      if (
        !nativeActivities.length &&
        !nativeCompactions.length &&
        !omittedActivities &&
        !omittedCompactions
      )
        return;
      const finishedAt = new Date().toISOString();
      for (const activity of [...nativeActivities, ...nativeCompactions]) {
        if (activity.status !== 'running') continue;
        activity.finishedAt = finishedAt;
        activity.status = userAborted ? 'cancelled' : 'interrupted';
        const started = activityStarted.get(activity.id);
        if (started !== undefined)
          activity.elapsedMs = Math.max(0, Math.round(performance.now() - started));
      }
      usage.raw = {
        ...(isRecord(usage.raw) ? (usage.raw as Record<string, Json>) : {}),
        nativeActivity: {
          items: nativeActivities,
          omittedItems: omittedActivities,
          contextCompactions: nativeCompactions,
          omittedContextCompactions: omittedCompactions,
        },
      };
    },
  };
}

type TurnRuntimeState = {
  ended: boolean;
  submitted?: string;
  activeTools: number;
  turnId?: string;
  usage: ProviderUsage;
  output: string;
  outputItem?: string;
  legacyOutput: string;
  progress: Promise<void>;
  progressError?: unknown;
  progressText: string;
  tokenUsageUpdates: number;
  reportedTokens?: number;
  hiddenContext: boolean;
  readonly toolHistory: Json[];
  readonly messagePhases: Map<string, unknown>;
  readonly completedItems: Set<string>;
  readonly itemCounts: Record<string, number>;
  readonly activityTracker: ReturnType<typeof createNativeActivityTracker>;
};

function createTurnRuntimeState(): TurnRuntimeState {
  const completedItems = new Set<string>();
  return {
    ended: false,
    activeTools: 0,
    usage: emptyCodexUsage(),
    output: '',
    legacyOutput: '',
    progress: Promise.resolve(),
    progressText: '',
    tokenUsageUpdates: 0,
    hiddenContext: false,
    toolHistory: [],
    messagePhases: new Map(),
    completedItems,
    itemCounts: {},
    activityTracker: createNativeActivityTracker(completedItems),
  };
}

function attachImageDiagnostics(state: TurnRuntimeState, plan: TurnPlan) {
  if (plan.role !== 'illustration') return;
  state.usage.raw = {
    ...(isRecord(state.usage.raw) ? (state.usage.raw as Record<string, Json>) : {}),
    itemCounts: { ...state.itemCounts },
    tokenUsageUpdates: state.tokenUsageUpdates,
  };
}

function createTurnNotificationHandler({
  state,
  plan,
  session,
  threadId,
  toolSignal,
  emitProgress,
  resolveTurn,
  rejectTurn,
}: {
  state: TurnRuntimeState;
  plan: TurnPlan;
  session: SessionState | undefined;
  threadId: string;
  toolSignal: AbortSignal;
  emitProgress: (text: string) => void;
  resolveTurn: () => void;
  rejectTurn: (reason: unknown) => void;
}) {
  const handleTokenUsage = (params: Record<string, unknown>) => {
    if (!isRecord(params.tokenUsage) || !isRecord(params.tokenUsage.total)) return;
    const total = tokenUsageBreakdown(params.tokenUsage.total);
    const last = tokenUsageBreakdown(params.tokenUsage.last);
    const window = params.tokenUsage.modelContextWindow;
    if (last?.inputTokens !== undefined && nonNegativeInt(window) && window > 0) {
      plan.helperThread?.onUsage({
        used: last.totalTokens ?? last.inputTokens + (last.outputTokens ?? 0),
        size: window,
      });
    }
    if (total?.inputTokens !== undefined && total.outputTokens !== undefined)
      state.reportedTokens = Math.max(
        state.reportedTokens ?? 0,
        total.totalTokens ?? total.inputTokens + total.outputTokens
      );
    const recorded = {
      ...(total ? { total } : {}),
      ...(last ? { last } : {}),
    };
    state.usage = {
      ...emptyCodexUsage(),
      inputTokens: (session ? last : total)?.inputTokens ?? null,
      outputTokens: (session ? last : total)?.outputTokens ?? null,
      raw: {
        kind: 'codex-agent-turn',
        modelCalls: null,
        tokenUsageBasis: session ? 'last' : 'total',
        ...(Object.keys(recorded).length ? { tokenUsage: recorded } : {}),
      },
    };
    state.tokenUsageUpdates++;
    attachImageDiagnostics(state, plan);
  };

  const handleItem = (method: 'item/started' | 'item/completed', item: Record<string, unknown>) => {
    const itemType = String(item.type);
    if (!['userMessage', 'agentMessage'].includes(itemType)) state.hiddenContext = true;
    if (!plan.allowedItems.includes(itemType)) {
      rejectTurn(new ProviderContractError('CODEX_TOOL_NOT_ALLOWED'));
      return;
    }
    state.activityTracker.record(item, method);
    if (
      method === 'item/completed' &&
      boundedString(item.id) &&
      !state.completedItems.has(item.id)
    ) {
      state.completedItems.add(item.id);
      state.itemCounts[itemType] = (state.itemCounts[itemType] ?? 0) + 1;
      attachImageDiagnostics(state, plan);
    }
    if (plan.dynamicTools && item.type === 'agentMessage' && boundedString(item.id)) {
      if (method === 'item/started') state.messagePhases.set(item.id, item.phase);
      if (
        method === 'item/completed' &&
        item.phase === 'commentary' &&
        typeof item.text === 'string'
      ) {
        const text = item.text;
        state.progress = state.progress
          .then(async () => {
            if (!toolSignal.aborted) await plan.onCommentary?.(text);
          })
          .catch((caught) => {
            state.progressError = caught;
            rejectTurn(caught);
          });
      }
    }
    if (!['userMessage', 'reasoning', 'agentMessage'].includes(itemType)) state.legacyOutput = '';
    if (method === 'item/completed' && item.type === 'agentMessage' && item.phase === 'commentary')
      state.legacyOutput = '';
    if (
      method === 'item/completed' &&
      item.type === 'agentMessage' &&
      (item.phase === 'final_answer' || item.phase == null)
    ) {
      if (
        !boundedString(item.id) ||
        typeof item.text !== 'string' ||
        item.text.length > 2_000_000 ||
        (item.phase === 'final_answer' && state.outputItem && state.outputItem !== item.id)
      ) {
        rejectTurn(new ProviderContractError('CODEX_INVALID_OUTPUT'));
        return;
      }
      if (item.phase === 'final_answer') {
        state.outputItem = item.id;
        state.output = item.text;
      } else state.legacyOutput = item.text;
    }
    try {
      plan.onItem?.(item, method);
    } catch {
      rejectTurn(new ProviderContractError('CODEX_INVALID_OUTPUT'));
    }
  };

  const handleTurnCompleted = (params: Record<string, unknown>) => {
    if (
      !isRecord(params.turn) ||
      params.turn.status !== 'completed' ||
      params.turn.error != null ||
      state.activeTools > 0
    ) {
      rejectTurn(
        new ProviderContractError(
          params.turn && isRecord(params.turn) && params.turn.status === 'interrupted'
            ? 'CODEX_EXECUTION_INTERRUPTED'
            : 'CODEX_TURN_FAILED'
        )
      );
      return;
    }
    const finalText = state.outputItem ? state.output : state.legacyOutput;
    if (plan.dynamicTools && !finalText.startsWith(state.progressText)) {
      rejectTurn(new ProviderContractError('PUBLIC_TEXT_CHANGED'));
      return;
    }
    emitProgress(finalText.slice(state.progressText.length));
    state.ended = true;
    resolveTurn();
  };

  return (method: string, params: unknown) => {
    if (state.ended) return;
    if (state.submitted !== undefined && method !== 'thread/tokenUsage/updated') return;
    if (method === 'uimori/unsupportedRequest') {
      rejectTurn(new ProviderContractError('CODEX_TOOL_NOT_ALLOWED'));
      return;
    }
    if (!HANDLED_NOTIFICATION_METHODS.has(method)) return;
    if (!isRecord(params) || params.threadId !== threadId) return;
    const eventTurn =
      (method === 'turn/started' || method === 'turn/completed') && isRecord(params.turn)
        ? params.turn.id
        : params.turnId;
    // thread/resume replays the previous turn's usage before the new turn starts.
    if (
      plan.helperThread?.id &&
      method === 'thread/tokenUsage/updated' &&
      eventTurn !== state.turnId
    )
      return;
    if (!boundedString(eventTurn) || (state.turnId && eventTurn !== state.turnId)) {
      rejectTurn(new ProviderContractError('CODEX_EVENT_MISMATCH'));
      return;
    }
    state.turnId ??= eventTurn;
    if (method === 'item/agentMessage/delta' && plan.dynamicTools) {
      if (
        typeof params.itemId === 'string' &&
        state.messagePhases.get(params.itemId) === 'final_answer' &&
        typeof params.delta === 'string'
      )
        emitProgress(params.delta);
      return;
    }
    if (method === 'thread/tokenUsage/updated') handleTokenUsage(params);
    if ((method === 'item/started' || method === 'item/completed') && isRecord(params.item))
      handleItem(method, params.item);
    if (method === 'turn/completed') handleTurnCompleted(params);
  };
}

function registerDynamicToolHandler({
  host,
  process,
  state,
  plan,
  session,
  threadId,
  revision,
  signal,
  toolSignal,
  abortCode,
  stopProcess,
  resolveTurn,
  rejectTurn,
}: {
  host: CodexTurnHost;
  process: CodexProcess;
  state: TurnRuntimeState;
  plan: TurnPlan;
  session: SessionState | undefined;
  threadId: string;
  revision: number;
  signal: AbortSignal;
  toolSignal: AbortSignal;
  abortCode: () => string;
  stopProcess: () => Promise<void>;
  resolveTurn: () => void;
  rejectTurn: (reason: unknown) => void;
}): () => void {
  if (!plan.onToolCall || !plan.toolNames) return () => {};
  const onToolCall = plan.onToolCall;
  const names = plan.toolNames;
  let unregister = () => {};
  unregister = process.onDynamicToolCall({
    threadId,
    turnId: () => state.turnId,
    namespace: CODEX_HOST_TOOL_NAMESPACE,
    toolNames: [...names.keys()],
    handle: async (call) => {
      if (state.ended || state.submitted !== undefined || toolSignal.aborted)
        return contractError('CANCELLED');
      state.activeTools++;
      const context = { active: true };
      try {
        const result = await host.hostToolContext.run(context, () =>
          onToolCall(
            {
              name: names.get(call.tool)!,
              arguments: call.arguments as Json,
              callId: call.callId,
            },
            toolSignal
          )
        );
        if (state.ended || toolSignal.aborted) return contractError('CANCELLED');
        if (session)
          state.toolHistory.push({
            tool: call.tool,
            arguments: call.arguments as Json,
            result: result.text,
          });
        state.hiddenContext = true;
        if (result.complete) {
          if (!result.text.trim() || result.text.length > 2_000_000)
            return contractError('CODEX_INVALID_OUTPUT');
          state.submitted = result.text;
          unregister();
          await stopProcess();
          if (signal.aborted || revision !== host.getRevision()) return contractError(abortCode());
          resolveTurn();
          return;
        }
        return {
          contentItems: [
            { type: 'inputText', text: result.text },
            ...(result.images ?? []).map((image) => ({
              type: 'inputImage',
              imageUrl: `data:${image.mime};base64,${image.base64}`,
            })),
          ],
          success: result.success,
        };
      } catch (caught) {
        rejectTurn(caught);
        throw caught;
      } finally {
        context.active = false;
        state.activeTools--;
      }
    },
  });
  return unregister;
}

function registerSteeringHandler({
  process,
  state,
  plan,
  threadId,
  turnId,
  signal,
}: {
  process: CodexProcess;
  state: TurnRuntimeState;
  plan: TurnPlan;
  threadId: string;
  turnId: string;
  signal: AbortSignal;
}): () => void {
  if (state.ended || state.submitted !== undefined || signal.aborted || !plan.onSteerReady)
    return () => {};
  return (
    plan.onSteerReady(async (text) => {
      if (state.ended || state.submitted !== undefined || signal.aborted)
        contractError('CODEX_STEER_UNAVAILABLE');
      const accepted = await process.request<unknown>(
        'turn/steer',
        {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: 'text', text, text_elements: [] }],
        },
        { signal }
      );
      if (!isRecord(accepted) || accepted.turnId !== turnId) contractError('CODEX_EVENT_MISMATCH');
    }) ?? (() => {})
  );
}

async function startOrReuseThread(
  process: CodexProcess,
  host: CodexTurnHost,
  plan: TurnPlan,
  session: SessionState | undefined,
  signal: AbortSignal
): Promise<string> {
  const resumeId = plan.helperThread?.id;
  const started = session?.threadId
    ? { thread: { id: session.threadId }, model: plan.modelId }
    : await process.request<unknown>(
        resumeId ? 'thread/resume' : 'thread/start',
        {
          model: plan.modelId,
          modelProvider: 'openai',
          cwd: host.getWorkDir(),
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: 'read-only',
          // https://learn.chatgpt.com/docs/app-server#start-or-resume-a-thread
          // Codex restores the registered dynamic tools from the saved rollout on resume.
          ...(resumeId
            ? { threadId: resumeId, excludeTurns: true }
            : {
                ephemeral: !plan.helperThread,
                environments: [],
                selectedCapabilityRoots: [],
                ...(plan.dynamicTools ? { dynamicTools: plan.dynamicTools } : {}),
              }),
          ...(plan.baseInstructions ? { baseInstructions: plan.baseInstructions } : {}),
          developerInstructions: plan.developerInstructions,
          config: plan.config,
        },
        { signal }
      );
  if (
    !isRecord(started) ||
    !isRecord(started.thread) ||
    !boundedString(started.thread.id) ||
    (resumeId && started.thread.id !== resumeId) ||
    (plan.helperThread && started.thread.ephemeral === true) ||
    started.model !== plan.modelId
  )
    contractError('CODEX_INVALID_THREAD');
  const id = (started as { thread: { id: string } }).thread.id;
  if (!resumeId) plan.helperThread?.onStarted(id);
  return id;
}

export async function executeCodexTurn(
  host: CodexTurnHost,
  connection: ProviderConnection,
  plan: TurnPlan,
  options: CodexExecutionOptions,
  slots: Slots,
  session?: SessionState
): Promise<TurnOutcome> {
  const fail = (code: string, usage: ProviderUsage): TurnOutcome => ({ ok: false, code, usage });
  const signature = turnSignature(plan);
  const sessionError = validateSessionPreconditions(session, signature, plan);
  if (sessionError) return fail(sessionError, emptyCodexUsage());

  const helperLimit = DEFAULT_HELPER_TASK_TIMEOUT_MINUTES * 60_000;
  const duration =
    options.timeoutMs ?? (plan.helperThread ? helperLimit : DEFAULT_MODEL_TIMEOUT_MS);
  if (
    !Number.isSafeInteger(duration) ||
    duration < 1 ||
    duration > (plan.helperThread ? helperLimit : 1_800_000)
  )
    return fail('INVALID_TIMEOUT', emptyCodexUsage());

  if (session) session.busy = true;
  let reusable = false;
  const timeout = AbortSignal.timeout(duration);
  const signal = AbortSignal.any([options.signal, timeout]);
  const toolAbort = new AbortController();
  const toolSignal = AbortSignal.any([signal, toolAbort.signal]);
  const state = createTurnRuntimeState();

  let process: CodexProcess | undefined;
  let threadId: string | undefined;
  let slotAcquired = false;
  let offNotification = () => {};
  let offExit = () => {};
  let offTools = () => {};
  let offSteering = () => {};
  let rejectTurn: (reason: unknown) => void = () => {};
  let processStop: Promise<void> | undefined;

  const aborted = () =>
    rejectTurn(new ProviderContractError(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT'));
  const stopProcess = () =>
    (processStop ??= (async () => {
      if (process && threadId && state.turnId)
        await process
          .request('turn/interrupt', { threadId, turnId: state.turnId }, { timeoutMs: 500 })
          .catch(() => {});
      await process?.close();
    })());
  const stopOnAbort = () => {
    aborted();
    void stopProcess();
  };
  const abortCode = () =>
    options.signal.aborted ? 'CANCELLED' : timeout.aborted ? 'TIMEOUT' : 'CODEX_AUTH_CHANGED';

  try {
    const revision = host.getRevision();
    if (!session?.slots) {
      await slots.acquire(signal, host.isClosed());
      slotAcquired = true;
      if (session) session.slots = slots;
    }
    if (session?.closed) contractError('CODEX_SESSION_CLOSED');
    if (revision !== host.getRevision()) contractError('CODEX_AUTH_CHANGED');
    if (session?.revision !== undefined && session.revision !== revision)
      contractError('CODEX_AUTH_CHANGED');

    const maxWriteBytes = session
      ? Math.max(plan.maxWriteBytes ?? 0, PROVIDER_REQUEST_MAX_BYTES + 1024 * 1024)
      : plan.maxWriteBytes;
    process =
      session?.process ?? (await host.spawnProcess(plan.config, plan.maxLineBytes, maxWriteBytes));
    if (session) {
      session.process = process;
      session.revision = revision;
      session.signature = signature;
      session.maxWriteBytes ??= maxWriteBytes;
    }
    if (revision !== host.getRevision() || host.hasAuthAction())
      return fail('CODEX_AUTH_CHANGED', state.usage);

    host.activeProcesses.add(process);
    signal.addEventListener('abort', stopOnAbort, { once: true });
    if (signal.aborted) return fail(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT', state.usage);

    await process.start();
    if ((await host.readAccount(process, signal)).type !== 'chatgpt')
      contractError('CODEX_LOGIN_REQUIRED');
    if (revision !== host.getRevision()) contractError('CODEX_AUTH_CHANGED');
    if (signal.aborted) return fail(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT', state.usage);

    const withImages = plan.imagePrompt
      ? await materializeProviderImages(plan.input, { prompt: plan.imagePrompt }, options, signal)
      : plan.input;
    const input = plan.imagePrompt
      ? await materializeProviderFiles(
          withImages,
          { prompt: plan.imagePrompt },
          options,
          'codex-app-server-v1',
          signal
        )
      : withImages;
    await options.onWire?.({
      connectionId: connection.id,
      protocol: connection.protocol,
      role: plan.role,
      modelId: plan.modelId,
      method: 'RPC',
      url: CODEX_ENDPOINT,
      headers: {},
      body: plan.descriptor,
      bodySha256: sha256Hex(JSON.stringify(plan.descriptor)),
      stablePrefixSha256: sha256Hex(plan.stablePrefix),
    });
    if (signal.aborted || revision !== host.getRevision()) return fail(abortCode(), state.usage);

    threadId = await startOrReuseThread(process, host, plan, session, signal);
    if (session) session.threadId = threadId;

    let resolveTurn!: () => void;
    let rejectCallbacks: (reason: unknown) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      rejectCallbacks = reject;
    });
    void stopped.catch(() => {});
    const completed = new Promise<void>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = (reason) => {
        state.ended = true;
        toolAbort.abort();
        rejectCallbacks(reason);
        reject(reason);
      };
    });
    void completed.catch(() => {});

    const emitProgress = (text: string) => {
      if (!plan.dynamicTools || !text || state.ended || toolSignal.aborted) return;
      if (state.progressText.length + text.length > 2_000_000) {
        rejectTurn(new ProviderContractError('CODEX_INVALID_OUTPUT'));
        return;
      }
      state.progressText += text;
      const offset = state.progressText.length;
      state.progress = state.progress
        .then(async () => {
          if (!toolSignal.aborted) await options.onProgress?.({ text, offset });
        })
        .catch((caught) => {
          state.progressError = caught;
          rejectTurn(caught);
        });
    };

    offTools = registerDynamicToolHandler({
      host,
      process,
      state,
      plan,
      session,
      threadId,
      revision,
      signal,
      toolSignal,
      abortCode,
      stopProcess,
      resolveTurn,
      rejectTurn,
    });
    offExit = process.onExit(() => {
      if (state.submitted === undefined)
        rejectTurn(new ProviderContractError('CODEX_EXECUTION_INTERRUPTED'));
    });
    offNotification = process.onNotification(
      createTurnNotificationHandler({
        state,
        plan,
        session,
        threadId,
        toolSignal,
        emitProgress,
        resolveTurn,
        rejectTurn,
      })
    );

    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    await options.beforeTurn?.();

    const turn = await process.request<unknown>(
      'turn/start',
      {
        threadId,
        model: plan.modelId,
        input,
        ...(plan.outputSchema ? { outputSchema: plan.outputSchema } : {}),
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        // thread/resume has no environments parameter. An empty turn override disables access.
        ...(plan.helperThread ? { environments: [] } : {}),
        ...(plan.effort ? { effort: plan.effort } : {}),
      },
      { signal }
    );
    if (
      !isRecord(turn) ||
      !isRecord(turn.turn) ||
      !boundedString(turn.turn.id) ||
      (state.turnId && turn.turn.id !== state.turnId)
    )
      contractError('CODEX_EVENT_MISMATCH');
    state.turnId = (turn as { turn: { id: string } }).turn.id;

    offSteering = registerSteeringHandler({
      process,
      state,
      plan,
      threadId,
      turnId: state.turnId,
      signal,
    });

    await completed;
    await Promise.race([state.progress, stopped]);
    if (state.progressError) throw state.progressError;
    if (signal.aborted || revision !== host.getRevision()) return fail(abortCode(), state.usage);
    if (toolSignal.aborted) return fail('CODEX_EXECUTION_INTERRUPTED', state.usage);

    if (state.submitted !== undefined)
      state.usage.raw = {
        ...(isRecord(state.usage.raw) ? (state.usage.raw as Record<string, Json>) : {}),
        completion: 'host-submission',
        usageComplete: false,
      };
    const finalText = state.outputItem ? state.output : state.legacyOutput;
    reusable = state.submitted === undefined && !session?.closed;
    if (session && reusable) {
      session.history.push(plan.descriptor, ...state.toolHistory, finalText);
      session.unmeasuredContext = state.hiddenContext && state.reportedTokens === undefined;
      if (state.reportedTokens !== undefined)
        session.reportedTokens = Math.max(session.reportedTokens ?? 0, state.reportedTokens);
    }
    return { ok: true, output: state.submitted ?? finalText, usage: state.usage };
  } catch (caught) {
    return fail(
      options.signal.aborted ? 'CANCELLED' : timeout.aborted ? 'TIMEOUT' : safeCodexError(caught),
      state.usage
    );
  } finally {
    state.activityTracker.attachDiagnostics(state.usage, options.signal.aborted);
    const interrupted = toolSignal.aborted;
    state.ended = true;
    toolAbort.abort();
    signal.removeEventListener('abort', aborted);
    signal.removeEventListener('abort', stopOnAbort);
    offNotification();
    offExit();
    offTools();
    offSteering();
    if (session) session.busy = false;
    if (session && !reusable) await host.closeSession(session);
    if (process && !session) {
      if (interrupted) await stopProcess();
      else await process.close();
      host.activeProcesses.delete(process);
    }
    if (slotAcquired && !session) slots.release();
  }
}
