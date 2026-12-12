import { useLayoutEffect, useRef, useState } from 'react';
import { REQUEST_TEXT_MAX_CHARS } from '../../../core/content-limits.js';
import type { useSelectionRevision } from './useSelectionRevision.js';
import { SelectionCheckbox } from '../../ui/BooleanControls.js';
import { CodexContentWarningDialog } from '../providers/CodexContentWarningDialog.js';
import { IconButton } from '../../ui/IconButton.js';
import { useFocusFallback } from '../../ui/useFocusFallback.js';
import { LoadingState } from '../../ui/LoadingState.js';
import { NoticeBanner } from '../../ui/NoticeBanner.js';
import { CheckIcon, CloseIcon, EditIcon, RefreshIcon, StopIcon } from '../../ui/ui-icons.js';

export function SelectionRevision({
  revision,
  onClose,
  onApply,
}: {
  revision: ReturnType<typeof useSelectionRevision>;
  onClose: () => void;
  onApply: (text: string, start: number, end: number) => void;
}) {
  const { captured, proposal, busy, stale } = revision;
  const [instruction, setInstruction] = useState('');
  const cancelButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const rememberFocus = useFocusFallback(
    () => (busy ? [cancelButton.current] : [applyButton.current, field.current]),
    `${busy}:${proposal !== null}`
  );
  useLayoutEffect(() => {
    if (captured) field.current?.focus({ preventScroll: true });
  }, [captured]);
  if (!captured) return null;
  return (
    <section className="selection-revision" aria-label={'선택 구절 퇴고'} onFocus={rememberFocus}>
      <div className="selection-revision-heading">
        <strong>{'선택 구절 퇴고'}</strong>
        <IconButton label={'퇴고 닫기'} icon={CloseIcon} onClick={onClose} />
      </div>
      <div className="selection-revision-comparison">
        <div>
          <strong>{'선택한 원문'}</strong>
          <pre>{captured.draft.slice(captured.start, captured.end)}</pre>
        </div>
        {proposal !== null && (
          <div>
            <strong>{'퇴고 제안'}</strong>
            <pre data-testid="selection-revision-proposal">{proposal}</pre>
          </div>
        )}
      </div>
      <label>
        {'퇴고 요청'}
        <textarea
          ref={field}
          rows={3}
          maxLength={REQUEST_TEXT_MAX_CHARS}
          value={instruction}
          disabled={busy}
          placeholder={'뜻은 유지하고, 감정을 직접 설명하는 문장만 줄여줘.'}
          onChange={(event) => {
            setInstruction(event.target.value);
            revision.clearProposal();
          }}
        />
      </label>
      <label className="check">
        <SelectionCheckbox
          checked={revision.context === 'nearby'}
          disabled={busy}
          onChange={(event) => revision.chooseContext(event.target.checked ? 'nearby' : 'scene')}
        />
        {'앞뒤 문단만 문맥으로 보내기'}
      </label>
      {stale && (
        <NoticeBanner>
          {'초안이나 선택 구간이 바뀌었어요. 닫고 구절을 다시 선택해 주세요.'}
        </NoticeBanner>
      )}
      {revision.error && <NoticeBanner tone="error">{revision.error}</NoticeBanner>}
      {busy && <LoadingState presentation="inline" label={'선택한 구절을 다듬고 있어요…'} />}
      <div className="form-actions">
        {busy ? (
          <button ref={cancelButton} type="button" className="secondary" onClick={revision.cancel}>
            <StopIcon size={18} aria-hidden="true" />
            {'퇴고 요청 취소'}
          </button>
        ) : proposal !== null ? (
          <IconButton
            label={'다시 제안 받기'}
            icon={RefreshIcon}
            disabled={stale || !instruction.trim()}
            onClick={() => void revision.requestProposal(instruction)}
          />
        ) : (
          <button
            type="button"
            className="primary"
            aria-label={'퇴고 제안 받기'}
            disabled={stale || !instruction.trim()}
            onClick={() => void revision.requestProposal(instruction)}
          >
            <EditIcon size={18} aria-hidden="true" />
            {'제안 받기'}
          </button>
        )}
        {proposal !== null && (
          <button
            ref={applyButton}
            type="button"
            className="primary"
            disabled={busy || stale}
            onClick={() => {
              if (!revision.isCurrent()) return;
              const { draft, start, end } = captured;
              onApply(
                draft.slice(0, start) + proposal + draft.slice(end),
                start,
                start + proposal.length
              );
              revision.close();
            }}
          >
            <CheckIcon size={18} aria-hidden="true" />
            {'초안에 반영'}
          </button>
        )}
      </div>
      <CodexContentWarningDialog gate={revision.codexWarning} />
    </section>
  );
}
