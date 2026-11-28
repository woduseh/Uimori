import { toUiMessage } from './api-errors.js';

import { useEffect, useRef, useState } from 'react';
import { CloseIcon, EditIcon, SaveIcon } from './ui-icons.js';
import { NoticeBanner } from './NoticeBanner.js';
import './draft-discard.css';

export function DraftDiscardActions({
  onContinue,
  onDiscard,
  onSave,
  onSavingChange,
  discardLabel,
  saveLabel,
  disabled = false,
  open = true,
}: {
  onContinue: () => void;
  onDiscard: () => void | Promise<void>;
  onSave?: () => Promise<boolean>;
  onSavingChange?: (saving: boolean) => void;
  discardLabel?: string;
  saveLabel?: string;
  disabled?: boolean;
  open?: boolean;
}) {
  const continueButton = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setError(null);
    const frame = requestAnimationFrame(() => continueButton.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return (
    <>
      <div className="form-actions draft-discard-actions" aria-busy={saving}>
        <button
          type="button"
          className="secondary draft-discard"
          disabled={disabled || saving}
          onClick={onDiscard}
        >
          <CloseIcon size={18} aria-hidden="true" />
          {discardLabel ?? '초안 버리고 이동'}
        </button>
        <button
          type="button"
          className={onSave ? 'secondary' : 'primary'}
          ref={continueButton}
          disabled={disabled || saving}
          onClick={onContinue}
        >
          <EditIcon size={18} aria-hidden="true" />
          {'계속 편집'}
        </button>
        {onSave && (
          <button
            type="button"
            className="primary draft-save-leave"
            disabled={disabled || saving}
            onClick={async () => {
              setSaving(true);
              onSavingChange?.(true);
              setError(null);
              try {
                if (!(await onSave()))
                  setError('저장하지 못했어요. 오류나 미적용 입력을 확인해 주세요.');
              } catch (caught) {
                setError(
                  toUiMessage(caught, '저장하지 못했어요. 오류나 미적용 입력을 확인해 주세요.')
                );
              } finally {
                setSaving(false);
                onSavingChange?.(false);
              }
            }}
          >
            <SaveIcon size={18} aria-hidden="true" />
            {saving ? '저장 중…' : (saveLabel ?? '저장하고 이동')}
          </button>
        )}
      </div>
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </>
  );
}
