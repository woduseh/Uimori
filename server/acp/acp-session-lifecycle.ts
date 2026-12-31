import { randomUUID } from 'node:crypto';
import {
  acpScopeKey,
  acpScopeToWire,
  acpThoughtOption,
  type AcpConfigOption,
  type AcpConnectionState,
  type AcpMessage,
  type AcpScope,
  type AcpSession,
  type AcpSessionDetail,
  type AcpStreamEvent,
} from '../../core/acp.js';
import { AppError } from '../app-errors.js';
import type { Store } from '../store.js';
import type { AcpPaths } from './acp-environment.js';
import { collectUnattachedSessionBrainImages } from './acp-image-airlock.js';
import { type AcpProcess, isAcpAuthError, resolveAcpExecutable } from './acp-process.js';
import {
  buildAcpSessionDetail,
  normalizeConfigOptions,
  requireAcpSessionRow,
  rowToSession,
  stripContextHeader,
  type SessionMemory,
  type SessionRow,
} from './acp-runtime-helpers.js';
import { extractAgyAccountTier, mergeAgyConfigOptions } from './agy-models.js';

export type AcpSessionLifecycleHost = {
  readonly store: Store;
  readonly paths: AcpPaths;
  readonly sessions: Map<string, SessionMemory>;
  readonly activeSessionIds: Set<string>;
  readonly bridgeSessions: Map<string, string>;
  readonly replaying: Map<string, AcpMessage[]>;
  readonly replayPromises: Map<string, Promise<void>>;
  readonly resumePromises: Map<string, Promise<AcpProcess>>;
  currentExecutable(): string;
  getProc(): AcpProcess | null;
  getState(): AcpConnectionState;
  setState(next: AcpConnectionState): void;
  setLastError(message: string | null): void;
  setAccountTier(tier: string): void;
  getConfigOptions(): AcpConfigOption[];
  updateConfigOptions(merged: AcpConfigOption[]): void;
  getMemory(sessionId: string, chatId?: string | null): SessionMemory;
  buildMcpServers(bridgeId?: string): Record<string, unknown>[];
  buildSessionMeta(mcpServers: Record<string, unknown>[]): Record<string, unknown>;
  registerBridgeForSession(bridgeId: string, sessionId: string): void;
  unregisterBridge(bridgeId: string): void;
  ensureProcess(): Promise<AcpProcess>;
  markSessionActive(proc: AcpProcess, id: string, memory: SessionMemory): void;
  touchActiveSession(id: string): void;
  forgetSession(id: string): void;
  emit(sessionId: string, event: AcpStreamEvent): void;
  notifySessionsChanged(): void;
  maybeFlushPendingExecutableRefresh(): void;
  scheduleIdleShutdown(): void;
};

export async function applyAcpSessionConfig(
  host: AcpSessionLifecycleHost,
  proc: AcpProcess,
  sessionId: string,
  modelId: string | null,
  thoughtLevel: string | null
): Promise<AcpConfigOption[]> {
  const memory = host.sessions.get(sessionId);
  if (!memory) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
  // A failed or partially applied change leaves the executable's state uncertain.
  // Do not commit the requested settings or send a prompt on that assumption.
  memory.needsConfig = true;
  let latest = memory.configOptions;
  const applyOne = async (configId: 'model' | 'thought_level', value: string | null) => {
    if (!value) return;
    let response: { configOptions?: unknown } | undefined;
    try {
      response = await proc.request('session/set_config_option', {
        sessionId,
        configId,
        value,
      });
    } catch {
      throw new AppError(409, 'ACP_CONFIG_REJECTED');
    }
    if (host.sessions.get(sessionId) !== memory) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
    const currentProc = host.getProc();
    if (proc !== currentProc || !proc.alive) throw new AppError(503, 'ACP_UNAVAILABLE');
    const parsed = normalizeConfigOptions(response?.configOptions);
    if (!parsed.length) return;
    latest = mergeAgyConfigOptions(latest.length ? latest : host.getConfigOptions(), parsed);
    host.updateConfigOptions(latest);
    memory.configOptions = latest;
    host.emit(sessionId, { type: 'config.updated', configOptions: latest });
    const selected = parsed.find((item) => item.id === 'model' || item.category === 'model');
    const effort = acpThoughtOption(parsed, selected?.currentValue ?? modelId);
    if (
      (modelId && selected?.currentValue && selected.currentValue !== modelId) ||
      (configId === 'thought_level' && effort?.currentValue && effort.currentValue !== value)
    )
      throw new AppError(409, 'ACP_CONFIG_REJECTED');
  };
  await applyOne('model', modelId);
  await applyOne('thought_level', thoughtLevel);
  memory.needsConfig = false;
  return latest;
}

