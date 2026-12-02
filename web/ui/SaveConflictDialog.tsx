import { toUiMessage } from '../lib/api-errors.js';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog } from './Dialog.js';
import { LoadingState } from './LoadingState.js';
import { NoticeBanner } from './NoticeBanner.js';
import './save-conflict-dialog.css';
import '../features/settings/settings-layout.css';

export type SavedSettingField = { label: string; value: string };
type SavedReview = SavedSettingField[] | { content: ReactNode; actions?: ReactNode };
type SavedReviewSource = SavedReview | (() => SavedReview);

export function SaveConflictDialog({
  open,
  title,
  onClose,
  readSaved,
  onAcceptSaved,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  readSaved: () => Promise<SavedReviewSource>;
  onAcceptSaved?: () => void;
}) {
  const [fields, setFields] = useState<SavedReviewSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const version = useRef(0);
  const keepInput = useRef<HTMLButtonElement>(null);
  const reader = useRef(readSaved);
  useEffect(() => {
    reader.current = readSaved;
  });
  const review = useCallback(async () => {
    const request = ++version.current;
    setLoading(true);
    setFields(null);
    setError(null);
    try {
      const saved = await reader.current();
      if (request === version.current) setFields(() => saved);
    } catch (caught) {
      if (request === version.current) setError(toUiMessage(caught, '저장본을 확인하지 못했어요.'));
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    version.current++;
    setFields(null);
    setError(null);
    setLoading(false);
    if (!open) return;
    const focus = requestAnimationFrame(() => keepInput.current?.focus());
    void review();
    return () => {
      version.current++;
      cancelAnimationFrame(focus);
    };
  }, [open, review]);
  const savedReview = typeof fields === 'function' ? fields() : fields;
  const reviewActions = savedReview && !Array.isArray(savedReview) ? savedReview.actions : null;
  const reviewContent = (
    <>
      {savedReview && (
        <section aria-label={'현재 저장본'} className="settings-group-body saved-version-review">
          <h3>{'현재 저장본'}</h3>
          {Array.isArray(savedReview)
            ? savedReview.map((field) => (
                <div className="settings-row" key={field.label}>
                  <span className="settings-row-copy">{field.label}</span>
                  <span className="settings-row-control">{field.value || '없음'}</span>
                </div>
              ))
            : savedReview.content}
        </section>
      )}
      {loading && <LoadingState presentation="placeholder" label={'저장본을 확인하고 있어요…'} />}
      {error && <NoticeBanner tone="error">{error}</NoticeBanner>}
    </>
  );
  return (
    <Dialog
      open={open}
      title={title}
      variant="confirmation"
      role="alertdialog"
      onClose={onClose}
      className={reviewActions ? 'saved-review-dialog' : ''}
    >
      {reviewActions ? <div className="saved-review-content">{reviewContent}</div> : reviewContent}
      <div className="form-actions">
        {error && !loading && (
          <button type="button" className="secondary" onClick={() => void review()}>
            {'다시 시도'}
          </button>
        )}
        {savedReview && onAcceptSaved && (
          <button
            type="button"
            className="secondary"
            disabled={loading}
            onClick={() => {
              onAcceptSaved();
              onClose();
            }}
          >
            {'저장본 확인 완료'}
          </button>
        )}
        {reviewActions ?? (
          <button ref={keepInput} type="button" className="primary" onClick={onClose}>
            {'현재 입력 유지'}
          </button>
        )}
      </div>
    </Dialog>
  );
}
