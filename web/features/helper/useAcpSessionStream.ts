import { acpEndpoints } from '#contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AcpMessage,
  AcpSessionDetail,
  AcpStreamEvent,
  AcpToolCallState,
} from '../../../core/acp.js';
import { callEndpoint } from '../../lib/api.js';
import { appErrorUiMessage, toUiMessage } from '../../lib/api-errors.js';
import { parseOwnJson } from '../../lib/json.js';
import { liveStream } from '../../lib/live-stream.js';
import { queryKeys } from '../../lib/query-client.js';
import {
  type AcpBufferedDelta,
  type AcpStreamBatcherDeps,
  createAcpStreamBatcher,
} from './acp-stream-batcher.js';

const STREAMING_MESSAGE_ID = '__acp_streaming__';

function waitingForHistory(detail: AcpSessionDetail): boolean {
  return !detail.loadedFromAcp && !detail.running && detail.messages.length === 0;
}

function upsertToolCall(
  toolCalls: AcpToolCallState[] | undefined,
  next: AcpToolCallState
): AcpToolCallState[] {
  const list = [...(toolCalls ?? [])];
  const index = list.findIndex((item) => item.toolCallId === next.toolCallId);
  if (index >= 0) list[index] = next;
  else list.push(next);
  return list;
}

function updateStreamingAssistant(
  messages: AcpMessage[],
  updater: (current: AcpMessage) => AcpMessage
): AcpMessage[] {
  const list = [...messages];
  const last = list.at(-1);
  if (last?.role === 'assistant' && !last.error && !last.stopReason) {
    list[list.length - 1] = updater(last);
    return list;
  }
  const fresh: AcpMessage = {
    id: STREAMING_MESSAGE_ID,
    role: 'assistant',
    text: '',
    createdAt: new Date().toISOString(),
  };
  list.push(updater(fresh));
  return list;
}

export function applyBufferedDeltas(
  current: AcpSessionDetail | null,
  delta: AcpBufferedDelta
): AcpSessionDetail | null {
  if (!current || (!delta.text && !delta.thought)) return current;
  return {
    ...current,
    running: true,
    messages: updateStreamingAssistant(current.messages, (msg) => ({
      ...msg,
      ...(delta.text ? { text: msg.text + delta.text } : {}),
      ...(delta.thought ? { thought: (msg.thought ?? '') + delta.thought } : {}),
    })),
  };
}

export function applyStreamEvent(
  current: AcpSessionDetail | null,
  event: AcpStreamEvent
): AcpSessionDetail | null {
  if (event.type === 'snapshot') return event.detail;
  if (!current) return current;

  switch (event.type) {
    case 'turn.started': {
      const existing = current.messages.some((item) => item.id === event.message.id);
      const messages = existing ? current.messages : [...current.messages, event.message];
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(messages, (msg) => msg),
      };
    }
    case 'message.delta':
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(current.messages, (msg) => ({
          ...msg,
          text: msg.text + event.text,
        })),
      };
    case 'thought.delta':
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(current.messages, (msg) => ({
          ...msg,
          thought: (msg.thought ?? '') + event.text,
        })),
      };
    case 'tool.update':
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(current.messages, (msg) => ({
          ...msg,
          toolCalls: upsertToolCall(msg.toolCalls, event.toolCall),
        })),
      };
    case 'plan.updated':
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(current.messages, (msg) => ({
          ...msg,
          plan: event.entries,
        })),
      };
    case 'image.added':
      return {
        ...current,
        running: true,
        messages: updateStreamingAssistant(current.messages, (msg) => {
          const existing = msg.generatedImages ?? [];
          if (existing.some((item) => item.url === event.image.url)) return msg;
          return {
            ...msg,
            generatedImages: [...existing, event.image],
          };
        }),
      };
    case 'permission.requested': {
      const exists = current.pendingPermissions.some(
        (item) => item.requestId === event.permission.requestId
      );
      return {
        ...current,
        pendingPermissions: exists
          ? current.pendingPermissions.map((item) =>
              item.requestId === event.permission.requestId ? event.permission : item
            )
          : [...current.pendingPermissions, event.permission],
      };
    }
    case 'permission.resolved':
      return {
        ...current,
        pendingPermissions: current.pendingPermissions.filter(
          (item) => item.requestId !== event.requestId
        ),
      };
    case 'usage.updated':
      return { ...current, usage: event.usage };
    case 'config.updated':
      return { ...current, configOptions: event.configOptions };
    case 'session.updated':
      return { ...current, session: event.session };
    case 'turn.finished': {
      const withoutPlaceholder = current.messages.filter(
        (item) => item.id !== STREAMING_MESSAGE_ID && item.id !== event.message.id
      );
      return {
        ...current,
        running: false,
        pendingPermissions: [],
        messages: [...withoutPlaceholder, event.message],
      };
    }
    case 'turn.failed': {
      const updated = updateStreamingAssistant(current.messages, (msg) => ({
        ...msg,
        id: msg.id === STREAMING_MESSAGE_ID ? `failed-${Date.now()}` : msg.id,
        error: event.error,
      }));
      return {
        ...current,
        running: false,
        pendingPermissions: [],
        messages: updated,
      };
    }
  }
}

