import type { RunSnapshot } from '../../core/types.js';
import { ChatOptionsStore } from '../chat/chat-options.js';
import { freezeReservationSnapshot } from '../execution/reservation-snapshot.js';
import type { Store } from '../store.js';

export function helperWritingSnapshot(store: Store, chatId: string): RunSnapshot {
  const chat = store.chat(chatId),
    profile = store.product.snapshot(chatId, 'inspect', chat.headRevision);
  new ChatOptionsStore(store).freeze(profile);
  const iso = new Date().toISOString();
  const snapshot: RunSnapshot = {
    chatId,
    parentRevision: chat.headRevision,
    settingsRevision: chat.settingsRevision,
    settings: structuredClone(chat.settings),
    request: 'Retrieve story context for the helper',
    history: store.history(chat.headRevision),
    resources: store.product.resources(chatId, profile),
    profile,
    executionClock: { iso, unix: Math.floor(Date.parse(iso) / 1000) },
  };
  return freezeReservationSnapshot(store, snapshot, {
    purpose: 'helper-context',
  });
}
