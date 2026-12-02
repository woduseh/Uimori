import { useState, type Ref } from 'react';
import { SOURCE_TEXT_MAX_CHARS as SUMMARY_MAX_CHARS } from '../../../core/content-limits.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';

import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { SaveButton } from '../../ui/SaveButton.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import './context.css';

export function SummaryEditor({
  value,
  saved,
  busy,
  conflict,
  conflictMessage,
  saveDisabled,
  rebaseDisabled,
  inputRef,
  onChange,
  onRebase,
  onCancel,
  onSave,
}: {
  value: string;
  saved: string;
  busy: boolean;
  conflict: boolean;
  conflictMessage: string;
  saveDisabled: boolean;
  rebaseDisabled: boolean;
  inputRef?: Ref<HTMLTextAreaElement>;
  onChange: (value: string) => void;
  onRebase: () => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const [discardOpen, setDiscardOpen] = useState(false);
  return (
    <form
      className="context-summary-editor"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      {conflict && (
        <NoticeBanner
          tone="error"
          actions={
            <button
              type="button"
              className="secondary"
              disabled={rebaseDisabled}
              onClick={onRebase}
            >
              {'최신 요약을 확인하고 내 초안 유지'}
            </button>
          }
        >
          {conflictMessage}
        </NoticeBanner>
      )}
      <label>
        {'편집할 컨텍스트 요약'}
        <textarea
          ref={inputRef}
          rows={8}
          required
          maxLength={SUMMARY_MAX_CHARS}
          value={value}
          disabled={busy}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      <div className="form-actions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => (value === saved ? onCancel() : setDiscardOpen(true))}
        >
          <CloseIcon size={18} aria-hidden="true" />
          {'편집 취소'}
        </button>
        <SaveButton
          className="primary"
          label={'요약 저장'}
          aria-busy={busy}
          disabled={saveDisabled}
        />
      </div>
      <ConfirmDialog
        open={discardOpen}
        title={'편집 취소'}
        body={'저장하지 않은 편집 내용을 버릴까요?'}
        action={'초안 버리고 닫기'}
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => {
          setDiscardOpen(false);
          onCancel();
        }}
      />
    </form>
  );
}
