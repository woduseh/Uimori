import { CloseIcon } from './ui-icons.js';
import { IconButton } from './IconButton.js';
import { NoticeBanner } from './NoticeBanner.js';

import './dismissible-error.css';

export function DismissibleError({
  error,
  onDismiss,
}: {
  error: string | null | undefined;
  onDismiss: () => void;
}) {
  if (!error) return null;
  return (
    <NoticeBanner
      tone="error"
      compact
      className="dismissible-error"
      actions={<IconButton label={'오류 메시지 닫기'} icon={CloseIcon} onClick={onDismiss} />}
    >
      <p>{error}</p>
    </NoticeBanner>
  );
}
