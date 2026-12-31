import { useId, useMemo, useState } from 'react';
import type { ThemeDefinition } from '../../../core/themes.js';
import { LazyStoryUi } from './LazyStoryUi.js';
import { StoryBoardSlots } from './StoryBoardSlots.js';
import { storyUiPreview } from './story-ui-preview.js';
import { scopedStoryBoardCss } from './story-ui-theme.js';
import './story-board.css';

const previewSlots = [
  { id: 'status', label: '현황' },
  { id: 'relations', label: '관계도' },
] as const;

export function StoryUiThemePreview({
  storyUi,
  mode,
}: {
  storyUi: ThemeDefinition['storyUi'];
  mode?: 'light' | 'dark';
}) {
  const boardId = useId();
  const [selectedSlot, setSelectedSlot] = useState<string>(previewSlots[0].id);
  const boardCss = useMemo(
    () => scopedStoryBoardCss(storyUi?.boardCss ?? '', boardId),
    [storyUi?.boardCss, boardId]
  );
  const block = <LazyStoryUi segment={storyUiPreview} customTheme={storyUi} />;
  if (!boardCss) {
    return mode ? (
      <div className="story-ui-preview-stage" data-preview-theme={mode}>
        {block}
      </div>
    ) : (
      block
    );
  }
  return (
    <div
      className="story-board-body story-board-preview"
      data-story-board-custom={boardId}
      data-preview-theme={mode}
    >
      <style>{boardCss}</style>
      <StoryBoardSlots items={previewSlots} selectedId={selectedSlot} onSelect={setSelectedSlot} />
      {block}
    </div>
  );
}