export async function ensureAcpSessionActive(
  host: AcpSessionLifecycleHost,
  row: SessionRow
): Promise<AcpProcess> {
  const existingResume = host.resumePromises.get(row.id);
  if (existingResume) return existingResume;
  const task = (async (): Promise<AcpProcess> => {
    const memory = host.getMemory(row.id, row.chat_id);
    const pendingReplay = host.replayPromises.get(row.id);
    if (pendingReplay) await pendingReplay;
    if (memory.historyState === 'failed') throw new AppError(409, 'ACP_HISTORY_UNAVAILABLE');
    const proc = await host.ensureProcess();
    if (host.sessions.get(row.id) !== memory) throw new AppError(404, 'ACP_SESSION_NOT_FOUND');
    if (host.activeSessionIds.has(row.id)) return proc;
    const bridgeId = row.id;
    const mcpServers = host.buildMcpServers(bridgeId);
    host.registerBridgeForSession(bridgeId, row.id);
    try {
      const response = (await proc.request(
        'session/resume',
        {
          sessionId: row.id,
          cwd: host.paths.workDir,
          mcpServers,
          _meta: host.buildSessionMeta(mcpServers),
        },
        30_000
      )) as { configOptions?: unknown; models?: unknown; _meta?: unknown } | undefined;
      host.markSessionActive(proc, row.id, memory);
      const tier = extractAgyAccountTier(response?._meta);
      if (tier) host.setAccountTier(tier);
      const parsed = normalizeConfigOptions(response?.configOptions);
      const merged = mergeAgyConfigOptions(host.getConfigOptions(), parsed, response?.models);
      if (merged.length) {
        host.updateConfigOptions(merged);
        memory.configOptions = merged;
      }
      return proc;
    } catch (error) {
      if (!host.activeSessionIds.has(row.id) && host.bridgeSessions.get(bridgeId) === row.id) {
        host.unregisterBridge(bridgeId);
      }
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (isAcpAuthError(message)) {
        host.setState('login_required');
        host.setLastError(message);
        throw new AppError(503, 'ACP_LOGIN_REQUIRED');
      }
      throw new AppError(409, 'ACP_SESSION_EXPIRED');
    }
  })();
  host.resumePromises.set(row.id, task);
  try {
    return await task;
  } finally {
    if (host.resumePromises.get(row.id) === task) {
      host.resumePromises.delete(row.id);
    }
  }
}

