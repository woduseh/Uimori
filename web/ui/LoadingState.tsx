import { useEffect, useRef, useState } from 'react';
import { useLiveAnnouncer, type LiveAnnouncementPoliteness } from './LiveAnnouncer.js';
import { RunningIcon } from './ui-icons.js';

import './loading-state.css';
import './activity-status.css';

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
  const announce = useLiveAnnouncer();
  const lastAnnounced = useRef<{ text: string; politeness: LiveAnnouncementPoliteness } | null>(
    null
  );
  useEffect(() => {
    setVisible(false);
    if (!loading || failed) return;
    const timer = setTimeout(() => setVisible(true), 200);
    return () => clearTimeout(timer);
  }, [loading, failed]);
  useEffect(() => {
    const next: { text: string; politeness: LiveAnnouncementPoliteness } | null = error
      ? { text: `${errorLabel} ${error}`, politeness: 'assertive' }
      : loading && visible
        ? { text: label, politeness: 'polite' }
        : null;
    if (!next) {
      lastAnnounced.current = null;
      return;
    }
    if (
      lastAnnounced.current?.text === next.text &&
      lastAnnounced.current?.politeness === next.politeness
    ) {
      return;
    }
    lastAnnounced.current = next;
    announce(next.text, next.politeness);
  }, [announce, error, errorLabel, label, loading, visible]);
  if (!error && (!loading || (!visible && presentation !== 'region'))) return null;
  return (
    <div className={`loading-state loading-state-${presentation}`}>
      {error ? (
        <>
          <div className="loading-state-error">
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
        <div className="loading-state-status">
          <RunningIcon
            size={presentation === 'inline' ? 18 : 20}
            className="activity-spinner"
            aria-hidden="true"
          />
          <p>{label}</p>
        </div>
      ) : null}
    </div>
  );
}
