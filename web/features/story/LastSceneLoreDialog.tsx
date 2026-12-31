import { Dialog } from '../../ui/Dialog.js';
import { LastSceneLore } from '../reader/LastSceneLore.js';

export function LastSceneLoreDialog({
  open,
  chatId,
  headRevision,
  onClose,
}: {
  open: boolean;
  chatId: string;
  headRevision: string | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} title={'마지막 장면의 로어'} onClose={onClose}>
      <LastSceneLore chatId={chatId} headRevision={headRevision} />
    </Dialog>
  );
}