function insertAcpSession(
  host: AcpSessionLifecycleHost,
  input: { scope: AcpScope; title?: string },
  sessionId: string,
  configOptions: AcpConfigOption[],
  effectiveModel: string | null,
  effectiveThought: string | null
): AcpSession {
  const chatId = input.scope.kind === 'chat' ? input.scope.chatId : null;
  if (chatId) host.store.chat(chatId);
  const now = new Date().toISOString();
  const scopeKey = acpScopeKey(input.scope);
  const scope = acpScopeToWire(input.scope);
  const title = input.title?.trim() || '새 도우미 대화';

  host.store.db
    .prepare(
      `INSERT INTO acp_sessions(id, scope_key, chat_id, scope, title, model_id, thought_level, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      sessionId,
      scopeKey,
      chatId,
      JSON.stringify(scope),
      title,
      effectiveModel,
      effectiveThought,
      now,
      now
    );

  host.getMemory(sessionId, chatId).configOptions = configOptions;
  host.notifySessionsChanged();
  host.scheduleIdleShutdown();
  return {
    id: sessionId,
    scopeKey,
    chatId,
    scope,
    title,
    modelId: effectiveModel,
    thoughtLevel: effectiveThought,
    createdAt: now,
    updatedAt: now,
  };
}

export async function createAcpSession(
  host: AcpSessionLifecycleHost,
  input: {
    scope: AcpScope;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }
): Promise<AcpSession> {
  if (input.scope.kind === 'chat') {
    host.store.chat(input.scope.chatId);
  }
  const proc = await host.ensureProcess();
  const bridgeId = randomUUID();
  const mcpServers = host.buildMcpServers(bridgeId);
  let response: {
    sessionId?: string;
    configOptions?: unknown;
    models?: unknown;
    _meta?: unknown;
  };
  try {
    response = (await proc.request(
      'session/new',
      {
        cwd: host.paths.workDir,
        mcpServers,
        _meta: host.buildSessionMeta(mcpServers),
      },
      30_000
    )) as { sessionId?: string; configOptions?: unknown; models?: unknown; _meta?: unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    host.setLastError(message);
    if (isAcpAuthError(message)) {
      host.setState('login_required');
      throw new AppError(503, 'ACP_LOGIN_REQUIRED');
    }
    throw new AppError(503, 'ACP_UNAVAILABLE');
  }

  const sessionId = typeof response?.sessionId === 'string' ? response.sessionId : randomUUID();
  const chatId = input.scope.kind === 'chat' ? input.scope.chatId : null;
  const tier = extractAgyAccountTier(response?._meta);
  if (tier) host.setAccountTier(tier);
  const parsedConfig = normalizeConfigOptions(response?.configOptions);
  const mergedConfig = mergeAgyConfigOptions(
    host.getConfigOptions(),
    parsedConfig,
    response?.models
  );
  if (mergedConfig.length) {
    host.updateConfigOptions(mergedConfig);
  }
  const memory = host.getMemory(sessionId, chatId);
  memory.configOptions = mergedConfig.length ? mergedConfig : [...host.getConfigOptions()];
  memory.historyState = 'loaded';
  host.touchActiveSession(sessionId);
  host.registerBridgeForSession(bridgeId, sessionId);

  try {
    if (input.modelId || input.thoughtLevel) {
      await applyAcpSessionConfig(
        host,
        proc,
        sessionId,
        input.modelId ?? null,
        input.thoughtLevel ?? null
      );
    }

    const effectiveModel =
      input.modelId ??
      memory.configOptions.find((opt) => opt.id === 'model' || opt.category === 'model')
        ?.currentValue ??
      null;
    const effectiveThought =
      input.thoughtLevel ??
      acpThoughtOption(memory.configOptions, effectiveModel)?.currentValue ??
      null;

    return insertAcpSession(
      host,
      input,
      sessionId,
      memory.configOptions,
      effectiveModel,
      effectiveThought
    );
  } catch (error) {
    if (host.sessions.get(sessionId) === memory) host.forgetSession(sessionId);
    host.scheduleIdleShutdown();
    throw error;
  }
}

export async function readAcpSessionDetail(
  host: AcpSessionLifecycleHost,
  id: string
): Promise<AcpSessionDetail> {
  const row = requireAcpSessionRow(host.store, id);
  const memory = host.getMemory(id, row.chat_id);

  const existingReplay = host.replayPromises.get(id);
  if (existingReplay) {
    await existingReplay;
    return buildAcpSessionDetail(row, memory, host.getConfigOptions());
  }

  if (
    memory.historyState !== 'loaded' &&
    memory.messages.length === 0 &&
    !memory.configuring &&
    !memory.startingTurn &&
    !memory.liveTurn
  ) {
    const resolved = resolveAcpExecutable(host.currentExecutable());
    const state = host.getState();
    if (resolved.found && state !== 'login_required' && state !== 'missing') {
      let replayTask!: Promise<void>;
      replayTask = (async () => {
        const bridgeId = id;
        try {
          const proc = await host.ensureProcess();
          if (host.sessions.get(id) !== memory) return;
          const replayBuffer: AcpMessage[] = [];
          const mcpServers = host.buildMcpServers(bridgeId);
          host.replaying.set(id, replayBuffer);
          host.registerBridgeForSession(bridgeId, id);
          try {
            const response = (await proc.request(
              'session/load',
              {
                sessionId: id,
                cwd: host.paths.workDir,
                mcpServers,
                _meta: host.buildSessionMeta(mcpServers),
              },
              30_000
            )) as { configOptions?: unknown; models?: unknown; _meta?: unknown } | undefined;
            host.markSessionActive(proc, id, memory);
            const tier = extractAgyAccountTier(response?._meta);
            if (tier) host.setAccountTier(tier);
            const parsed = normalizeConfigOptions(response?.configOptions);
            const merged = mergeAgyConfigOptions(host.getConfigOptions(), parsed, response?.models);
            if (merged.length) {
              host.updateConfigOptions(merged);
              memory.configOptions = merged;
            }
            memory.messages = replayBuffer.map((message) => {
              if (message.role === 'user') {
                return { ...message, text: stripContextHeader(message.text) };
              }
              const discovered = collectUnattachedSessionBrainImages(
                host.paths,
                id,
                message.text,
                new Set()
              );
              return discovered.length > 0 ? { ...message, generatedImages: discovered } : message;
            });
            memory.historyState = 'loaded';
          } finally {
            if (host.replaying.get(id) === replayBuffer) {
              host.replaying.delete(id);
            }
          }
          host.scheduleIdleShutdown();
        } catch {
          // Keep a failed replay retryable. A new turn here would make a partial
          // transcript appear complete and suppress all subsequent loads.
          memory.historyState = 'failed';
          if (!host.activeSessionIds.has(id) && host.bridgeSessions.get(bridgeId) === id) {
            host.unregisterBridge(bridgeId);
          }
        } finally {
          if (host.replayPromises.get(id) === replayTask) {
            host.replayPromises.delete(id);
          }
        }
      })();
      host.replayPromises.set(id, replayTask);
      await replayTask;
    }
  }

  return buildAcpSessionDetail(row, memory, host.getConfigOptions());
}

export async function updateAcpSession(
  host: AcpSessionLifecycleHost,
  input: {
    id: string;
    title?: string;
    modelId?: string;
    thoughtLevel?: string;
  }
): Promise<AcpSession> {
  const row = requireAcpSessionRow(host.store, input.id);
  const nextModel = input.modelId ?? row.model_id;
  let nextThought = input.thoughtLevel ?? row.thought_level;
  if (input.modelId !== undefined || input.thoughtLevel !== undefined) {
    const memory = host.getMemory(row.id, row.chat_id);
    if (memory.liveTurn || memory.startingTurn || memory.configuring) {
      throw new AppError(409, 'ACP_TURN_BUSY');
    }
    if (!host.getProc()?.alive) {
      // An idle preference change must not start the CLI. Verify it on the next turn.
      memory.needsConfig = true;
      const options = host.getConfigOptions();
      if (input.modelId !== undefined && input.thoughtLevel === undefined && options.length > 0) {
        const thought = acpThoughtOption(options, nextModel);
        if (!thought?.options.some((item) => item.value === nextThought)) {
          nextThought = thought?.currentValue || null;
        }
      }
    } else {
      memory.configuring = true;
      try {
        const proc = await ensureAcpSessionActive(host, row);
        const latest = await applyAcpSessionConfig(
          host,
          proc,
          row.id,
          memory.needsConfig ? nextModel : (input.modelId ?? null),
          input.thoughtLevel ?? null
        );
        if (input.modelId !== undefined && input.thoughtLevel === undefined) {
          const thought = acpThoughtOption(latest, nextModel);
          nextThought = thought?.currentValue || null;
        }
      } finally {
        memory.configuring = false;
        host.maybeFlushPendingExecutableRefresh();
        host.scheduleIdleShutdown();
      }
    }
  }

  const nextTitle = input.title?.trim() ?? requireAcpSessionRow(host.store, row.id).title;
  const updatedAt = new Date().toISOString();
  host.store.db
    .prepare(
      'UPDATE acp_sessions SET title=?, model_id=?, thought_level=?, updated_at=? WHERE id=?'
    )
    .run(nextTitle, nextModel, nextThought, updatedAt, row.id);

  const updated = rowToSession({
    ...row,
    title: nextTitle,
    model_id: nextModel,
    thought_level: nextThought,
    updated_at: updatedAt,
  });
  host.emit(row.id, { type: 'session.updated', session: updated });
  host.notifySessionsChanged();
  return updated;
}
