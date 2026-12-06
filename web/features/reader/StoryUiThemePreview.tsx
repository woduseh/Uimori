import { useId, useMemo } from 'react';
import type { ThemeDefinition } from '../../../core/themes.js';
import { StoryUi } from './LazyStoryUi.js';
import { ScrollStrip } from '../../ui/ScrollStrip.js';
import { storyUiPreview } from './story-ui-preview.js';
import { scopedStoryBoardCss } from './story-ui-theme.js';
import './story-board.css';

export function StoryUiThemePreview({
  storyUi,
  mode,
}: {
  storyUi: ThemeDefinition['storyUi'];
  mode?: 'light' | 'dark';
}) {
  const boardId = useId();
  const boardCss = useMemo(
    () => scopedStoryBoardCss(storyUi?.boardCss ?? '', boardId),
    [storyUi?.boardCss, boardId]
  );
  const block = <StoryUi segment={storyUiPreview} customTheme={storyUi} />;
  if (!boardCss) return mode ? <div data-preview-theme={mode}>{block}</div> : block;
  return (
    <div
      className="story-board-body story-board-preview"
      data-story-board-custom={boardId}
      data-preview-theme={mode}
    >
      <style>{boardCss}</style>
      <ScrollStrip className="story-board-slots" role="tablist" aria-label={'현황 종류'}>
        {['현황', '관계도'].map((label, index) => (
          <button
            key={label}
            type="button"
            role="tab"
            className="secondary"
            aria-selected={index === 0}
            tabIndex={index === 0 ? 0 : -1}
          >
            {label}
          </button>
        ))}
      </ScrollStrip>
      {block}
    </div>
  );
}
