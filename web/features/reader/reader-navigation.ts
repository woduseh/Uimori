import type { ReaderDestination } from '../../../core/reader-target.js';

// Only a live navigation can confirm a view. URLs, bookmarks and history
// restore the same passage without replaying that side effect.
export type ReaderNavigationTarget = ReaderDestination & { onVisible?: () => void };

export type ReaderView = Readonly<{
  chat: string;
  source: string;
  destination: 'story' | 'library';
}>;
export type ReaderNavigation = ReaderView & { readonly epoch: number };
export type ReaderNavigationAction =
  | { kind: 'chat'; chat: string }
  | { kind: 'source'; source: string }
  | { kind: 'library' }
  | { kind: 'restore'; view: ReaderView }
  | { kind: 'chat-deleted' }
  | { kind: 'rebase-source'; source: string };

export function transitionReaderNavigation(
  current: ReaderNavigation,
  action: ReaderNavigationAction
): ReaderNavigation {
  const epoch = current.epoch + 1;
  switch (action.kind) {
    case 'chat':
      return { chat: action.chat, source: '', destination: 'story', epoch };
    case 'source':
      return { ...current, source: action.source, epoch };
    case 'library':
      return { ...current, destination: 'library', epoch };
    case 'restore':
      return { ...action.view, epoch };
    case 'chat-deleted':
      return { chat: '', source: '', destination: 'library', epoch };
    case 'rebase-source':
      return { ...current, source: action.source };
  }
}
