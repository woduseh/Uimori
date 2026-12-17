import { useSyncExternalStore } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { createTextStore } from './text-store.js';

export type ComposerDraft = ReturnType<typeof createTextStore>;

export function applyComposerPrefillText(
  current: string,
  mode: 'insert' | 'replace',
  text: string,
  maxChars = REQUEST_TEXT_MAX_CHARS
): string {
  let next = text;
  if (mode === 'insert' && current.trim()) {
    const sep = current.endsWith('\n') ? '' : '\n\n';
    next = `${current}${sep}${text}`;
  }
  return next.slice(0, maxChars);
}

export function useComposerDraftText(draft: ComposerDraft) {
  return useSyncExternalStore(draft.subscribe, draft.read);
}

export function useComposerDraftEmpty(draft: ComposerDraft) {
  return useSyncExternalStore(draft.subscribe, () => !draft.read().trim());
}
