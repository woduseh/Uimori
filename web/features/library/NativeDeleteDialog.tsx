import { Dialog } from '../../ui/Dialog.js';
import { CloseIcon } from '../../ui/ui-icons.js';
import '../../ui/deletion.css';

export function NativeDeleteDialog({
  target,
  action,
  onCancel,
  onConfirm,
}: {
  target: string | null;
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={target !== null}
      title={'삭제 확인'}
      variant="confirmation"
      role="alertdialog"
      className="delete-dialog"
      onClose={onCancel}
    >
      <p>{`${target ?? ''} 항목을 삭제할까요?`}</p>
      <div className="form-actions">
        <button type="button" className="secondary" onClick={onCancel}>
          <CloseIcon size={18} aria-hidden="true" />
          {'취소'}
        </button>
        <button type="button" className="delete-button" onClick={onConfirm}>
          {action}
        </button>
      </div>
    </Dialog>
  );
}
