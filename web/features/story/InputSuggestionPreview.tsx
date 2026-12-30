import { Check, ChevronLeft, ChevronRight, Maximize2, RefreshCw } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './input-suggestion.css';

export function InputSuggestionPreview({
  text,
  count,
  index,
  draftMode,
  compact,
  accept,
  dismiss,
  prev,
  next,
  reroll,
}: {
  text: string;
  count: number;
  index: number;
  draftMode: boolean;
  compact: boolean;
  accept: () => boolean;
  dismiss: () => void;
  prev: () => void;
  next: () => void;
  reroll: () => void;
}) {
  const preview = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever active candidate text changes.
  useLayoutEffect(() => {
    const node = preview.current;
    if (!node) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, draftMode]);

  const actions = (
    <div className="input-suggestion-actions" role="group" aria-label="다음 입력 제안">
      <span className="sr-only" id="input-suggestion-hint" role="status">
        {`다음 입력 제안${count > 1 ? ` ${index + 1}/${count}` : ''}, ${text}. Tab으로 채택하거나 Esc로 닫으세요.`}
      </span>
      {count > 1 && (
        <span className="input-suggestion-pager" aria-label="제안 후보 전환">
          <IconButton
            icon={ChevronLeft}
            size={14}
            className="ghost"
            label="이전 제안"
            title="이전 제안 (Alt+[)"
            onMouseDown={(event) => event.preventDefault()}
            onClick={prev}
          />
          <span className="input-suggestion-count" aria-live="polite">
            {`${index + 1}/${count}`}
          </span>
          <IconButton
            icon={ChevronRight}
            size={14}
            className="ghost"
            label="다음 제안"
            title="다음 제안 (Alt+])"
            onMouseDown={(event) => event.preventDefault()}
            onClick={next}
          />
        </span>
      )}
      <IconButton
        icon={RefreshCw}
        size={14}
        className="ghost"
        label="다른 제안 받기"
        title="다른 방향으로 제안 추가 받기 (기존 후보 유지)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={reroll}
      />
      {clipped && (
        <IconButton
          icon={Maximize2}
          size={16}
          className="ghost"
          label="제안 전체 보기"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        />
      )}
      <button
        className="secondary"
        type="button"
        aria-label="제안 채택"
        onMouseDown={(event) => event.preventDefault()}
        onClick={accept}
      >
        <Check size={16} aria-hidden="true" />
        {draftMode ? '바꾸기' : '채택'}
        {!compact && <kbd>Tab</kbd>}
      </button>
      <IconButton
        icon={CloseIcon}
        size={16}
        className="ghost"
        label="제안 닫기"
        title="제안 접기 (저장됨, ✨로 다시 보기)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={dismiss}
      />
    </div>
  );

  return (
    <>
      {draftMode ? (
        <div className="input-suggestion-draft-card">
          <span ref={preview} className="input-suggestion-draft-text">
            {text}
          </span>
          {actions}
        </div>
      ) : (
        <>
          <span ref={preview} aria-hidden="true" className="input-suggestion-preview">
            {text}
          </span>
          {actions}
        </>
      )}
      {open && (
        <Dialog
          open
          title="제안 전체 보기"
          onClose={() => setOpen(false)}
          headerActions={
            <>
              {count > 1 && (
                <span className="input-suggestion-pager" aria-label="제안 후보 전환">
                  <IconButton
                    icon={ChevronLeft}
                    size={14}
                    className="ghost"
                    label="이전 제안"
                    onClick={prev}
                  />
                  <span className="input-suggestion-count" aria-live="polite">
                    {`${index + 1}/${count}`}
                  </span>
                  <IconButton
                    icon={ChevronRight}
                    size={14}
                    className="ghost"
                    label="다음 제안"
                    onClick={next}
                  />
                </span>
              )}
              <button
                type="button"
                className="secondary"
                onClick={(event) => {
                  event.currentTarget.closest('dialog')?.close();
                  accept();
                }}
              >
                {draftMode ? '바꾸기' : '채택'}
              </button>
            </>
          }
        >
          <p className="input-suggestion-full">{text}</p>
        </Dialog>
      )}
    </>
  );
}
