import { useEffect, useState } from 'react';
import { RunningIcon } from './ui-icons.js';

import './loading-state.css';
import '../features/workspace/activity-status.css';

export function LoadingState({
  error = null,
  loading = !error,
  label = '불러오는 중이에요…',
  errorLabel = '불러오지 못했어요.',
  onRetry,
  retryLabel = '다시 불러오기',
  presentation = 'region',
}: {
  loading?: boolean;
  error?: string | null;
  label?: string;
  errorLabel?: string;
  onRetry?: () => void;
  retryLabel?: string;
  presentation?: 'region' | 'placeholder' | 'inline';
}) {
  const [visible, setVisible] = useState(false);
  const failed = Boolean(error);
  useEffect(() => {
    setVisible(false);
    if (!loading || failed) return;
    const timer = setTimeout(() => setVisible(true), 200);
    return () => clearTimeout(timer);
  }, [loading, failed]);
  if (!error && (!loading || (!visible && presentation !== 'region'))) return null;
  return (
    <div className={`loading-state loading-state-${presentation}`}>
      {error ? (
        <>
          <div role="alert">
            <p>{errorLabel}</p>
            <p className="muted">{error}</p>
          </div>
          {onRetry && (
            <button type="button" className="secondary" disabled={loading} onClick={onRetry}>
              {retryLabel}
            </button>
          )}
        </>
      ) : visible ? (
        <div role="status">
          <RunningIcon
            size={presentation === 'inline' ? 18 : 22}
            className="activity-spinner"
            aria-hidden="true"
          />
          <p>{label}</p>
        </div>
      ) : null}
    </div>
  );
}
