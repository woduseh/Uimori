import { useRef, useState } from 'react';
import type { ReaderRun } from '../core/types.js';

import { RequestMessage } from './RequestMessage.js';
import { HistoryIcon, StopIcon } from './ui-icons.js';
import './cancelled-run.css';
import { toUiMessage } from './api-errors.js';

export function CancelledRun({
  run,
  disabled,
  onRetry,
  onSubmit,
  onConfirm,
  onDismiss,
  onHistory,
}: {
  run: ReaderRun;
  disabled: boolean;
  onRetry?: () => void;
  onSubmit?: (text: string) => Promise<boolean>;
  onConfirm?: () => Promise<boolean>;
  onDismiss: () => Promise<void>;
  onHistory: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);
  async function dismiss() {
    if (lock.current || editing || disabled) return;
    lock.current = true;
    setDismissing(true);
    setError(null);
    try {
      await onDismiss();
    } catch (caught) {
      setError(toUiMessage(caught));
    } finally {
      lock.current = false;
      setDismissing(false);
    }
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
          <StopIcon size={15} aria-hidden="true" />
          {'응답 생성을 취소했어요.'}
        </p>
        <div className="cancelled-run-actions">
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
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
    </article>
  );
}
