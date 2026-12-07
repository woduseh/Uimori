import type { KeyboardEvent } from 'react';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import './story-board.css';

export type StoryBoardSlotItem = {
  id: string;
  label: string;
};

export function StoryBoardSlots({
  items,
  selectedId,
  onSelect,
}: {
  items: readonly StoryBoardSlotItem[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const selectedIndex = Math.max(
    0,
    items.findIndex((item) => item.id === selectedId)
  );

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!items.length) return;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (selectedIndex + 1) % items.length;
    else if (event.key === 'ArrowLeft')
      nextIndex = (selectedIndex - 1 + items.length) % items.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = items[nextIndex];
    if (target) onSelect(target.id);
    event.currentTarget
      .querySelectorAll<HTMLButtonElement>(':scope > [role="tab"]')
      [nextIndex]?.focus();
  }

  return (
    <ScrollStrip
      className="story-board-slots"
      role="tablist"
      aria-label={'현황 종류'}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="secondary"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(item.id)}
          >
            {item.label}
          </button>
        );
      })}
    </ScrollStrip>
  );
}
