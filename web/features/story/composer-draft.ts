import { useSyncExternalStore } from 'react';
import type { createTextStore } from './text-store.js';

export type ComposerDraft = ReturnType<typeof createTextStore>;

export function useComposerDraftText(draft: ComposerDraft) {
  return useSyncExternalStore(draft.subscribe, draft.read);
}

export function useComposerDraftEmpty(draft: ComposerDraft) {
  return useSyncExternalStore(draft.subscribe, () => !draft.read().trim());
}
