import { memo } from 'react';
import { IconButton } from '../../ui/IconButton.js';
import { CardsIcon, CloseIcon, DropdownIcon } from '../../ui/ui-icons.js';
import type { StoryBoardPin } from '../story/useStoryBoard.js';
import { extractStoryPinHeader } from './story-pin-header.js';
import './pinned-board-dock.css';

export const PinnedBoardDock = memo(function PinnedBoardDock({
  pin,
  translated,
  onOpen,
  onUndock,
}: {
  pin: StoryBoardPin;
  translated: boolean;
  onOpen: () => void;
  onUndock: () => void;
}) {
  const header = extractStoryPinHeader(pin, translated);
  return (
    <div
      className="pinned-board-dock"
      role="region"
      aria-label={'고정 현황판 요약'}
      data-testid="pinned-board-dock"
      data-pin-slot={pin.slot}
    >
      <div className="pinned-board-dock-inner">
        <button
          type="button"
          className="pinned-board-dock-trigger"
          data-testid="pinned-board-dock-trigger"
          onClick={onOpen}
        >
          <CardsIcon size={16} className="pinned-board-dock-icon" aria-hidden="true" />
          <span className="pinned-board-dock-title">{header.title}</span>
          {header.subtitle && <span className="pinned-board-dock-subtitle">{header.subtitle}</span>}
          <DropdownIcon size={14} className="pinned-board-dock-chevron" aria-hidden="true" />
        </button>
        <IconButton
          label={'상단 고정 해제'}
          icon={CloseIcon}
          size={14}
          className="pinned-board-dock-close"
          data-testid="pinned-board-dock-close"
          onClick={onUndock}
        />
      </div>
    </div>
  );
});
