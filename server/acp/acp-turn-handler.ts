import { randomUUID } from 'node:crypto';
import type {
  AcpConfigOption,
  AcpMessage,
  AcpPermissionRequest,
  AcpStreamEvent,
  AcpToolCallState,
} from '../../core/acp.js';
import type { Store } from '../store.js';
import type { AcpPaths } from './acp-environment.js';
import {
  extractTextChunk,
  mapToolStatus,
  normalizeConfigOptions,
  normalizePlanEntries,
  readAcpSessionRow,
  rowToSession,
  type SessionMemory,
} from './acp-runtime-helpers.js';
import { mergeAgyConfigOptions } from './agy-models.js';
import {
  evaluateAcpPermission,
  formatToolCallLabel,
  type AcpPermissionWireParams,
} from './permission-gate.js';

export type AcpTurnEventHost = {
  readonly store: Store;
  readonly paths: AcpPaths;
  readonly sessions: Map<string, SessionMemory>;
  readonly replaying: Map<string, AcpMessage[]>;
  getMemory(sessionId: string): SessionMemory;
  getConfigOptions(): AcpConfigOption[];
  updateConfigOptions(merged: AcpConfigOption[]): void;
  emit(sessionId: string, event: AcpStreamEvent): void;
};

export function failAcpRunningTurns(
  sessions: Map<string, SessionMemory>,
  emit: (sessionId: string, event: AcpStreamEvent) => void,
  errorMessage: string
): boolean {
  let changed = false;
  for (const [sessionId, memory] of sessions) {
    for (const pending of memory.pendingPermissions.values()) {
      pending.resolve('deny');
    }
    memory.pendingPermissions.clear();
    if (memory.liveTurn) {
      changed = true;
      const msg: AcpMessage = {
        ...memory.liveTurn.assistantMessage,
        error: errorMessage,
      };
      memory.messages.push(msg);
      memory.liveTurn = null;
      emit(sessionId, { type: 'turn.failed', error: errorMessage });
    }
  }
  return changed;
}

export function handleAcpSessionUpdate(
  host: AcpTurnEventHost,
  params: Record<string, unknown>
): void {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  if (!sessionId) return;
  const update =
    params.update && typeof params.update === 'object' && !Array.isArray(params.update)
      ? (params.update as Record<string, unknown>)
      : undefined;
  if (!update) return;
  const kind = String(update.sessionUpdate ?? '');

  const replayList = host.replaying.get(sessionId);
  if (replayList) {
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
      const chunk = extractTextChunk(update);
      if (!chunk) return;
      const last = replayList.at(-1);
      if (last && last.role === role) {
        if (last.text.length < 512_000) last.text += chunk;
      } else if (replayList.length < 5_000) {
        replayList.push({
          id: randomUUID(),
          role,
          text: chunk,
          createdAt: new Date().toISOString(),
        });
      }
      return;
    }
    if (kind === 'config_option_update') {
      const parsed = normalizeConfigOptions(update.configOptions);
      if (parsed.length) {
        const merged = mergeAgyConfigOptions(host.getConfigOptions(), parsed);
        host.updateConfigOptions(merged);
        host.getMemory(sessionId).configOptions = merged;
      }
    }
    return;
  }

  const memory = host.sessions.get(sessionId);
  if (!memory) return;

  if (kind === 'config_option_update') {
    const parsed = normalizeConfigOptions(update.configOptions);
    if (parsed.length) {
      const merged = mergeAgyConfigOptions(
        memory.configOptions.length ? memory.configOptions : host.getConfigOptions(),
        parsed
      );
      host.updateConfigOptions(merged);
      memory.configOptions = merged;
      host.emit(sessionId, { type: 'config.updated', configOptions: merged });
    }
    return;
  }

  if (kind === 'usage_update') {
    const used = typeof update.used === 'number' ? update.used : null;
    const size = typeof update.size === 'number' ? update.size : null;
    if (used !== null && size !== null) {
      memory.usage = { used, size };
      host.emit(sessionId, { type: 'usage.updated', usage: memory.usage });
    }
    return;
  }

  if (kind === 'session_info_update') {
    const title = typeof update.title === 'string' ? update.title.trim() : '';
    if (title) {
      const row = readAcpSessionRow(host.store, sessionId);
      if (row && row.title !== title) {
        const updatedAt = new Date().toISOString();
        host.store.db
          .prepare('UPDATE acp_sessions SET title=?, updated_at=? WHERE id=?')
          .run(title.slice(0, 200), updatedAt, sessionId);
        const session = rowToSession({
          ...row,
          title: title.slice(0, 200),
          updated_at: updatedAt,
        });
        host.emit(sessionId, { type: 'session.updated', session });
      }
    }
    return;
  }

  const live = memory.liveTurn;
  if (!live) return;

  if (kind === 'agent_message_chunk') {
    const chunk = extractTextChunk(update);
    if (!chunk) return;
    live.assistantMessage.text += chunk;
    host.emit(sessionId, { type: 'message.delta', text: chunk });
    return;
  }

  if (kind === 'agent_thought_chunk') {
    const chunk = extractTextChunk(update);
    if (!chunk) return;
    live.assistantMessage.thought = (live.assistantMessage.thought ?? '') + chunk;
    host.emit(sessionId, { type: 'thought.delta', text: chunk });
    return;
  }

  if (kind === 'plan' || kind === 'plan_update') {
    const entries = normalizePlanEntries(update.entries ?? update.steps);
    live.assistantMessage.plan = entries;
    host.emit(sessionId, { type: 'plan.updated', entries });
    return;
  }

  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : randomUUID();
    const rawName =
      typeof update.name === 'string'
        ? update.name
        : typeof update.title === 'string'
          ? update.title
          : '';
    const calls = (live.assistantMessage.toolCalls ??= []);
    let existing = calls.find((item) => item.toolCallId === toolCallId);
    const nextStatus = mapToolStatus(update.status);
    if (!existing) {
      existing = {
        toolCallId,
        name: rawName || 'tool',
        title: formatToolCallLabel(rawName || 'tool', update.rawInput),
        status: nextStatus,
      };
      calls.push(existing);
    } else {
      const resolvedFromPlaceholder = Boolean(rawName && existing.name === 'tool');
      if (resolvedFromPlaceholder) {
        existing.name = rawName;
      }
      if (
        existing.status !== 'rejected' &&
        !existing.risk &&
        (resolvedFromPlaceholder || update.rawInput !== undefined)
      ) {
        existing.title = formatToolCallLabel(existing.name, update.rawInput);
      }
      if (existing.status !== 'rejected') {
        existing.status = nextStatus;
      }
    }
    if (typeof update.error === 'string' && update.error) {
      existing.error = update.error;
    }
    host.emit(sessionId, { type: 'tool.update', toolCall: { ...existing } });
  }
}

