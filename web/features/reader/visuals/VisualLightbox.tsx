import { memo, useEffect, useRef } from 'react';
import { CloseIcon } from '../../../ui/ui-icons.js';
import { isSafeVisualImageUrl } from './visual-state.js';

export const VisualLightbox = memo(function VisualLightbox({
  open,
  src,
  alt,
  caption,
  subtitle,
  onClose,
}: {
  open: boolean;
  src?: string;
  alt: string;
  caption?: string;
  subtitle?: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open || !isSafeVisualImageUrl(src)) return null;

  return (
    <dialog
      ref={dialogRef}
      {...{ closedby: 'any' }}
      className="visual-lightbox-dialog"
      data-testid="visual-lightbox"
      aria-label={caption || alt || '이미지 확대 보기'}
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="visual-lightbox-shell">
        <button
          type="button"
          className="visual-lightbox-close"
          aria-label={'확대 보기 닫기'}
          data-testid="visual-lightbox-close"
          onClick={onClose}
        >
          <CloseIcon size={18} aria-hidden="true" />
        </button>
        <div className="visual-lightbox-media">
          <img src={src} alt={alt} />
        </div>
        {(caption || subtitle) && (
          <div className="visual-lightbox-caption">
            {caption && <strong className="visual-lightbox-title">{caption}</strong>}
            {subtitle && <span className="visual-lightbox-subtitle">{subtitle}</span>}
          </div>
        )}
      </div>
    </dialog>
  );
});
