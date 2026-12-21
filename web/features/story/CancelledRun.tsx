import { useMemo, useState } from 'react';
import { sanitizePartialStoryText } from '../../../core/partial-run-recovery.js';
import type { ReaderRun } from '../../../core/types.js';

import { RequestMessage } from './RequestMessage.js';
import { CopyTextButton } from './TaskHistory.js';
import { HistoryIcon, StopIcon } from '../../ui/ui-icons.js';
import { useAction } from '../../lib/useAction.js';
import './cancelled-run.css';

export function CancelledRun({
  run,
  disabled,
  onAcceptPartial,
  onRetry,
  onSubmit,
  onConfirm,
  onDismiss,
  onHistory,
}: {
  run: ReaderRun;
  disabled: boolean;
  onAcceptPartial?: () => void;
  onRetry?: () => void;
  onSubmit?: (text: string) => Promise<boolean>;
  onConfirm?: () => Promise<boolean>;
  onDismiss: () => Promise<void>;
  onHistory: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const dismissAction = useAction();
  const dismissing = dismissAction.busy;
  const error = dismissAction.error;
  const previewText = useMemo(
    () => (run.partialText ? sanitizePartialStoryText(run.partialText) : ''),
    [run.partialText]
  );
  const hasPreview = previewText.length > 0;
  const canAccept = !!onAcceptPartial && hasPreview;
  async function dismiss() {
    if (editing || disabled) return;
    await dismissAction.run(onDismiss);
  }
  return (
    <article className="pending-turn" data-testid="pending-run" data-run-id={run.id}>
      <RequestMessage
        runId={run.id}
        request={run.request}
        images={run.snapshot.requestImages}
        disabled={disabled || dismissing}
        editHint={'수정한 요청을 현재 설정으로 다시 실행해요.'}
        onSubmit={onSubmit}
        onConfirm={onConfirm}
        onEditingChange={setEditing}
      />
      <div className="cancelled-run" role="group" aria-label={'취소한 요청'}>
        <p className="cancelled-run-status" role="status">
          <StopIcon size={16} aria-hidden="true" />
          {canAccept
            ? '응답 생성을 취소했어요. 여기까지 받아온 본문을 확인하거나 살릴 수 있어요.'
            : hasPreview
              ? '응답 생성을 취소했어요. 여기까지 받아온 본문을 확인하거나 복사할 수 있어요.'
              : '응답 생성을 취소했어요.'}
        </p>
        {hasPreview && (
          <details className="partial-response cancelled-run-preview">
            <summary>
              <span>{'받아온 본문 확인'}</span>
              <span className="cancelled-run-preview-count">
                {`${previewText.length.toLocaleString('ko-KR')}자`}
              </span>
            </summary>
            <div className="cancelled-run-preview-text">{previewText}</div>
          </details>
        )}
        <div className="cancelled-run-actions">
          {canAccept && (
            <button
              type="button"
              className="primary"
              disabled={disabled || dismissing || editing}
              title={'여기까지 받아온 본문의 불완전한 꼬리를 정리해 정식 장면으로 반영해요.'}
              onClick={onAcceptPartial}
            >
              {'본문으로 살리기'}
            </button>
          )}
          {hasPreview && (
            <CopyTextButton
              text={() => {
                setCopyError(null);
                return previewText;
              }}
              label={'출력 복사'}
              copiedLabel={'출력 복사됨'}
              onFailure={() => setCopyError('출력을 복사하지 못했어요.')}
            />
          )}
          {onRetry && (
            <button
              type="button"
              className="secondary"
              disabled={disabled || dismissing || editing}
              onClick={onRetry}
            >
              {'다시 시도'}
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={disabled || dismissing || editing}
            aria-busy={dismissing}
            onClick={() => void dismiss()}
          >
            {'화면에서 정리'}
          </button>
          <button type="button" className="secondary" onClick={onHistory}>
            <HistoryIcon size={18} aria-hidden="true" />
            {'작업 기록'}
          </button>
        </div>
        {(error || copyError) && (
          <p className="error" role="alert">
            {error ?? copyError}
          </p>
        )}
      </div>
    </article>
  );
}
