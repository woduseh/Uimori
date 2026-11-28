import { useEffect, useState } from 'react';
import type { ChatWorldState } from '../core/world-state.js';
import { api } from './api.js';

export function useWorldStateSummary(chatId: string, refreshKey: string | number) {
  const [state, setState] = useState<ChatWorldState | null>(null);
  useEffect(() => {
    void refreshKey;
    if (!chatId) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    void api<ChatWorldState>(
      `/chats/${encodeURIComponent(chatId)}/world-state`,
      undefined,
      'GET',
      controller.signal
    )
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [chatId, refreshKey]);
  return state;
}
