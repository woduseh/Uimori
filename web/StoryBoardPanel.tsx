import { useId, useMemo, useState, type ReactNode } from 'react';
import type { StoryUiStyleSetting } from '../core/story-ui-style.js';
import type { ThemeDefinition } from '../core/themes.js';
import type { RunReceipt } from '../core/types.js';
import { IconButton } from './IconButton.js';
import { StoryUi } from './LazyStoryUi.js';
import { LoadingState } from './LoadingState.js';
import { ScrollStrip } from './ScrollStrip.js';
import { storyUiPreview } from './story-ui-preview.js';
import { useStoryUiStyleSheet } from './story-ui-style-loader.js';
import { scopedStoryBoardCss, useStoryUiPresentation } from './story-ui-theme.js';
import { CloseIcon } from './ui-icons.js';
import { hasStoryBoardPins, type StoryBoardPin, useStoryBoard } from './useStoryBoard.js';
import './story-board.css';

export { hasStoryBoardPins, type StoryBoardPin, useStoryBoard };

function boardTitle(pin: StoryBoardPin) {
  const message = pin.original.messages[0] as {
    createSurface?: { components?: { id: string; title?: unknown }[] };
  };
  const title = message.createSurface?.components?.find((item) => item.id === 'root')?.title;
  return typeof title === 'string' && title.trim() ? title : pin.slot;
}

export function StoryBoardPanel({
  open,
  modal,
  tabs,
  onClose,
  board,
  style,
  translated,
  chatId,
  headRevision,
  headSourceHash,
  refresh,
  beginAdmission,
}: {
  open: boolean;
  modal?: boolean;
  tabs?: (close: () => void) => ReactNode;
  onClose: () => void;
  board: ReturnType<typeof useStoryBoard>;
  style?: StoryUiStyleSetting;
  translated: boolean;
  chatId?: string;
  headRevision?: string | null;
  headSourceHash?: string | null;
  refresh?: () => Promise<void>;
  beginAdmission?: () => (run: RunReceipt) => void;
}) {
  const [selected, setSelected] = useState('');
  const pin = board.pins.find((item) => item.slot === selected) ?? board.pins[0];
  const segment = (translated && pin?.translated) || pin?.original;
  const boardId = useId();
  const presentation = useStoryUiPresentation(style, segment?.messages);
  const theme = presentation.theme?.storyUi;
  const boardCss = useMemo(
    () => scopedStoryBoardCss(theme?.boardCss ?? '', boardId),
    [theme?.boardCss, boardId]
  );
  const matched =
    segment && !theme && presentation.style !== 'default' ? presentation.style : undefined;
  useStoryUiStyleSheet(matched);
  return (
    <aside
      id="story-board-panel"
      className="story-board-panel"
      hidden={!open}
      role={modal ? 'dialog' : 'region'}
      aria-modal={modal && open ? true : undefined}
      aria-label={'이야기 현황'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
    >
      {tabs ? (
        tabs(onClose)
      ) : (
        <header className="story-board-header">
          <h2>{'이야기 현황'}</h2>
          <IconButton label={`${'이야기 현황'} 닫기`} icon={CloseIcon} onClick={onClose} />
        </header>
      )}
      <div
        className={matched ? 'story-board-body story-ui-tokens' : 'story-board-body'}
        data-story-ui-style={matched}
        data-story-board-custom={boardCss ? boardId : undefined}
      >
        {boardCss && <style>{boardCss}</style>}
        {board.pins.length > 1 && (
          <ScrollStrip className="story-board-slots" role="tablist" aria-label={'현황 종류'}>
            {board.pins.map((item) => (
              <button
                key={item.slot}
                type="button"
                role="tab"
                className="secondary"
                aria-selected={item === pin}
                tabIndex={item === pin ? 0 : -1}
                onClick={() => setSelected(item.slot)}
              >
                {boardTitle(item)}
              </button>
            ))}
          </ScrollStrip>
        )}
        {segment && pin ? (
          <StoryUi
            key={`${pin.sourceId}:${segment.id}:${JSON.stringify(segment.messages)}`}
            segment={segment}
            chatId={chatId}
            sourceId={pin.sourceId}
            sourceHash={
              headRevision && pin.sourceId === headRevision
                ? (headSourceHash ?? undefined)
                : undefined
            }
            latest={Boolean(chatId && headRevision && pin.sourceId === headRevision)}
            refresh={refresh}
            beginAdmission={beginAdmission}
            style={style}
            actionNote={
              chatId && headRevision && pin.sourceId === headRevision
                ? undefined
                : '선택은 최신 장면에서 바로 실행할 수 있어요.'
            }
          />
        ) : board.loading || board.error ? (
          <LoadingState loading={board.loading} error={board.error} />
        ) : (
          <p className="story-board-empty">{'이 장면까지 고정된 현황이 없어요.'}</p>
        )}
      </div>
    </aside>
  );
}

export function StoryUiThemePreview({ storyUi }: { storyUi: ThemeDefinition['storyUi'] }) {
  const boardId = useId();
  const boardCss = useMemo(
    () => scopedStoryBoardCss(storyUi?.boardCss ?? '', boardId),
    [storyUi?.boardCss, boardId]
  );
  const block = <StoryUi segment={storyUiPreview} customTheme={storyUi} />;
  if (!boardCss) return block;
  return (
    <div className="story-board-body story-board-preview" data-story-board-custom={boardId}>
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
