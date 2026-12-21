import { memo, useEffect, useRef } from 'react';
import { CloseIcon } from '../../../ui/ui-icons.js';
import { useFocusReturn } from '../../../ui/useFocusReturn.js';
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
  const focusReturn = useFocusReturn();
  const active = open && isSafeVisualImageUrl(src);

  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    focusReturn.capture({ container: dialog });
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      focusReturn.restore({ container: dialog });
    };
  }, [active, focusReturn]);

  if (!active) return null;

  return (
    <dialog
      ref={dialogRef}
      {...{ closedby: 'any' }}
      className="visual-lightbox-dialog"
      data-testid="visual-lightbox"
      aria-label={caption || alt || '이미지 확대 보기'}
      onClose={onClose}
      onMouseDown={(event) => {
        if (event.target === dialogRef.current) onClose();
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
