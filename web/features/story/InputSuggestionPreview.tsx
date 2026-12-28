import { Check, Maximize2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './input-suggestion.css';

export function InputSuggestionPreview({
  text,
  compact,
  accept,
  dismiss,
}: {
  text: string;
  compact: boolean;
  accept: () => boolean;
  dismiss: () => void;
}) {
  const preview = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = preview.current!;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <span ref={preview} aria-hidden="true" className="input-suggestion-preview">
        {text}
      </span>
      <div className="input-suggestion-actions" role="group" aria-label="다음 입력 제안">
        <span className="sr-only" id="input-suggestion-hint" role="status">
          {`다음 입력 제안, ${text}. Tab으로 채택하거나 Esc로 닫으세요.`}
        </span>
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
          채택
          {!compact && <kbd>Tab</kbd>}
        </button>
        <IconButton
          icon={CloseIcon}
          size={16}
          className="ghost"
          label="제안 닫기"
          onMouseDown={(event) => event.preventDefault()}
          onClick={dismiss}
        />
      </div>
      {open && (
        <Dialog
          open
          title="제안 전체 보기"
          onClose={() => setOpen(false)}
          headerActions={
            <button
              type="button"
              className="secondary"
              onClick={(event) => {
                event.currentTarget.closest('dialog')?.close();
                accept();
              }}
            >
              채택
            </button>
          }
        >
          <p className="input-suggestion-full">{text}</p>
        </Dialog>
      )}
    </>
  );
}
