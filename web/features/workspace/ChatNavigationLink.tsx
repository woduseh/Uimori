import { type ReactNode, useEffect, useRef } from 'react';
import { prefetchChatReader } from '../story/useReaderLoader.js';

const HOVER_DELAY_MS = 120;

export function ChatNavigationLink({
  chatId,
  selected,
  onSelect,
  className,
  title,
  children,
}: {
  chatId: string;
  selected: boolean;
  onSelect: (id: string) => void;
  className: string;
  title?: string;
  children: ReactNode;
}) {
  const timer = useRef<number | undefined>(undefined);
  function cancelHover() {
    window.clearTimeout(timer.current);
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={className}
      title={title}
      aria-current={selected ? 'page' : undefined}
      onPointerEnter={(event) => {
        if (selected || event.pointerType === 'touch' || event.buttons) return;
        const button = event.currentTarget;
        cancelHover();
        timer.current = window.setTimeout(() => {
          if (button.isConnected && !button.hasAttribute('aria-current'))
            prefetchChatReader(chatId);
        }, HOVER_DELAY_MS);
      }}
      onPointerLeave={cancelHover}
      onPointerCancel={cancelHover}
      onFocus={() => {
        cancelHover();
        if (!selected) prefetchChatReader(chatId);
      }}
      onClick={() => {
        cancelHover();
        onSelect(chatId);
      }}
    >
      {children}
    </button>
  );
}