export async function authorizeAcpToolCall(
  host: AcpTurnEventHost,
  wire: AcpPermissionWireParams,
  signal?: AbortSignal
): Promise<'allow' | 'deny'> {
  const sessionId = typeof wire.sessionId === 'string' ? wire.sessionId : '';
  const toolCallId = wire.toolCall?.toolCallId ?? randomUUID();
  const rawName = wire.toolCall?.name ?? wire.toolCall?.title ?? 'unknown';
  const decision = evaluateAcpPermission(host.store, wire, {
    stagedImagesDir: host.paths.stagedImagesDir,
    brainDir: host.paths.brainDir,
    mcpDir: host.paths.mcpDir,
  });

  const recordToolState = (patch: Partial<AcpToolCallState>) => {
    if (!sessionId) return;
    const memory = host.sessions.get(sessionId);
    const live = memory?.liveTurn;
    if (!live) return;
    const calls = (live.assistantMessage.toolCalls ??= []);
    let item = calls.find((entry) => entry.toolCallId === toolCallId);
    if (!item) {
      item = {
        toolCallId,
        name: rawName,
        title: patch.title ?? formatToolCallLabel(rawName, wire.toolCall?.rawInput),
        status: patch.status ?? 'pending',
      };
      calls.push(item);
    }
    Object.assign(item, patch);
    host.emit(sessionId, { type: 'tool.update', toolCall: { ...item } });
  };

  if (decision.outcome === 'allow') {
    recordToolState({ title: decision.title, status: 'in_progress' });
    return 'allow';
  }

  if (decision.outcome === 'deny') {
    recordToolState({
      title: decision.title,
      status: 'rejected',
      error: decision.reason,
    });
    return 'deny';
  }

  const requestId = randomUUID();
  const permission: AcpPermissionRequest = {
    requestId,
    sessionId,
    toolCallId,
    toolName: decision.toolName,
    ...(decision.action ? { action: decision.action } : {}),
    risk: decision.risk,
    title: decision.title,
    summary: decision.summary,
    createdAt: new Date().toISOString(),
  };
  recordToolState({
    title: decision.title,
    summary: decision.summary,
    risk: decision.risk,
    status: 'pending',
  });

  const memory = host.sessions.get(sessionId);
  const turn = memory?.liveTurn;
  if (!memory || !turn || turn.cancelled || signal?.aborted) return 'deny';
  const abort = () => {
    const pending = memory.pendingPermissions.get(requestId);
    if (!pending) return;
    memory.pendingPermissions.delete(requestId);
    pending.resolve('deny');
    host.emit(sessionId, { type: 'permission.resolved', requestId, decision: 'deny' });
  };
  const chosen = await new Promise<'allow' | 'deny'>((resolveDecision) => {
    memory.pendingPermissions.set(requestId, {
      request: permission,
      options: wire.options,
      resolve: resolveDecision,
    });
    signal?.addEventListener('abort', abort, { once: true });
    host.emit(sessionId, { type: 'permission.requested', permission });
  });
  signal?.removeEventListener('abort', abort);
  if (memory.liveTurn !== turn) return 'deny';

  if (chosen === 'deny') {
    recordToolState({
      title: decision.title,
      summary: decision.summary,
      risk: decision.risk,
      status: 'rejected',
      error: '사용자가 요청을 거절했어요.',
    });
  } else {
    recordToolState({
      title: decision.title,
      summary: decision.summary,
      risk: decision.risk,
      status: 'in_progress',
    });
  }

  return chosen;
}