export function useAcpSessionStream(
  sessionId: string | null,
  active: boolean,
  deps?: AcpStreamBatcherDeps
) {
  const queryClient = useQueryClient();
  const [detail, setDetail] = useState<AcpSessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const activeSessionRef = useRef<string | null>(sessionId);
  activeSessionRef.current = sessionId;
  const readVersion = useRef(0);
  const reading = useRef(false);
  const initialized = useRef(false);
  const depsRef = useRef<AcpStreamBatcherDeps | undefined>(deps);
  depsRef.current = deps;

  const reload = useCallback(async (id: string, signal?: AbortSignal) => {
    if (signal?.aborted || activeSessionRef.current !== id) return;
    const version = ++readVersion.current;
    const current = () =>
      !signal?.aborted && activeSessionRef.current === id && readVersion.current === version;
    reading.current = true;
    setLoading(true);
    try {
      const next = (await callEndpoint(
        acpEndpoints.readSession,
        { id },
        signal
      )) as AcpSessionDetail;
      if (!current()) return;
      if (waitingForHistory(next)) {
        setError(appErrorUiMessage('ACP_HISTORY_UNAVAILABLE'));
        return;
      }
      initialized.current = true;
      setDetail(next);
      setError(null);
    } catch (cause) {
      if (!current()) return;
      setError(toUiMessage(cause, '도우미 대화를 불러오지 못했어요.'));
    } finally {
      if (current()) {
        reading.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!sessionId || !active) {
      if (!sessionId) {
        setDetail(null);
        setError(null);
        setLoading(false);
        setDisconnected(false);
      }
      return;
    }

    const controller = new AbortController();
    setDetail((current) => (current?.session.id === sessionId ? current : null));
    setError(null);
    setDisconnected(false);
    void reload(sessionId, controller.signal);
    let subscribed = false;

    // A cold subscription starts with an empty placeholder while GET replays
    // history. Once a real snapshot or its deltas arrive, the stream is newer.
    const acceptStream = () => {
      readVersion.current++;
      reading.current = false;
      setError(null);
      setDisconnected(false);
      setLoading(false);
    };
    const batcher = createAcpStreamBatcher({
      onFlush: (delta) => {
        if (activeSessionRef.current !== sessionId || !initialized.current) return;
        acceptStream();
        setDetail((current) => applyBufferedDeltas(current, delta));
      },
      onEvent: (event, pendingDelta) => {
        if (activeSessionRef.current !== sessionId) return;
        if (event.type === 'snapshot') {
          const reconnect = subscribed;
          subscribed = true;
          if (waitingForHistory(event.detail)) {
            if (reconnect && !reading.current) void reload(sessionId, controller.signal);
            return;
          }
          initialized.current = true;
        }
        if (!initialized.current) return;
        acceptStream();
        setDetail((current) => {
          const flushed = pendingDelta ? applyBufferedDeltas(current, pendingDelta) : current;
          return applyStreamEvent(flushed, event);
        });
        if (
          event.type === 'session.updated' ||
          event.type === 'turn.finished' ||
          event.type === 'turn.failed' ||
          event.type === 'turn.started'
        ) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.acpSessionsPrefix });
          if (event.type === 'turn.finished' || event.type === 'turn.failed') {
            void queryClient.invalidateQueries({ queryKey: queryKeys.acpStatus });
          }
        }
      },
      deps: {
        scheduleFrame: (callback) =>
          depsRef.current?.scheduleFrame
            ? depsRef.current.scheduleFrame(callback)
            : requestAnimationFrame(callback),
        cancelFrame: (handle) =>
          depsRef.current?.cancelFrame
            ? depsRef.current.cancelFrame(handle)
            : cancelAnimationFrame(handle),
      },
    });

    const detach = liveStream().attachAcp(sessionId, {
      open: () => {
        if (activeSessionRef.current !== sessionId) return;
        setDisconnected(false);
      },
      error: () => {
        if (activeSessionRef.current !== sessionId) return;
        setDisconnected(true);
      },
      message: (rawData) => {
        if (activeSessionRef.current !== sessionId) return;
        let parsed: AcpStreamEvent;
        try {
          parsed = parseOwnJson(rawData) as AcpStreamEvent;
        } catch {
          return;
        }
        batcher.push(parsed);
      },
    });

    return () => {
      readVersion.current++;
      reading.current = false;
      initialized.current = false;
      controller.abort();
      batcher.cancel();
      detach();
    };
  }, [sessionId, active, reload, queryClient]);

  const refresh = useCallback(() => {
    if (sessionId) void reload(sessionId);
  }, [sessionId, reload]);

  return { detail, loading, error, disconnected, refresh, setDetail };
}
